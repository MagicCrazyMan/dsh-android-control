package com.magiccrazyman.dsh.androidcontrol.remote;

import android.content.Context;
import android.service.notification.StatusBarNotification;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Read-only notification snapshot RPC bound to the "notifications" scope and
 * the Android notification-access grant.
 */
final class NotificationReadOperations {
    private static final int MAX_ITEMS = 100;
    private static final int MAX_PACKAGES = 20;
    private static final Pattern PACKAGE_NAME = Pattern.compile("^[A-Za-z0-9_.]{1,255}$");
    private final Context context;

    NotificationReadOperations(Context context) {
        this.context = context.getApplicationContext();
    }

    JSONObject list(JSONObject params, DeviceOperations.OperationContext operation) throws Exception {
        operation.requireScope("notifications");
        operation.checkAlive();
        if (!AppNotificationListenerService.isReady(context)) {
            throw new DeviceOperations.Failure(
                    DeviceCapabilities.REASON_NOTIFICATION_ACCESS,
                    "未开启通知使用权，请在手机上打开 DSH 助手并开启通知使用权");
        }
        boolean includeOngoing = params.optBoolean("includeOngoing", false);
        Set<String> packages = packages(params.optJSONArray("packages"));
        StatusBarNotification[] active = AppNotificationListenerService.activeNotifications();
        if (active == null) {
            throw new DeviceOperations.Failure(
                    DeviceCapabilities.REASON_NOTIFICATION_ACCESS,
                    "通知监听服务尚未连接，请在手机上打开 DSH 助手并确认通知使用权已开启");
        }
        List<StatusBarNotification> sorted = new ArrayList<>(Arrays.asList(active));
        sorted.sort((left, right) -> Long.compare(right.getPostTime(), left.getPostTime()));
        JSONArray items = new JSONArray();
        for (StatusBarNotification sbn : sorted) {
            if (sbn == null || sbn.getNotification() == null) continue;
            String packageName = sbn.getPackageName();
            if (context.getPackageName().equals(packageName)) continue;
            if (!includeOngoing && sbn.isOngoing()) continue;
            if (!packages.isEmpty() && !packages.contains(packageName)) continue;
            items.put(AppNotificationListenerService.payloadFor(context, sbn));
            if (items.length() >= MAX_ITEMS) break;
        }
        return new JSONObject().put("items", items);
    }

    private static Set<String> packages(JSONArray raw) throws DeviceOperations.Failure {
        Set<String> result = new HashSet<>();
        if (raw == null) return result;
        if (raw.length() > MAX_PACKAGES) {
            throw new DeviceOperations.Failure("invalid-params", "通知过滤包名数量超过上限");
        }
        for (int index = 0; index < raw.length(); index += 1) {
            Object value = raw.opt(index);
            if (!(value instanceof String) || !PACKAGE_NAME.matcher((String) value).matches()) {
                throw new DeviceOperations.Failure("invalid-params", "通知过滤包名无效");
            }
            result.add((String) value);
        }
        return result;
    }
}
