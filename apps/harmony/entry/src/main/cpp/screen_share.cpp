#include "screen_share.h"

#include <arpa/inet.h>
#include <dlfcn.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdio>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <mutex>
#include <sstream>
#include <sys/time.h>
#include <thread>
#include <unordered_map>
#include <vector>

#include <multimedia/player_framework/native_avbuffer.h>
#include <multimedia/player_framework/native_avbuffer_info.h>
#include <multimedia/player_framework/native_avcodec_base.h>
#include <multimedia/player_framework/native_avcodec_videoencoder.h>
#include <multimedia/player_framework/native_avformat.h>
#include <multimedia/player_framework/native_avscreen_capture.h>
#include <native_window/external_window.h>

namespace remotedeck {
namespace {

struct ClientConn {
    int fd = -1;
    bool isUsb = false;
};

int64_t NowMs() {
    struct timeval tv{};
    ::gettimeofday(&tv, nullptr);
    return static_cast<int64_t>(tv.tv_sec) * 1000 + static_cast<int64_t>(tv.tv_usec) / 1000;
}

bool PinEquals(const std::string& a, const std::string& b) {
    const size_t maxLen = std::max(a.size(), b.size());
    unsigned char diff = a.size() == b.size() ? 0 : 1;
    for (size_t i = 0; i < maxLen; i++) {
        const unsigned char ca = i < a.size() ? static_cast<unsigned char>(a[i]) : 0;
        const unsigned char cb = i < b.size() ? static_cast<unsigned char>(b[i]) : 0;
        diff |= static_cast<unsigned char>(ca ^ cb);
    }
    return diff == 0;
}

struct ShareImpl {
    std::mutex apiMu;
    std::mutex netMu;
    std::mutex sendMu;
    std::condition_variable sendCv;

    int listenFd = -1;
    int usbListenFd = -1;
    std::vector<ClientConn> clients;
    std::vector<uint8_t> spsPps;
    std::string pin;

    std::deque<std::vector<uint8_t>> sendQueue;
    size_t sendQueueBytes = 0;

    OH_AVCodec* encoder = nullptr;
    OHNativeWindow* encWindow = nullptr;
    OH_AVScreenCapture* capture = nullptr;

    std::thread acceptThread;
    std::thread senderThread;
    std::atomic<uint64_t> generation{0};

    std::atomic<bool> running{false};
    std::atomic<bool> capturing{false};
    std::atomic<bool> stopRequested{false};
    std::atomic<bool> senderActive{false};
    std::atomic<bool> inPrivateScene{false};
    std::atomic<bool> keyFrameRequested{false};
    std::atomic<bool> hasClients{false};
    std::atomic<uint64_t> frameCount{0};
    std::atomic<uint64_t> bytesSent{0};

    int32_t port = 9603;
    int32_t width = 720;
    int32_t height = 1156;
    int32_t fps = 30;
    std::string state = "idle";
    std::string lastError;
};

ShareImpl& S() {
    static ShareImpl inst;
    return inst;
}

void EnqueuePacket(ShareImpl& st, std::vector<uint8_t>&& pkt) {
    std::lock_guard<std::mutex> lk(st.sendMu);
    if (!st.running.load() || st.stopRequested.load() || !st.hasClients.load()) {
        return;
    }
    while (!st.sendQueue.empty() &&
           (st.sendQueue.size() >= 120 || st.sendQueueBytes + pkt.size() > 4 * 1024 * 1024)) {
        const std::vector<uint8_t>& front = st.sendQueue.front();
        if (front.size() > 4 && (front[4] == 0x00 || front[4] == 0x01)) {
            st.keyFrameRequested.store(true);
        }
        st.sendQueueBytes = st.sendQueueBytes >= front.size() ? (st.sendQueueBytes - front.size()) : 0;
        st.sendQueue.pop_front();
    }
    st.sendQueueBytes += pkt.size();
    st.sendQueue.push_back(std::move(pkt));
    st.sendCv.notify_one();
}

std::vector<uint8_t> FramePacket(uint8_t flags, uint16_t w, uint16_t h, int64_t ptsUs,
                                 const uint8_t* data, size_t len) {
    const uint32_t bodyLen = static_cast<uint32_t>(13 + len);
    std::vector<uint8_t> out(4 + bodyLen);
    out[0] = static_cast<uint8_t>((bodyLen >> 24) & 0xff);
    out[1] = static_cast<uint8_t>((bodyLen >> 16) & 0xff);
    out[2] = static_cast<uint8_t>((bodyLen >> 8) & 0xff);
    out[3] = static_cast<uint8_t>(bodyLen & 0xff);
    out[4] = flags;
    out[5] = static_cast<uint8_t>((w >> 8) & 0xff);
    out[6] = static_cast<uint8_t>(w & 0xff);
    out[7] = static_cast<uint8_t>((h >> 8) & 0xff);
    out[8] = static_cast<uint8_t>(h & 0xff);
    const uint64_t uPts = static_cast<uint64_t>(ptsUs);
    for (int i = 0; i < 8; i++) {
        out[9 + i] = static_cast<uint8_t>((uPts >> ((7 - i) * 8)) & 0xff);
    }
    if (len > 0 && data != nullptr) {
        std::memcpy(out.data() + 17, data, len);
    }
    return out;
}

bool SendAllNonFatal(int fd, const uint8_t* data, size_t len) {
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = ::send(fd, data + sent, len - sent, MSG_NOSIGNAL);
        if (n > 0) {
            sent += static_cast<size_t>(n);
            continue;
        }
        if (n < 0 && errno == EINTR) {
            continue;
        }
        return false;
    }
    return true;
}

void OnCaptureStateBridge(OH_AVScreenCapture* /*capture*/, OH_AVScreenCaptureStateCode stateCode, void* userData) {
    auto gen = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(userData));
    ShareImpl& st = S();
    if (st.generation.load() != gen) return;
    switch (stateCode) {
        case OH_SCREEN_CAPTURE_STATE_STARTED:
            st.capturing.store(true);
            st.inPrivateScene.store(false);
            st.keyFrameRequested.store(true);
            {
                std::lock_guard<std::mutex> lk(st.netMu);
                st.state = "streaming";
                st.lastError.clear();
            }
            break;
        case OH_SCREEN_CAPTURE_STATE_ENTER_PRIVATE_SCENE:
            st.inPrivateScene.store(true);
            {
                std::lock_guard<std::mutex> lk(st.netMu);
                st.state = "private";
            }
            break;
        case OH_SCREEN_CAPTURE_STATE_EXIT_PRIVATE_SCENE:
            st.inPrivateScene.store(false);
            st.keyFrameRequested.store(true);
            {
                std::lock_guard<std::mutex> lk(st.netMu);
                st.state = "streaming";
                st.lastError.clear();
            }
            break;
        case OH_SCREEN_CAPTURE_STATE_CANCELED:
            st.capturing.store(false);
            st.stopRequested.store(true);
            st.sendCv.notify_all();
            {
                std::lock_guard<std::mutex> lk(st.netMu);
                st.state = "canceled";
                st.lastError = "用户取消了屏幕共享授权";
            }
            break;
        case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_USER:
        case OH_SCREEN_CAPTURE_STATE_INTERRUPTED_BY_OTHER:
        case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_CALL:
        case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_USER_SWITCHES:
            st.capturing.store(false);
            st.stopRequested.store(true);
            st.sendCv.notify_all();
            {
                std::lock_guard<std::mutex> lk(st.netMu);
                st.state = "stopped";
                st.lastError = "系统中断了屏幕共享 (code=" + std::to_string(static_cast<int>(stateCode)) + ")";
            }
            break;
        default:
            break;
    }
}

