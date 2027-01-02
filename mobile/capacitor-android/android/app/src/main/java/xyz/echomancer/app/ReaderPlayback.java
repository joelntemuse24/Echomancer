package xyz.echomancer.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.widget.Toast;
import androidx.annotation.OptIn;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import androidx.media.app.NotificationCompat.MediaStyle;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.analytics.AnalyticsListener;
import androidx.media3.exoplayer.source.ProgressiveMediaSource;
import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import okhttp3.Call;
import okhttp3.Response;
import org.json.JSONObject;

@OptIn(markerClass = UnstableApi.class)
public final class ReaderPlayback extends Service {
    private static final String CHANNEL = "sonalit_reader";
    private static final String START_READ = "xyz.echomancer.app.START_READ";
    private static final int NOTIFICATION = 1002;
    private static final ExecutorService CLEANUP = Executors.newCachedThreadPool();
    private static ReaderPlayback current;
    // Deliver once in this process; never put selected text in a service Intent or on disk.
    private static final ReaderStartQueue<Source> starts = new ReaderStartQueue<>();
    private static Runnable observer;
    private record Source(String value, boolean link, long actionMs) {}

    static void listen(Runnable next) { observer = next; }
    static void unlisten(Runnable old) { if (observer == old) observer = null; }
    private static void changed() { if (observer != null) observer.run(); }
    static String status() {
        return current == null || current.stream == null && !current.loading && current.failure == null ? null
            : current.failure != null ? current.failure : current.voice;
    }
    static float speed() { return current == null ? 1 : current.player.getPlaybackParameters().speed; }
    static void toggleSpeed() { if (current != null) { current.player.setPlaybackSpeed(speed() == 1 ? 2 : 1); changed(); } }
    static void toggle() { if (current != null) { if (active()) current.pause(); else current.play(); } }
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final List<Double> seconds = new ArrayList<>();
    private ExoPlayer player;
    private MediaSessionCompat controls;
    private ReaderApi api;
    private ReaderStream stream;
    private ReaderReplay replay;
    private File replayRoot;
    private static boolean sweptReplay;
    private ReaderTiming timing;
    private volatile int generation;
    private volatile Call extraction;
    private int nextIndex;
    private int newestSentence = -1;
    private boolean loading;
    private boolean hasNext;
    private boolean wantsPlay;
    private boolean bookPaused;
    private int handoff;
    private boolean foreground;
    private double latency;
    private String voice = "Sonalit Anywhere";
    private String failure;
    private boolean recoverable;
    private final Runnable tick = this::fill;
    private final Runnable leaveForeground = () -> {
        if (!wantsPlay && !loading && foreground && !starts.awaitingDelivery()) {
            stopForeground(STOP_FOREGROUND_DETACH);
            foreground = false;
        }
    };

    static void start(Context context, String text, boolean link, long actionMs) {
        try {
            starts.request(new Source(text, link, actionMs), () -> ContextCompat.startForegroundService(
                context, new Intent(context, ReaderPlayback.class).setAction(START_READ)));
        } catch (RuntimeException error) {
            Toast.makeText(context, "Could not start Sonalit playback.", Toast.LENGTH_LONG).show();
            return;
        }
        changed();
    }

    static boolean hasQueuedRead() { return starts.hasSource(); }
    static boolean active() { return current != null && current.wantsPlay; }
    static boolean ownsMedia() { return waiting != null || current != null && (current.stream != null || current.loading); }

    static void stopReader() {
        boolean hadSource = starts.cancel();
        if (current != null) current.closeRead();
        else if (hadSource) changed();
    }

    static void disconnect(Context context) {
        stopReader();
        Context app = context.getApplicationContext();
        ReaderApi reader = ReaderApi.get(app);
        if (!reader.disconnect()) return;
        CLEANUP.execute(() -> {
            boolean revoked = reader.revoke();
            new Handler(Looper.getMainLooper()).post(ReaderPlayback::changed);
            if (!revoked) new Handler(Looper.getMainLooper()).post(() -> Toast.makeText(app,
                "Could not confirm disconnect. Remove this Android connection in Sonalit Account.", Toast.LENGTH_LONG).show());
        });
    }

