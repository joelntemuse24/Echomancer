# Sonalit Anywhere — Android release checks

## Platform decisions (reviewed 1 January 2027)

- [Google Select to Speak](https://support.google.com/accessibility/android/answer/7349565)
  offers a standard selection action without AccessibilityService. Its separate
  on-screen shortcut and background player are the closest comparables. Sonalit
  uses the same explicit selection/accessibility distinction, cloud speech only,
  no OCR, and the existing plan allowance. Queue refill follows observed speech
  delivery time and buffered playback time at the current rate.
- [Android selection intent](https://developer.android.com/reference/android/content/Intent#ACTION_PROCESS_TEXT)
  can return replacement text. Our activity cancels the result and never edits
  the source. Neither `EXTRA_PROCESS_TEXT_READONLY` nor the selection payload
  identifies a password field; the source app must suppress the standard action.
- [Android sharing](https://developer.android.com/training/sharing/receive):
  separate plain-text share receiver; no arbitrary file or URI access. Existing
  upload receiver still handles PDF and EPUB. Test target labels on actual
  Android share sheets; OEMs can render a different label layout.
- [Android App Link verification](https://developer.android.com/training/app-links/verify-applinks):
  use the dedicated HTTPS callback and verify the signed package on a device.
  Existing Digital Asset Links names `xyz.echomancer.app`, but this alone doesn't
  verify an APK, particularly a debug APK or a Play App Signing build with a
  different certificate. Do not add a debug signing fingerprint to production.
- [Media3 playback](https://developer.android.com/media/media3/session/background-playback):
  ExoPlayer plays in-memory clips. Use the existing MediaSessionCompat pattern
  so a playback foreground service can start during the user-initiated activity
  before cloud audio exists, with Stop available during a cold request. No boot
  restart, wake for permission prompts, or persistent overlay service.
- [Play target SDK](https://developer.android.com/google/play/requirements/target-sdk)
  requires API 36 for current app updates; this app already targets 36.
  Declare [`mediaPlayback`](https://support.google.com/googleplay/android-developer/answer/13392821)
  in App Content and provide a video of the user starting playback, switching apps
  or locking the screen, and stopping. Explain what interruption does to playback.
- [Play AccessibilityService](https://support.google.com/googleplay/android-developer/answer/10964491):
  do not claim `isAccessibilityTool`. Submit the Accessibility declaration and a
  video showing the prominent disclosure, approval, denial and use. Review Data
  Safety for user-selected content and link transfer. Do not submit until authorized.

## Status and device matrix

- **Implemented in review branches:** scoped connection, selection, text/link
  sharing, native player, optional overlay and accessibility. Not a store release.
- **Merged/deployed:** record after reviewed green squash merges, web deploy,
  signed APK install and explicit server enablement. Do not enable
  `COMPANION_ANDROID_ENABLED=1` on production just for an unsigned build.
- **Automated:** `android-apk.yml` builds and runs Android unit tests. Web tests
  cover voice availability, one-time usage, partial replay, cancellation,
  revocation and quota; these are not customer device or latency evidence.
- **Physical device:** record model, OS, app build, environment and date. Test
  browser and notes selection (one word, long passage, original selection
  unchanged/return to source), password field (no read), plain text/public link
  sharing, rejected private URL, and legacy upload targets (including PDF).
  Dismiss the Sonalit confirmation for each external input and verify that it
  starts neither article fetch nor synthesis.
  Verify Google/email WebView sign-in, audiobook play/pause and lock screen; then
  switch both directions between reader and audiobook. Test reader lock screen,
  headset, pause/resume, Stop during synthesis, retry without extra usage, rate
  change at 1×/2×, account disconnect, WebView sign-out, unavailable voice, quota
  exhaustion, denied overlay, denied/revoked accessibility, and per-app hide.
  Exercise API 24–25 and API 26+, including notification denial on API 33+.
  Device coverage is pending until an authorized physical device is attached.
- **Store:** no submissions or approvals recorded. Keep desktop gated on passing
  the Android release checks. No iOS in this assignment.

## Real-speech timing

Use an authorized account and an approved backend/voice. Do not call a production
Modal/GPU endpoint without explicit owner approval for those calls. Do not warm
or restart Contabo to manufacture a cold start. Use the same benign test inputs
across device runs; never capture user text or URLs in logs or traces.

On a debug build, `adb logcat -s SonalitReaderTiming:I` reports stage durations
only. For selection/sharing the action timestamp starts at **Read aloud** in
Sonalit; report chooser/dispatch and manual confirmation time separately if
measuring end-to-end from the other app.
The Media3 audio-position callback estimates output time; cross-check audible
start and continuity with an external audio recording on the device.

Record per sample: explicit action; selection/extraction complete; first HTTP
MP3 part fully received; first audible output (use an external recording or the
platform audio timestamp, not merely `play()` or `STATE_READY`); and any audible
gap. Include the stage deltas, total action-to-audible latency and continuity at
1× and 2×. Record voice/backend, input size, device/network class, cold/warm
criteria, n, median and p95 separately. For a cancelled or silent render compare
existing usage counters before and after; for interruption verify only audible
validated and committed source ranges are counted, and replay never counts twice.
No live samples have been collected; fixtures and APK success are not timing data.

For older WebViews without `WEB_MESSAGE_LISTENER`, verify that both audiobook
Account and menu sign-out disconnect the reader. Reopen Sonalit after killing
it during a blocked revocation request; it must not restore the reader login.
Resume the same paused audiobook without seeking and check its media position.
