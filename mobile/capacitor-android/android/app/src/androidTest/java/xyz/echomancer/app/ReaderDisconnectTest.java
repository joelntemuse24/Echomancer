package xyz.echomancer.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class ReaderDisconnectTest {
    @Rule public final TemporaryFolder temporary = new TemporaryFolder();

    @Test public void pendingRemoteRevocationCannotReconnectAfterProcessDeath() throws Exception {
        var dir = temporary.newFolder();
        var first = new ReaderCredentials(dir);
        first.save("test-refresh");
        assertTrue(first.beginDisconnect());
        assertFalse(first.exists());
        assertTrue(first.hasStoredCredentials());
        // A fresh process opens the store without the original Java disconnect flag.
        var restarted = new ReaderCredentials(dir);
        assertFalse(restarted.exists());
        assertFalse(restarted.hasStoredCredentials());
        assertNull(restarted.load());
    }
}
