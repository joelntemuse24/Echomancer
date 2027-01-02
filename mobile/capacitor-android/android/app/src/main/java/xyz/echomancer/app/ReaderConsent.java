package xyz.echomancer.app;

import java.io.IOException;

/** Process-local authorization proof, guarded by ReaderApi's lock. */
final class ReaderConsent {
    private static final long TTL_MS = 15 * 60_000L;

    private record Proof(String state, String verifier, long expiresAt) {}
    private Proof pending;

    interface Exchange {
        void install(String verifier) throws Exception;
    }

    void begin(String state, String verifier, long now) {
        pending = new Proof(state, verifier, now + TTL_MS);
    }

    boolean complete(String state, long now, boolean cancelled, Exchange exchange) throws Exception {
        if (pending != null && now >= pending.expiresAt()) clear();
        if (pending == null || !pending.state().equals(state)) {
            throw new IOException("Start connecting again from Sonalit.");
        }
        // An expired or spent code can be reissued with the same proof.
        if (!cancelled) exchange.install(pending.verifier());
        clear();
        return !cancelled;
    }

    void clear() {
        pending = null;
    }
}
