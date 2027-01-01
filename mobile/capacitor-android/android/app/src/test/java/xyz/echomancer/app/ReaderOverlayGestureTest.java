package xyz.echomancer.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ReaderOverlayGestureTest {
    private static final ReaderOverlayGesture.Target ORIGINAL = new ReaderOverlayGesture.Target("example.notes", 10, 0);
    private final ReaderOverlayGesture gesture = new ReaderOverlayGesture();

    @Test public void matchingWindowFinishesOnlyOnce() {
        gesture.begin(ORIGINAL);
        assertFalse(gesture.windowTransition(10));
        assertTrue(gesture.finish(new ReaderOverlayGesture.Target("example.notes", 10, 0)));
        assertFalse(gesture.finish(ORIGINAL));
    }

    @Test public void rejectsAnotherWindowInSameApp() {
        gesture.begin(ORIGINAL);
        assertFalse(gesture.finish(new ReaderOverlayGesture.Target("example.notes", 11, 0)));
    }

    @Test public void rejectsAnotherDisplayOrPackage() {
        gesture.begin(ORIGINAL);
        assertFalse(gesture.finish(new ReaderOverlayGesture.Target("example.notes", 10, 1)));
        gesture.begin(ORIGINAL);
        assertFalse(gesture.finish(new ReaderOverlayGesture.Target("example.browser", 10, 0)));
    }

    @Test public void cannotResumeWhenOriginalWindowComesBack() {
        gesture.begin(ORIGINAL);
        assertTrue(gesture.windowTransition(11));
        assertFalse(gesture.finish(ORIGINAL));
        gesture.begin(ORIGINAL);
        assertFalse(gesture.targetWindowChanged(11));
        assertTrue(gesture.targetWindowChanged(10));
        assertFalse(gesture.finish(ORIGINAL));
        gesture.begin(ORIGINAL);
        assertFalse(gesture.matches(null));
        gesture.cancel();
        assertFalse(gesture.finish(ORIGINAL));
    }

    @Test public void noTargetOnlyAllowsFallbackIfNoReadableWindowAppears() {
        gesture.begin(null);
        assertTrue(gesture.finish(null));
        gesture.begin(null);
        assertFalse(gesture.finish(ORIGINAL));
    }
}
