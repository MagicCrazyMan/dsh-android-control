package com.magiccrazyman.dsh.androidcontrol.remote;

import android.app.AppOpsManager;
import android.content.ComponentName;
import android.content.Context;
import android.os.Build;
import android.os.Process;
import android.service.notification.NotificationListenerService;

/**
 * Android 15+ redacts sensitive notification content for notification
 * listeners that are not trusted by the system. The helper does not hold the
 * platform-signature RECEIVE_SENSITIVE_NOTIFICATIONS permission; an explicit
 * user-confirmed grant through Shizuku sets the matching AppOps mode instead.
 * Confirmation dialogs and command execution stay in RemotePanel.
 */
final class SensitiveNotificationAccess {
    static final int SUPPORTED_SDK = 35;
    static final String OP_NAME = "RECEIVE_SENSITIVE_NOTIFICATIONS";
    private static final String OP_STRING = "android:receive_sensitive_notifications";
    private static final String CMD = "/system/bin/cmd";

    private SensitiveNotificationAccess() {}

    static boolean isSupported() {
        return Build.VERSION.SDK_INT >= SUPPORTED_SDK;
    }

    static boolean isAllowed(Context context) {
        if (!isSupported()) return false;
        try {
            AppOpsManager manager = (AppOpsManager) context.getSystemService(Context.APP_OPS_SERVICE);
            if (manager == null) return false;
            return manager.unsafeCheckOpNoThrow(OP_STRING, Process.myUid(), context.getPackageName())
                    == AppOpsManager.MODE_ALLOWED;
        } catch (Throwable error) {
            return false;
        }
    }

    static String[] appOpsCommand(String packageName, boolean allow) {
        return new String[]{CMD, "appops", "set", packageName, OP_NAME, allow ? "allow" : "default"};
    }

    /**
     * Force a listener reconnect so the framework recomputes its per-UID
     * trusted-listener cache after the AppOps mode changed. Android 15 added
     * the static requestUnbind(ComponentName) API for this use.
     * @return an empty string when the reconnect was requested, otherwise a
     *         user-presentable error
     */
    static String reconnectListener(Context context) {
        if (!isSupported()) return "当前 Android 版本不需要此项授权";
        if (!AppNotificationListenerService.isAccessGranted(context)) return "";
        ComponentName component = new ComponentName(context, AppNotificationListenerService.class);
        try {
            NotificationListenerService.requestUnbind(component);
        } catch (Throwable error) {
            return "解除通知监听绑定失败，请关闭再开启通知使用权后重试";
        }
        try {
            NotificationListenerService.requestRebind(component);
        } catch (Throwable error) {
            return "重新绑定通知监听失败，请关闭再开启通知使用权后重试";
        }
        return "";
    }
}
