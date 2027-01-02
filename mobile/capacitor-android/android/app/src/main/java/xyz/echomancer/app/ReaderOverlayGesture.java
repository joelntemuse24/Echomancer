package xyz.echomancer.app;

import java.util.Objects;

/** A changed foreground invalidates the gesture even if the original window comes back. */
final class ReaderOverlayGesture {
    record Target(String packageName, int windowId, int displayId) {}

    private Target target;
    private boolean pending;

    void begin(Target foreground) {
        target = foreground;
        pending = true;
    }

    boolean matches(Target foreground) {
        return pending && Objects.equals(target, foreground);
    }

    boolean onWindowTransition(int windowId, int displayId) {
        if (!pending) return false;
        if (target == null || (displayId >= 0 && target.displayId() != displayId) || target.windowId() == windowId) return true;
        cancel();
        return false;
    }

    boolean targetsWindow(int windowId) {
        return target != null && target.windowId() == windowId;
    }

    boolean finish(Target foreground) {
        boolean accepted = matches(foreground);
        cancel();
        return accepted;
    }

    void cancel() {
        pending = false;
        target = null;
    }
}
