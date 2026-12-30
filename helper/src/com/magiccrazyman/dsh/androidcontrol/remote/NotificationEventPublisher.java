package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONObject;

import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Small bounded, coalescing event queue for notification callbacks. System
 * callbacks hand off here so WebSocket writes never block the listener.
 */
final class NotificationEventPublisher {
    private static final int MAX_PENDING = 32;
    private static final Map<String, JSONObject> PENDING = new LinkedHashMap<>();
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "dsh-notification-events");
        thread.setDaemon(true);
        return thread;
    });
    private static boolean draining;

    private NotificationEventPublisher() {}

    static void publish(JSONObject payload) {
        if (payload == null || !RemoteSessionClient.hasNotificationEventReceiver()) return;
        String id = payload.optString("id", "");
        if (id.isEmpty()) return;
        synchronized (PENDING) {
            PENDING.remove(id);
            while (PENDING.size() >= MAX_PENDING) {
                Iterator<Map.Entry<String, JSONObject>> iterator = PENDING.entrySet().iterator();
                if (!iterator.hasNext()) break;
                iterator.next();
                iterator.remove();
            }
            PENDING.put(id, payload);
            if (!draining) {
                draining = true;
                EXECUTOR.execute(NotificationEventPublisher::drain);
            }
        }
    }

    private static void drain() {
        while (true) {
            JSONObject next;
            synchronized (PENDING) {
                Iterator<JSONObject> iterator = PENDING.values().iterator();
                if (!iterator.hasNext()) {
                    draining = false;
                    return;
                }
                next = iterator.next();
                iterator.remove();
            }
            RemoteSessionClient.broadcastNotificationEvent("notifications.posted", next);
        }
    }
}
