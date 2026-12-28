package com.magiccrazyman.dsh.location;

import android.content.Context;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;

import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;

/**
 * One-shot adb-mode location probe. Runs under app_process as the shell UID
 * (which already holds fine/coarse/background location grants) and prints a
 * single `DSH_LOCATION:{...}` JSON line that the Host validates.
 *
 * This file is compiled to a DEX jar with tools/build-location-probe.mjs.
 */
public final class LocationProbe {
    private static final String MARKER = "DSH_LOCATION:";
    private static final List<String> PREFERRED_FRESH_PROVIDERS =
            Arrays.asList("fused", "gps", "network");
    private static final long DEFAULT_TIMEOUT_MS = 10_000L;
    private static final long MIN_TIMEOUT_MS = 1_000L;
    private static final long MAX_TIMEOUT_MS = 30_000L;
    private static final float GOOD_ACCURACY_METERS = 50f;

    private LocationProbe() {}

    public static void main(String[] args) {
        JSONObject output;
        try {
            output = run(args);
        } catch (Throwable error) {
            output = new JSONObject();
            try {
                output.put("ok", false);
                output.put("error", message(error));
            } catch (Exception ignored) {
                // JSONObject.put of strings cannot fail in practice.
            }
        }
        System.out.println(MARKER + output.toString());
        System.out.println();
        System.exit(0);
    }

