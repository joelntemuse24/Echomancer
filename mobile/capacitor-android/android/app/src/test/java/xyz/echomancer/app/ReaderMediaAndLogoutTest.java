package xyz.echomancer.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import static xyz.echomancer.app.PlaybackKeepAliveService.ACTION_PLAY;
import static xyz.echomancer.app.PlaybackKeepAliveService.ACTION_REWIND_10;
import static xyz.echomancer.app.PlaybackKeepAliveService.isStaleCommand;

import android.content.Intent;
import androidx.media3.common.C;
import java.util.List;
import org.junit.Test;

public class ReaderMediaAndLogoutTest {
    @Test public void audiobookPlayRequiresLiveSessionAndNoReaderOwner() {
        assertFalse(isStaleCommand(ACTION_PLAY, false, true));
        // A reader start or an active read wins even before the book snapshot is cleared.
        assertTrue(isStaleCommand(ACTION_PLAY, true, true));
        assertTrue(isStaleCommand(ACTION_REWIND_10, true, true));
        // The old notification or headset action cannot revive a suspended or missing snapshot.
        assertTrue(isStaleCommand(ACTION_PLAY, false, false));
        assertTrue(isStaleCommand(Intent.ACTION_MEDIA_BUTTON, false, false));
    }

    @Test public void scrubberDurationFollowsCurrentClipInsteadOfBufferedQueue() {
        List<Double> clips = List.of(1.25, 2.375);
        assertEquals(0L, ReaderPlayback.clipDurationMs(0, C.TIME_UNSET, List.of()));
        assertEquals(1250L, ReaderPlayback.clipDurationMs(0, C.TIME_UNSET, clips));
        assertEquals(2375L, ReaderPlayback.clipDurationMs(1, C.TIME_UNSET, clips));
        assertEquals(2401L, ReaderPlayback.clipDurationMs(1, 2401, clips));
        assertEquals(0L, ReaderPlayback.clipDurationMs(2, C.TIME_UNSET, clips));
    }

    @Test public void mainFrameLogoutPostAcceptsOnlyExactHttpsAppAuthorities() {
        assertTrue(logout("sonalit.io"));
        assertTrue(logout("www.sonalit.io"));
        for (String authority : List.of("www.sonalit.io.example.org", "fake.sonalit.io", "evilsonalit.io",
                "sonalit.io@evil.example", "evil@sonalit.io", "www.sonalit.io:8443", "echomancer.xyz")) {
            assertFalse(authority, logout(authority));
        }
        assertFalse(MainActivity.isSonalitLogout(false, "POST", "https", "www.sonalit.io", "/api/auth/logout"));
        assertFalse(MainActivity.isSonalitLogout(true, "GET", "https", "www.sonalit.io", "/api/auth/logout"));
        assertFalse(MainActivity.isSonalitLogout(true, "POST", "http", "www.sonalit.io", "/api/auth/logout"));
        assertFalse(MainActivity.isSonalitLogout(true, "POST", "https", "www.sonalit.io", "/api/auth/logout/more"));
        assertFalse(MainActivity.isSonalitLogout(true, "POST", "https", "www.sonalit.io", "/api/auth/%6Cogout"));
    }

    private static boolean logout(String authority) {
        return MainActivity.isSonalitLogout(true, "POST", "https", authority, "/api/auth/logout");
    }
}
