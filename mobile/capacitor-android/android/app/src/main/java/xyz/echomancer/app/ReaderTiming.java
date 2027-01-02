package xyz.echomancer.app;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.os.SystemClock;
import android.util.Log;

/** Debug-only aggregate-ready stage timings; no account, source, URL, or session IDs. */
final class ReaderTiming {
    private final boolean debug;
    private final long action;
    private long extracted;
    private long audio;

    ReaderTiming(Context context, long action) {
        debug = (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        this.action = action;
    }

    void extracted() { if (debug) extracted = SystemClock.elapsedRealtime(); }
    void audio() { if (debug && audio == 0) audio = SystemClock.elapsedRealtime(); }

    void playout(long wallMs) {
        if (!debug || audio == 0) return;
        long now = SystemClock.elapsedRealtime();
        long start = now - (System.currentTimeMillis() - wallMs);
        if (start < audio || start > now) return;
        Log.i("SonalitReaderTiming", "extraction_ms=" + (extracted - action)
            + " audio_arrival_ms=" + (audio - extracted) + " output_ms=" + (start - audio)
            + " total_ms=" + (start - action));
        audio = 0;
    }
}
