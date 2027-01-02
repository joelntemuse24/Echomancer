package xyz.echomancer.app;

import static org.junit.Assert.*;
import java.io.IOException;
import org.junit.Test;

public class ReaderConsentTest {
    private static final long TTL_MS = 15 * 60_000L;
    private final ReaderConsent consent = new ReaderConsent();

    @Test public void retriesWithOriginalVerifierAndConsumesProofOnlyAfterInstall() throws Exception {
        consent.begin("state", "verifier", 0);
        assertThrows(IOException.class, () -> consent.complete("state", 1, false, verifier -> {
            assertEquals("verifier", verifier);
            throw new IOException("Token exchange failed");
        }));
        assertTrue(consent.complete("state", 2, false, verifier -> assertEquals("verifier", verifier)));
        reject("state", 3, false);
    }

    @Test public void wrongStateCannotExchangeOrCancelTheRightProof() throws Exception {
        consent.begin("state", "verifier", 0);
        reject("other", 1, false);
        reject("other", 2, true);
        assertFalse(consent.complete("state", 3, true, verifier -> fail("Cancelled callback exchanged")));
        reject("state", 4, false);
    }

    @Test public void failedExchangeDoesNotExtendProofLifetime() {
        consent.begin("state", "verifier", 0);
        assertThrows(IOException.class, () -> consent.complete("state", TTL_MS - 1, false, verifier -> {
            throw new IOException("Token exchange failed");
        }));
        reject("state", TTL_MS, false);
    }

    @Test public void replacementAndDisconnectInvalidateOldProof() {
        consent.begin("old", "first", 0);
        consent.begin("new", "second", 1);
        reject("old", 2, false);
        consent.clear();
        reject("new", 3, false);
    }

    private void reject(String state, long now, boolean cancelled) {
        assertThrows(IOException.class, () -> consent.complete(state, now, cancelled, verifier -> fail("Unexpected exchange")));
    }
}
