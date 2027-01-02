package xyz.echomancer.app;

import android.accessibilityservice.AccessibilityService;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Rect;
import android.os.Build;
import android.provider.Settings;
import android.text.InputType;
import android.util.SparseArray;
import java.util.Objects;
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
    private static final int UNKNOWN_DISPLAY = -1;
    private final SparseArray<ReaderOverlayGesture.Target> foregroundPackages = new SparseArray<>();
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
            // Only package/window identifiers, never the event source or its text.
            CharSequence name = event.getPackageName();
            if (name != null && !getPackageName().contentEquals(name)) {
                int windowId = event.getWindowId();
                int display = displayForWindow(windowId);
                if (display != UNKNOWN_DISPLAY && focusedWindow(display) == windowId) {
                    foregroundPackages.put(display, new ReaderOverlayGesture.Target(name.toString(), windowId, display));
                }
                ReaderOverlay.onWindowTransition(windowId, display);
            }
        } else if (type == AccessibilityEvent.TYPE_WINDOWS_CHANGED) {
            if (Build.VERSION.SDK_INT >= 28) {
                int changes = event.getWindowChanges();
                int windowId = event.getWindowId();
                if ((changes & AccessibilityEvent.WINDOWS_CHANGE_REMOVED) != 0) {
                    for (int i = foregroundPackages.size() - 1; i >= 0; i--) {
                        if (foregroundPackages.valueAt(i).windowId() == windowId) foregroundPackages.removeAt(i);
                    }
                    ReaderOverlay.onWindowRemoved(windowId);
                }
                if ((changes & AccessibilityEvent.WINDOWS_CHANGE_FOCUSED) != 0) {
                    ReaderOverlay.onWindowTransition(windowId, displayForWindow(windowId));
                }
            } else {
                // Older Android supplies no change flags; a resample alone misses A→B→A.
                ReaderOverlay.cancelGesture();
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
        if (running == null || !screenReadingAllowed(context)) return null;
        return running.captureForeground(displayId);
    }

    static Excerpt readForeground(Context context, ReaderOverlayGesture.Target target) {
        if (target == null || running == null || !screenReadingAllowed(context)) return null;
        var lock = context.getSystemService(KeyguardManager.class);
        if (lock != null && lock.isKeyguardLocked()) return null;
        return running.extract(target);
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
        if (windows != null) for (AccessibilityWindowInfo window : windows) window.recycle();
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

    @SuppressWarnings("deprecation")
    private int displayForWindow(int windowId) {
        if (Build.VERSION.SDK_INT < 30) return Display.DEFAULT_DISPLAY;
        var displays = getWindowsOnAllDisplays();
        try {
            for (int i = 0; i < displays.size(); i++) {
                for (var window : displays.valueAt(i)) {
                    if (window.getId() == windowId) return displays.keyAt(i);
                }
            }
            return UNKNOWN_DISPLAY;
        } finally {
            for (int i = 0; i < displays.size(); i++) recycleWindows(displays.valueAt(i));
        }
    }

    @SuppressWarnings("deprecation")
    private int focusedWindow(int displayId) {
        if (Build.VERSION.SDK_INT >= 30) {
            var displays = getWindowsOnAllDisplays();
            try { return focusedWindowId(displays.get(displayId)); }
            finally { for (int i = 0; i < displays.size(); i++) recycleWindows(displays.valueAt(i)); }
        }
        if (displayId != Display.DEFAULT_DISPLAY) return -1;
        var windows = getWindows();
        try { return focusedWindowId(windows); }
        finally { recycleWindows(windows); }
    }

    private static int focusedWindowId(List<AccessibilityWindowInfo> windows) {
        if (windows != null) for (var window : windows) {
            if (window.isFocused() && window.getType() == AccessibilityWindowInfo.TYPE_APPLICATION) return window.getId();
        }
        return -1;
    }

    private ReaderOverlayGesture.Target captureForeground(int displayId) {
        int windowId = focusedWindow(displayId);
        var known = foregroundPackages.get(displayId);
        if (known != null && known.windowId() != windowId) {
            foregroundPackages.remove(displayId);
            known = null;
        }
        if (windowId < 0) return null;
        return known != null ? known : new ReaderOverlayGesture.Target(null, windowId, displayId);
    }

    @SuppressWarnings("deprecation")
    private Excerpt extract(ReaderOverlayGesture.Target target) {
        if (focusedWindow(target.displayId()) != target.windowId()) return null;
        // Retrieve a content node only after an explicit read.
        AccessibilityNodeInfo root = foregroundRoot(target.displayId(), target.windowId());
        if (root == null) return null;
        CharSequence owner = root.getPackageName();
        String foreground = owner == null ? null : owner.toString();
        if (foreground == null || (target.packageName() != null && !target.packageName().equals(foreground))
            || foreground.equals(getPackageName()) || foreground.equals("android")
            || foreground.equals("com.android.systemui") || foreground.equals("com.android.settings")
            || ReaderOverlay.hidden(this).contains(foreground)) {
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
        var current = captureForeground(target.displayId());
        if (current == null || current.windowId() != target.windowId()
            || (current.packageName() != null && !Objects.equals(current.packageName(), foreground))) return null;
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
