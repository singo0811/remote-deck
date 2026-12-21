//! Zero-dependency RFC 5389 STUN Binding racer (PiuLink-inspired multi-STUN
//! concurrent UDP hole-punching endpoint discovery & NAT probe).

use serde::Serialize;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const STUN_BINDING_REQUEST: u16 = 0x0001;
const STUN_BINDING_SUCCESS: u16 = 0x0101;
const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;
const ATTR_MAPPED_ADDRESS: u16 = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;

/// Default domestic-friendly + global fallback STUN servers for concurrent racing.
pub const DEFAULT_STUN_SERVERS: &[&str] = &[
    "stun.miwifi.com:3478",
    "stun.chat.bilibili.com:3478",
    "stun.qq.com:3478",
    "stun.cloudflare.com:3478",
    "stun.l.google.com:19302",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StunResult {
    pub server: String,
    pub mapped_addr: String,
    pub rtt_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NatProbeReport {
    pub local_addr: String,
    pub results: Vec<StunResult>,
    pub fastest: Option<StunResult>,
    pub symmetric_suspected: bool,
}

pub fn build_binding_request(tx_id: [u8; 12]) -> [u8; 20] {
    let mut pkt = [0u8; 20];
    pkt[0..2].copy_from_slice(&STUN_BINDING_REQUEST.to_be_bytes());
    pkt[2..4].copy_from_slice(&0u16.to_be_bytes());
    pkt[4..8].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    pkt[8..20].copy_from_slice(&tx_id);
    pkt
}

pub fn parse_binding_response(buf: &[u8], expected_tx: &[u8; 12]) -> Option<SocketAddr> {
    if buf.len() < 20 {
        return None;
    }
    let msg_type = u16::from_be_bytes([buf[0], buf[1]]);
    let msg_len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    let cookie = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
    if msg_type != STUN_BINDING_SUCCESS || cookie != STUN_MAGIC_COOKIE {
        return None;
    }
    if &buf[8..20] != expected_tx {
        return None;
    }
    let end = (20 + msg_len).min(buf.len());
    let mut pos = 20;
    let mut fallback_mapped = None;

    while pos + 4 <= end {
        let attr_type = u16::from_be_bytes([buf[pos], buf[pos + 1]]);
        let attr_len = u16::from_be_bytes([buf[pos + 2], buf[pos + 3]]) as usize;
        pos += 4;
        if pos + attr_len > end {
            break;
        }
        let val = &buf[pos..pos + attr_len];
        if attr_type == ATTR_XOR_MAPPED_ADDRESS {
            if let Some(addr) = parse_addr_attr(val, true, expected_tx) {
                return Some(addr);
            }
        } else if attr_type == ATTR_MAPPED_ADDRESS && fallback_mapped.is_none() {
            fallback_mapped = parse_addr_attr(val, false, expected_tx);
        }
        let padded = (attr_len + 3) & !3;
        pos += padded;
    }
    fallback_mapped
}

fn parse_addr_attr(val: &[u8], xored: bool, tx_id: &[u8; 12]) -> Option<SocketAddr> {
    if val.len() < 8 {
        return None;
    }
    let family = val[1];
    let raw_port = u16::from_be_bytes([val[2], val[3]]);
    let port = if xored {
        raw_port ^ (STUN_MAGIC_COOKIE >> 16) as u16
    } else {
        raw_port
    };
    let cookie_bytes = STUN_MAGIC_COOKIE.to_be_bytes();
    match family {
        0x01 if val.len() >= 8 => {
            let mut ip = [val[4], val[5], val[6], val[7]];
            if xored {
                for i in 0..4 {
                    ip[i] ^= cookie_bytes[i];
                }
            }
            Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::from(ip)), port))
        }
        0x02 if val.len() >= 20 => {
            let mut ip = [0u8; 16];
            ip.copy_from_slice(&val[4..20]);
            if xored {
                for i in 0..4 {
                    ip[i] ^= cookie_bytes[i];
                }
                for i in 0..12 {
                    ip[4 + i] ^= tx_id[i];
                }
            }
            Some(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(ip)), port))
        }
        _ => None,
    }
}

fn make_tx_id(seed: u64) -> [u8; 12] {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as u64;
    let a = nanos ^ seed.wrapping_mul(0x9e37_79b9_7f4a_7c15);
    let b = nanos.rotate_left(17) ^ seed.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    let mut tx = [0u8; 12];
    tx[0..8].copy_from_slice(&a.to_be_bytes());
    tx[8..12].copy_from_slice(&(b as u32).to_be_bytes());
    tx
}

