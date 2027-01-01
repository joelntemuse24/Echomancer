package xyz.echomancer.app;

import android.accessibilityservice.AccessibilityService;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Rect;
import android.os.Build;
import android.provider.Settings;
import android.text.InputType;
import android.view.Display;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.util.ArrayDeque;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** No event text, no background traversal, no gesture automation. */
public final class ReaderAccessibility extends AccessibilityService {
    private static ReaderAccessibility running;
    record Excerpt(String text, boolean partial) {}

    static boolean available() { return running != null; }

    @Override protected void onServiceConnected() {
        running = this;
        ReaderOverlay.sync(this);
    }

    @Override public void onAccessibilityEvent(AccessibilityEvent event) {
        if (running != this) return;
        int type = event.getEventType();
        if (type == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            // Sonalit's non-focusable overlay can emit its own window event.
            CharSequence owner = event.getPackageName();
            if (owner == null || !getPackageName().contentEquals(owner)) {
                ReaderOverlay.onWindowTransition(event.getWindowId());
            }
        } else if (type == AccessibilityEvent.TYPE_WINDOWS_CHANGED) {
            if (Build.VERSION.SDK_INT >= 28) {
                int changes = event.getWindowChanges();
                if ((changes & (AccessibilityEvent.WINDOWS_CHANGE_REMOVED | AccessibilityEvent.WINDOWS_CHANGE_FOCUSED)) != 0) {
                    ReaderOverlay.onTargetWindowChanged(event.getWindowId());
                }
            }
        } else return;
        if (screenReadingAllowed(this)) ReaderOverlay.sync(this);
    }

    @Override public void onInterrupt() { ReaderOverlay.cancelGesture(); }
    @Override public void onDestroy() {
        serviceDisconnected();
        super.onDestroy();
    }
    @Override public boolean onUnbind(Intent intent) {
        serviceDisconnected();
        return super.onUnbind(intent);
    }

    private void serviceDisconnected() {
        if (running != this) return;
        running = null;
        ReaderOverlay.cancelGesture();
        ReaderOverlay.sync(this);
    }

    private static boolean screenReadingAllowed(Context context) {
        return ReaderOverlay.enabled(context) && ReaderOverlay.consented(context) && Settings.canDrawOverlays(context);
    }

    static ReaderOverlayGesture.Target foreground(Context context, int displayId) {
        if (running == null || !screenReadingAllowed(context) || keyguardLocked(context)) return null;
        return running.captureForeground(displayId);
    }

    static Excerpt readForeground(Context context, ReaderOverlayGesture.Target target) {
        if (target == null || running == null || !screenReadingAllowed(context) || keyguardLocked(context)) return null;
        return running.extract(target);
    }

    private static boolean keyguardLocked(Context context) {
        var lock = context.getSystemService(KeyguardManager.class);
        return lock != null && lock.isKeyguardLocked();
    }

    // Input focus stays on the app during a touch on the non-focusable floating tab.
    // The active accessibility window can instead follow the touch.
    @SuppressWarnings("deprecation")
    private AccessibilityNodeInfo foregroundRoot(int displayId, int expectedWindow) {
        if (Build.VERSION.SDK_INT >= 30) {
            var windowsByDisplay = getWindowsOnAllDisplays();
            try {
                return focusedRoot(windowsByDisplay.get(displayId), expectedWindow);
            } finally {
                for (int i = 0; i < windowsByDisplay.size(); i++) recycleWindows(windowsByDisplay.valueAt(i));
            }
        }
        if (displayId != Display.DEFAULT_DISPLAY) return null;
        var windows = getWindows();
        try {
            return focusedRoot(windows, expectedWindow);
        } finally { recycleWindows(windows); }
    }

    @SuppressWarnings("deprecation")
    private static void recycleWindows(List<AccessibilityWindowInfo> windows) {
        for (AccessibilityWindowInfo window : windows) window.recycle();
    }

    @SuppressWarnings("deprecation")
    private static AccessibilityNodeInfo focusedRoot(List<AccessibilityWindowInfo> windows, int expectedWindow) {
        if (windows == null) return null;
        for (AccessibilityWindowInfo window : windows) {
            if (!window.isFocused() || window.getType() != AccessibilityWindowInfo.TYPE_APPLICATION
                || (expectedWindow >= 0 && window.getId() != expectedWindow)) continue;
            AccessibilityNodeInfo root = window.getRoot();
            if (root == null || root.getWindowId() == window.getId()) return root;
            root.recycle();
            return null;
        }
        return null;
    }

