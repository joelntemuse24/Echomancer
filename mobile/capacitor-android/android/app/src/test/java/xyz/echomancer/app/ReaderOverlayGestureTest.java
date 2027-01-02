package xyz.echomancer.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ReaderOverlayGestureTest {
    private static final ReaderOverlayGesture.Target ORIGINAL = new ReaderOverlayGesture.Target("example.notes", 10, 0);
    private final ReaderOverlayGesture gesture = new ReaderOverlayGesture();

    @Test public void matchingWindowFinishesOnlyOnce() {
        gesture.begin(ORIGINAL);
        assertTrue(gesture.onWindowTransition(10, 0));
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
        assertFalse(gesture.onWindowTransition(11, 0));
        assertFalse(gesture.targetsWindow(10));
        // Returning focus to the original window cannot resurrect this touch.
        assertFalse(gesture.onWindowTransition(10, 0));
        assertFalse(gesture.finish(ORIGINAL));
    }

    @Test public void ignoresOtherDisplaysButCancelsUnattributedTransitions() {
        gesture.begin(ORIGINAL);
        assertTrue(gesture.onWindowTransition(11, 1));
        assertTrue(gesture.finish(ORIGINAL));
        gesture.begin(ORIGINAL);
        assertFalse(gesture.onWindowTransition(11, -1));
        assertFalse(gesture.finish(ORIGINAL));
    }

    @Test public void noTargetOnlyAllowsFallbackIfNoReadableWindowAppears() {
        gesture.begin(null);
        assertTrue(gesture.finish(null));
        gesture.begin(null);
        assertFalse(gesture.finish(ORIGINAL));
    }
}
