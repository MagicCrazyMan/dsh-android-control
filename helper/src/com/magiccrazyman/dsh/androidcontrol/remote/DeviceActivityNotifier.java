package com.magiccrazyman.dsh.androidcontrol.remote;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.widget.Toast;

import com.magiccrazyman.dsh.androidcontrol.MainActivity;
import com.magiccrazyman.dsh.androidcontrol.R;

import androidx.core.app.NotificationCompat;

/**
 * Phone-side feedback for operations triggered through the paired DSH
 * connection:
 *
 * <ul>
 *   <li>One-shot actions (screenshot, UI tree, app launch, shell, file
 *       access, screen settings) show a short Toast.</li>
 *   <li>Continuous video/image observation is merged into one ongoing
 *       notification. On Android 16+ it requests promotion so ColorOS can
 *       render it as a Live Update / 流体云; older systems keep the normal
 *       ongoing notification until the last stream ends.</li>
 *   <li>Frequent remote-control operations (tap/swipe/key/text and the scrcpy
 *       control stream) call nothing here, so they stay silent.</li>
 * </ul>
 *
 * All methods are safe to call from RPC worker threads.
 */
public final class DeviceActivityNotifier {
    static final String CHANNEL_ID = "dsh_activity";
    /** Unified observation reminder; also promoted to a Live Update on Android 16+. */
    static final int NOTIFICATION_ID_OBSERVATION = 17334;
    /** Legacy per-stream ids kept so upgrades can clear notifications left by older helper versions. */
    static final int NOTIFICATION_ID_IMAGE_STREAM = 17331;
    static final int NOTIFICATION_ID_VIDEO_STREAM = 17332;
    /** Suppress identical back-to-back toasts (for example, rapid screenshot calls). */
    private static final long DUPLICATE_TOAST_WINDOW_MS = 1_500L;
    /** Recording-style red accent for the observation notification and live-update chip. */
    private static final int OBSERVATION_COLOR = 0xFFFF3B30;

    private final Context context;
    private final NotificationManager notificationManager;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Object lock = new Object();
    private final DeviceStreamState streams = new DeviceStreamState();

    private String lastToast = "";
    private long lastToastAt;

    private final Runnable clearInferredImageStream = new Runnable() {
        @Override
        public void run() {
            boolean cleared;
            synchronized (lock) {
                if (!streams.hasInferredImage()) return;
                cleared = streams.clearInferredIfIdle(
                        SystemClock.elapsedRealtime(), DeviceStreamState.CAPTURE_STREAM_IDLE_MS);
                if (!cleared) scheduleInferredClearLocked();
            }
            if (cleared) renderObservation();
        }
    };

    private final Runnable observationTimerTick = new Runnable() {
        @Override
        public void run() {
            renderObservation();
        }
    };

    public DeviceActivityNotifier(Context context) {
        this.context = context.getApplicationContext();
        this.notificationManager =
                (NotificationManager) this.context.getSystemService(Context.NOTIFICATION_SERVICE);
        createChannel();
    }

    /** Show a short Toast describing a one-shot triggered action. */
    public void toast(String text) {
        if (text == null || text.trim().isEmpty()) return;
        String message = text.trim();
        synchronized (lock) {
            long now = SystemClock.elapsedRealtime();
            if (message.equals(lastToast) && now - lastToastAt < DUPLICATE_TOAST_WINDOW_MS) return;
            lastToast = message;
            lastToastAt = now;
        }
        mainHandler.post(() -> {
            try {
                Toast.makeText(context, message, Toast.LENGTH_SHORT).show();
            } catch (RuntimeException ignored) {
                // Toast can be suppressed by some ROM policies; never break the RPC.
            }
        });
    }

    /**
     * Record one screen.capture RPC. When the Host explicitly marks an image
     * stream via screen.mirror this is silent; otherwise a burst of rapid
     * captures is treated as an image stream (compatibility with older Hosts),
     * and an isolated capture shows the screenshot Toast.
     */
    public void onScreenCapture() {
        DeviceStreamState.CaptureOutcome outcome;
        synchronized (lock) {
            outcome = streams.onScreenCapture(SystemClock.elapsedRealtime());
            if (outcome == DeviceStreamState.CaptureOutcome.KEPT_INFERRED
                    || outcome == DeviceStreamState.CaptureOutcome.INFERRED_ACTIVATED) {
                scheduleInferredClearLocked();
            }
        }
        if (outcome == DeviceStreamState.CaptureOutcome.INFERRED_ACTIVATED) {
            renderObservation();
        } else if (outcome == DeviceStreamState.CaptureOutcome.TOAST) {
            toast(DeviceNoticeFormatter.screenshot());
        }
    }

    /** Explicit image-stream lifecycle from the Host's screen.mirror RPC. */
    public void setImageStream(boolean active) {
        synchronized (lock) {
            streams.setExplicitImage(active);
            mainHandler.removeCallbacks(clearInferredImageStream);
        }
        renderObservation();
    }

