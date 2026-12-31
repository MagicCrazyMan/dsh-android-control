package com.magiccrazyman.dsh.androidcontrol.remote;

import android.app.Notification;
import android.content.ComponentName;
import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.res.Resources;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.provider.Settings;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Native notification read access controlled by the Android "notification
 * access" grant. It never requires Shizuku or shell privileges.
 */
public final class AppNotificationListenerService extends NotificationListenerService {
    private static final String ENABLED_LISTENERS = "enabled_notification_listeners";
    private static final long REBIND_MIN_INTERVAL_MS = 15_000L;
    private static final Map<String, String> APP_LABELS = new ConcurrentHashMap<>();
    private static volatile AppNotificationListenerService instance;
    private static volatile long lastRebindRequestAt = 0L;

    static boolean isReady(Context context) {
        return instance != null && isAccessGranted(context);
    }

    static boolean isAccessGranted(Context context) {
        String enabled = Settings.Secure.getString(
                context.getContentResolver(), ENABLED_LISTENERS);
        if (enabled == null || enabled.isEmpty()) return false;
        ComponentName component = new ComponentName(context, AppNotificationListenerService.class);
        String full = component.flattenToString();
        String shortName = component.flattenToShortString();
        for (String entry : enabled.split(":")) {
            if (entry.equals(full) || entry.equals(shortName)) return true;
        }
        return false;
    }

    /**
     * The system can keep a listener enabled in settings while its binding is
     * lost (for example after the process was stopped or the package was
     * updated). Ask the framework to rebind when access is granted but the
     * service is not connected, throttled so periodic capability refreshes
     * cannot hammer the system.
     */
    public static boolean requestReconnectIfNeeded(Context context) {
        if (context == null || !isAccessGranted(context) || isReady(context)) return false;
        long now = SystemClock.elapsedRealtime();
        synchronized (AppNotificationListenerService.class) {
            if (lastRebindRequestAt != 0L && now - lastRebindRequestAt < REBIND_MIN_INTERVAL_MS) {
                return false;
            }
            lastRebindRequestAt = now;
        }
        try {
            NotificationListenerService.requestRebind(new ComponentName(
                    context.getApplicationContext(), AppNotificationListenerService.class));
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    static StatusBarNotification[] activeNotifications() {
        AppNotificationListenerService current = instance;
        if (current == null) return null;
        try {
            return current.getActiveNotifications();
        } catch (RuntimeException error) {
            return null;
        }
    }

    static JSONObject payloadFor(Context context, StatusBarNotification sbn) throws JSONException {
        Notification notification = sbn.getNotification();
        Bundle extras = notification == null ? null
                : (notification.extras == null ? new Bundle() : notification.extras);
        String title = text(extras, Notification.EXTRA_TITLE);
        String text = chooseText(extras);
        String subText = text(extras, Notification.EXTRA_SUB_TEXT);
        if (subText.isEmpty()) subText = text(extras, Notification.EXTRA_SUMMARY_TEXT);
        String category = notification == null ? "" : notification.category;
        JSONObject item = NotificationPayload.build(
                sbn.getKey(),
                sbn.getPackageName(),
                appLabel(context, sbn.getPackageName()),
                title,
                text,
                subText,
                sbn.getPostTime(),
                sbn.isOngoing(),
                sbn.isClearable(),
                category,
                contentMayBeRedacted(text));
        item.put("images", NotificationImageOperations.kindsFor(notification));
        return item;
    }

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        instance = this;
        lastRebindRequestAt = 0L;
        DeviceStateMonitor.notifyChanged();
    }

    @Override
    public void onListenerDisconnected() {
        if (instance == this) instance = null;
        DeviceStateMonitor.notifyChanged();
        super.onListenerDisconnected();
    }

    @Override
    public void onDestroy() {
        if (instance == this) instance = null;
        super.onDestroy();
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        if (sbn == null || sbn.getNotification() == null) return;
        if (getPackageName().equals(sbn.getPackageName())) return;
        try {
            NotificationEventPublisher.publish(payloadFor(this, sbn));
        } catch (JSONException | RuntimeException ignored) {
            // A malformed notification is skipped; it must not break the listener.
        }
    }

    private static String chooseText(Bundle extras) {
        String plain = text(extras, Notification.EXTRA_TEXT);
        String big = text(extras, Notification.EXTRA_BIG_TEXT);
        String result = big.length() >= plain.length() ? big : plain;
        if (!result.isEmpty()) return result;
        CharSequence[] lines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES);
        if (lines == null || lines.length == 0) return "";
        StringBuilder joined = new StringBuilder();
        for (CharSequence line : lines) {
            if (line == null) continue;
            if (joined.length() > 0) joined.append('\n');
            joined.append(line);
        }
        return joined.toString();
    }

    private static String text(Bundle extras, String key) {
        if (extras == null) return "";
        CharSequence value = extras.getCharSequence(key);
        return value == null ? "" : value.toString();
    }

    private static String appLabel(Context context, String packageName) {
        String cached = APP_LABELS.get(packageName);
        if (cached != null) return cached;
        String label = "";
        try {
            PackageManager manager = context.getPackageManager();
            ApplicationInfo info = manager.getApplicationInfo(packageName, 0);
            CharSequence value = manager.getApplicationLabel(info);
            if (value != null) label = value.toString();
        } catch (PackageManager.NameNotFoundException | RuntimeException ignored) {
            // The package can disappear between post and lookup.
        }
        if (!label.isEmpty()) APP_LABELS.put(packageName, label);
        return label;
    }

    private static boolean contentMayBeRedacted(String text) {
        if (Build.VERSION.SDK_INT < 35 || text == null || text.isEmpty()) return false;
        try {
            Resources system = Resources.getSystem();
            int id = system.getIdentifier("redacted_notification_message", "string", "android");
            if (id == 0) return false;
            return text.equals(system.getString(id));
        } catch (RuntimeException ignored) {
            return false;
        }
    }
}
