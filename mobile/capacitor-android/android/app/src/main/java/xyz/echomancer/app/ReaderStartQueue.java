package xyz.echomancer.app;

/** Main-thread handoff: latest source wins, independently of Android's pending start. */
final class ReaderStartQueue<T> {
    private T source;
    private boolean awaitingDelivery;

    void request(T next, Runnable startService) {
        if (!awaitingDelivery) {
            // Android delivers onStartCommand on the main thread after this request returns.
            startService.run();
            awaitingDelivery = true;
        }
        source = next;
    }

    boolean hasSource() { return source != null; }
    boolean awaitingDelivery() { return awaitingDelivery; }

    boolean cancel() {
        boolean hadSource = hasSource();
        source = null;
        return hadSource;
    }

    T deliver() {
        awaitingDelivery = false;
        T next = source;
        source = null;
        return next;
    }
}
