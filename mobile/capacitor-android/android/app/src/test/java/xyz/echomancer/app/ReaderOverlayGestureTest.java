package xyz.echomancer.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ReaderOverlayGestureTest {
    private static final ReaderOverlayGesture.Target ORIGINAL = new ReaderOverlayGesture.Target("example.notes", 10, 0);
    private final ReaderOverlayGesture gesture = new ReaderOverlayGesture();

    @Test public void matchingWindowFinishesOnlyOnce() {
        gesture.begin(ORIGINAL);
        assertTrue(gesture.acceptsWindowTransition(10));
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
        assertFalse(gesture.focusedWindowChanged(11));
        assertFalse(gesture.targetsWindow(10));
        // Returning focus to the original window cannot resurrect this touch.
        assertFalse(gesture.focusedWindowChanged(10));
        assertFalse(gesture.finish(ORIGINAL));
    }

    @Test public void focusChangesCancelEvenIfWindowIdReturns() {
        gesture.begin(ORIGINAL);
        assertFalse(gesture.acceptsWindowTransition(11));
        assertFalse(gesture.acceptsWindowTransition(10));
        assertFalse(gesture.finish(ORIGINAL));
    }

    @Test public void noTargetOnlyAllowsFallbackIfNoReadableWindowAppears() {
        gesture.begin(null);
        assertTrue(gesture.finish(null));
        gesture.begin(null);
        assertFalse(gesture.finish(ORIGINAL));
    }
}
