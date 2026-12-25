# Echomancer Capacitor Android app

This folder is the Capacitor Android shell for https://echomancer.xyz (`xyz.echomancer.app`, version 1.0.2).

The older Trusted Web Activity project, `echomancer-twa`, stays separate and is not part of this folder.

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