void OnCaptureErrorBridge(OH_AVScreenCapture* /*capture*/, int32_t errorCode, void* userData) {
    auto gen = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(userData));
    ShareImpl& st = S();
    if (st.generation.load() != gen) return;
    st.capturing.store(false);
    st.stopRequested.store(true);
    st.sendCv.notify_all();
    std::lock_guard<std::mutex> lk(st.netMu);
    st.state = "error";
    st.lastError = "screen capture error " + std::to_string(errorCode);
}

constexpr int kImaIndexTable[16] = {-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8};
constexpr int kImaStepTable[89] = {
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
    50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
    337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
    2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
    15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
};

uint8_t EncodeImaNibble(int sample, int& pred, int& index) {
    int step = kImaStepTable[index];
    int diff = sample - pred;
    uint8_t nibble = 0;
    if (diff < 0) {
        nibble = 8;
        diff = -diff;
    }
    int delta = step >> 3;
    if (diff >= step) { nibble |= 4; diff -= step; delta += step; }
    if (diff >= (step >> 1)) { nibble |= 2; diff -= (step >> 1); delta += (step >> 1); }
    if (diff >= (step >> 2)) { nibble |= 1; delta += (step >> 2); }
    pred += (nibble & 8) ? -delta : delta;
    if (pred > 32767) pred = 32767;
    if (pred < -32768) pred = -32768;
    index += kImaIndexTable[nibble & 0x0f];
    if (index < 0) index = 0;
    if (index > 88) index = 88;
    return nibble;
}

std::vector<uint8_t> EncodeStereoImaAdpcm(const uint8_t* pcm, size_t byteLen, int& outFrames) {
    outFrames = static_cast<int>(byteLen / 4);
    if (outFrames < 2) {
        outFrames = 0;
        return {};
    }
    auto readS16 = [&](int f, int ch) -> int {
        size_t off = static_cast<size_t>(f * 4 + ch * 2);
        int16_t v = static_cast<int16_t>(static_cast<uint16_t>(pcm[off]) | (static_cast<uint16_t>(pcm[off + 1]) << 8));
        return static_cast<int>(v);
    };
    int predL = readS16(0, 0), idxL = 0;
    int predR = readS16(0, 1), idxR = 0;
    std::vector<uint8_t> out(8 + (outFrames - 1), 0);
    out[0] = static_cast<uint8_t>(predL & 0xff);
    out[1] = static_cast<uint8_t>((predL >> 8) & 0xff);
    out[2] = 0;
    out[4] = static_cast<uint8_t>(predR & 0xff);
    out[5] = static_cast<uint8_t>((predR >> 8) & 0xff);
    out[6] = 0;
    for (int f = 1; f < outFrames; f++) {
        uint8_t nL = EncodeImaNibble(readS16(f, 0), predL, idxL);
        uint8_t nR = EncodeImaNibble(readS16(f, 1), predR, idxR);
        out[8 + f - 1] = static_cast<uint8_t>((nL & 0x0f) | ((nR & 0x0f) << 4));
    }
    return out;
}

void OnCaptureDataBridge(OH_AVScreenCapture* /*capture*/, OH_AVBuffer* buffer,
                         OH_AVScreenCaptureBufferType bufferType, int64_t timestamp, void* userData) {
    if (bufferType != OH_SCREEN_CAPTURE_BUFFERTYPE_AUDIO_INNER || buffer == nullptr) return;
    auto gen = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(userData));
    ShareImpl& st = S();
    if (!st.running.load() || st.generation.load() != gen) return;
    if (!st.hasClients.load()) return;

    OH_AVCodecBufferAttr attr{};
    if (OH_AVBuffer_GetBufferAttr(buffer, &attr) != AV_ERR_OK || attr.size < 8) return;
    uint8_t* addr = OH_AVBuffer_GetAddr(buffer);
    if (addr == nullptr) return;
    const uint8_t* pcm = addr + std::max<int32_t>(0, attr.offset);
    const size_t sz = static_cast<size_t>(attr.size);

    bool nonZero = false;
    for (size_t i = 0; i + 1 < sz; i += 2) {
        int16_t s = static_cast<int16_t>(static_cast<uint16_t>(pcm[i]) | (static_cast<uint16_t>(pcm[i + 1]) << 8));
        if (s > 8 || s < -8) {
            nonZero = true;
            break;
        }
    }
    if (!nonZero) return;

    int frames = 0;
    std::vector<uint8_t> adpcm = EncodeStereoImaAdpcm(pcm, sz, frames);
    if (adpcm.empty() || frames <= 0 || frames > 65535) return;

    std::vector<uint8_t> pkt = FramePacket(
        0x04,
        48000,
        static_cast<uint16_t>(frames),
        timestamp,
        adpcm.data(),
        adpcm.size()
    );

    if (!st.hasClients.load()) return;
    EnqueuePacket(st, std::move(pkt));
}

