package xyz.echomancer.app;

import android.content.Context;
import android.content.Intent;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.ViewConfiguration;
import android.view.WindowManager;
import androidx.appcompat.widget.AppCompatButton;
import android.widget.Toast;
import java.util.HashSet;
import java.util.Set;

/** The window gets no content privileges. It lasts only while this process stays alive. */
final class ReaderOverlay {
    private static ReaderOverlaySettings settings;
    private static Tab tab;

    private static ReaderOverlaySettings settings(Context context) {
        if (settings == null) settings = new ReaderOverlaySettings(context.getApplicationContext());
        return settings;
    }
    static boolean enabled(Context context) { return settings(context).enabled(); }
    static boolean consented(Context context) { return settings(context).consented(); }
    static Set<String> hidden(Context context) { return settings(context).hidden(); }


    static void setEnabled(Context context, boolean enabled) {
        settings(context).setEnabled(enabled);
        sync(context);
    }

    static void enableAccessibility(Context context) {
        settings(context).consent();
        context.startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
    }

    static void showIn(Context context, String packageName) {
        Set<String> hidden = new HashSet<>(hidden(context));
        hidden.remove(packageName);
        settings(context).setHidden(hidden);
        sync(context);
    }

    private static void hideHere(Context context, ReaderOverlayGesture.Target target) {
        if (target == null) {
            Toast.makeText(context, "Turn on optional screen reading to hide the tab by app.", Toast.LENGTH_LONG).show();
            return;
        }
        Set<String> hidden = new HashSet<>(hidden(context));
        hidden.add(target.packageName());
        settings(context).setHidden(hidden);
        sync(context);
    }

    private static void openSettings(Context context) {
        context.startActivity(new Intent(context, ReaderActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }

    private static void tap(Context context, ReaderOverlayGesture.Target target) {
        long actionMs = SystemClock.elapsedRealtime();
        if (!ReaderApi.get(context).connected()) {
            openSettings(context);
            return;
        }
        ReaderAccessibility.Excerpt excerpt = ReaderAccessibility.readForeground(context, target);
        if (excerpt == null) {
            openSettings(context);
            Toast.makeText(context, "No readable selection. Paste text or use the selection menu or share sheet.", Toast.LENGTH_LONG).show();
            return;
        }
        if (excerpt.partial()) Toast.makeText(context, "Reading only the visible text this app makes available.", Toast.LENGTH_LONG).show();
        ReaderPlayback.start(context, excerpt.text(), false, actionMs);
    }

    static void onWindowTransition(int windowId) {
        if (tab != null && !tab.gesture.acceptsWindowTransition(windowId)) tab.cancelTouch();
    }

    static void onFocusedWindowChanged(int windowId) {
        if (tab != null && !tab.gesture.focusedWindowChanged(windowId)) tab.cancelTouch();
    }

    static void onWindowRemoved(int windowId) {
        if (tab != null && tab.gesture.targetsWindow(windowId)) tab.cancelTouch();
    }

    static void cancelGesture() {
        if (tab != null) tab.cancelTouch();
    }

    @SuppressWarnings("deprecation")
    static void sync(Context anyone) {
        Context context = anyone.getApplicationContext();
        WindowManager wm = context.getSystemService(WindowManager.class);
        Set<String> hidden = hidden(context);
        boolean allowed = enabled(context) && Settings.canDrawOverlays(context);
        if (tab != null) {
            ReaderOverlayGesture.Target foreground = allowed && (tab.tracking || !hidden.isEmpty()) ? tab.foreground() : null;
            if (tab.tracking && !tab.gesture.matches(foreground)) tab.cancelTouch();
            if (allowed && (hidden.isEmpty() || foreground != null && !hidden.contains(foreground.packageName()))) return;
            cancelGesture();
            try { wm.removeViewImmediate(tab); } catch (RuntimeException ignored) { }
            tab = null;
            return;
        }
        if (!allowed) return;
        if (!hidden.isEmpty()) {
            var foreground = ReaderAccessibility.foreground(context, wm.getDefaultDisplay().getDisplayId());
            if (foreground == null || hidden.contains(foreground.packageName())) return;
        }
        Tab next = new Tab(context);
        int type = Build.VERSION.SDK_INT >= 26 ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY : WindowManager.LayoutParams.TYPE_PHONE;
        var params = new WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT, type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.END | Gravity.CENTER_VERTICAL;
        try { wm.addView(next, params); tab = next; }
        catch (RuntimeException denied) { tab = null; }
    }

    private static final class Tab extends AppCompatButton {
        private final ReaderOverlayGesture gesture = new ReaderOverlayGesture();
        private final Runnable hold = this::hold;
        private final int slop;
        private boolean tracking;
        private boolean touchClick;
        private ReaderOverlayGesture.Target clickTarget;

        Tab(Context context) {
            super(context);
            slop = ViewConfiguration.get(context).getScaledTouchSlop();
            setText("Listen");
            setContentDescription("Listen with Sonalit. Hold to hide in this app.");
            setOnClickListener(view -> {
                if (enabled(context) && Settings.canDrawOverlays(context)) tap(context, touchClick ? clickTarget : foreground());
            });
            setOnLongClickListener(view -> {
                if (enabled(context) && Settings.canDrawOverlays(context)) hideHere(context, foreground());
                return true;
            });
        }

        private ReaderOverlayGesture.Target foreground() {
            var display = getDisplay();
            return display == null ? null : ReaderAccessibility.foreground(getContext(), display.getDisplayId());
        }

        private void hold() {
            if (!tracking) return;
            var target = foreground();
            boolean accepted = gesture.finish(target) && Settings.canDrawOverlays(getContext());
            cancelTouch();
            if (accepted) hideHere(getContext(), target);
        }

        @Override public boolean onTouchEvent(MotionEvent event) {
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN -> {
                    if (!isEnabled() || !enabled(getContext()) || !Settings.canDrawOverlays(getContext())) return false;
                    cancelTouch();
                    gesture.begin(foreground());
                    tracking = true;
                    setPressed(true);
                    postDelayed(hold, ViewConfiguration.getLongPressTimeout());
                }
                case MotionEvent.ACTION_MOVE -> { if (!withinTab(event)) cancelTouch(); }
                case MotionEvent.ACTION_UP -> {
                    if (tracking && withinTab(event)) {
                        var target = foreground();
                        boolean accepted = gesture.finish(target) && Settings.canDrawOverlays(getContext());
                        cancelTouch();
                        if (accepted) {
                            clickTarget = target;
                            touchClick = true;
                            try { performClick(); }
                            finally { touchClick = false; clickTarget = null; }
                        }
                    } else cancelTouch();
                }
                case MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> cancelTouch();
                default -> { }
            }
            return true;
        }

        @Override public CharSequence getAccessibilityClassName() { return android.widget.Button.class.getName(); }

        private boolean withinTab(MotionEvent event) {
            float x = event.getX(), y = event.getY();
            return x >= -slop && x < getWidth() + slop && y >= -slop && y < getHeight() + slop;
        }

        private void cancelTouch() {
            gesture.cancel();
            tracking = false;
            removeCallbacks(hold);
            setPressed(false);
        }

        @Override protected void onDetachedFromWindow() {
            cancelTouch();
            super.onDetachedFromWindow();
        }
    }
}
