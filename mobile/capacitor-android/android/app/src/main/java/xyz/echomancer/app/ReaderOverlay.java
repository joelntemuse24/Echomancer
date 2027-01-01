package xyz.echomancer.app;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.Gravity;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.Toast;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;

/** The window gets no content privileges. It lasts only while this process stays alive. */
final class ReaderOverlay {
    private static final String PREF = "reader_overlay";
    private static final String ENABLED = "enabled";
    private static final String DISCLOSED = "consented";
    private static final String HIDDEN = "hidden";
    private static Button tab;

    private static SharedPreferences settings(Context context) {
        return context.getSharedPreferences(PREF, Context.MODE_PRIVATE);
    }
    static boolean enabled(Context context) { return settings(context).getBoolean(ENABLED, false); }
    static boolean consented(Context context) { return settings(context).getBoolean(DISCLOSED, false); }
    static Set<String> hidden(Context context) { return settings(context).getStringSet(HIDDEN, Collections.emptySet()); }

    static void setEnabled(Context context, boolean enabled) {
        settings(context).edit().putBoolean(ENABLED, enabled).apply();
        sync(context);
    }

    static void enableAccessibility(Context context) {
        settings(context).edit().putBoolean(DISCLOSED, true).apply();
        context.startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
    }

    static void showIn(Context context, String packageName) {
        Set<String> hidden = new HashSet<>(hidden(context));
        hidden.remove(packageName);
        settings(context).edit().putStringSet(HIDDEN, hidden).apply();
        sync(context);
    }

    private static void hideHere(Context context) {
        String packageName = ReaderAccessibility.foregroundPackage();
        if (packageName == null || !consented(context)) {
            Toast.makeText(context, "Turn on optional screen reading to hide the tab by app.", Toast.LENGTH_LONG).show();
            return;
        }
        Set<String> hidden = new HashSet<>(hidden(context));
        hidden.add(packageName);
        settings(context).edit().putStringSet(HIDDEN, hidden).apply();
        sync(context);
    }

    private static void openSettings(Context context) {
        context.startActivity(new Intent(context, ReaderActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }

    private static void tap(Context context) {
        long actionMs = SystemClock.elapsedRealtime();
        if (!ReaderApi.get(context).connected()) {
            openSettings(context);
            return;
        }
        ReaderAccessibility.Excerpt excerpt = ReaderAccessibility.readForeground(context);
        if (excerpt == null) {
            openSettings(context);
            Toast.makeText(context, "No readable selection. Paste text or use the selection menu or share sheet.", Toast.LENGTH_LONG).show();
            return;
        }
        if (excerpt.partial()) Toast.makeText(context, "Reading only the visible text this app makes available.", Toast.LENGTH_LONG).show();
        ReaderPlayback.start(context, excerpt.text(), false, actionMs);
    }

    @SuppressWarnings("deprecation")
    static void sync(Context anyone) {
        Context context = anyone.getApplicationContext();
        WindowManager wm = context.getSystemService(WindowManager.class);
        String foreground = ReaderAccessibility.foregroundPackage();
        Set<String> hidden = hidden(context);
        boolean allowed = enabled(context) && Settings.canDrawOverlays(context)
            && (hidden.isEmpty() || foreground != null && !hidden.contains(foreground));
        if (!allowed) {
            if (tab != null) {
                try { wm.removeViewImmediate(tab); } catch (RuntimeException ignored) { }
                tab = null;
            }
            return;
        }
        if (tab != null) return;
        Button next = new Button(context);
        next.setText("Listen");
        next.setContentDescription("Listen with Sonalit. Hold to hide in this app.");
        next.setOnClickListener(view -> tap(context));
        next.setOnLongClickListener(view -> { hideHere(context); return true; });
        int type = Build.VERSION.SDK_INT >= 26 ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY : WindowManager.LayoutParams.TYPE_PHONE;
        var params = new WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT, type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.END | Gravity.CENTER_VERTICAL;
        try { wm.addView(next, params); tab = next; }
        catch (RuntimeException denied) { tab = null; }
    }
}
