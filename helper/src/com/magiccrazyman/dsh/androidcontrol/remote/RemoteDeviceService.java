package com.magiccrazyman.dsh.androidcontrol.remote;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.PackageInfo;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

import com.magiccrazyman.dsh.androidcontrol.MainActivity;
import com.magiccrazyman.dsh.androidcontrol.R;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

import rikka.shizuku.Shizuku;

/**
 * Single owner of the paired APP connection while the service is running.
 * It shows a persistent notification, holds the outbound session and executes
 * typed RPCs. Starting it requires an already-approved, locally accepted
 * pairing; it never starts just because the app was installed.
 */
public final class RemoteDeviceService extends Service {
    public static final String ACTION_ENABLE = "com.magiccrazyman.dsh.androidcontrol.action.REMOTE_ENABLE";
    public static final String ACTION_STOP = "com.magiccrazyman.dsh.androidcontrol.action.REMOTE_STOP";
    public static final String ACTION_REFRESH_FOREGROUND =
            "com.magiccrazyman.dsh.androidcontrol.action.REMOTE_REFRESH_FOREGROUND";
    public static final String ACTION_REFRESH_SESSION =
            "com.magiccrazyman.dsh.androidcontrol.action.REMOTE_REFRESH_SESSION";
    private static final String CHANNEL_ID = "dsh_remote";
    private static final int NOTIFICATION_ID = 17322;

    private static volatile boolean running = false;
    private RemoteSessionClient session;
    private DeviceOperations operations;
    private final Handler capabilityHandler = new Handler(Looper.getMainLooper());
    private final Runnable capabilityRefresh = new Runnable() {
        @Override
        public void run() {
            if (!running) return;
            AppNotificationListenerService.requestReconnectIfNeeded(RemoteDeviceService.this);
            RemoteSessionClient current = session;
            if (current != null) current.notifyCapabilityChanged();
            capabilityHandler.postDelayed(this, 10_000L);
        }
    };
    private final Runnable stateListener = new Runnable() {
        @Override
        public void run() {
            capabilityHandler.removeCallbacks(capabilityRefresh);
            capabilityHandler.post(capabilityRefresh);
        }
    };
    private final Shizuku.OnBinderReceivedListener binderReceivedListener = () -> stateListener.run();
    private final Shizuku.OnBinderDeadListener binderDeadListener = () -> stateListener.run();

