package xyz.echomancer.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.provider.Settings;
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
    private static final String PENDING_OVERLAY_PERMISSION = "pendingOverlayPermission";
    private static final int OVERLAY_PERMISSION_REQUEST = 1;
    private static final ExecutorService CONNECTION = Executors.newSingleThreadExecutor();
    private ReaderApi api;
    private final Runnable update = this::updateControls;
    private TextView status;
    private Button connection;
    private Button play;
    private Button stop;
    private Button speed;
    private Button paste;
    private Button overlay;
    private Button accessibility;
    private Button hidden;
    private boolean requestedOverlay;
    private EditText input;
    private boolean connecting;
    private String message;
    private Intent delivery;
    private long receivedAt;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        requestedOverlay = saved != null && saved.getBoolean(PENDING_OVERLAY_PERMISSION);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        api = ReaderApi.get(this);
        long actionMs = SystemClock.elapsedRealtime();
        Intent intent = getIntent();
        // Remove delivered data from this Activity immediately; never save it across recreation.
        setIntent(new Intent(this, ReaderActivity.class));
        boolean ingress = Intent.ACTION_PROCESS_TEXT.equals(intent.getAction()) || Intent.ACTION_SEND.equals(intent.getAction());
        if (ingress) {
            if (saved != null) { finish(); return; }
            delivery = intent;
            receivedAt = actionMs;
            return;
        }
        showControls();
        if (saved == null && Intent.ACTION_VIEW.equals(intent.getAction())) complete(intent.getData());
    }

    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (!focused || delivery == null) return;
        Intent intent = delivery;
        delivery = null;
        long actionMs = receivedAt;
        if (Intent.ACTION_PROCESS_TEXT.equals(intent.getAction())) {
            setResult(RESULT_CANCELED);
            if ("text/plain".equals(intent.getType())) {
                try {
                    CharSequence selected = intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT);
                    if (selected != null) read(selected.toString(), false, actionMs);
                } catch (RuntimeException invalid) { notice("Could not read this selection."); }
            }
            finish();
            return;
        }
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            try {
                CharSequence shared = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
                if (!"text/plain".equals(intent.getType()) || intent.hasExtra(Intent.EXTRA_STREAM) || shared == null) {
                    notice("Share text or a public link to listen. Use Upload for documents.");
                } else {
                    String text = shared.toString();
                    String trimmed = text.trim();
                    Uri uri = Uri.parse(trimmed);
                    boolean isLink = !trimmed.chars().anyMatch(c -> ReaderPieces.space((char) c))
                        && ("https".equalsIgnoreCase(uri.getScheme()) || "http".equalsIgnoreCase(uri.getScheme()));
                    read(text, isLink, actionMs);
                }
            } catch (RuntimeException invalid) { notice("Could not read this share."); }
            finish();
        }
    }

    private void notice(String text) { Toast.makeText(this, text, Toast.LENGTH_LONG).show(); }

    private void read(String text, boolean link, long actionMs) {
        if (text.isEmpty() || text.chars().allMatch(c -> ReaderPieces.space((char) c))) {
            notice("Select some text to read.");
        } else if (!api.connected()) {
            notice("Open Sonalit Anywhere in the app and connect your account, then try again.");
        } else {
            ReaderPlayback.start(this, text, link, actionMs);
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
        paste = button(layout, "Paste and read", () -> {
            read(input.getText().toString(), false, SystemClock.elapsedRealtime());
            input.getText().clear();
        });
        overlay = button(layout, "Enable floating tab", this::toggleOverlay);
        accessibility = button(layout, "Optional screen reading", this::screenReading);
        hidden = button(layout, "Manage hidden apps", this::hiddenApps);
        button(layout, "Close", this::finish);
        android.widget.ScrollView scroll = new android.widget.ScrollView(this);
        scroll.addView(layout);
        setContentView(scroll);
        layout.setFocusableInTouchMode(true);
        layout.requestFocus();
        updateControls();
    }

    private void toggleOverlay() {
        if (requestedOverlay) return;
        if (ReaderOverlay.enabled(this)) {
            ReaderOverlay.setEnabled(this, false);
        } else if (Settings.canDrawOverlays(this)) {
            ReaderOverlay.setEnabled(this, true);
        } else {
            requestedOverlay = true;
            try {
                startActivityForResult(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + getPackageName())), OVERLAY_PERMISSION_REQUEST);
            } catch (RuntimeException error) {
                requestedOverlay = false;
                notice("This device does not allow the floating tab. Use selection, sharing, or paste.");
            }
        }
        updateControls();
    }

    private void screenReading() {
        new AlertDialog.Builder(this)
            .setTitle("Allow Sonalit to read from the foreground app?")
            .setMessage("Only when you tap Listen, Sonalit can access selected text or readable text that the foreground app exposes. "
                + "That text is sent to Sonalit to make speech using your account voice and plan hours. "
                + "Sonalit skips password fields, does not read in the background, and does not keep app history. "
                + "Selection, the share sheet and Paste and read work without this access.")
            .setNegativeButton("Not now", null)
            .setPositiveButton("Continue to Android settings", (dialog, choice) -> {
                try { ReaderOverlay.enableAccessibility(this); }
                catch (RuntimeException error) { notice("Screen-reading settings are unavailable on this device."); }
            }).show();
    }

    private void hiddenApps() {
        String[] apps = ReaderOverlay.hidden(this).stream().sorted().toArray(String[]::new);
        if (apps.length == 0) {
            notice("Hold the floating tab in an app to hide it there. This needs optional screen reading.");
            return;
        }
        new AlertDialog.Builder(this).setTitle("Show tab again in an app")
            .setItems(apps, (dialog, i) -> ReaderOverlay.showIn(this, apps[i])).setNegativeButton("Close", null).show();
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
        stop.setEnabled(text != null || ReaderPlayback.hasQueuedRead());
        speed.setEnabled(text != null);
        speed.setText("Speed: " + ReaderPlayback.speed() + "x");
        paste.setEnabled(api.connected());
        overlay.setText(ReaderOverlay.enabled(this) ? "Turn off floating tab" : "Enable floating tab");
        overlay.setEnabled(!requestedOverlay);
        accessibility.setText(ReaderAccessibility.available() ? "Screen reading settings" : "Optional screen reading");
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putBoolean(PENDING_OVERLAY_PERMISSION, requestedOverlay);
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != OVERLAY_PERMISSION_REQUEST || !requestedOverlay) return;
        requestedOverlay = false;
        // Settings doesn't report the grant via its result code.
        boolean allowed = Settings.canDrawOverlays(this);
        ReaderOverlay.setEnabled(this, allowed);
        if (!allowed) notice("Floating tab is off. You can select, share, or paste text instead.");
        updateControls();
    }

    @Override protected void onResume() {
        super.onResume();
        ReaderOverlay.sync(this);
        updateControls();
        ReaderPlayback.listen(update);
    }
    @Override protected void onPause() { ReaderPlayback.unlisten(update); if (input != null) input.getText().clear(); super.onPause(); }
}