std::string JsonEscape(const std::string& src) {
    std::string out;
    out.reserve(src.size() + 8);
    for (char c : src) {
        if (c == '"' || c == '\\') {
            out.push_back('\\');
        }
        if (c == '\n' || c == '\r') {
            out.push_back(' ');
        } else {
            out.push_back(c);
        }
    }
    return out;
}

} // namespace

ScreenShareServer::~ScreenShareServer() {
    Stop();
}

void ScreenShareServer::OnEncoderError(OH_AVCodec* /*codec*/, int32_t errorCode, void* userData) {
    auto gen = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(userData));
    ShareImpl& st = S();
    if (st.generation.load() != gen) return;
    st.stopRequested.store(true);
    st.sendCv.notify_all();
    std::lock_guard<std::mutex> lk(st.netMu);
    st.state = "error";
    st.lastError = "video encoder error " + std::to_string(errorCode);
}

void ScreenShareServer::OnEncoderStreamChanged(OH_AVCodec* /*codec*/, OH_AVFormat* format, void* userData) {
    if (format == nullptr) return;
    auto gen = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(userData));
    ShareImpl& st = S();
    if (st.generation.load() != gen) return;
    int32_t nw = 0;
    int32_t nh = 0;
    OH_AVFormat_GetIntValue(format, OH_MD_KEY_WIDTH, &nw);
    OH_AVFormat_GetIntValue(format, OH_MD_KEY_HEIGHT, &nh);
    if (nw > 0 && nh > 0) {
        std::lock_guard<std::mutex> lk(st.netMu);
        st.width = nw;
        st.height = nh;
    }
}

void ScreenShareServer::OnEncoderNeedInput(OH_AVCodec* /*codec*/, uint32_t /*index*/,
                                           OH_AVBuffer* /*buffer*/, void* /*userData*/) {}

void ScreenShareServer::OnEncoderNewOutput(OH_AVCodec* codec, uint32_t index, OH_AVBuffer* buffer, void* userData) {
    auto gen = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(userData));
    ShareImpl& st = S();
    if (codec == nullptr || buffer == nullptr || !st.running.load() || st.generation.load() != gen) {
        if (codec != nullptr) {
            OH_VideoEncoder_FreeOutputBuffer(codec, index);
        }
        return;
    }

    OH_AVCodecBufferAttr attr{};
    if (OH_AVBuffer_GetBufferAttr(buffer, &attr) != AV_ERR_OK || attr.size <= 0) {
        OH_VideoEncoder_FreeOutputBuffer(codec, index);
        return;
    }

    uint8_t* addr = OH_AVBuffer_GetAddr(buffer);
    if (addr == nullptr) {
        OH_VideoEncoder_FreeOutputBuffer(codec, index);
        return;
    }

    const uint8_t* ptr = addr + std::max<int32_t>(0, attr.offset);
    const size_t sz = static_cast<size_t>(attr.size);
    const bool isCodecData = (attr.flags & AVCODEC_BUFFER_FLAGS_CODEC_DATA) != 0;
    const bool isSync = (attr.flags & AVCODEC_BUFFER_FLAGS_SYNC_FRAME) != 0;

    std::vector<uint8_t> payload(ptr, ptr + sz);
    OH_VideoEncoder_FreeOutputBuffer(codec, index);

    if (isCodecData) {
        {
            std::lock_guard<std::mutex> lk(st.netMu);
            st.spsPps = payload;
        }
        GetGlobalScreenShare().BroadcastPacket(0x02, attr.pts, payload.data(), payload.size());
        return;
    }

    std::vector<uint8_t> combined;
    if (isSync) {
        std::lock_guard<std::mutex> lk(st.netMu);
        if (!st.spsPps.empty()) {
            combined.reserve(st.spsPps.size() + payload.size());
            combined.insert(combined.end(), st.spsPps.begin(), st.spsPps.end());
            combined.insert(combined.end(), payload.begin(), payload.end());
        }
    }
    const std::vector<uint8_t>& outPayload = combined.empty() ? payload : combined;
    const uint8_t pktFlags = isSync ? 0x01 : 0x00;
    st.frameCount.fetch_add(1);
    GetGlobalScreenShare().BroadcastPacket(pktFlags, attr.pts, outPayload.data(), outPayload.size());
}

void ScreenShareServer::OnCaptureState(OH_AVScreenCapture* capture, int stateCode, void* userData) {
    OnCaptureStateBridge(capture, static_cast<OH_AVScreenCaptureStateCode>(stateCode), userData);
}

void ScreenShareServer::OnCaptureError(OH_AVScreenCapture* capture, int32_t errorCode, void* userData) {
    OnCaptureErrorBridge(capture, errorCode, userData);
}

void ScreenShareServer::BroadcastPacket(uint8_t flags, int64_t ptsUs, const uint8_t* data, size_t size) {
    ShareImpl& st = S();
    if (!st.hasClients.load()) return;
    uint16_t w = 0;
    uint16_t h = 0;
    {
        std::lock_guard<std::mutex> lk(st.netMu);
        if (st.clients.empty()) return;
        w = static_cast<uint16_t>(st.width);
        h = static_cast<uint16_t>(st.height);
    }
    std::vector<uint8_t> pkt = FramePacket(flags, w, h, ptsUs, data, size);
    EnqueuePacket(st, std::move(pkt));
}