    public static void enable(Context context) {
        Intent intent = new Intent(context, RemoteDeviceService.class).setAction(ACTION_ENABLE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    public static void pause(Context context) {
        RemoteSessionClient.shutdownAll();
        Intent intent = new Intent(context, RemoteDeviceService.class).setAction(ACTION_STOP);
        try {
            context.startService(intent);
        } catch (Exception ignored) {
            // The service is not running; there is nothing to pause.
        }
    }

    /** Reconnect with the current local scopes; never starts a stopped service. */
    public static void refreshSession(Context context) {
        if (!running) return;
        Intent intent = new Intent(context, RemoteDeviceService.class).setAction(ACTION_REFRESH_SESSION);
        try {
            context.startService(intent);
        } catch (RuntimeException ignored) {
            // The service may have stopped between the check and the call.
        }
    }

    /** Whether the persistent service currently exists in this process. */
    public static boolean isRunning() {
        return running;
    }

    /**
     * Re-evaluate the foreground service type after the user grants location
     * permission while the service is already running.
     */
    public static void refreshForegroundType(Context context) {
        if (!running) return;
        Intent intent = new Intent(context, RemoteDeviceService.class).setAction(ACTION_REFRESH_FOREGROUND);
        try {
            context.startService(intent);
        } catch (RuntimeException ignored) {
            // The service may have been stopped between the check and the call.
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        running = true;
        // A previous process may have left stream reminders behind; the
        // current service session re-announces any stream it starts.
        DeviceActivityNotifier.clearStale(this);
        DeviceStateMonitor.addListener(stateListener);
        AppNotificationListenerService.requestReconnectIfNeeded(this);
        try {
            Shizuku.addBinderReceivedListener(binderReceivedListener);
            Shizuku.addBinderDeadListener(binderDeadListener);
        } catch (Throwable ignored) {
            // Shizuku is optional and may not be installed.
        }
        capabilityHandler.post(capabilityRefresh);
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (manager != null) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "DSH Android 设备连接", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("显示到 DSH 的常驻连接状态，可随时暂停");
            channel.setShowBadge(false);
            manager.createNotificationChannel(channel);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_ENABLE : intent.getAction();
        if (ACTION_REFRESH_FOREGROUND.equals(action)) {
            goForeground();
            if (session == null && operations == null) startSession();
            return START_STICKY;
        }
        if (ACTION_REFRESH_SESSION.equals(action)) {
            goForeground();
            startSession();
            return START_STICKY;
        }
        goForeground();
        if (ACTION_STOP.equals(action)) {
            stopSession();
            RemoteRuntime.publish(RemoteRuntime.STOPPED, "常驻服务已暂停", Collections.emptyList());
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }
        startSession();
        return START_STICKY;
    }

    private void startSession() {
        stopSession();
        AppNotificationListenerService.requestReconnectIfNeeded(this);
        PairedHost paired = RemoteStore.loadPaired(this);
        if (paired == null) {
            RemoteRuntime.publish(RemoteRuntime.STOPPED, "尚未完成配对，无法启动常驻服务", Collections.emptyList());
            updateNotification();
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return;
        }
        operations = new DeviceOperationsRouter(this);
        List<String> supported = operations.availableScopes();
        List<String> accepted = new ArrayList<>();
        for (String scope : paired.localScopes) {
            if (supported.contains(scope)) accepted.add(scope);
        }
        if (accepted.isEmpty()) {
            RemoteRuntime.publish(RemoteRuntime.SCOPES_MISMATCH,
                    "当前版本没有本机接受且可用的 scope；请重新配对或在手机上重新选择权限。",
                    Collections.emptyList());
            operations.close();
            operations = null;
            updateNotification();
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return;
        }
        RemoteRuntime.publish(RemoteRuntime.CONNECTING, "正在连接 DSH…", Collections.emptyList());
        updateNotification();
        session = new RemoteSessionClient(paired, accepted, operations,
                (phase, detail, scopes) -> {
                    RemoteRuntime.publish(phase, detail, scopes);
                    updateNotification();
                }, hostScopes -> {
                    try {
                        PairedHost updated = RemoteStore.updateHostScopes(this, hostScopes);
                        if (updated != null) DeviceStateMonitor.notifyChanged();
                    } catch (Exception ignored) {
                        // Keep the existing local record if persistence fails.
                    }
                }, appVersion());
        session.start();
    }

    private void stopSession() {
        RemoteSessionClient current = session;
        session = null;
        if (current != null) current.stop();
        DeviceOperations currentOps = operations;
        operations = null;
        if (currentOps != null) currentOps.close();
    }

    private String appVersion() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            return info.versionName == null ? "unknown" : info.versionName;
        } catch (Exception error) {
            return "unknown";
        }
    }

    private void goForeground() {
        Notification notification = buildNotification();
        if (Build.VERSION.SDK_INT < 29) {
            startForeground(NOTIFICATION_ID, notification);
            return;
        }
        int types = Build.VERSION.SDK_INT >= 34
                ? ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE : 0;
        if (useLocationForegroundType()) {
            types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION;
        }
        try {
            startForeground(NOTIFICATION_ID, notification, types);
        } catch (RuntimeException error) {
            // A permission change or background sticky restart can make the
            // location type invalid for this start; keep the connection alive
            // without that type instead of crashing the service.
            int fallback = Build.VERSION.SDK_INT >= 34
                    ? ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE : 0;
            try {
                startForeground(NOTIFICATION_ID, notification, fallback);
            } catch (RuntimeException ignored) {
                startForeground(NOTIFICATION_ID, notification);
            }
        }
    }

    private boolean useLocationForegroundType() {
        if (Build.VERSION.SDK_INT < 29) return false;
        if (!hasLocationPermission(this)) return false;
        PairedHost paired = RemoteStore.loadPaired(this);
        return paired != null && paired.localScopes != null
                && paired.localScopes.contains("location");
    }

    static boolean hasLocationPermission(Context context) {
        return context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED
                || context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION)
                        == PackageManager.PERMISSION_GRANTED;
    }

    private void updateNotification() {
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (manager != null) manager.notify(NOTIFICATION_ID, buildNotification());
    }

    private Notification buildNotification() {
        RemoteRuntime.Snapshot snapshot = RemoteRuntime.snapshot();
        Intent open = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openIntent = PendingIntent.getActivity(
                this, 1, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent pause = new Intent(this, RemoteDeviceService.class).setAction(ACTION_STOP);
        PendingIntent pauseIntent = PendingIntent.getService(
                this, 2, pause, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_remote)
                .setContentTitle("DSH Android 设备")
                .setContentText(summary(snapshot.phase))
                .setContentIntent(openIntent)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setVisibility(Notification.VISIBILITY_SECRET)
                .addAction(new Notification.Action.Builder(
                        android.graphics.drawable.Icon.createWithResource(this, R.drawable.ic_stat_remote),
                        "暂停连接", pauseIntent).build());
        return builder.build();
    }

    private static String summary(String phase) {
        switch (phase) {
            case RemoteRuntime.ONLINE:
                return "已连接 DSH，等待控制请求";
            case RemoteRuntime.CONNECTING:
                return "正在连接 DSH…";
            case RemoteRuntime.RETRYING:
                return "连接中断，正在重试";
            case RemoteRuntime.NEEDS_PERMISSION:
                return "需要权限或 Shizuku 授权";
            case RemoteRuntime.REVOKED:
                return "配对已被 DSH 撤销";
            case RemoteRuntime.INCOMPATIBLE:
                return "App 与 DSH 版本不兼容";
            case RemoteRuntime.SCOPES_MISMATCH:
                return "本机接受的权限与 DSH 授权不匹配";
            case RemoteRuntime.CONFIG_ERROR:
                return "连接配置需要检查";
            default:
                return "常驻服务运行中";
        }
    }

    @Override
    public void onDestroy() {
        running = false;
        capabilityHandler.removeCallbacks(capabilityRefresh);
        DeviceStateMonitor.removeListener(stateListener);
        try {
            Shizuku.removeBinderReceivedListener(binderReceivedListener);
            Shizuku.removeBinderDeadListener(binderDeadListener);
        } catch (Throwable ignored) {
            // Shizuku was never loaded.
        }
        stopSession();
        DeviceActivityNotifier.clearStale(this);
        ShizukuShell.disconnect();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