/// Race multiple STUN servers concurrently from a single local UDP socket,
/// demultiplexing responses by 12-byte RFC 5389 transaction ID so concurrent
/// readers never steal each other's packets and symmetric NAT detection stays accurate.
pub fn race_stun_servers(servers: &[String], timeout: Duration) -> NatProbeReport {
    let socket = match UdpSocket::bind("0.0.0.0:0") {
        Ok(s) => s,
        Err(_) => {
            return NatProbeReport {
                local_addr: String::new(),
                results: Vec::new(),
                fastest: None,
                symmetric_suspected: false,
            }
        }
    };
    let local_addr = socket.local_addr().map(|a| a.to_string()).unwrap_or_default();
    type PendingProbes = HashMap<[u8; 12], (String, Instant)>;
    let pending: Arc<Mutex<PendingProbes>> = Arc::new(Mutex::new(HashMap::new()));
    let expected = servers.len();

    for (idx, srv) in servers.iter().enumerate() {
        let Ok(send_sock) = socket.try_clone() else {
            continue;
        };
        let srv_owned = srv.clone();
        let pending_clone = pending.clone();
        thread::spawn(move || {
            let Ok(mut addrs) = srv_owned.to_socket_addrs() else {
                return;
            };
            let Some(target) = addrs.find(|a| a.is_ipv4()) else {
                return;
            };
            let tx_id = make_tx_id(idx as u64 + 1);
            let req = build_binding_request(tx_id);
            let started = Instant::now();
            if let Ok(mut map) = pending_clone.lock() {
                map.insert(tx_id, (srv_owned, started));
            }
            if send_sock.send_to(&req, target).is_err() {
                if let Ok(mut map) = pending_clone.lock() {
                    map.remove(&tx_id);
                }
            }
        });
    }

    let deadline = Instant::now() + timeout;
    let mut results = Vec::new();
    let mut buf = [0u8; 1500];
    while results.len() < expected {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = (deadline - now).min(Duration::from_millis(80));
        let _ = socket.set_read_timeout(Some(remaining));
        match socket.recv_from(&mut buf) {
            Ok((n, _)) if n >= 20 => {
                let mut rx_tx = [0u8; 12];
                rx_tx.copy_from_slice(&buf[8..20]);
                let entry = pending.lock().ok().and_then(|mut m| m.remove(&rx_tx));
                if let Some((server, started)) = entry {
                    if let Some(mapped) = parse_binding_response(&buf[..n], &rx_tx) {
                        results.push(StunResult {
                            server,
                            mapped_addr: mapped.to_string(),
                            rtt_ms: started.elapsed().as_millis() as u64,
                        });
                    }
                }
            }
            Ok(_) => {}
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) => {}
            Err(_) => break,
        }
    }
    results.sort_by_key(|r| r.rtt_ms);

    let symmetric_suspected = if results.len() >= 2 {
        let first = &results[0].mapped_addr;
        results.iter().any(|r| &r.mapped_addr != first)
    } else {
        false
    };

    NatProbeReport {
        local_addr,
        fastest: results.first().cloned(),
        results,
        symmetric_suspected,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_xor_mapped_ipv4_response() {
        let tx = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        let mut resp = vec![0u8; 32];
        resp[0..2].copy_from_slice(&STUN_BINDING_SUCCESS.to_be_bytes());
        resp[2..4].copy_from_slice(&12u16.to_be_bytes());
        resp[4..8].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        resp[8..20].copy_from_slice(&tx);
        // XOR-MAPPED-ADDRESS attr header
        resp[20..22].copy_from_slice(&ATTR_XOR_MAPPED_ADDRESS.to_be_bytes());
        resp[22..24].copy_from_slice(&8u16.to_be_bytes());
        resp[25] = 0x01; // IPv4
        let port: u16 = 54321;
        resp[26..28].copy_from_slice(&(port ^ (STUN_MAGIC_COOKIE >> 16) as u16).to_be_bytes());
        let ip = [203u8, 0, 113, 42];
        let cookie = STUN_MAGIC_COOKIE.to_be_bytes();
        for i in 0..4 {
            resp[28 + i] = ip[i] ^ cookie[i];
        }
        let parsed = parse_binding_response(&resp, &tx).unwrap();
        assert_eq!(parsed, SocketAddr::new(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 42)), 54321));
    }

    #[test]
    fn rejects_mismatched_transaction_id() {
        let tx1 = [1u8; 12];
        let tx2 = [2u8; 12];
        let mut resp = vec![0u8; 20];
        resp[0..2].copy_from_slice(&STUN_BINDING_SUCCESS.to_be_bytes());
        resp[4..8].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        resp[8..20].copy_from_slice(&tx1);
        assert!(parse_binding_response(&resp, &tx2).is_none());
    }

    #[test]
    fn race_stun_servers_demuxes_multiple_mock_servers() {
        fn spawn_mock_stun(ip: [u8; 4], port: u16) -> String {
            let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
            let addr = sock.local_addr().unwrap().to_string();
            let _ = sock.set_read_timeout(Some(Duration::from_secs(2)));
            thread::spawn(move || {
                let mut buf = [0u8; 256];
                if let Ok((n, peer)) = sock.recv_from(&mut buf) {
                    if n >= 20 {
                        let mut resp = vec![0u8; 32];
                        resp[0..2].copy_from_slice(&STUN_BINDING_SUCCESS.to_be_bytes());
                        resp[2..4].copy_from_slice(&12u16.to_be_bytes());
                        resp[4..8].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
                        resp[8..20].copy_from_slice(&buf[8..20]);
                        resp[20..22].copy_from_slice(&ATTR_XOR_MAPPED_ADDRESS.to_be_bytes());
                        resp[22..24].copy_from_slice(&8u16.to_be_bytes());
                        resp[25] = 0x01;
                        resp[26..28].copy_from_slice(
                            &(port ^ (STUN_MAGIC_COOKIE >> 16) as u16).to_be_bytes(),
                        );
                        let cookie = STUN_MAGIC_COOKIE.to_be_bytes();
                        for i in 0..4 {
                            resp[28 + i] = ip[i] ^ cookie[i];
                        }
                        let _ = sock.send_to(&resp, peer);
                    }
                }
            });
            addr
        }

        let s1 = spawn_mock_stun([203, 0, 113, 10], 41001);
        let s2 = spawn_mock_stun([203, 0, 113, 10], 41002);
        let report = race_stun_servers(&[s1, s2], Duration::from_secs(2));
        assert_eq!(report.results.len(), 2);
        assert!(report.symmetric_suspected);
        assert!(report.fastest.is_some());
    }
}
