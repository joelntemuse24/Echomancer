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
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

/**
 * Foreground service (type mediaPlayback) that keeps the app process — and so the
 * WebView that plays the audiobook — alive and unfrozen while the screen is off or
 * the user is in another app. It plays no audio itself; the WebView does.
 */
public class PlaybackKeepAliveService extends Service {
    private static final String TAG = "EchomancerPlayback";
    public static final String ACTION_START = "xyz.echomancer.app.playback.START";
    public static final String ACTION_STOP = "xyz.echomancer.app.playback.STOP";
    private static final String CHANNEL_ID = "echomancer_playback";
    private static final int NOTIFICATION_ID = 1001;

    private static volatile boolean running = false;
    private PowerManager.WakeLock wakeLock;

    public static boolean isRunning() {
        return running;
    }

    /** Start while the app is in the foreground (called when web audio starts playing). */
    public static void start(Context context) {
        if (running) return;
        Intent intent = new Intent(context, PlaybackKeepAliveService.class).setAction(ACTION_START);
        try {
            ContextCompat.startForegroundService(context, intent);
        } catch (RuntimeException e) {
            // Includes ForegroundServiceStartNotAllowedException (API 31+) and SecurityException.
            Log.w(TAG, "Could not start playback keep-alive service", e);
        }
    }

    public static void stop(Context context) {
        if (!running) return;
        try {
            context.stopService(new Intent(context, PlaybackKeepAliveService.class));
        } catch (RuntimeException e) {
            Log.w(TAG, "Could not stop playback keep-alive service", e);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            MainActivity.requestPauseFromNotification();
            shutdown();
            return START_STICKY;
        }
        if (intent == null) {
            // Restarted by the system after a kill (START_STICKY) with no playback state: do not linger.
            shutdown();
            return START_STICKY;
        }
        try {
            createChannel();
            Notification notification = buildNotification();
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
            running = true;
            acquireWakeLock();
        } catch (RuntimeException e) {
            Log.w(TAG, "startForeground failed", e);
            shutdown();
            return START_STICKY;
        }
        return START_STICKY;
    }

    private void shutdown() {
        running = false;
        releaseWakeLock();
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        stopSelf();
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

    private Notification buildNotification() {
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        Intent open = new Intent(this, MainActivity.class)
            .setAction(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(this, 0, open, piFlags);
        Intent stop = new Intent(this, PlaybackKeepAliveService.class).setAction(ACTION_STOP);
        PendingIntent stopIntent = PendingIntent.getService(this, 1, stop, piFlags);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_echomancer)
            .setContentTitle("Echomancer")
            .setContentText("Audio playback active")
            .setContentIntent(contentIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, "Stop", stopIntent)
            .build();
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
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
