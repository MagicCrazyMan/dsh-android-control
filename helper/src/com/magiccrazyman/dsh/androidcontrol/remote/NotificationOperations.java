package com.magiccrazyman.dsh.androidcontrol.remote;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import com.magiccrazyman.dsh.androidcontrol.MainActivity;
import com.magiccrazyman.dsh.androidcontrol.R;

import org.json.JSONObject;

import java.util.concurrent.atomic.AtomicLong;

/**
 * Native APP-mode notifications explicitly requested by the agent through an
 * authorized device session. Uses the helper app's own POST_NOTIFICATIONS /
 * notification permission and never falls back to Shizuku or shell commands.
 */
final class NotificationOperations {
    static final String CHANNEL_ID = "dsh_agent_notifications";
    static final String CHANNEL_NAME = "DSH 代理通知";
    private static final int NOTIFICATION_ID = 17333;

    private final Context context;
    private final NotificationManager notificationManager;
    private final AtomicLong sequence = new AtomicLong();

    NotificationOperations(Context context) {
        this.context = context.getApplicationContext();
        this.notificationManager =
                (NotificationManager) this.context.getSystemService(Context.NOTIFICATION_SERVICE);
        ensureChannel();
    }

    static boolean hasPermission(Context context) {
        if (Build.VERSION.SDK_INT >= 33
                && context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        NotificationManager manager =
                (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null || !manager.areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = manager.getNotificationChannel(CHANNEL_ID);
            return channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
        }
        return true;
    }

    JSONObject post(JSONObject params) throws Exception {
        AgentNotification message = AgentNotification.parse(params);
        if (!hasPermission(context)) {
            throw new DeviceOperations.Failure(
                    DeviceCapabilities.REASON_NOTIFICATION,
                    "未授予通知权限，请在手机上打开 DSH 助手并允许通知");
        }
        if (notificationManager == null) {
            throw new DeviceOperations.Failure("notification-unavailable", "设备没有可用的通知服务");
        }
        ensureChannel();
        try {
            Intent open = new Intent(context, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent openIntent = PendingIntent.getActivity(
                    context, 4, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder builder = new Notification.Builder(context, CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_stat_remote)
                    .setContentTitle(message.title)
                    .setContentText(message.text)
                    .setStyle(new Notification.BigTextStyle().bigText(message.text))
                    .setContentIntent(openIntent)
                    .setAutoCancel(true)
                    .setCategory(Notification.CATEGORY_MESSAGE)
                    .setVisibility(Notification.VISIBILITY_PRIVATE)
                    .setShowWhen(true)
                    .setWhen(System.currentTimeMillis());
            String tag = "dsh-agent-" + System.currentTimeMillis() + "-"
                    + sequence.incrementAndGet();
            notificationManager.notify(tag, NOTIFICATION_ID, builder.build());
            return new JSONObject().put("ok", true).put("id", tag);
        } catch (SecurityException error) {
            throw new DeviceOperations.Failure(
                    DeviceCapabilities.REASON_NOTIFICATION,
                    "未授予通知权限，请在手机上打开 DSH 助手并允许通知");
        } catch (RuntimeException error) {
            throw new DeviceOperations.Failure("notification-failed", "发送通知失败");
        }
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || notificationManager == null) return;
        try {
            if (notificationManager.getNotificationChannel(CHANNEL_ID) != null) return;
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_DEFAULT);
            channel.setDescription("Agent 推送到手机的提醒消息");
            channel.setShowBadge(true);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
            notificationManager.createNotificationChannel(channel);
        } catch (RuntimeException ignored) {
            // Posting will report a bounded failure if the system rejects it.
        }
    }
}
