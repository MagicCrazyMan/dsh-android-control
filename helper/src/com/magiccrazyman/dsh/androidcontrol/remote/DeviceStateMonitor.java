package com.magiccrazyman.dsh.androidcontrol.remote;

import java.util.concurrent.CopyOnWriteArraySet;

/**
 * Process-local notification hub for changes that affect APP-mode capability
 * availability (accessibility binding, runtime/special permissions, Shizuku
 * binder and authorization). Listeners must do only lightweight work and
 * post heavy jobs elsewhere.
 */
public final class DeviceStateMonitor {
    private static final CopyOnWriteArraySet<Runnable> LISTENERS = new CopyOnWriteArraySet<>();

    private DeviceStateMonitor() {}

    public static void addListener(Runnable listener) {
        if (listener != null) LISTENERS.add(listener);
    }

    public static void removeListener(Runnable listener) {
        if (listener != null) LISTENERS.remove(listener);
    }

    public static void notifyChanged() {
        for (Runnable listener : LISTENERS) {
            try {
                listener.run();
            } catch (Throwable ignored) {
                // A broken listener must not stop other refreshes.
            }
        }
    }
}