void ScreenShareServer::RequestKeyFrame() {
    ShareImpl& st = S();
    std::lock_guard<std::mutex> lk(st.apiMu);
    if (st.encoder == nullptr || !st.running.load()) return;
    OH_AVFormat* fmt = OH_AVFormat_Create();
    if (fmt != nullptr) {
        OH_AVFormat_SetIntValue(fmt, OH_MD_KEY_REQUEST_I_FRAME, 1);
        OH_VideoEncoder_SetParameter(st.encoder, fmt);
        OH_AVFormat_Destroy(fmt);
    }
}

void ScreenShareServer::SenderLoop(uint64_t expectedGen) {
    ShareImpl& st = S();
    st.senderActive.store(true);
    struct SenderActiveGuard {
        ShareImpl& ref;
        ~SenderActiveGuard() {
            ref.senderActive.store(false);
            ref.sendCv.notify_all();
        }
    } guard{st};
    while (true) {
        std::vector<uint8_t> pkt;
        {
            std::unique_lock<std::mutex> lk(st.sendMu);
            st.sendCv.wait(lk, [&st, expectedGen]() {
                return !st.sendQueue.empty() ||
                       !st.running.load() ||
                       st.stopRequested.load() ||
                       st.generation.load() != expectedGen;
            });
            if (!st.running.load() || st.stopRequested.load() || st.generation.load() != expectedGen) {
                break;
            }
            if (st.sendQueue.empty()) continue;
            pkt = std::move(st.sendQueue.front());
            st.sendQueueBytes = st.sendQueueBytes >= pkt.size() ? (st.sendQueueBytes - pkt.size()) : 0;
            st.sendQueue.pop_front();
        }

        std::vector<int> targetFds;
        {
            std::lock_guard<std::mutex> nlk(st.netMu);
            targetFds.reserve(st.clients.size());
            for (const ClientConn& c : st.clients) {
                targetFds.push_back(c.fd);
            }
        }
        if (targetFds.empty()) continue;

        std::vector<int> deadFds;
        for (int fd : targetFds) {
            if (SendAllNonFatal(fd, pkt.data(), pkt.size())) {
                st.bytesSent.fetch_add(pkt.size());
            } else {
                deadFds.push_back(fd);
            }
        }
        if (!deadFds.empty()) {
            std::lock_guard<std::mutex> nlk(st.netMu);
            std::vector<ClientConn> alive;
            alive.reserve(st.clients.size());
            for (const ClientConn& c : st.clients) {
                bool dead = false;
                for (int dfd : deadFds) {
                    if (c.fd == dfd) {
                        dead = true;
                        break;
                    }
                }
                if (dead) {
                    ::close(c.fd);
                } else {
                    alive.push_back(c);
                }
            }
            st.clients.swap(alive);
            st.hasClients.store(!st.clients.empty());
        }
    }
}

