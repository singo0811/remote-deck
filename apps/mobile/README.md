# RemoteDeck Mobile (`@remote-deck/mobile`)

Capacitor 7 mobile wrapper around `apps/web/dist` for **Android** and **iOS** (`online.miaosizhineng.remotedeck`, `RemoteDeck远程桌面`).

## Web & Relay Integration

- Native mobile builds automatically target `https://relay.miaosizhineng.online` by default in `apps/web/src/lib/account.js` while still allowing user-configured relay/direct hosts.
- Service Worker registration and loopback host-agent discovery are bypassed inside Capacitor native WebViews.

## Android Release Build (Windows)

```powershell
npm run build:android
```

Or run `node apps/mobile/scripts/build-android.mjs --debug` for an unsigned debug APK, or pass `--mirror` (`REMOTEDECK_GRADLE_MIRROR=1`) to route Maven/Google dependencies through Aliyun mirrors.
Release builds read signing config from `REMOTEDECK_ANDROID_KEYSTORE` / `REMOTEDECK_ANDROID_KEYSTORE_PASSWORD` or `%LOCALAPPDATA%\RemoteDeck\android-release-keys\remotedeck-android-release.jks` + `keystore-password.txt` and output `dist/installers/RemoteDeck-1.2.15-android-release.apk`.

## iOS Build (macOS + Xcode)

```bash
npm run sync:mobile
cd apps/mobile/ios/App
pod install
open App.xcworkspace
```

Select your Apple Development / Distribution team in Xcode (`Signing & Capabilities`) and archive for App Store / TestFlight or local device deployment.
