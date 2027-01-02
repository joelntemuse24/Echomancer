package xyz.echomancer.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import androidx.browser.customtabs.CustomTabsIntent;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class ReaderActivity extends Activity {
    private static final String INCOMING_READ = "incomingRead";
    private static final ExecutorService CONNECTION = Executors.newSingleThreadExecutor();
    private ReaderApi api;
    private final Runnable update = this::updateControls;
    private TextView status;
    private Button connection;
    private Button play;
    private Button stop;
    private Button speed;
    private Button paste;
    private EditText input;
    private boolean connecting;
    private String message;
    private boolean incomingRead;
    private AlertDialog confirmation;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        api = ReaderApi.get(this);
        Intent intent = getIntent();
        forgetIntent();
        if (saved != null && saved.getBoolean(INCOMING_READ)) {
            finish();
            return;
        }
        if (saved == null && confirmIncoming(intent)) return;
        showControls();
        if (saved == null && Intent.ACTION_VIEW.equals(intent.getAction())) complete(intent.getData());
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        forgetIntent();
        confirmIncoming(intent);
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putBoolean(INCOMING_READ, incomingRead);
    }

    private void forgetIntent() {
        // The payload lives only in the current confirmation, never in saved state.
        setIntent(new Intent(this, ReaderActivity.class));
    }

    private boolean confirmIncoming(Intent intent) {
        boolean selection = Intent.ACTION_PROCESS_TEXT.equals(intent.getAction());
        if (!selection && !Intent.ACTION_SEND.equals(intent.getAction())) return false;
        incomingRead = true;
        dismissConfirmation();
        setResult(RESULT_CANCELED); // Read aloud, never replace the source app's selection.
        try {
            if ("text/plain".equals(intent.getType()) && (selection || !intent.hasExtra(Intent.EXTRA_STREAM))) {
                CharSequence payload = intent.getCharSequenceExtra(selection ? Intent.EXTRA_PROCESS_TEXT : Intent.EXTRA_TEXT);
                if (payload != null) {
                    String text = payload.toString();
                    boolean link = !selection && isSharedLink(text);
                    confirmRead(text, link, () -> read(text, link));
                    return true;
                }
            }
        } catch (RuntimeException invalid) {
            // Malformed external extras are rejected without logging their contents.
        }
        notice(selection ? "Select some text to read." : "Share text or a public link to listen. Use Upload for documents.");
        finish();
        return true;
    }

    private static boolean isSharedLink(String text) {
        String trimmed = text.trim();
        Uri uri = Uri.parse(trimmed);
        return !trimmed.chars().anyMatch(c -> ReaderPieces.space((char) c))
            && ("https".equalsIgnoreCase(uri.getScheme()) || "http".equalsIgnoreCase(uri.getScheme()));
    }

    private void confirmRead(String text, boolean link, Runnable start) {
        if (blank(text)) {
            notice("Select some text to read.");
            finish();
            return;
        }
        String disclosure = link
            ? "Sonalit will fetch this public link and read it aloud. Listening uses your reader allowance."
            : "Sonalit will send this text to read it aloud. Listening uses your reader allowance.";
        confirmation = new AlertDialog.Builder(this)
            .setTitle(link ? "Read this link?" : "Read this text?")
            .setMessage(disclosure + "\n\n" + preview(text, link))
            .setNegativeButton("Cancel", (dialog, which) -> {
                if (confirmation == dialog) finish();
            })
            .setPositiveButton("Read aloud", (dialog, which) -> {
                if (!isFinishing() && confirmation == dialog) {
                    try { start.run(); } finally { finish(); }
                }
            })
            .setOnCancelListener(dialog -> {
                if (confirmation == dialog) finish();
            })
            .show();
    }

    static String preview(String text, boolean link) {
        int limit = 500;
        StringBuilder preview = new StringBuilder();
        int end = Math.min(limit, text.length());
        if (end < text.length() && Character.isHighSurrogate(text.charAt(end - 1))) end--;
        for (int i = 0; i < end; ) {
            int c = text.codePointAt(i);
            i += Character.charCount(c);
            if (link && (Character.isISOControl(c) || Character.getType(c) == Character.FORMAT)) {
                preview.append("\\u{").append(Integer.toHexString(c)).append('}');
            } else {
                preview.appendCodePoint(c);
            }
        }
        if (end < text.length()) preview.append('…');
        // Isolate URL direction from the rest of the dialog; the displayed copy is never submitted.
        return link ? "\u2066" + preview + "\u2069" : preview.toString();
    }

    private void dismissConfirmation() {
        if (confirmation == null) return;
        confirmation.dismiss();
        confirmation = null;
    }

    @Override protected void onDestroy() {
        dismissConfirmation();
        super.onDestroy();
    }

    private static boolean blank(String text) {
        return text.chars().allMatch(c -> ReaderPieces.space((char) c));
    }

    private void notice(String text) { Toast.makeText(this, text, Toast.LENGTH_LONG).show(); }

    private void read(String text, boolean link) {
        if (blank(text)) {
            notice("Select some text to read.");
        } else if (!api.connected()) {
            notice("Open Sonalit Anywhere in the app and connect your account, then try again.");
        } else {
            ReaderPlayback.start(this, text, link, SystemClock.elapsedRealtime());
        }
    }

    private void complete(Uri callback) {
        connecting = true;
        CONNECTION.execute(() -> {
            boolean connected = false;
            String result;
            try {
                connected = api.complete(callback);
                result = connected ? "Connected. Select text in another app or paste text here." : "Connection cancelled.";
            } catch (Exception error) {
                result = "Could not connect. Start again from Sonalit Anywhere.";
            }
            final String label = result;
            runOnUiThread(() -> { connecting = false; message = label; updateControls(); });
        });
    }

    private Button button(LinearLayout layout, String label, Runnable onClick) {
        Button view = new Button(this);
        view.setText(label);
        view.setOnClickListener(v -> onClick.run());
        layout.addView(view);
        return view;
    }

    private void showControls() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        int padding = (int) (24 * getResources().getDisplayMetrics().density);
        layout.setPadding(padding, padding, padding, padding);
        status = new TextView(this);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        layout.addView(status);
        connection = button(layout, "Connect", () -> {
            if (api.connected()) {
                message = null;
                ReaderPlayback.disconnect(this);
            } else {
                try {
                    new CustomTabsIntent.Builder().build().launchUrl(this, api.consent());
                } catch (Exception error) { notice("Could not open Sonalit sign-in."); }
            }
            updateControls();
        });
        play = button(layout, "Play", ReaderPlayback::toggle);
        stop = button(layout, "Stop", ReaderPlayback::stopReader);
        speed = button(layout, "Speed: 1x", ReaderPlayback::toggleSpeed);
        input = new EditText(this);
        input.setHint("Paste text to read");
        input.setMinLines(2);
        input.setSaveEnabled(false);
        input.setImeOptions(android.view.inputmethod.EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        layout.addView(input);
        paste = button(layout, "Read pasted text", () -> {
            read(input.getText().toString(), false);
            input.getText().clear();
        });
        button(layout, "Close", this::finish);
        android.widget.ScrollView scroll = new android.widget.ScrollView(this);
        scroll.addView(layout);
        setContentView(scroll);
        layout.setFocusableInTouchMode(true);
        layout.requestFocus();
        updateControls();
    }

    private void updateControls() {
        if (status == null || isFinishing()) return;
        String text = ReaderPlayback.status();
        status.setText(text != null ? text : connecting ? "Connecting…" : message != null ? message
            : api.connected() ? "Select text in another app and choose Read with Sonalit." : "Connect your Sonalit account to read aloud.");
        connection.setText(api.connected() ? "Disconnect reader" : "Connect reader");
        connection.setEnabled(!connecting && !api.disconnecting());
        play.setText(ReaderPlayback.active() ? "Pause" : "Play / retry");
        play.setEnabled(text != null);
        stop.setEnabled(text != null);
        speed.setEnabled(text != null);
        speed.setText("Speed: " + ReaderPlayback.speed() + "x");
        paste.setEnabled(api.connected());
    }

    @Override protected void onResume() { super.onResume(); updateControls(); ReaderPlayback.listen(update); }
    @Override protected void onPause() { ReaderPlayback.unlisten(update); if (input != null) input.getText().clear(); super.onPause(); }
}