    private ReaderOverlayGesture.Target captureForeground(int displayId) {
        return captureForeground(displayId, -1);
    }

    @SuppressWarnings("deprecation")
    private ReaderOverlayGesture.Target captureForeground(int displayId, int expectedWindow) {
        AccessibilityNodeInfo root = foregroundRoot(displayId, expectedWindow);
        if (root == null) return null;
        try {
            CharSequence owner = root.getPackageName();
            return owner == null ? null : new ReaderOverlayGesture.Target(owner.toString(), root.getWindowId(), displayId);
        } finally { root.recycle(); }
    }

    @SuppressWarnings("deprecation")
    private Excerpt extract(ReaderOverlayGesture.Target target) {
        String foreground = target.packageName();
        // Do not read Sonalit's own, system UI, keyboard or a hidden application's windows.
        if (foreground.equals(getPackageName()) || foreground.equals("android") || foreground.equals("com.android.systemui")
            || foreground.equals("com.android.settings") || ReaderOverlay.hidden(this).contains(foreground)) return null;
        AccessibilityNodeInfo root = foregroundRoot(target.displayId(), target.windowId());
        if (root == null) return null;
        if (root.getPackageName() == null || !foreground.contentEquals(root.getPackageName())) {
            root.recycle();
            return null;
        }
        AccessibilityNodeInfo focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        if (focused != null) {
            boolean secret = password(focused);
            focused.recycle();
            if (secret) { root.recycle(); return null; }
        }
        Rect rootBounds = new Rect();
        root.getBoundsInScreen(rootBounds);
        int windowId = root.getWindowId();
        Set<String> visible = new LinkedHashSet<>();
        ArrayDeque<AccessibilityNodeInfo> nodes = new ArrayDeque<>();
        nodes.add(root);
        String selected = null;
        try {
            while (!nodes.isEmpty()) {
                AccessibilityNodeInfo node = nodes.removeFirst();
                try {
                    if (password(node) || !node.isVisibleToUser() || node.getWindowId() != windowId
                        || node.getPackageName() == null || !foreground.contentEquals(node.getPackageName())) continue;
                    Rect bounds = new Rect();
                    node.getBoundsInScreen(bounds);
                    if (!Rect.intersects(rootBounds, bounds)) continue;
                    CharSequence value = node.getText();
                    if (value != null) {
                        int start = node.getTextSelectionStart(), end = node.getTextSelectionEnd();
                        if (start >= 0 && end > start && end <= value.length()) {
                            String exact = value.subSequence(start, end).toString();
                            if (!exact.trim().isEmpty()) {
                                selected = exact;
                                if (node.isFocused() || node.isAccessibilityFocused()) break;
                            }
                        } else if (!node.isEditable() && rootBounds.contains(bounds) && !value.toString().trim().isEmpty()) {
                            // Never read off-screen portions of a partially clipped accessibility node.
                            visible.add(value.toString());
                        }
                    }
                    for (int i = node.getChildCount() - 1; i >= 0; i--) {
                        AccessibilityNodeInfo child = node.getChild(i);
                        if (child != null) nodes.addFirst(child);
                    }
                } finally { node.recycle(); }
            }
        } finally { for (AccessibilityNodeInfo node : nodes) node.recycle(); }
        if (!target.equals(captureForeground(target.displayId(), target.windowId()))) return null;
        return selected != null ? new Excerpt(selected, false)
            : visible.isEmpty() ? null : new Excerpt(String.join("\n", visible), true);
    }

    private static boolean password(AccessibilityNodeInfo node) {
        if (node.isPassword()) return true;
        int type = node.getInputType();
        int variation = type & InputType.TYPE_MASK_VARIATION;
        return switch (type & InputType.TYPE_MASK_CLASS) {
            case InputType.TYPE_CLASS_NUMBER -> variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD;
            case InputType.TYPE_CLASS_TEXT -> variation == InputType.TYPE_TEXT_VARIATION_PASSWORD
                || variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD || variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD;
            default -> false;
        };
    }
}
