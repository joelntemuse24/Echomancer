package xyz.echomancer.app;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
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

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        api = ReaderApi.get(this);
        Intent intent = getIntent();
        // Remove delivered data from this Activity immediately; never save it across recreation.
        setIntent(new Intent(this, ReaderActivity.class));
        if (saved == null && Intent.ACTION_PROCESS_TEXT.equals(intent.getAction())) {
            setResult(RESULT_CANCELED);
            if ("text/plain".equals(intent.getType())) {
                CharSequence selected = intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT);
                if (selected != null) read(selected.toString(), false);
            }
            finish();
            return;
        }
        if (saved == null && Intent.ACTION_SEND.equals(intent.getAction())) {
            try {
                CharSequence shared = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
                if (!"text/plain".equals(intent.getType()) || intent.hasExtra(Intent.EXTRA_STREAM) || shared == null) {
                    notice("Share text or a public link to listen. Use Upload for documents.");
                } else {
                    String text = shared.toString();
                    Uri uri = Uri.parse(text.trim());
                    boolean isLink = !text.trim().chars().anyMatch(c -> ReaderPieces.space((char) c))
                        && ("https".equalsIgnoreCase(uri.getScheme()) || "http".equalsIgnoreCase(uri.getScheme()));
                    read(text, isLink);
                }
            } catch (RuntimeException invalid) { notice("Could not read this share."); }
            finish();
            return;
        }
        showControls();
        if (saved == null && Intent.ACTION_VIEW.equals(intent.getAction())) complete(intent.getData());
    }

    private void notice(String text) { Toast.makeText(this, text, Toast.LENGTH_LONG).show(); }

    private void read(String text, boolean link) {
        if (text.isEmpty() || text.chars().allMatch(c -> ReaderPieces.space((char) c))) {
            notice("Select some text to read.");
        } else if (!api.connected()) {
            notice("Open Sonalit Anywhere in the app and connect your account, then try again.");
        } else {
            ReaderPlayback.start(this, text, link);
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
