package com.magiccrazyman.dsh.androidcontrol.remote;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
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

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;

/**
 * Native APP-mode location access through the helper app's own runtime
 * location permission. It never uses Shizuku or a shell command.
 */
final class LocationOperations {
    private static final List<String> PREFERRED_FRESH_PROVIDERS =
            Arrays.asList("fused", "gps", "network");
    private static final long DEFAULT_TIMEOUT_MS = 10_000L;
    private static final long MIN_TIMEOUT_MS = 1_000L;
    private static final long MAX_TIMEOUT_MS = 30_000L;
    private static final float GOOD_ACCURACY_METERS = 50f;

    private final Context context;

    LocationOperations(Context context) {
        this.context = context.getApplicationContext();
    }

    JSONObject get(JSONObject params, DeviceOperations.OperationContext operation) throws Exception {
        operation.checkAlive();
        boolean fine = hasPermission(Manifest.permission.ACCESS_FINE_LOCATION);
        boolean coarse = hasPermission(Manifest.permission.ACCESS_COARSE_LOCATION);
        if (!fine && !coarse) {
            throw new DeviceOperations.Failure("location-permission-required",
                    "未授予定位权限，请在手机上打开 DSH 助手并允许定位");
        }
        LocationManager manager =
                (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
        if (manager == null) {
            throw new DeviceOperations.Failure("location-unavailable", "设备没有可用的定位服务");
        }
        JSONObject output = new JSONObject();
        boolean enabled = isLocationEnabled(manager);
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
            operation.checkAlive();
            try {
                Location location = manager.getLastKnownLocation(provider);
                if (location != null) last.put(record(location, nowElapsed));
            } catch (SecurityException | IllegalArgumentException ignored) {
                // A provider can disappear or be restricted while iterating.
            }
        }
        boolean freshRequested = params.optBoolean("fresh", false);
        if (!freshRequested && last.length() > 0) return output;

        long timeoutMs = clamp(params.optLong("timeoutMs", DEFAULT_TIMEOUT_MS), MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
        if (operation.deadlineAt > 0) {
            long remaining = operation.deadlineAt - System.currentTimeMillis() - 500L;
            timeoutMs = Math.max(250L, Math.min(timeoutMs, remaining));
        }
        output.put("freshAttempted", true);
        try {
            Location fresh = requestFresh(manager, providers, timeoutMs, operation,
                    SystemClock.elapsedRealtimeNanos());
            if (fresh != null) {
                output.put("fresh", record(fresh, SystemClock.elapsedRealtimeNanos()));
            } else {
                output.put("freshError", String.format(Locale.ROOT, "定位在 %d 毫秒内未返回结果", timeoutMs));
            }
        } catch (SecurityException error) {
            throw new DeviceOperations.Failure("location-permission-required",
                    "当前无法访问定位，请确认已授予定位权限并重新启用常驻服务");
        }
        return output;
    }

    private boolean hasPermission(String permission) {
        return context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean isLocationEnabled(LocationManager manager) {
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
            // Fall through with an empty list; the caller reports no fix.
        }
        return providers;
    }

    private Location requestFresh(LocationManager manager, List<String> enabledProviders,
                                  long timeoutMs, DeviceOperations.OperationContext operation,
                                  long requestStartNanos)
            throws DeviceOperations.Failure {
        List<String> candidates = new ArrayList<>();
        for (String provider : PREFERRED_FRESH_PROVIDERS) {
            if (enabledProviders.contains(provider)) candidates.add(provider);
        }
        if (candidates.isEmpty()) candidates.addAll(enabledProviders);
        if (candidates.isEmpty()) return null;

        final List<Location> results = new ArrayList<>();
        HandlerThread thread = new HandlerThread("dsh-location");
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
                operation.checkAlive();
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
                operation.checkAlive();
                if (hasGoodResult(results)) break;
                long remaining = deadline - SystemClock.elapsedRealtime();
                if (remaining <= 0) break;
                try {
                    Thread.sleep(Math.min(50L, remaining));
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new DeviceOperations.Failure("cancelled", "定位请求已取消");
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

    private static long clamp(long value, long min, long max) {
        return Math.max(min, Math.min(max, value));
    }
}
