package xyz.echomancer.app;

import android.accessibilityservice.AccessibilityService;
import android.content.Context;
import android.content.Intent;
import android.graphics.Rect;
import android.text.InputType;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import java.util.ArrayDeque;
import java.util.LinkedHashSet;
import java.util.Set;

/** No event text, no background traversal, no gesture automation. */
public final class ReaderAccessibility extends AccessibilityService {
    private static ReaderAccessibility running;
    private String foreground;
    record Excerpt(String text, boolean partial) {}

    static String foregroundPackage() { return running == null ? null : running.foreground; }
    static boolean available() { return running != null; }

    @Override protected void onServiceConnected() {
        running = this;
        ReaderOverlay.sync(this);
    }

    @Override public void onAccessibilityEvent(AccessibilityEvent event) {
        if (!ReaderOverlay.enabled(this) || !ReaderOverlay.consented(this) || !android.provider.Settings.canDrawOverlays(this)
            || event.getEventType() != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return;
        CharSequence name = event.getPackageName();
        foreground = name == null ? null : name.toString();
        ReaderOverlay.sync(this);
    }

    @Override public void onInterrupt() { }
    @Override public void onDestroy() {
        if (running == this) running = null;
        foreground = null;
        ReaderOverlay.sync(this);
        super.onDestroy();
    }
    @Override public boolean onUnbind(Intent intent) {
        if (running == this) running = null;
        foreground = null;
        ReaderOverlay.sync(this);
        return super.onUnbind(intent);
    }

    static Excerpt readForeground(Context context) {
        if (running == null || !ReaderOverlay.enabled(context) || !ReaderOverlay.consented(context)) return null;
        var lock = context.getSystemService(android.app.KeyguardManager.class);
        if (lock != null && lock.isKeyguardLocked()) return null;
        return running.extract();
    }

    @SuppressWarnings("deprecation")
    private Excerpt extract() {
        if (!android.provider.Settings.canDrawOverlays(this)) return null;
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return null;
        // Do not read Sonalit's own, system UI, keyboard or a hidden application's windows.
        CharSequence owner = root.getPackageName();
        if (owner == null || foreground == null || !foreground.contentEquals(owner) || foreground.equals(getPackageName())
            || foreground.equals("android") || foreground.equals("com.android.systemui") || foreground.equals("com.android.settings")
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
