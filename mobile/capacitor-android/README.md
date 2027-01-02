# Sonalit Capacitor Android app

This folder is the Capacitor Android shell for https://sonalit.io (`xyz.echomancer.app`, version 1.0.5).

The older Trusted Web Activity project, `echomancer-twa`, stays separate and is not part of this folder.

## Sonalit Anywhere on Android

Open **Sonalit Anywhere settings** in Account in the Android app. Connect in a
system Custom Tab, confirm the reading voice, and tap **Return to the Sonalit
Android app**. This connection only reads aloud; the WebView login, library,
and audiobook player stay separate. Signing out in the app disconnects the
reader. If offline revocation cannot be confirmed, remove this device in
Sonalit Account when back online.

- Select text in another app and tap **Read with Sonalit**. Confirm **Read aloud** in
  Sonalit before it sends the text. The action returns to the source without
  editing it. Apps decide whether to offer Android's
  selection actions. Sonalit cannot inspect the sender's field from a
  `PROCESS_TEXT` intent; verify browsers and notes suppress the action on
  password inputs. The accessibility path checks password nodes independently.
- **Listen with Sonalit** from Share opens a local confirmation. After **Read
  aloud**, Sonalit reads the shared text or fetches a public link (no sender
  cookies). Cancelling either prompt sends nothing. Keep using the original
  Sonalit upload target for files and to prefill an audiobook. The listen
  target doesn't accept PDFs or other files.
- The floating tab is off by default. Enable it from settings, then grant the
  separate display-over-other-apps permission. Tab display alone cannot read
  anything. Optional screen reading has a separate disclosure and Android
  settings step. Tap to read; hold to hide in the current app when screen
  reading is enabled. Hidden app IDs are local only. Without screen reading,
  use selection, sharing, or paste into the focused reader input and tap
  **Paste and read**. This does not poll or request clipboard access.
- Stop ends the session and releases reader text and audio. While reading, audio
  buffered for replay is encrypted in the app's private cache with a key held
  only in memory. It never goes into the download library. If Android kills the app process, the tab
  returns only when the app (or enabled accessibility service) starts again.

See [Android release checks](release-checklist.md) for device coverage,
measurement, and Play requirements.

## Local build

Requirements: Node 20+, JDK 17, and an Android SDK with platform 36.

```bash
cd mobile/capacitor-android
npm ci
npx cap sync android
cd android
./gradlew assembleDebug
```

`npx cap sync android` regenerates `android/capacitor-cordova-android-plugins/` and the copied web assets under `android/app/src/main/assets/`. Those generated files are ignored by `android/.gitignore`.

Debug output: `android/app/build/outputs/apk/debug/`.

### Signed release

Release signing is read only from the environment. If `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, or `ANDROID_KEY_PASSWORD` is unset, `assembleRelease` produces an unsigned APK.

```bash
export ANDROID_KEYSTORE_PATH=/absolute/path/to/release.jks
export ANDROID_KEYSTORE_PASSWORD=...
export ANDROID_KEY_ALIAS=...
export ANDROID_KEY_PASSWORD=...
cd android
./gradlew assembleRelease
```

Do not commit a keystore, `keystore.env`, `local.properties`, or an APK.

## GitHub Actions

`.github/workflows/android-apk.yml` builds this app on `workflow_dispatch` and when files under `mobile/capacitor-android/` or the workflow itself change.

Repository secrets for a signed release:

| Secret | Purpose |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | Base64 of the release keystore (`base64 -w0 release.jks`) |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password |
| `ANDROID_KEY_ALIAS` | Key alias |
| `ANDROID_KEY_PASSWORD` | Key password |

If `ANDROID_KEYSTORE_BASE64` is empty (including pull requests from forks), the workflow builds a debug APK instead and uploads it as an artifact. The decoded keystore is written to `$RUNNER_TEMP/release.jks` and deleted afterwards.
