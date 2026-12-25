package xyz.echomancer.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.util.Log;
import android.view.KeyEvent;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import androidx.media.AudioAttributesCompat;
import androidx.media.AudioFocusRequestCompat;
import androidx.media.AudioManagerCompat;
import androidx.media.app.NotificationCompat.MediaStyle;
import androidx.media.session.MediaButtonReceiver;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Foreground media service for the Capacitor WebView player.
 *
 * Android WebView does not publish {@code navigator.mediaSession} to the
 * system lock screen, so this service owns a {@link MediaSessionCompat} and a
 * MediaStyle notification. Audio still plays in the WebView; transport
 * buttons are forwarded back into the page.
 */
public class PlaybackKeepAliveService extends Service {
    private static final String TAG = "EchomancerPlayback";
    public static final String ACTION_START = "xyz.echomancer.app.playback.START";
    public static final String ACTION_STOP = "xyz.echomancer.app.playback.STOP";
    public static final String ACTION_DISMISS = "xyz.echomancer.app.playback.DISMISS";
    public static final String ACTION_PLAY = "xyz.echomancer.app.playback.PLAY";
    public static final String ACTION_PAUSE = "xyz.echomancer.app.playback.PAUSE";
    public static final String ACTION_REWIND_15 = "xyz.echomancer.app.playback.REWIND_15";
    public static final String ACTION_FORWARD_15 = "xyz.echomancer.app.playback.FORWARD_15";
    public static final String ACTION_PREVIOUS = "xyz.echomancer.app.playback.PREVIOUS";
    public static final String ACTION_NEXT = "xyz.echomancer.app.playback.NEXT";
    public static final String ACTION_SYNC = "xyz.echomancer.app.playback.SYNC";

    private static final String CHANNEL_ID = "echomancer_playback";
    private static final int NOTIFICATION_ID = 1001;
    private static final int SKIP_SECONDS = 15;
    private static final int ARTWORK_MAX_BYTES = 1_500_000;
    private static final int ARTWORK_MAX_EDGE = 512;
    private static final int CONNECT_TIMEOUT_MS = 4000;
    private static final int READ_TIMEOUT_MS = 4000;

