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

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Phone-side feedback for operations triggered through the paired DSH
 * connection:
 *
 * <ul>
 *   <li>One-shot actions (screenshot, UI tree, app launch, shell, file
 *       access, screen settings) show a short Toast.</li>
 *   <li>Continuous video/image streams stay visible as ongoing notifications
 *       in the notification center until the stream is stopped.</li>
 *   <li>Frequent remote-control operations (tap/swipe/key/text and the scrcpy
 *       control stream) call nothing here, so they stay silent.</li>
 * </ul>
 *
 * All methods are safe to call from RPC worker threads.
 */
public final class DeviceActivityNotifier {
    static final String CHANNEL_ID = "dsh_activity";
    static final int NOTIFICATION_ID_IMAGE_STREAM = 17331;
    static final int NOTIFICATION_ID_VIDEO_STREAM = 17332;
    /** Consecutive captures within this window without an explicit mirror signal are treated as an image stream. */
    private static final long CAPTURE_STREAM_GAP_MS = 1_000L;
    /** Number of consecutive rapid captures needed before assuming an image stream. */
    private static final int CAPTURE_STREAM_THRESHOLD = 3;
    /** Inferred image-stream notifications disappear after this much capture silence. */
    private static final long CAPTURE_STREAM_IDLE_MS = 3_000L;
    /** Suppress identical back-to-back toasts (for example, rapid screenshot calls). */
    private static final long DUPLICATE_TOAST_WINDOW_MS = 1_500L;

    private final Context context;
    private final NotificationManager notificationManager;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Object lock = new Object();
    private final Map<String, String> videoStreamDetails = new LinkedHashMap<>();

    private boolean explicitImageStream;
    private boolean inferredImageStream;
    private long lastCaptureAt;
    private int rapidCaptureCount;
    private String lastToast = "";
    private long lastToastAt;

