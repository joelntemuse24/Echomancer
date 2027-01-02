package xyz.echomancer.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;

public class ReaderStartQueueTest {
    private final ReaderStartQueue<String> starts = new ReaderStartQueue<>();
    private final AtomicInteger launches = new AtomicInteger();

    @Test public void stopDropsTheReadButLeavesTheForegroundStartToDrain() {
        starts.request("canceled", launches::incrementAndGet);
        assertTrue(starts.cancel());
        assertFalse(starts.cancel());
        assertFalse(starts.hasSource());
        assertTrue(starts.awaitingDelivery());
        assertNull(starts.deliver());
        assertFalse(starts.awaitingDelivery());
        assertEquals(1, launches.get());
    }

    @Test public void aNewReadAfterCancelUsesTheOutstandingLaunchAndReplacesItsSource() {
        starts.request("canceled", launches::incrementAndGet);
        starts.cancel();
        starts.request("superseded", launches::incrementAndGet);
        starts.request("latest", launches::incrementAndGet);
        assertEquals(1, launches.get());
        assertEquals("latest", starts.deliver());
        assertNull(starts.deliver());
        starts.request("fresh", launches::incrementAndGet);
        assertEquals(2, launches.get());
        assertEquals("fresh", starts.deliver());
    }

    @Test public void rejectedLaunchLeavesNoSourceOrPendingDelivery() {
        assertThrows(IllegalStateException.class, () -> starts.request("rejected", () -> {
            throw new IllegalStateException("foreground start rejected");
        }));
        assertFalse(starts.hasSource());
        assertFalse(starts.awaitingDelivery());
    }
}