    @Override public void onCreate() {
        super.onCreate();
        current = this;
        api = ReaderApi.get(this);
        replayRoot = new File(getCacheDir(), "reader-replay");
        if (!sweptReplay) {
            sweptReplay = true;
            worker.execute(() -> ReaderReplay.clearOrphans(replayRoot));
        }
        if (Build.VERSION.SDK_INT >= 26) {
            getSystemService(NotificationManager.class).createNotificationChannel(
                new NotificationChannel(CHANNEL, "Sonalit Anywhere playback", NotificationManager.IMPORTANCE_LOW));
        }
        player = new ExoPlayer.Builder(this).build();
        player.setAudioAttributes(new AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_SPEECH).build(), true);
        player.setHandleAudioBecomingNoisy(true);
        player.setWakeMode(C.WAKE_MODE_LOCAL);
        player.addAnalyticsListener(new AnalyticsListener() {
            @Override public void onAudioPositionAdvancing(EventTime event, long startMs) {
                if (timing != null) { timing.playout(startMs); timing = null; }
            }
        });
        player.addListener(new Player.Listener() {
            @Override public void onEvents(Player ignored, Player.Events events) {
                if (stream != null || loading) {
                    settleEnd();
                    publish(false);
                    fill();
                }
            }
            @Override public void onPlayWhenReadyChanged(boolean ready, int reason) {
                if (!ready && reason != Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST) wantsPlay = false;
            }
            @Override public void onPlayerError(PlaybackException error) {
                if (stream == null) return;
                failure = "Could not play this part.";
                recoverable = false;
                wantsPlay = false;
                publish(false);
            }
        });
        controls = new MediaSessionCompat(this, "SonalitAnywhere");
        controls.setCallback(new MediaSessionCompat.Callback() {
            @Override public void onPlay() { play(); }
            @Override public void onPause() { pause(); }
            @Override public void onStop() { closeRead(); }
            @Override public void onSeekTo(long ms) { player.seekTo(ms); }
            @Override public void onSkipToPrevious() { player.seekToPreviousMediaItem(); }
            @Override public void onSkipToNext() { player.seekToNextMediaItem(); }
            @Override public void onSetPlaybackSpeed(float rate) { if (rate >= 0.8f && rate <= 2f) player.setPlaybackSpeed(rate); }
            @Override public void onCustomAction(String action, android.os.Bundle extras) {
                if ("stop".equals(action)) closeRead();
            }
        });
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        String action = intent == null ? null : intent.getAction();
        if (action == null) {
            if (!starts.awaitingDelivery() && stream == null && !loading && failure == null) stopSelf(id);
            return START_NOT_STICKY;
        }
        if (!START_READ.equals(action)) {
            if (stream == null && !loading && failure == null) {
                if (!starts.awaitingDelivery()) {
                    removeNotification();
                    stopSelf(id);
                }
                return START_NOT_STICKY;
            }
            switch (action) {
                case "play" -> play();
                case "pause" -> pause();
                case "stop" -> closeRead();
                default -> { }
            }
            return START_NOT_STICKY;
        }
        Source source = starts.deliver();
        if (source == null) {
            if (stream == null && !loading && failure == null) {
                // A canceled start still owes Android a foreground promotion. Do not activate
                // media controls or pause the audiobook just to satisfy that contract.
                promote(new NotificationCompat.Builder(this, CHANNEL).setSmallIcon(android.R.drawable.ic_media_play)
                    .setContentTitle("Sonalit Anywhere").setVisibility(NotificationCompat.VISIBILITY_PRIVATE).build());
                if (!starts.awaitingDelivery()) {
                    removeNotification();
                    stopSelf(id);
                }
            }
            return START_NOT_STICKY;
        }
        reset();
        replay = new ReaderReplay(replayRoot);
        wantsPlay = true;
        loading = true;
        timing = new ReaderTiming(this, source.actionMs());
        controls.setActive(true);
        publish(true);
        if (!wantsPlay) return START_NOT_STICKY;
        int tag = generation;
        pauseBook();
        worker.execute(() -> {
            try {
                String text = source.link() ? readLink(source.value(), tag) : source.value();
                ReaderStream next = new ReaderStream(api, text);
                main.post(() -> {
                    if (tag != generation) return;
                    loading = false;
                    if (!next.hasNext()) { fail("No readable text.", false); return; }
                    if (timing != null) timing.extracted();
                    stream = next;
                    hasNext = true;
                    publish(false);
                    fill();
                });
            } catch (Exception error) {
                String message = error instanceof ReaderStream.ReaderError ? error.getMessage()
                    : source.link() ? "Could not read this public link. Paste the text instead." : "Could not prepare this text.";
                main.post(() -> { if (tag == generation) { loading = false; fail(message, false); } });
            }
        });
        return START_NOT_STICKY;
    }

    private String readLink(String url, int tag) throws Exception {
        Call call = api.call("article", "POST", new JSONObject().put("url", url.trim()), false);
        extraction = call;
        if (generation != tag) call.cancel();
        try (Response response = call.execute()) {
            if (response.code() == 401) {
                api.rejected(call);
                throw ReaderStream.httpFailure(401);
            }
            if (!response.isSuccessful() || response.body() == null) throw new java.io.IOException();
            return response.body().string();
        } finally { extraction = null; }
    }

    private void pause() { wantsPlay = false; player.pause(); publish(false); }

    private void play() {
        if (stream == null && !loading) return;
        if (failure != null) {
            if (!recoverable) return;
            failure = null;
        }
        wantsPlay = true;
        publish(true);
        if (wantsPlay) pauseBook();
    }

    private void pauseBook() {
        PlaybackKeepAliveService.suspendForReader(this);
        bookPaused = false;
        int attempt = ++handoff;
        MainActivity.pauseForReader(() -> {
            if (attempt != handoff) return;
            bookPaused = true;
            if (!wantsPlay) return;
            if (player.getMediaItemCount() > 0) {
                if (player.getPlaybackState() == Player.STATE_ENDED && !hasNext) player.seekTo(0, 0);
                player.play();
            }
            fill();
        });
        main.postDelayed(() -> {
            if (attempt != handoff || bookPaused || !wantsPlay) return;
            wantsPlay = false;
            fail("Could not pause audiobook playback. Tap Play to retry.", true);
        }, 5_000L);
    }

    private void settleEnd() {
        if (player.getPlaybackState() == Player.STATE_ENDED && (!hasNext || failure != null)) wantsPlay = false;
    }

    private void fail(String message, boolean retry) {
        failure = message;
        recoverable = retry;
        if (player.getMediaItemCount() == 0 || player.getPlaybackState() == Player.STATE_ENDED) wantsPlay = false;
        publish(false);
    }

    private void fill() {
        main.removeCallbacks(tick);
        if (!wantsPlay || !bookPaused || loading || stream == null || failure != null || !hasNext) return;
        if (nextIndex > newestSentence || player.getMediaItemCount() == 0) {
            int item = player.getCurrentMediaItemIndex();
            int sentence = player.getMediaItemCount() == 0 ? -1 : Integer.parseInt(player.getMediaItemAt(item).mediaId);
            if (nextIndex > sentence + 1) {
                double ahead = -player.getCurrentPosition() / 1000.0;
                for (int i = item; i < seconds.size(); i++) ahead += seconds.get(i);
                if (ahead / player.getPlaybackParameters().speed > latency) {
                    main.postDelayed(tick, 350);
                    return;
                }
            }
        }
        ReaderStream read = stream;
        ReaderReplay store = replay;
        int tag = generation;
        loading = true;
        worker.execute(() -> {
            long began = SystemClock.elapsedRealtime();
            try {
                read.next(new ReaderStream.Listener() {
                    @Override public void session(String name) { main.post(() -> { if (tag == generation) voice = name; }); }
                    @Override public void audio(int index, int start, int end, double duration, byte[] bytes) throws IOException {
                        double elapsed = (SystemClock.elapsedRealtime() - began) / 1000.0;
                        File clip = store.save(bytes);
                        main.post(() -> { if (tag == generation) addAudio(index, duration, store, clip, elapsed); });
                    }
                });
                if (!read.hasNext()) read.releaseSource();
                main.post(() -> {
                    if (tag != generation) return;
                    loading = false;
                    nextIndex = read.nextIndex();
                    hasNext = read.hasNext();
                    settleEnd();
                    publish(false);
                    fill();
                });
            } catch (Exception error) {
                boolean retry = !(error instanceof ReaderStream.ReaderError readerError) || readerError.retryable;
                if (!retry) read.releaseSource();
                main.post(() -> {
                    if (tag != generation) return;
                    loading = false;
                    nextIndex = read.nextIndex();
                    hasNext = read.hasNext();
                    if (error instanceof ReaderStream.ReaderError) fail(error.getMessage(), retry);
                    else fail("Audio interrupted. Tap Play to retry.", true);
                });
            }
        });
    }

    private void addAudio(int index, double duration, ReaderReplay store, File clip, double elapsed) {
        if (timing != null) timing.audio();
        newestSentence = index;
        latency = elapsed;
        int existing = player.getMediaItemCount();
        boolean ended = player.getPlaybackState() == Player.STATE_ENDED;
        MediaItem item = new MediaItem.Builder().setMediaId(Integer.toString(index)).setUri("memory:reader").setMimeType("audio/mpeg").build();
        seconds.add(duration);
        player.addMediaSource(new ProgressiveMediaSource.Factory(() -> new ReaderReplayDataSource(store, clip)).createMediaSource(item));
        if (ended) player.seekTo(existing, 0);
        if (ended && !wantsPlay) player.pause();
        if (existing == 0) player.prepare();
        if (wantsPlay && bookPaused) player.play();
        publish(false);
    }

    private PendingIntent action(String name, int id) {
        return PendingIntent.getService(this, id, new Intent(this, ReaderPlayback.class).setAction(name), PendingIntent.FLAG_IMMUTABLE);
    }

    static long clipDurationMs(int item, long playerDurationMs, List<Double> clipSeconds) {
        if (item < 0 || item >= clipSeconds.size()) return 0;
        if (playerDurationMs > 0) return playerDurationMs;
        return Math.round(clipSeconds.get(item) * 1000);
    }

    private void publish(boolean startForeground) {
        boolean ended = player.getPlaybackState() == Player.STATE_ENDED;
        boolean playing = wantsPlay && !ended && (loading || player.getPlayWhenReady());
        boolean buffering = (loading || hasNext) && (ended || player.getPlaybackState() != Player.STATE_READY) && failure == null;
        // ExoPlayer's position and seekTo(ms) are both relative to this clip.
        long durationMs = clipDurationMs(player.getCurrentMediaItemIndex(), player.getDuration(), seconds);
        var metadata = new MediaMetadataCompat.Builder().putString(MediaMetadataCompat.METADATA_KEY_TITLE,
            failure == null ? "Sonalit Anywhere" : failure).putString(MediaMetadataCompat.METADATA_KEY_ARTIST, voice);
        if (durationMs > 0) metadata.putLong(MediaMetadataCompat.METADATA_KEY_DURATION, durationMs);
        controls.setMetadata(metadata.build());
        controls.setPlaybackState(new PlaybackStateCompat.Builder().setActions(PlaybackStateCompat.ACTION_PLAY_PAUSE
            | PlaybackStateCompat.ACTION_PLAY | PlaybackStateCompat.ACTION_PAUSE | PlaybackStateCompat.ACTION_STOP
            | (durationMs > 0 ? PlaybackStateCompat.ACTION_SEEK_TO : 0)
            | PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS | PlaybackStateCompat.ACTION_SKIP_TO_NEXT
            | PlaybackStateCompat.ACTION_SET_PLAYBACK_SPEED)
            .addCustomAction("stop", "Stop", android.R.drawable.ic_menu_close_clear_cancel)
            .setState(buffering && wantsPlay ? PlaybackStateCompat.STATE_BUFFERING : playing ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
                player.getCurrentPosition(), playing ? player.getPlaybackParameters().speed : 0).build());
        var notification = new NotificationCompat.Builder(this, CHANNEL).setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle("Sonalit Anywhere").setContentText(failure != null ? failure : buffering ? "Getting audio ready" : voice)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setOnlyAlertOnce(true)
            .setContentIntent(PendingIntent.getActivity(this, 15, new Intent(this, ReaderActivity.class), PendingIntent.FLAG_IMMUTABLE))
            .setDeleteIntent(action("stop", 13))
            .addAction(playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                playing ? "Pause" : "Play", action(playing ? "pause" : "play", 12))
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop", action("stop", 13))
            .setStyle(new MediaStyle().setMediaSession(controls.getSessionToken()).setShowActionsInCompactView(0, 1)).build();
        if (startForeground && !foreground) {
            if (!promote(notification)) {
                closeRead();
                Toast.makeText(this, "Open Sonalit Anywhere to resume playback.", Toast.LENGTH_LONG).show();
                return;
            }
        } else getSystemService(NotificationManager.class).notify(NOTIFICATION, notification);
        changed();
        main.removeCallbacks(leaveForeground);
        if (!wantsPlay && !loading && foreground) {
            // Keep lock-screen pause/resume working for a normal pause; later
            // leave the notification available without an idle foreground service.
            main.postDelayed(leaveForeground, 10 * 60_000L);
        }
    }

    private void reset() {
        generation++;
        handoff++;
        bookPaused = false;
        main.removeCallbacks(leaveForeground);
        Call fetch = extraction;
        if (fetch != null) fetch.cancel();
        main.removeCallbacks(tick);
        ReaderStream old = stream;
        stream = null;
        timing = null;
        if (old != null) { old.cancel(); CLEANUP.execute(old::delete); }
        wantsPlay = loading = hasNext = recoverable = false;
        failure = null;
        voice = "Sonalit Anywhere";
        nextIndex = 0;
        newestSentence = -1;
        latency = 0;
        seconds.clear();
        player.stop();
        player.clearMediaItems();
        ReaderReplay oldReplay = replay;
        replay = null;
        if (oldReplay != null) {
            oldReplay.invalidate();
            CLEANUP.execute(oldReplay::delete);
        }
    }

    private boolean promote(Notification notification) {
        if (foreground) return true;
        try {
            ServiceCompat.startForeground(this, NOTIFICATION, notification,
                Build.VERSION.SDK_INT >= 29 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK : 0);
            foreground = true;
            return true;
        } catch (RuntimeException blocked) {
            return false;
        }
    }

    private void removeNotification() {
        stopForeground(STOP_FOREGROUND_REMOVE);
        foreground = false;
        getSystemService(NotificationManager.class).cancel(NOTIFICATION);
    }

    private void closeRead() {
        reset();
        controls.setActive(false);
        if (!starts.awaitingDelivery()) {
            removeNotification();
            stopSelf();
        }
        changed();
    }

    @Override public void onDestroy() {
        reset();
        worker.shutdownNow();
        player.release();
        controls.release();
        if (current == this) current = null;
        super.onDestroy();
    }
}