void ScreenShareServer::AcceptLoop(uint64_t expectedGen) {
    ShareImpl& st = S();
    struct PendingClient {
        int fd = -1;
        int64_t deadlineMs = 0;
        std::string buf;
        bool isUsb = false;
        uint32_t peerIp = 0;
    };
    struct AuthFailInfo {
        int count = 0;
        int64_t windowStartMs = 0;
        int64_t blockedUntilMs = 0;
    };
    std::vector<PendingClient> pending;
    std::unordered_map<uint32_t, AuthFailInfo> authFails;

    auto isIpLocked = [&](uint32_t ip, int64_t nowMs) -> bool {
        if (ip == 0 || ip == htonl(INADDR_LOOPBACK)) return false;
        auto it = authFails.find(ip);
        if (it == authFails.end()) return false;
        if (it->second.blockedUntilMs > nowMs) return true;
        if (nowMs - it->second.windowStartMs > 60000) {
            authFails.erase(it);
        }
        return false;
    };

    auto recordAuthFailure = [&](uint32_t ip, int64_t nowMs) {
        if (ip == 0 || ip == htonl(INADDR_LOOPBACK)) return;
        if (authFails.size() > 256) {
            authFails.clear();
        }
        AuthFailInfo& info = authFails[ip];
        if (info.windowStartMs == 0 || nowMs - info.windowStartMs > 60000) {
            info.windowStartMs = nowMs;
            info.count = 1;
            info.blockedUntilMs = 0;
        } else {
            info.count += 1;
            if (info.count >= 5) {
                info.blockedUntilMs = nowMs + 60000;
            }
        }
    };

    const int lfd = st.listenFd;
    const int ufd = st.usbListenFd;

    auto promoteClient = [&](int cfd, bool isUsb) {
        int one = 1;
        ::setsockopt(cfd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
        struct timeval sndTv{};
        sndTv.tv_sec = 0;
        sndTv.tv_usec = 250000;
        ::setsockopt(cfd, SOL_SOCKET, SO_SNDTIMEO, &sndTv, sizeof(sndTv));

        std::vector<uint8_t> initPkt;
        {
            std::lock_guard<std::mutex> lk(st.netMu);
            if (!st.spsPps.empty()) {
                initPkt = FramePacket(
                    0x02,
                    static_cast<uint16_t>(st.width),
                    static_cast<uint16_t>(st.height),
                    0,
                    st.spsPps.data(),
                    st.spsPps.size()
                );
            }
        }
        if (!initPkt.empty()) {
            if (!SendAllNonFatal(cfd, initPkt.data(), initPkt.size())) {
                ::close(cfd);
                return;
            }
            st.bytesSent.fetch_add(initPkt.size());
        }
        {
            std::lock_guard<std::mutex> lk(st.netMu);
            if (!st.running.load() || st.stopRequested.load() || st.generation.load() != expectedGen) {
                ::close(cfd);
                return;
            }
            st.clients.push_back(ClientConn{ cfd, isUsb });
            st.hasClients.store(true);
        }
        RequestKeyFrame();
    };

    while (st.running.load() && !st.stopRequested.load() && st.generation.load() == expectedGen) {
        if (st.keyFrameRequested.exchange(false)) {
            RequestKeyFrame();
        }
        if (lfd < 0) break;

        std::vector<struct pollfd> pfds;
        pfds.reserve(2 + pending.size());
        struct pollfd lpfd{};
        lpfd.fd = lfd;
        lpfd.events = POLLIN;
        pfds.push_back(lpfd);

        int usbIdx = -1;
        if (ufd >= 0) {
            usbIdx = static_cast<int>(pfds.size());
            struct pollfd upfd{};
            upfd.fd = ufd;
            upfd.events = POLLIN;
            pfds.push_back(upfd);
        }

        const int pendingStart = static_cast<int>(pfds.size());
        for (const PendingClient& p : pending) {
            struct pollfd ppfd{};
            ppfd.fd = p.fd;
            ppfd.events = POLLIN;
            pfds.push_back(ppfd);
        }

        int rc = ::poll(pfds.data(), pfds.size(), 50);
        if (rc < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (!st.running.load() || st.stopRequested.load() || st.generation.load() != expectedGen) {
            break;
        }

        if ((pfds[0].revents & POLLIN) != 0) {
            struct sockaddr_in peer{};
            socklen_t peerLen = sizeof(peer);
            int cfd = ::accept(lfd, reinterpret_cast<struct sockaddr*>(&peer), &peerLen);
            if (cfd >= 0) {
                const uint32_t peerIp = peer.sin_addr.s_addr;
                const int64_t acceptNow = NowMs();
                if (pending.size() >= 16 || isIpLocked(peerIp, acceptNow)) {
                    const char* errMsg = "RDPH_ERR\n";
                    SendAllNonFatal(cfd, reinterpret_cast<const uint8_t*>(errMsg), 9);
                    ::close(cfd);
                } else {
                    pending.push_back(PendingClient{ cfd, acceptNow + 3000, "", false, peerIp });
                }
            }
        }
        if ((pfds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) != 0) {
            break;
        }

        if (usbIdx >= 0 && (pfds[usbIdx].revents & POLLIN) != 0) {
            struct sockaddr_in peer{};
            socklen_t peerLen = sizeof(peer);
            int cfd = ::accept(ufd, reinterpret_cast<struct sockaddr*>(&peer), &peerLen);
            if (cfd >= 0) {
                if (pending.size() >= 16) {
                    ::close(cfd);
                } else {
                    pending.push_back(PendingClient{ cfd, NowMs() + 3000, "", true });
                }
            }
        }

        if (!pending.empty()) {
            const int64_t now = NowMs();
            std::vector<PendingClient> nextPending;
            nextPending.reserve(pending.size());
            for (size_t i = 0; i < pending.size(); i++) {
                PendingClient& p = pending[i];
                const short rev = (pendingStart + static_cast<int>(i) < static_cast<int>(pfds.size()))
                    ? pfds[pendingStart + i].revents
                    : 0;
                bool done = false;
                if ((rev & (POLLIN | POLLERR | POLLHUP)) != 0) {
                    char tmp[160];
                    ssize_t n = ::recv(p.fd, tmp, sizeof(tmp), MSG_DONTWAIT);
                    if (n == 0) {
                        ::close(p.fd);
                        done = true;
                    } else if (n < 0) {
                        if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
                            ::close(p.fd);
                            done = true;
                        }
                    } else {
                        p.buf.append(tmp, static_cast<size_t>(n));
                        if (p.buf.size() > 128) {
                            ::close(p.fd);
                            done = true;
                        } else {
                            const size_t nl = p.buf.find('\n');
                            if (nl != std::string::npos) {
                                std::string line = p.buf.substr(0, nl);
                                if (!line.empty() && line.back() == '\r') {
                                    line.pop_back();
                                }
                                std::string expectedPin;
                                {
                                    std::lock_guard<std::mutex> lk(st.netMu);
                                    expectedPin = st.pin;
                                }
                                const bool ok =
                                    (line.rfind("RDPH1 ", 0) == 0 && PinEquals(line.substr(6), expectedPin)) ||
                                    (expectedPin.empty() && line == "RDPH1");
                                if (ok) {
                                    if (!p.isUsb && p.peerIp != 0) {
                                        authFails.erase(p.peerIp);
                                    }
                                    promoteClient(p.fd, p.isUsb);
                                } else {
                                    if (!p.isUsb) {
                                        recordAuthFailure(p.peerIp, now);
                                    }
                                    const char* errMsg = "RDPH_ERR\n";
                                    SendAllNonFatal(p.fd, reinterpret_cast<const uint8_t*>(errMsg), 9);
                                    ::close(p.fd);
                                }
                                done = true;
                            }
                        }
                    }
                }
                if (!done) {
                    if (now >= p.deadlineMs) {
                        const char* errMsg = "RDPH_ERR\n";
                        SendAllNonFatal(p.fd, reinterpret_cast<const uint8_t*>(errMsg), 9);
                        ::close(p.fd);
                    } else {
                        nextPending.push_back(std::move(p));
                    }
                }
            }
            pending.swap(nextPending);
        }
    }

    for (const PendingClient& p : pending) {
        if (p.fd >= 0) ::close(p.fd);
    }

    if (st.stopRequested.load() && st.running.load() && st.generation.load() == expectedGen) {
        st.running.store(false);
        st.capturing.store(false);
        st.sendCv.notify_all();
        {
            std::lock_guard<std::mutex> nlk(st.netMu);
            for (const ClientConn& c : st.clients) {
                if (c.fd >= 0) ::shutdown(c.fd, SHUT_RDWR);
            }
        }
        {
            std::unique_lock<std::mutex> slk(st.sendMu);
            // Wait for SenderLoop to drain/exit after shutdown(SHUT_RDWR) wakes all blocked
            // sends so we never close client FDs while SenderLoop is still writing to them.
            st.sendCv.wait(slk, [&st]() {
                return !st.senderActive.load();
            });
        }
        std::lock_guard<std::mutex> lk(st.apiMu);
        if (st.generation.load() == expectedGen) {
            ReleaseHardwareLocked();
            CloseAllClientsLocked();
        }
    }
}

bool ScreenShareServer::Start(int32_t port, int32_t width, int32_t height, int32_t fps, const std::string& pin) {
    Stop();
    ShareImpl& st = S();
    std::lock_guard<std::mutex> lk(st.apiMu);

    const uint64_t gen = st.generation.fetch_add(1) + 1;

    int32_t w = std::max(128, std::min(1920, width));
    int32_t h = std::max(128, std::min(2560, height));
    w &= ~1;
    h &= ~1;
    int32_t targetFps = std::max(15, std::min(60, fps));
    int32_t targetPort = port > 0 ? port : 9603;

    st.port = targetPort;
    st.width = w;
    st.height = h;
    st.fps = targetFps;
    st.frameCount.store(0);
    st.bytesSent.store(0);
    st.stopRequested.store(false);
    st.capturing.store(false);
    st.hasClients.store(false);
    {
        std::lock_guard<std::mutex> nlk(st.netMu);
        st.spsPps.clear();
        st.pin = pin;
        st.state = "starting";
        st.lastError.clear();
    }
    {
        std::lock_guard<std::mutex> slk(st.sendMu);
        st.sendQueue.clear();
        st.sendQueueBytes = 0;
    }

    int lfd = ::socket(AF_INET, SOCK_STREAM, 0);
    if (lfd < 0) {
        std::lock_guard<std::mutex> nlk(st.netMu);
        st.state = "error";
        st.lastError = "failed to create tcp socket";
        return false;
    }
    int reuse = 1;
    ::setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
    struct sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons(static_cast<uint16_t>(targetPort));
    if (::bind(lfd, reinterpret_cast<struct sockaddr*>(&addr), sizeof(addr)) != 0 || ::listen(lfd, 4) != 0) {
        ::close(lfd);
        std::lock_guard<std::mutex> nlk(st.netMu);
        st.state = "error";
        st.lastError = "failed to bind/listen port " + std::to_string(targetPort);
        return false;
    }
    st.listenFd = lfd;

    int ufd = ::socket(AF_INET, SOCK_STREAM, 0);
    if (ufd >= 0) {
        int uReuse = 1;
        ::setsockopt(ufd, SOL_SOCKET, SO_REUSEADDR, &uReuse, sizeof(uReuse));
        struct sockaddr_in uaddr{};
        uaddr.sin_family = AF_INET;
        uaddr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        uaddr.sin_port = htons(static_cast<uint16_t>(targetPort + 1));
        if (::bind(ufd, reinterpret_cast<struct sockaddr*>(&uaddr), sizeof(uaddr)) == 0 && ::listen(ufd, 4) == 0) {
            st.usbListenFd = ufd;
        } else {
            ::close(ufd);
        }
    }

    OH_AVCodec* enc = OH_VideoEncoder_CreateByMime(OH_AVCODEC_MIMETYPE_VIDEO_AVC);
    if (enc == nullptr) {
        ReleaseHardwareLocked();
        CloseAllClientsLocked();
        std::lock_guard<std::mutex> nlk(st.netMu);
        st.state = "error";
        st.lastError = "OH_VideoEncoder_CreateByMime failed";
        return false;
    }
    st.encoder = enc;

    OH_AVCodecCallback cb{};
    cb.onError = &ScreenShareServer::OnEncoderError;
    cb.onStreamChanged = &ScreenShareServer::OnEncoderStreamChanged;
    cb.onNeedInputBuffer = &ScreenShareServer::OnEncoderNeedInput;
    cb.onNewOutputBuffer = &ScreenShareServer::OnEncoderNewOutput;
    if (OH_VideoEncoder_RegisterCallback(enc, cb, reinterpret_cast<void*>(static_cast<uintptr_t>(gen))) != AV_ERR_OK) {
        ReleaseHardwareLocked();
        CloseAllClientsLocked();
        std::lock_guard<std::mutex> nlk(st.netMu);
        st.state = "error";
        st.lastError = "OH_VideoEncoder_RegisterCallback failed";
        return false;
    }

    OH_AVFormat* fmt = OH_AVFormat_Create();
    if (fmt == nullptr) {
        ReleaseHardwareLocked();
        CloseAllClientsLocked();
        std::lock_guard<std::mutex> nlk(st.netMu);
        st.state = "error";
        st.lastError = "OH_AVFormat_Create failed";
        return false;
    }
    OH_AVFormat_SetIntValue(fmt, OH_MD_KEY_WIDTH, w);
    OH_AVFormat_SetIntValue(fmt, OH_MD_KEY_HEIGHT, h);
    OH_AVFormat_SetIntValue(fmt, OH_MD_KEY_PIXEL_FORMAT, AV_PIXEL_FORMAT_SURFACE_FORMAT);
    OH_AVFormat_SetDoubleValue(fmt, OH_MD_KEY_FRAME_RATE, static_cast<double>(targetFps));
    OH_AVFormat_SetLongValue(fmt, OH_MD_KEY_BITRATE, 4500000L);
    OH_AVFormat_SetIntValue(fmt, OH_MD_KEY_I_FRAME_INTERVAL, 1000);
    OH_AVFormat_SetIntValue(fmt, OH_MD_KEY_PROFILE, AVC_PROFILE_BASELINE);
    OH_AVFormat_SetIntValue(fmt, OH_MD_KEY_VIDEO_ENCODE_BITRATE_MODE, BITRATE_MODE_CBR);
    OH_AVErrCode cfgRc = OH_VideoEncoder_Configure(enc, fmt);
    OH_AVFormat_Destroy(fmt);
    if (cfgRc != AV_ERR_OK) {
        ReleaseHardwareLocked();
        CloseAllClientsLocked();
        std::lock_guard<std::mutex> nlk(st.netMu);
        st.state = "error";
        st.lastError = "OH_VideoEncoder_Configure failed (" + std::to_string(cfgRc) + ")";
        return false;
    }

    OHNativeWindow* win = nullptr;
    if (OH_VideoEncoder_GetSurface(enc, &win) != AV_ERR_OK || win == nullptr) {
        ReleaseHardwareLocked();
        CloseAllClientsLocked();
        std::lock_guard<std::mutex> nlk(st.netMu);
        st.state = "error";
        st.lastError = "OH_VideoEncoder_GetSurface failed";
        return false;
    }
    st.encWindow = win;

    if (OH_VideoEncoder_Prepare(enc) != AV_ERR_OK || OH_VideoEncoder_Start(enc) != AV_ERR_OK) {
        ReleaseHardwareLocked();
        CloseAllClientsLocked();
        std::lock_guard<std::mutex> nlk(st.netMu);
        st.state = "error";
        st.lastError = "OH_VideoEncoder_Prepare/Start failed";
        return false;
    }

    OH_AVScreenCapture* cap = OH_AVScreenCapture_Create();
    if (cap == nullptr) {
        ReleaseHardwareLocked();
        CloseAllClientsLocked();
        std::lock_guard<std::mutex> nlk(st.netMu);
        st.state = "error";
        st.lastError = "OH_AVScreenCapture_Create failed";
        return false;
    }
    st.capture = cap;

    OH_AVScreenCapture_SetStateCallback(cap, &OnCaptureStateBridge, reinterpret_cast<void*>(static_cast<uintptr_t>(gen)));
    OH_AVScreenCapture_SetErrorCallback(cap, &OnCaptureErrorBridge, reinterpret_cast<void*>(static_cast<uintptr_t>(gen)));
    OH_AVScreenCapture_SetDataCallback(cap, &OnCaptureDataBridge, reinterpret_cast<void*>(static_cast<uintptr_t>(gen)));

    OH_AVScreenCaptureConfig capCfg{};
    capCfg.captureMode = OH_CAPTURE_HOME_SCREEN;
    capCfg.dataType = OH_ORIGINAL_STREAM;
    capCfg.audioInfo.innerCapInfo.audioSampleRate = 48000;
    capCfg.audioInfo.innerCapInfo.audioChannels = 2;
    capCfg.audioInfo.innerCapInfo.audioSource = OH_ALL_PLAYBACK;
    capCfg.videoInfo.videoCapInfo.videoFrameWidth = w;
    capCfg.videoInfo.videoCapInfo.videoFrameHeight = h;
    capCfg.videoInfo.videoCapInfo.videoSource = OH_VIDEO_SOURCE_SURFACE_RGBA;

    if (OH_AVScreenCapture_Init(cap, capCfg) != AV_SCREEN_CAPTURE_ERR_OK) {
        // Fallback to video-only capture if inner playback audio isn't permitted on this device.
        capCfg.audioInfo.innerCapInfo.audioSampleRate = 0;
        capCfg.audioInfo.innerCapInfo.audioChannels = 0;
        capCfg.audioInfo.innerCapInfo.audioSource = OH_SOURCE_INVALID;
        if (OH_AVScreenCapture_Init(cap, capCfg) != AV_SCREEN_CAPTURE_ERR_OK) {
            ReleaseHardwareLocked();
            CloseAllClientsLocked();
            std::lock_guard<std::mutex> nlk(st.netMu);
            st.state = "error";
            st.lastError = "OH_AVScreenCapture_Init failed";
            return false;
        }
    }
    (void)OH_AVScreenCapture_SetCanvasRotation(cap, true);

    using FnCreateStrategy = OH_AVScreenCapture_CaptureStrategy* (*)();
    using FnReleaseStrategy = OH_AVSCREEN_CAPTURE_ErrCode (*)(OH_AVScreenCapture_CaptureStrategy*);
    using FnSetStrategy = OH_AVSCREEN_CAPTURE_ErrCode (*)(OH_AVScreenCapture*, OH_AVScreenCapture_CaptureStrategy*);
    using FnStrategyBool = OH_AVSCREEN_CAPTURE_ErrCode (*)(OH_AVScreenCapture_CaptureStrategy*, bool);
    using FnStrategyInt = OH_AVSCREEN_CAPTURE_ErrCode (*)(OH_AVScreenCapture_CaptureStrategy*, int32_t);
    auto fnCreate = reinterpret_cast<FnCreateStrategy>(dlsym(RTLD_DEFAULT, "OH_AVScreenCapture_CreateCaptureStrategy"));
    auto fnRelease = reinterpret_cast<FnReleaseStrategy>(dlsym(RTLD_DEFAULT, "OH_AVScreenCapture_ReleaseCaptureStrategy"));
    auto fnSet = reinterpret_cast<FnSetStrategy>(dlsym(RTLD_DEFAULT, "OH_AVScreenCapture_SetCaptureStrategy"));
    auto fnKeepCall = reinterpret_cast<FnStrategyBool>(dlsym(RTLD_DEFAULT, "OH_AVScreenCapture_StrategyForKeepCaptureDuringCall"));
    auto fnFollowRot = reinterpret_cast<FnStrategyBool>(dlsym(RTLD_DEFAULT, "OH_AVScreenCapture_StrategyForCanvasFollowRotation"));
    auto fnPrivacyMode = reinterpret_cast<FnStrategyInt>(dlsym(RTLD_DEFAULT, "OH_AVScreenCapture_StrategyForPrivacyMaskMode"));
    if (fnCreate && fnRelease && fnSet) {
        if (OH_AVScreenCapture_CaptureStrategy* strat = fnCreate()) {
            if (fnKeepCall) (void)fnKeepCall(strat, true);
            if (fnFollowRot) (void)fnFollowRot(strat, true);
            if (fnPrivacyMode) (void)fnPrivacyMode(strat, 1);
            (void)fnSet(cap, strat);
            (void)fnRelease(strat);
        }
    }

    st.inPrivateScene.store(false);
    st.keyFrameRequested.store(false);
    st.running.store(true);
    OH_AVSCREEN_CAPTURE_ErrCode startRc = OH_AVScreenCapture_StartScreenCaptureWithSurface(cap, win);
    if (startRc != AV_SCREEN_CAPTURE_ERR_OK) {
        st.running.store(false);
        ReleaseHardwareLocked();
        CloseAllClientsLocked();
        std::lock_guard<std::mutex> nlk(st.netMu);
        st.state = "error";
        st.lastError = "StartScreenCaptureWithSurface failed (" + std::to_string(startRc) + ")";
        return false;
    }

    st.senderThread = std::thread([this, gen]() { SenderLoop(gen); });
    st.acceptThread = std::thread([this, gen]() { AcceptLoop(gen); });
    return true;
}

void ScreenShareServer::ReleaseHardwareLocked() {
    ShareImpl& st = S();
    if (st.capture != nullptr) {
        OH_AVScreenCapture_StopScreenCapture(st.capture);
        OH_AVScreenCapture_Release(st.capture);
        st.capture = nullptr;
    }
    if (st.encoder != nullptr) {
        OH_VideoEncoder_Stop(st.encoder);
        OH_VideoEncoder_Destroy(st.encoder);
        st.encoder = nullptr;
    }
    if (st.encWindow != nullptr) {
        OH_NativeWindow_DestroyNativeWindow(st.encWindow);
        st.encWindow = nullptr;
    }
    if (st.listenFd >= 0) {
        ::close(st.listenFd);
        st.listenFd = -1;
    }
    if (st.usbListenFd >= 0) {
        ::close(st.usbListenFd);
        st.usbListenFd = -1;
    }
}

void ScreenShareServer::CloseAllClientsLocked() {
    ShareImpl& st = S();
    st.hasClients.store(false);
    {
        std::lock_guard<std::mutex> nlk(st.netMu);
        for (const ClientConn& c : st.clients) {
            if (c.fd >= 0) {
                ::close(c.fd);
            }
        }
        st.clients.clear();
        st.spsPps.clear();
    }
    {
        std::lock_guard<std::mutex> slk(st.sendMu);
        st.sendQueue.clear();
        st.sendQueueBytes = 0;
    }
}

bool ScreenShareServer::Resize(int32_t width, int32_t height) {
    ShareImpl& st = S();
    int32_t w = std::max(128, std::min(2560, width)) & ~1;
    int32_t h = std::max(128, std::min(2560, height)) & ~1;
    {
        std::lock_guard<std::mutex> lk(st.apiMu);
        if (!st.running.load() || st.capture == nullptr) return false;
        if (OH_AVScreenCapture_ResizeCanvas(st.capture, w, h) != AV_SCREEN_CAPTURE_ERR_OK) {
            return false;
        }
        {
            std::lock_guard<std::mutex> nlk(st.netMu);
            st.width = w;
            st.height = h;
        }
    }
    RequestKeyFrame();
    return true;
}

void ScreenShareServer::Stop() {
    ShareImpl& st = S();
    std::thread toJoinAccept;
    std::thread toJoinSender;
    {
        std::lock_guard<std::mutex> lk(st.apiMu);
        st.generation.fetch_add(1);
        st.running.store(false);
        st.capturing.store(false);
        st.stopRequested.store(true);
        st.hasClients.store(false);
        if (st.listenFd >= 0) {
            ::shutdown(st.listenFd, SHUT_RDWR);
        }
        if (st.usbListenFd >= 0) {
            ::shutdown(st.usbListenFd, SHUT_RDWR);
        }
        if (st.acceptThread.joinable()) {
            toJoinAccept = std::move(st.acceptThread);
        }
        if (st.senderThread.joinable()) {
            toJoinSender = std::move(st.senderThread);
        }
    }
    st.sendCv.notify_all();
    if (toJoinAccept.joinable() && toJoinAccept.get_id() != std::this_thread::get_id()) {
        toJoinAccept.join();
    }
    if (toJoinSender.joinable() && toJoinSender.get_id() != std::this_thread::get_id()) {
        toJoinSender.join();
    }
    std::lock_guard<std::mutex> lk(st.apiMu);
    ReleaseHardwareLocked();
    CloseAllClientsLocked();
    std::lock_guard<std::mutex> nlk(st.netMu);
    if (st.state == "starting" || st.state == "streaming" || st.state == "private") {
        st.state = "stopped";
    }
}

std::string ScreenShareServer::GetStatusJson() {
    ShareImpl& st = S();
    std::lock_guard<std::mutex> nlk(st.netMu);
    std::ostringstream oss;
    oss << "{\"running\":" << (st.running.load() ? "true" : "false")
        << ",\"capturing\":" << (st.capturing.load() ? "true" : "false")
        << ",\"state\":\"" << JsonEscape(st.state) << "\""
        << ",\"port\":" << st.port
        << ",\"width\":" << st.width
        << ",\"height\":" << st.height
        << ",\"fps\":" << st.fps
        << ",\"clients\":" << st.clients.size()
        << ",\"frames\":" << st.frameCount.load()
        << ",\"bytesSent\":" << st.bytesSent.load()
        << ",\"pin\":\"" << JsonEscape(st.pin) << "\""
        << ",\"lastError\":\"" << JsonEscape(st.lastError) << "\"}";
    return oss.str();
}

ScreenShareServer& GetGlobalScreenShare() {
    static ScreenShareServer inst;
    return inst;
}

} // namespace remotedeck