    private static final Object SNAPSHOT_LOCK = new Object();
    private static volatile boolean running = false;
    private static volatile boolean sessionActive = false;
    private static volatile boolean fallbackPlaying = false;
    private static volatile String playbackState = "none";
    private static String metaTitle = "Echomancer";
    private static String metaArtist = "";
    private static String metaAlbum = "";
    private static String metaArtworkUrl = "";
    private static double durationSec = 0;
    private static double positionSec = 0;
    private static double playbackRate = 1;
    private static WeakReference<PlaybackKeepAliveService> instance = new WeakReference<>(null);

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService artworkExecutor = Executors.newSingleThreadExecutor();
    private PowerManager.WakeLock wakeLock;
    private MediaSessionCompat mediaSession;
    private AudioManager audioManager;
    private AudioFocusRequestCompat focusRequest;
    private boolean resumeOnFocusGain = false;
    private boolean holdingFocus = false;
    private boolean noisyRegistered = false;
    private boolean foreground = false;
    private String loadedArtworkUrl = "";
    private Bitmap artworkBitmap;
    private Bitmap fallbackArtwork;

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null || !AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                return;
            }
            if ("playing".equals(playbackState)) {
                resumeOnFocusGain = false;
                MainActivity.requestMediaAction("pause", 0);
            }
        }
    };

    private final MediaSessionCompat.Callback sessionCallback = new MediaSessionCompat.Callback() {
        @Override
        public void onPlay() {
            MainActivity.requestMediaAction("play", 0);
        }

        @Override
        public void onPause() {
            resumeOnFocusGain = false;
            MainActivity.requestMediaAction("pause", 0);
        }

        @Override
        public void onStop() {
            resumeOnFocusGain = false;
            MainActivity.requestMediaAction("pause", 0);
            clearSession(PlaybackKeepAliveService.this);
        }

        @Override
        public void onSeekTo(long pos) {
            MainActivity.requestMediaAction("seekto", Math.max(0, pos) / 1000.0);
        }

        @Override
        public void onRewind() {
            MainActivity.requestMediaAction("seekbackward", SKIP_SECONDS);
        }

        @Override
        public void onFastForward() {
            MainActivity.requestMediaAction("seekforward", SKIP_SECONDS);
        }

        @Override
        public void onSkipToPrevious() {
            MainActivity.requestMediaAction("previoustrack", 0);
        }

        @Override
        public void onSkipToNext() {
            MainActivity.requestMediaAction("nexttrack", 0);
        }

        @Override
        public void onCustomAction(String action, android.os.Bundle extras) {
            if (ACTION_REWIND_15.equals(action)) {
                onRewind();
            } else if (ACTION_FORWARD_15.equals(action)) {
                onFastForward();
            }
        }

        @Override
        public boolean onMediaButtonEvent(Intent mediaButtonEvent) {
            if (mediaButtonEvent == null) return super.onMediaButtonEvent(null);
            KeyEvent event = mediaButtonEvent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
            if (event != null && event.getAction() == KeyEvent.ACTION_DOWN) {
                int code = event.getKeyCode();
                if (code == KeyEvent.KEYCODE_MEDIA_PLAY) {
                    onPlay();
                    return true;
                }
                if (code == KeyEvent.KEYCODE_MEDIA_PAUSE) {
                    onPause();
                    return true;
                }
                if (code == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE || code == KeyEvent.KEYCODE_HEADSETHOOK) {
                    if ("playing".equals(playbackState)) onPause();
                    else onPlay();
                    return true;
                }
                if (code == KeyEvent.KEYCODE_MEDIA_STOP) {
                    onStop();
                    return true;
                }
                if (code == KeyEvent.KEYCODE_MEDIA_NEXT) {
                    onSkipToNext();
                    return true;
                }
                if (code == KeyEvent.KEYCODE_MEDIA_PREVIOUS) {
                    onSkipToPrevious();
                    return true;
                }
                if (code == KeyEvent.KEYCODE_MEDIA_REWIND) {
                    onRewind();
                    return true;
                }
                if (code == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD) {
                    onFastForward();
                    return true;
                }
            }
            return super.onMediaButtonEvent(mediaButtonEvent);
        }
    };

    public static boolean isRunning() {
        return running;
    }

    public static boolean isSessionActive() {
        return sessionActive;
    }

    /** Start while the app is in the foreground (called when web audio starts playing). */
    public static void start(Context context) {
        if (sessionActive) {
            sync(context);
            return;
        }
        fallbackPlaying = true;
        startService(context, ACTION_START);
    }

    public static void stop(Context context) {
        clearSession(context);
    }

    public static void setMetadata(
        Context context,
        String title,
        String artist,
        String album,
        String artworkUrl
    ) {
        synchronized (SNAPSHOT_LOCK) {
            metaTitle = title == null || title.isEmpty() ? "Echomancer" : title;
            metaArtist = artist == null ? "" : artist;
            metaAlbum = album == null ? "" : album;
            metaArtworkUrl = artworkUrl == null ? "" : artworkUrl;
            sessionActive = true;
            if ("none".equals(playbackState)) playbackState = "paused";
        }
        startService(context, ACTION_SYNC);
    }

    public static void setPlaybackState(Context context, String state) {
        if ("none".equals(state)) {
            clearSession(context);
            return;
        }
        synchronized (SNAPSHOT_LOCK) {
            playbackState = state;
            sessionActive = true;
        }
        startService(context, ACTION_SYNC);
    }

    public static void setPositionState(
        Context context,
        double duration,
        double position,
        double rate
    ) {
        synchronized (SNAPSHOT_LOCK) {
            durationSec = duration;
            positionSec = position;
            playbackRate = rate;
        }
        PlaybackKeepAliveService service = instance.get();
        if (service != null) {
            service.handler.post(service::publishPlaybackState);
        }
    }

    public static void clearSession(Context context) {
        synchronized (SNAPSHOT_LOCK) {
            sessionActive = false;
            fallbackPlaying = false;
            playbackState = "none";
            durationSec = 0;
            positionSec = 0;
            playbackRate = 1;
        }
        PlaybackKeepAliveService service = instance.get();
        if (service != null) {
            service.handler.post(service::shutdown);
            return;
        }
        if (!running) return;
        try {
            context.stopService(new Intent(context, PlaybackKeepAliveService.class));
        } catch (RuntimeException e) {
            Log.w(TAG, "Could not stop playback keep-alive service", e);
        }
    }

    private static void sync(Context context) {
        startService(context, ACTION_SYNC);
    }

    private static void startService(Context context, String action) {
        Intent intent = new Intent(context, PlaybackKeepAliveService.class).setAction(action);
        try {
            ContextCompat.startForegroundService(context, intent);
        } catch (RuntimeException e) {
            // Includes ForegroundServiceStartNotAllowedException (API 31+) and SecurityException.
            Log.w(TAG, "Could not start playback keep-alive service", e);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = new WeakReference<>(this);
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        fallbackArtwork = decodeLauncher();
        ensureSession();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (intent == null) {
            // Restarted by the system after a kill (START_STICKY) with no playback state: do not linger.
            shutdown();
            return START_STICKY;
        }
        if (ACTION_STOP.equals(action) || ACTION_DISMISS.equals(action)) {
            if (ACTION_STOP.equals(action)) {
                MainActivity.requestMediaAction("pause", 0);
            }
            shutdown();
            return START_STICKY;
        }
        if (Intent.ACTION_MEDIA_BUTTON.equals(action) && mediaSession != null) {
            MediaButtonReceiver.handleIntent(mediaSession, intent);
            return START_STICKY;
        }
        if (ACTION_PLAY.equals(action)) {
            sessionCallback.onPlay();
        } else if (ACTION_PAUSE.equals(action)) {
            sessionCallback.onPause();
        } else if (ACTION_REWIND_15.equals(action)) {
            sessionCallback.onRewind();
        } else if (ACTION_FORWARD_15.equals(action)) {
            sessionCallback.onFastForward();
        } else if (ACTION_PREVIOUS.equals(action)) {
            sessionCallback.onSkipToPrevious();
        } else if (ACTION_NEXT.equals(action)) {
            sessionCallback.onSkipToNext();
        }

        try {
            createChannel();
            ensureSession();
            applySnapshot();
            running = sessionActive || fallbackPlaying;
        } catch (RuntimeException e) {
            Log.w(TAG, "startForeground failed", e);
            shutdown();
            return START_STICKY;
        }
        return START_STICKY;
    }

    private void applySnapshot() {
        if (sessionActive && !"none".equals(playbackState)) {
            publishMetadata();
            publishPlaybackState();
            Notification notification = buildNotification();
            if ("playing".equals(playbackState)) {
                enterPlaying(notification);
            } else {
                enterPaused(notification);
            }
            maybeLoadArtwork();
            return;
        }
        if (fallbackPlaying) {
            playbackState = "playing";
            publishMetadata();
            publishPlaybackState();
            enterPlaying(buildNotification());
            return;
        }
        shutdown();
    }

    private void enterPlaying(Notification notification) {
        startForegroundInternal(notification);
        acquireWakeLock();
        requestFocus();
        registerNoisy();
    }

    private void enterPaused(Notification notification) {
        // Android requires startForeground shortly after startForegroundService,
        // even if we immediately detach so a paused card can stay visible.
        if (!foreground) {
            startForegroundInternal(notification);
        }
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH);
        foreground = false;
        releaseWakeLock();
        unregisterNoisy();
        if (!resumeOnFocusGain) {
            abandonFocus();
        }
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIFICATION_ID, notification);
    }

    private void startForegroundInternal(Notification notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
        foreground = true;
    }

    private void shutdown() {
        running = false;
        sessionActive = false;
        fallbackPlaying = false;
        playbackState = "none";
        resumeOnFocusGain = false;
        releaseWakeLock();
        unregisterNoisy();
        abandonFocus();
        if (mediaSession != null) {
            mediaSession.setActive(false);
            mediaSession.release();
            mediaSession = null;
        }
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        foreground = false;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.cancel(NOTIFICATION_ID);
        stopSelf();
    }

    private void ensureSession() {
        if (mediaSession != null) return;
        mediaSession = new MediaSessionCompat(this, "EchomancerPlayback");
        mediaSession.setFlags(
            MediaSessionCompat.FLAG_HANDLES_MEDIA_BUTTONS
                | MediaSessionCompat.FLAG_HANDLES_TRANSPORT_CONTROLS
        );
        mediaSession.setCallback(sessionCallback, handler);
        Intent open = contentIntent();
        mediaSession.setSessionActivity(
            PendingIntent.getActivity(
                this,
                0,
                open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            )
        );
        mediaSession.setActive(true);
    }

    private void publishMetadata() {
        if (mediaSession == null) return;
        String title;
        String artist;
        String album;
        double duration;
        synchronized (SNAPSHOT_LOCK) {
            title = metaTitle;
            artist = metaArtist;
            album = metaAlbum;
            duration = durationSec;
        }
        MediaMetadataCompat.Builder builder = new MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
            .putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_TITLE, title);
        if (!artist.isEmpty()) {
            builder.putString(MediaMetadataCompat.METADATA_KEY_ARTIST, artist);
            builder.putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE, artist);
        }
        if (!album.isEmpty()) {
            builder.putString(MediaMetadataCompat.METADATA_KEY_ALBUM, album);
        }
        if (duration > 0) {
            builder.putLong(MediaMetadataCompat.METADATA_KEY_DURATION, Math.round(duration * 1000.0));
        }
        Bitmap art = artworkBitmap != null ? artworkBitmap : fallbackArtwork;
        if (art != null) {
            builder.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, art);
            builder.putBitmap(MediaMetadataCompat.METADATA_KEY_DISPLAY_ICON, art);
        }
        mediaSession.setMetadata(builder.build());
        mediaSession.setActive(true);
    }

    private void publishPlaybackState() {
        if (mediaSession == null) return;
        String state;
        double position;
        double rate;
        synchronized (SNAPSHOT_LOCK) {
            state = playbackState;
            position = positionSec;
            rate = playbackRate;
        }
        int playback = PlaybackStateCompat.STATE_PAUSED;
        if ("playing".equals(state)) playback = PlaybackStateCompat.STATE_PLAYING;
        else if ("none".equals(state)) playback = PlaybackStateCompat.STATE_STOPPED;
        long actions =
            PlaybackStateCompat.ACTION_PLAY
                | PlaybackStateCompat.ACTION_PAUSE
                | PlaybackStateCompat.ACTION_PLAY_PAUSE
                | PlaybackStateCompat.ACTION_STOP
                | PlaybackStateCompat.ACTION_SEEK_TO
                | PlaybackStateCompat.ACTION_REWIND
                | PlaybackStateCompat.ACTION_FAST_FORWARD
                | PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS
                | PlaybackStateCompat.ACTION_SKIP_TO_NEXT;
        PlaybackStateCompat playbackStateCompat = new PlaybackStateCompat.Builder()
            .setActions(actions)
            .setState(playback, Math.max(0, Math.round(position * 1000.0)), (float) (rate > 0 ? rate : 1))
            .addCustomAction(
                new PlaybackStateCompat.CustomAction.Builder(
                    ACTION_REWIND_15,
                    "Rewind 15 seconds",
                    R.drawable.ic_media_rewind
                ).build()
            )
            .addCustomAction(
                new PlaybackStateCompat.CustomAction.Builder(
                    ACTION_FORWARD_15,
                    "Forward 15 seconds",
                    R.drawable.ic_media_forward
                ).build()
            )
            .build();
        mediaSession.setPlaybackState(playbackStateCompat);
    }

    private void maybeLoadArtwork() {
        final String url;
        synchronized (SNAPSHOT_LOCK) {
            url = metaArtworkUrl;
        }
        if (url.isEmpty() || url.equals(loadedArtworkUrl)) return;
        artworkExecutor.execute(() -> {
            Bitmap decoded = downloadArtwork(url);
            handler.post(() -> {
                String current;
                synchronized (SNAPSHOT_LOCK) {
                    current = metaArtworkUrl;
                }
                if (!url.equals(current) || decoded == null) return;
                artworkBitmap = decoded;
                loadedArtworkUrl = url;
                publishMetadata();
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null && sessionActive) {
                    nm.notify(NOTIFICATION_ID, buildNotification());
                }
            });
        });
    }

    private Bitmap downloadArtwork(String artworkUrl) {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(artworkUrl);
            if (!"https".equals(url.getProtocol())) return null;
            connection = (HttpURLConnection) url.openConnection();
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(READ_TIMEOUT_MS);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestProperty("Accept", "image/*");
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) return null;
            InputStream in = connection.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int read;
            int total = 0;
            try {
                while ((read = in.read(buf)) != -1) {
                    total += read;
                    if (total > ARTWORK_MAX_BYTES) return null;
                    out.write(buf, 0, read);
                }
            } finally {
                try {
                    in.close();
                } catch (Exception ignored) {
                }
            }
            byte[] bytes = out.toByteArray();
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
            int sample = 1;
            int edge = Math.max(bounds.outWidth, bounds.outHeight);
            while (edge / sample > ARTWORK_MAX_EDGE) sample *= 2;
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inSampleSize = Math.max(1, sample);
            return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
        } catch (Exception e) {
            Log.w(TAG, "Artwork download failed", e);
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private Bitmap decodeLauncher() {
        try {
            return BitmapFactory.decodeResource(getResources(), R.mipmap.ic_launcher);
        } catch (RuntimeException e) {
            return null;
        }
    }

    private void requestFocus() {
        if (audioManager == null || holdingFocus) return;
        AudioAttributesCompat attrs = new AudioAttributesCompat.Builder()
            .setUsage(AudioAttributesCompat.USAGE_MEDIA)
            .setContentType(AudioAttributesCompat.CONTENT_TYPE_SPEECH)
            .build();
        focusRequest = new AudioFocusRequestCompat.Builder(AudioManagerCompat.AUDIOFOCUS_GAIN)
            .setAudioAttributes(attrs)
            .setWillPauseWhenDucked(true)
            .setOnAudioFocusChangeListener(this::onAudioFocusChange, handler)
            .build();
        int result = AudioManagerCompat.requestAudioFocus(audioManager, focusRequest);
        holdingFocus = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
    }

    private void abandonFocus() {
        if (audioManager == null || focusRequest == null || !holdingFocus) {
            holdingFocus = false;
            return;
        }
        try {
            AudioManagerCompat.abandonAudioFocusRequest(audioManager, focusRequest);
        } catch (RuntimeException ignored) {
        }
        holdingFocus = false;
    }

    private void onAudioFocusChange(int change) {
        if (change == AudioManager.AUDIOFOCUS_LOSS) {
            resumeOnFocusGain = false;
            holdingFocus = false;
            if ("playing".equals(playbackState)) {
                MainActivity.requestMediaAction("pause", 0);
            }
            return;
        }
        if (
            change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT
                || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK
        ) {
            if ("playing".equals(playbackState)) {
                resumeOnFocusGain = true;
                MainActivity.requestMediaAction("pause", 0);
            }
            return;
        }
        if (change == AudioManager.AUDIOFOCUS_GAIN && resumeOnFocusGain) {
            resumeOnFocusGain = false;
            MainActivity.requestMediaAction("play", 0);
        }
    }

    private void registerNoisy() {
        if (noisyRegistered) return;
        IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(noisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(noisyReceiver, filter);
        }
        noisyRegistered = true;
    }

    private void unregisterNoisy() {
        if (!noisyRegistered) return;
        try {
            unregisterReceiver(noisyReceiver);
        } catch (RuntimeException ignored) {
        }
        noisyRegistered = false;
    }

    private void acquireWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) return;
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm == null) return;
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Echomancer:playback");
        wakeLock.setReferenceCounted(false);
        // Safety timeout so a missed stop can never hold the CPU awake indefinitely.
        wakeLock.acquire(6 * 60 * 60 * 1000L);
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            try {
                wakeLock.release();
            } catch (RuntimeException ignored) {
            }
        }
        wakeLock = null;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null || nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            "Audiobook playback",
            NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("Keeps Echomancer audiobooks playing with the screen off");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    private Intent contentIntent() {
        return new Intent(this, MainActivity.class)
            .setAction(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
    }

    private PendingIntent serviceIntent(int requestCode, String action) {
        Intent intent = new Intent(this, PlaybackKeepAliveService.class).setAction(action);
        return PendingIntent.getService(
            this,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private Notification buildNotification() {
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent open = PendingIntent.getActivity(this, 0, contentIntent(), piFlags);
        PendingIntent dismiss = serviceIntent(6, ACTION_DISMISS);
        boolean playing = "playing".equals(playbackState);
        String title;
        String artist;
        synchronized (SNAPSHOT_LOCK) {
            title = metaTitle;
            artist = metaArtist;
        }
        Bitmap art = artworkBitmap != null ? artworkBitmap : fallbackArtwork;

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_echomancer)
            .setContentTitle(title)
            .setContentText(artist.isEmpty() ? "Audiobook" : artist)
            .setContentIntent(open)
            .setDeleteIntent(dismiss)
            .setOngoing(playing)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(R.drawable.ic_media_rewind, "Rewind 15 seconds", serviceIntent(1, ACTION_REWIND_15))
            .addAction(
                playing ? R.drawable.ic_media_pause : R.drawable.ic_media_play,
                playing ? "Pause" : "Play",
                serviceIntent(2, playing ? ACTION_PAUSE : ACTION_PLAY)
            )
            .addAction(R.drawable.ic_media_forward, "Forward 15 seconds", serviceIntent(3, ACTION_FORWARD_15))
            .addAction(R.drawable.ic_media_previous, "Previous", serviceIntent(4, ACTION_PREVIOUS))
            .addAction(R.drawable.ic_media_next, "Next", serviceIntent(5, ACTION_NEXT));
        if (art != null) builder.setLargeIcon(art);
        if (mediaSession != null) {
            builder.setStyle(
                new MediaStyle()
                    .setMediaSession(mediaSession.getSessionToken())
                    .setShowActionsInCompactView(0, 1, 2)
            );
        }
        return builder.build();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // App swiped away from recents: the WebView goes with it, so stop holding the process.
        shutdown();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        running = false;
        releaseWakeLock();
        unregisterNoisy();
        abandonFocus();
        if (mediaSession != null) {
            mediaSession.setActive(false);
            mediaSession.release();
            mediaSession = null;
        }
        artworkExecutor.shutdownNow();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
