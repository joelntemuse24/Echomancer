# Browser reader

From the repository root, run `npm ci --ignore-scripts` and `npm run build:extension`.
Enable developer mode at `chrome://extensions` or `edge://extensions`, choose
Load unpacked and select `extension/dist`. Reload existing web pages. The
install opens the permissions explanation and connection page. Add this
installation's exact extension ID to the server's `COMPANION_EXTENSION_IDS`
before connecting. Store packages have their own IDs. Never ship a development
callback or a token. The default shortcut is Alt+Shift+S; edit under Extensions
→ Keyboard shortcuts. The toolbar can read even when the dock is hidden.
The popup stays open for playback controls. Reopen it to control a read without
restoring the dock or exposing the sentence on a hidden site. Next and media
keys update the requested sentence even while the session is opening.

Run `npx playwright install chromium --no-shell` then
`npm run test:extension` after building. This launches the
unpacked extension in a disposable profile with a loopback API, artificial WAV,
mock bearer and an open test shadow root. No service account or cloud speech.
Run `npm run test:clip-slider -- browser-extraction` separately with installed
Chrome or set `PLAYWRIGHT_CHANNEL=msedge`. For release, test consent, rotation,
revocation, playback after a long pause, media keys and cold/warm continuity
on both browsers with the actual reviewed server. Local mocks are not timing
or metering evidence.

## Store disclosure copy (review before submission)

Website access lets the floating tab appear as you move between sites. Only
when you ask to listen do we read your selection or article and send its text
to Sonalit for speech. No browsing history or page addresses are sent. Reading
uses your account voice and monthly hours. Hide the tab per site or everywhere
and restore it from the toolbar. Restricted browser pages cannot be read.

Declare website content and authentication information for the reading and
account features, encrypted in transit, no advertising, sale or analytics.
Identity opens consent. Storage remembers the connection, hidden hostnames,
dock position and speed. Context menus add the selection action. Offscreen
keeps playback running during navigation. All code ships locally.

## Integration

The toolbar and shortcut can open PDF tabs, including extensionless web URLs.
Web Navigation supplies the active top-frame document ID on an explicit PDF read.
A failed open keeps a digest of the tab ID, document ID and URL in trusted
session state only. Retry requires the same active document and address. The service worker supplies
the active tab URL only to the offscreen document. The local PDF.js worker
reads the first page with text at or after `#page=N`, then advances once
audio starts. The toolbar provides controls on restricted viewer pages.
File access is optional: enable Allow access to file URLs in extension
settings for local PDFs. If the document cannot be opened, the upload link
opens Sonalit; it does not transfer the PDF automatically.

The offscreen document owns playback. During a read it checkpoints the source,
session, position and individual audio clips in extension IndexedDB, encrypted
with a per-read key held only in trusted browser-session memory. The next
control after silent-document eviction reopens the player and reuses the clips.
Stop, replacement and disconnect clear this checkpoint. Browser restart loses
the key; startup also clears orphaned ciphertext. No permanent offline library.
The server must still clean up sessions if DELETE cannot be delivered.

Tabs receive an opaque read ID, not text or a title. A visible source or an
explicitly expanded player requests details; a hidden page clears the display.
Disconnect removes local credentials before any remote call. If revocation
cannot be confirmed, remove the connection from Sonalit Account when online.
The client expects one complete audio payload per sentence.