    /** Show/refresh the ongoing observation notification for one scrcpy session. */
    public void videoStreamStarted(String scid, String detail) {
        boolean changed;
        synchronized (lock) {
            changed = streams.videoStarted(scid, detail);
        }
        if (changed) renderObservation();
    }

    /** Remove one scrcpy session; the notification disappears with the last active stream. */
    public void videoStreamStopped(String scid) {
        boolean changed;
        synchronized (lock) {
            changed = streams.videoStopped(scid);
        }
        if (changed) renderObservation();
    }

    /** Clear every transient stream notification (service stop/unpair/exit). */
    public void clearStreams() {
        synchronized (lock) {
            streams.reset();
            mainHandler.removeCallbacks(clearInferredImageStream);
            mainHandler.removeCallbacks(observationTimerTick);
        }
        cancelAllStreamNotifications();
    }

    /** Cancel stream reminders left behind by a previous process (safe before service start). */
    public static void clearStale(Context context) {
        NotificationManager manager =
                (NotificationManager) context.getApplicationContext().getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        try {
            manager.cancel(NOTIFICATION_ID_VIDEO_STREAM);
            manager.cancel(NOTIFICATION_ID_IMAGE_STREAM);
            manager.cancel(NOTIFICATION_ID_OBSERVATION);
        } catch (RuntimeException ignored) {
            // Best effort cleanup only.
        }
    }

    private void scheduleInferredClearLocked() {
        mainHandler.removeCallbacks(clearInferredImageStream);
        mainHandler.postDelayed(clearInferredImageStream, DeviceStreamState.CAPTURE_STREAM_IDLE_MS);
    }

    /**
     * Render the single merged observation notification from the current state.
     * The state snapshot and notification post are serialized under the same
     * lock so a late render can never overwrite a newer state.
     */
    private void renderObservation() {
        if (notificationManager == null) return;
        synchronized (lock) {
            streams.syncSession(System.currentTimeMillis());
            DeviceStreamState.Snapshot snapshot = streams.snapshot();
            if (!snapshot.videoActive && !snapshot.imageActive) {
                mainHandler.removeCallbacks(observationTimerTick);
                cancelNotification(NOTIFICATION_ID_OBSERVATION);
                return;
            }
            if (Build.VERSION.SDK_INT >= 33
                    && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                mainHandler.removeCallbacks(observationTimerTick);
                return;
            }
            try {
                Intent open = new Intent(context, MainActivity.class)
                        .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                PendingIntent openIntent = PendingIntent.getActivity(
                        context, 3, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                long elapsedMs = Math.max(0L, System.currentTimeMillis() - snapshot.startedAtWallMs);
                Notification notification = buildStandardObservation(snapshot, openIntent, elapsedMs);
                notificationManager.notify(NOTIFICATION_ID_OBSERVATION, notification);
                mainHandler.removeCallbacks(observationTimerTick);
                mainHandler.postDelayed(observationTimerTick, 1000L - (elapsedMs % 1000L));
            } catch (RuntimeException ignored) {
                // Permission/ROM policy can reject the notification; the RPC still succeeds.
            }
        }
    }

    private Notification buildStandardObservation(DeviceStreamState.Snapshot snapshot, PendingIntent openIntent, long elapsedMs) {
        String title = DeviceNoticeFormatter.observationTitle(snapshot.videoActive, snapshot.imageActive);
        String summary = DeviceNoticeFormatter.videoStreamSummary(snapshot.videoDetail, snapshot.videoCount);
        String text = DeviceNoticeFormatter.observationBody(
                snapshot.videoActive, summary, snapshot.imageActive, elapsedMs);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_logo)
                .setContentTitle(title)
                .setContentText(text)
                .setContentIntent(openIntent)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setColor(OBSERVATION_COLOR)
                .setShowWhen(false)
                .setShortCriticalText(DeviceNoticeFormatter.elapsedTimer(elapsedMs));
        try {
            builder.setRequestPromotedOngoing(true);
        } catch (LinkageError | RuntimeException ignored) {
            // Base Android 16/ROMs without the promotion pipeline keep the normal notification.
        }
        return builder.build();
    }

    private void cancelAllStreamNotifications() {
        cancelNotification(NOTIFICATION_ID_OBSERVATION);
        cancelNotification(NOTIFICATION_ID_IMAGE_STREAM);
        cancelNotification(NOTIFICATION_ID_VIDEO_STREAM);
    }

    private void cancelNotification(int id) {
        if (notificationManager == null) return;
        try {
            notificationManager.cancel(id);
        } catch (RuntimeException ignored) {
            // Nothing to cancel.
        }
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || notificationManager == null) return;
        if (notificationManager.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "DSH 操作与流提醒", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("视频流、图片流进行中的常驻观察提醒");
        channel.setShowBadge(false);
        channel.enableVibration(false);
        channel.setSound(null, null);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        notificationManager.createNotificationChannel(channel);
    }
}