    private static JSONObject run(String[] args) throws Exception {
        boolean fresh = false;
        long timeoutMs = DEFAULT_TIMEOUT_MS;
        for (int index = 0; index < args.length; index += 1) {
            String arg = args[index];
            if ("--fresh".equals(arg)) {
                fresh = true;
            } else if ("--timeout-ms".equals(arg) && index + 1 < args.length) {
                index += 1;
                try {
                    timeoutMs = Long.parseLong(args[index]);
                } catch (NumberFormatException ignored) {
                    timeoutMs = DEFAULT_TIMEOUT_MS;
                }
            }
        }
        timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, timeoutMs));

        Context context = shellContext();
        LocationManager manager =
                (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
        if (manager == null) {
            JSONObject failure = new JSONObject();
            failure.put("ok", false);
            failure.put("error", "location service unavailable");
            return failure;
        }
        boolean enabled = isLocationEnabled(context, manager);
        JSONObject output = new JSONObject();
        output.put("ok", true);
        output.put("locationEnabled", enabled);
        JSONArray last = new JSONArray();
        output.put("last", last);
        output.put("fresh", JSONObject.NULL);
        output.put("freshAttempted", false);
        output.put("freshError", JSONObject.NULL);
        if (!enabled) return output;

        long nowElapsed = SystemClock.elapsedRealtimeNanos();
        List<String> providers = enabledProviders(manager);
        for (String provider : providers) {
            try {
                Location location = manager.getLastKnownLocation(provider);
                if (location != null) last.put(record(location, nowElapsed));
            } catch (RuntimeException ignored) {
                // Restricted or vanished provider: skip it.
            }
        }
        if (!fresh && last.length() > 0) return output;
        output.put("freshAttempted", true);
        try {
            Location freshLocation = requestFresh(manager, providers, timeoutMs,
                    SystemClock.elapsedRealtimeNanos());
            if (freshLocation != null) {
                output.put("fresh", record(freshLocation, SystemClock.elapsedRealtimeNanos()));
            } else {
                output.put("freshError",
                        String.format(Locale.ROOT, "no fresh fix within %d ms", timeoutMs));
            }
        } catch (SecurityException error) {
            output.put("freshError", "location permission unavailable");
        }
        return output;
    }

    private static Context shellContext() throws Exception {
        // ActivityThread is created on the main thread and expects a main
        // looper; app_process does not prepare one on its own.
        Looper.prepareMainLooper();
        Class<?> activityThreadClass = Class.forName("android.app.ActivityThread");
        Method systemMain = activityThreadClass.getMethod("systemMain");
        Object activityThread = systemMain.invoke(null);
        Method getSystemContext = activityThreadClass.getMethod("getSystemContext");
        Context systemContext = (Context) getSystemContext.invoke(activityThread);
        try {
            return systemContext.createPackageContext("com.android.shell", Context.CONTEXT_IGNORE_SECURITY);
        } catch (Exception ignored) {
            return systemContext;
        }
    }

    private static boolean isLocationEnabled(Context context, LocationManager manager) {
        if (Build.VERSION.SDK_INT >= 28) return manager.isLocationEnabled();
        try {
            int mode = Settings.Secure.getInt(context.getContentResolver(),
                    Settings.Secure.LOCATION_MODE, Settings.Secure.LOCATION_MODE_OFF);
            return mode != Settings.Secure.LOCATION_MODE_OFF;
        } catch (RuntimeException error) {
            return false;
        }
    }

    private static List<String> enabledProviders(LocationManager manager) {
        List<String> providers = new ArrayList<>();
        try {
            List<String> enabled = manager.getProviders(true);
            if (enabled != null) providers.addAll(enabled);
        } catch (RuntimeException ignored) {
            // Empty list means no fix available.
        }
        return providers;
    }

    private static Location requestFresh(LocationManager manager, List<String> enabledProviders,
                                         long timeoutMs, long requestStartNanos) {
        List<String> candidates = new ArrayList<>();
        for (String provider : PREFERRED_FRESH_PROVIDERS) {
            if (enabledProviders.contains(provider)) candidates.add(provider);
        }
        if (candidates.isEmpty()) candidates.addAll(enabledProviders);
        if (candidates.isEmpty()) return null;

        final List<Location> results = new ArrayList<>();
        HandlerThread thread = new HandlerThread("dsh-location-probe");
        thread.start();
        LocationListener listener = new LocationListener() {
            @Override
            public void onLocationChanged(Location location) {
                if (location == null) return;
                long elapsed = location.getElapsedRealtimeNanos();
                // requestLocationUpdates may replay a cached provider fix; only
                // accept fixes computed after this request started.
                if (elapsed <= requestStartNanos) return;
                synchronized (results) {
                    results.add(location);
                }
            }

            @Override
            public void onStatusChanged(String provider, int status, Bundle extras) {
                // Deprecated callback; no state is tracked.
            }

            @Override
            public void onProviderEnabled(String provider) {
                // Only enabled providers are requested.
            }

            @Override
            public void onProviderDisabled(String provider) {
                // A disabled provider simply stops delivering updates.
            }
        };
        boolean registered = false;
        try {
            Looper looper = thread.getLooper();
            if (looper == null) return null;
            for (String provider : candidates) {
                try {
                    manager.requestLocationUpdates(provider, 0L, 0f, listener, looper);
                    registered = true;
                } catch (IllegalArgumentException ignored) {
                    // Provider vanished; try the remaining candidates.
                }
            }
            if (!registered) return null;
            long deadline = SystemClock.elapsedRealtime() + timeoutMs;
            while (true) {
                if (hasGoodResult(results)) break;
                long remaining = deadline - SystemClock.elapsedRealtime();
                if (remaining <= 0) break;
                try {
                    Thread.sleep(Math.min(50L, remaining));
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            synchronized (results) {
                return best(results);
            }
        } finally {
            try {
                manager.removeUpdates(listener);
            } catch (RuntimeException ignored) {
                // Location service may have gone away.
            }
            thread.quitSafely();
        }
    }

    private static boolean hasGoodResult(List<Location> results) {
        synchronized (results) {
            for (Location location : results) {
                if (location != null && location.hasAccuracy()
                        && location.getAccuracy() <= GOOD_ACCURACY_METERS) {
                    return true;
                }
            }
            return false;
        }
    }

    private static Location best(List<Location> results) {
        Location best = null;
        for (Location location : results) {
            if (location == null) continue;
            if (best == null) {
                best = location;
                continue;
            }
            float accuracy = location.hasAccuracy() ? location.getAccuracy() : Float.MAX_VALUE;
            float bestAccuracy = best.hasAccuracy() ? best.getAccuracy() : Float.MAX_VALUE;
            if (accuracy < bestAccuracy || (accuracy == bestAccuracy
                    && location.getElapsedRealtimeNanos() > best.getElapsedRealtimeNanos())) {
                best = location;
            }
        }
        return best;
    }

    private static JSONObject record(Location location, long nowElapsed) throws Exception {
        JSONObject item = new JSONObject();
        String provider = location.getProvider();
        item.put("provider", provider == null ? "" : provider);
        item.put("latitude", location.getLatitude());
        item.put("longitude", location.getLongitude());
        item.put("accuracyMeters", location.hasAccuracy() ? location.getAccuracy() : JSONObject.NULL);
        item.put("timeMs", location.getTime());
        long elapsed = location.getElapsedRealtimeNanos();
        if (elapsed > 0 && nowElapsed >= elapsed) {
            item.put("ageMs", (nowElapsed - elapsed) / 1_000_000L);
        } else {
            item.put("ageMs", JSONObject.NULL);
        }
        item.put("mock", isMock(location));
        return item;
    }

    @SuppressWarnings("deprecation")
    private static boolean isMock(Location location) {
        if (Build.VERSION.SDK_INT >= 31) return location.isMock();
        return location.isFromMockProvider();
    }

    private static String message(Throwable error) {
        Throwable cause = error;
        if (cause instanceof java.lang.reflect.InvocationTargetException
                && ((java.lang.reflect.InvocationTargetException) cause).getCause() != null) {
            cause = ((java.lang.reflect.InvocationTargetException) cause).getCause();
        }
        String text = cause.getMessage();
        if (text == null || text.trim().isEmpty()) text = error.getClass().getSimpleName();
        return (cause.getClass().getSimpleName() + ": " + text).replaceAll("\\s+", " ").trim();
    }
}