    private final Runnable clearInferredImageStream = new Runnable() {
        @Override
        public void run() {
            boolean clear = false;
            synchronized (lock) {
                if (explicitImageStream || !inferredImageStream) return;
                if (SystemClock.elapsedRealtime() - lastCaptureAt >= CAPTURE_STREAM_IDLE_MS) {
                    inferredImageStream = false;
                    rapidCaptureCount = 0;
                    clear = true;
                } else {
                    scheduleInferredClearLocked();
                }
            }
            if (clear) cancelNotification(NOTIFICATION_ID_IMAGE_STREAM);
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
        boolean showImageNotification = false;
        boolean showToast = false;
        synchronized (lock) {
            if (explicitImageStream) return;
            long now = SystemClock.elapsedRealtime();
            boolean burst = lastCaptureAt > 0 && now - lastCaptureAt <= CAPTURE_STREAM_GAP_MS;
            lastCaptureAt = now;
            rapidCaptureCount = burst ? rapidCaptureCount + 1 : 1;
            if (inferredImageStream) {
                scheduleInferredClearLocked();
                return;
            }
            if (burst && rapidCaptureCount >= CAPTURE_STREAM_THRESHOLD) {
                inferredImageStream = true;
                showImageNotification = true;
                scheduleInferredClearLocked();
            } else {
                showToast = true;
            }
        }
        if (showImageNotification) showImageStream();
        if (showToast) toast(DeviceNoticeFormatter.screenshot());
    }

    /** Explicit image-stream lifecycle from the Host's screen.mirror RPC. */
    public void setImageStream(boolean active) {
        synchronized (lock) {
            explicitImageStream = active;
            inferredImageStream = false;
            lastCaptureAt = 0L;
            rapidCaptureCount = 0;
            mainHandler.removeCallbacks(clearInferredImageStream);
        }
        if (active) showImageStream();
        else cancelNotification(NOTIFICATION_ID_IMAGE_STREAM);
    }

    /** Show/refresh the ongoing video-stream notification for one scrcpy session. */
    public void videoStreamStarted(String scid, String detail) {
        if (scid == null || scid.isEmpty()) return;
        synchronized (lock) {
            videoStreamDetails.put(scid, detail == null ? "" : detail);
        }
        showVideoStream();
    }

    /** Remove one scrcpy session; the notification disappears with the last one. */
    public void videoStreamStopped(String scid) {
        if (scid == null || scid.isEmpty()) return;
        boolean empty;
        synchronized (lock) {
            videoStreamDetails.remove(scid);
            empty = videoStreamDetails.isEmpty();
        }
        if (empty) cancelNotification(NOTIFICATION_ID_VIDEO_STREAM);
        else showVideoStream();
    }

    /** Clear every transient stream notification (service stop/unpair/exit). */
    public void clearStreams() {
        synchronized (lock) {
            videoStreamDetails.clear();
            explicitImageStream = false;
            inferredImageStream = false;
            lastCaptureAt = 0L;
            rapidCaptureCount = 0;
            mainHandler.removeCallbacks(clearInferredImageStream);
        }
        cancelNotification(NOTIFICATION_ID_VIDEO_STREAM);
        cancelNotification(NOTIFICATION_ID_IMAGE_STREAM);
    }

    /** Cancel stream reminders left behind by a previous process (safe before service start). */
    public static void clearStale(Context context) {
        NotificationManager manager =
                (NotificationManager) context.getApplicationContext().getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        try {
            manager.cancel(NOTIFICATION_ID_VIDEO_STREAM);
            manager.cancel(NOTIFICATION_ID_IMAGE_STREAM);
        } catch (RuntimeException ignored) {
            // Best effort cleanup only.
        }
    }

    private void scheduleInferredClearLocked() {
        mainHandler.removeCallbacks(clearInferredImageStream);
        mainHandler.postDelayed(clearInferredImageStream, CAPTURE_STREAM_IDLE_MS);
    }

    private void showImageStream() {
        postNotification(
                NOTIFICATION_ID_IMAGE_STREAM,
                DeviceNoticeFormatter.imageStreamTitle(),
                DeviceNoticeFormatter.imageStreamText());
    }

    private void showVideoStream() {
        String detail = "";
        int count;
        synchronized (lock) {
            if (videoStreamDetails.isEmpty()) return;
            count = videoStreamDetails.size();
            for (String value : videoStreamDetails.values()) detail = value == null ? "" : value;
        }
        String summary = detail;
        if (count > 1) {
            summary = summary.isEmpty() ? "共 " + count + " 路视频流" : summary + " · 共 " + count + " 路";
        }
        postNotification(
                NOTIFICATION_ID_VIDEO_STREAM,
                DeviceNoticeFormatter.videoStreamTitle(),
                DeviceNoticeFormatter.videoStreamText(summary));
    }

    private void postNotification(int id, String title, String text) {
        if (notificationManager == null) return;
        if (Build.VERSION.SDK_INT >= 33
                && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        try {
            Intent open = new Intent(context, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent openIntent = PendingIntent.getActivity(
                    context, 3, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder builder = new Notification.Builder(context, CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_stat_remote)
                    .setContentTitle(title)
                    .setContentText(text)
                    .setContentIntent(openIntent)
                    .setOngoing(true)
                    .setOnlyAlertOnce(true)
                    .setCategory(Notification.CATEGORY_SERVICE)
                    .setVisibility(Notification.VISIBILITY_PUBLIC)
                    .setShowWhen(false);
            notificationManager.notify(id, builder.build());
        } catch (RuntimeException ignored) {
            // Permission/ROM policy can reject the notification; the RPC still succeeds.
        }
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
        channel.setDescription("一次性操作的简短提示，以及视频流、图片流进行中的常驻提醒");
        channel.setShowBadge(false);
        channel.enableVibration(false);
        channel.setSound(null, null);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        notificationManager.createNotificationChannel(channel);
    }
}
