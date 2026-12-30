package com.magiccrazyman.dsh.androidcontrol.remote;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Environment;

import com.magiccrazyman.dsh.androidcontrol.FieldAccessibilityService;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Single source of truth for APP-mode capability names, backend readiness and
 * user-presentable reason codes. The Host mirrors the same names and reasons
 * in plugin/lib/app-capabilities.js; never send free-form UI text here.
 */
final class DeviceCapabilities {
    static final List<String> SCOPES = Collections.unmodifiableList(
            Arrays.asList("observe", "input", "files", "location", "clipboard", "notify", "notifications", "shell"));

    static final String BACKEND_NATIVE = "native";
    static final String BACKEND_SHIZUKU = "shizuku";

    static final String SHIZUKU_READY = "ready";
    static final String SHIZUKU_NOT_INSTALLED = "not-installed";
    static final String SHIZUKU_NOT_RUNNING = "not-running";
    static final String SHIZUKU_NOT_AUTHORIZED = "not-authorized";
    static final String SHIZUKU_UNSUPPORTED = "unsupported-identity";

    static final String REASON_ACCESSIBILITY = "accessibility-disabled";
    static final String REASON_LOCATION = "location-permission-required";
    static final String REASON_NOTIFICATION = "notification-permission-required";
    static final String REASON_NOTIFICATION_ACCESS = "notification-access-required";
    static final String REASON_FILES = "files-access-required";
    static final String REASON_API = "android-version-too-low";
    static final String REASON_NOT_SUPPORTED = "not-supported";

    private static final String SHIZUKU_PACKAGE = "moe.shizuku.privileged.api";

    private DeviceCapabilities() {}

    static List<String> supportedLocalScopes() {
        return new ArrayList<>(SCOPES);
    }

    static Map<String, Object> probe(Context context) {
        Map<String, Object> inputs = new LinkedHashMap<>();
        inputs.put("sdk", Build.VERSION.SDK_INT);
        inputs.put("accessibility", FieldAccessibilityService.isRunning());
        inputs.put("locationPermission", hasLocationPermission(context));
        inputs.put("notificationPermission", hasNotificationPermission(context));
        inputs.put("notificationAccess", hasNotificationAccess(context));
        inputs.put("sharedAccess", Build.VERSION.SDK_INT >= 30 && Environment.isExternalStorageManager());
        inputs.put("shizukuState", shizukuState(context));
        inputs.put("hevc", ShizukuDeviceOperations.hasHevcEncoder());
        return inputs;
    }

    static JSONObject snapshot(Context context) {
        return evaluate(
                Build.VERSION.SDK_INT,
                FieldAccessibilityService.isRunning(),
                hasLocationPermission(context),
                hasNotificationPermission(context),
                hasNotificationAccess(context),
                Build.VERSION.SDK_INT >= 30 && Environment.isExternalStorageManager(),
                shizukuState(context),
                ShizukuDeviceOperations.hasHevcEncoder());
    }

    /**
     * Pure evaluator used by the device and JVM tests. It is intentionally
     * based only on booleans/strings so behavior is easy to verify.
     */
    static JSONObject evaluate(int sdk, boolean accessibility, boolean locationPermission,
                               boolean notificationPermission, boolean notificationAccess,
                               boolean sharedAccess,
                               String shizukuState, boolean hevc) {
        Builder b = new Builder(sdk, accessibility, sharedAccess, shizukuState, hevc);
        b.location(locationPermission);
        b.notification(notificationPermission);
        b.notificationReading(notificationAccess);
        b.accessibilityOnly();
        b.nativeFallbackShizuku();
        b.nativeOnly();
        b.shizukuOnly();
        b.files();
        b.scrcpy();
        return b.build();
    }

    private static boolean hasLocationPermission(Context context) {
        return context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED
                || context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    static boolean hasNotificationPermission(Context context) {
        return NotificationOperations.hasPermission(context);
    }

    static boolean hasNotificationAccess(Context context) {
        return AppNotificationListenerService.isReady(context);
    }

    static String shizukuState(Context context) {
        if (ShizukuShell.canUse()) return SHIZUKU_READY;
        if (ShizukuShell.rootBacked()) return SHIZUKU_UNSUPPORTED;
        if (!ShizukuShell.binderAlive()) {
            return shizukuInstalled(context) ? SHIZUKU_NOT_RUNNING : SHIZUKU_NOT_INSTALLED;
        }
        if (!ShizukuShell.apiSupported()) return SHIZUKU_UNSUPPORTED;
        if (!ShizukuShell.permissionGranted()) return SHIZUKU_NOT_AUTHORIZED;
        return SHIZUKU_UNSUPPORTED;
    }

    static String reasonForShizuku(String state) {
        switch (state == null ? "" : state) {
            case SHIZUKU_NOT_INSTALLED:
                return "shizuku-not-installed";
            case SHIZUKU_NOT_RUNNING:
                return "shizuku-not-running";
            case SHIZUKU_NOT_AUTHORIZED:
                return "shizuku-not-authorized";
            default:
                return "shizuku-unsupported-identity";
        }
    }

    private static boolean shizukuInstalled(Context context) {
        try {
            context.getPackageManager().getPackageInfo(SHIZUKU_PACKAGE, 0);
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static final class Builder {
        final int sdk;
        final boolean accessibility;
        final boolean sharedAccess;
        final boolean shizukuReady;
        final String shizukuReason;
        final boolean hevc;
        final JSONObject operationStates = new JSONObject();
        final JSONArray capabilities = new JSONArray();

        Builder(int sdk, boolean accessibility, boolean sharedAccess, String shizukuState, boolean hevc) {
            this.sdk = sdk;
            this.accessibility = accessibility;
            this.sharedAccess = sharedAccess;
            this.shizukuReady = SHIZUKU_READY.equals(shizukuState);
            this.shizukuReason = reasonForShizuku(shizukuState);
            this.hevc = hevc;
        }

        void location(boolean permission) {
            if (permission) available("location.get", BACKEND_NATIVE);
            else unavailable("location.get", REASON_LOCATION);
        }

        void notification(boolean permission) {
            if (permission) available("notify.post", BACKEND_NATIVE);
            else unavailable("notify.post", REASON_NOTIFICATION);
        }

        void notificationReading(boolean access) {
            if (access) available("notifications.read", BACKEND_NATIVE);
            else unavailable("notifications.read", REASON_NOTIFICATION_ACCESS);
        }

        void accessibilityOnly() {
            accessibilityState("ui.tree");
            accessibilityState("ui.field");
            accessibilityState("ui.field.setText");
            accessibilityState("ui.field.imeAction");
            accessibilityState("input.global");
        }

        void nativeFallbackShizuku() {
            combined("apps.current", accessibility, REASON_ACCESSIBILITY, true);
            combined("apps.launch", accessibility, REASON_ACCESSIBILITY, true);
            combined("ime.get", accessibility, REASON_ACCESSIBILITY, true);
            combined("input.tap", accessibility, REASON_ACCESSIBILITY, true);
            combined("input.swipe", accessibility, REASON_ACCESSIBILITY, true);
            boolean captureNative = accessibility && sdk >= 30;
            String captureReason = sdk < 30 ? REASON_API : REASON_ACCESSIBILITY;
            combined("screen.capture", captureNative, captureReason, true);
        }

        void nativeOnly() {
            available("apps.list", BACKEND_NATIVE);
            available("device.size", BACKEND_NATIVE);
            available("input.volume", BACKEND_NATIVE);
            available("screen.mirror", BACKEND_NATIVE);
        }

        void shizukuOnly() {
            shizukuOnly("apps.stop");
            shizukuOnly("ime.set");
            shizukuOnly("input.key");
            shizukuOnly("input.key.repeat");
            shizukuOnly("input.text");
            shizukuOnly("input.wake");
            shizukuOnly("shell.exec");
            shizukuOnly("screen.wake");
            shizukuOnly("screen.sleep");
            shizukuOnly("screen.unlock");
            shizukuOnly("screen.stayAwake");
            shizukuOnly("screen.brightness");
            shizukuOnly("screen.headless");
            shizukuOnly("screen.restore");
            shizukuOnly("clipboard.read");
            shizukuOnly("clipboard.write");
        }

        void files() {
            boolean shared = sdk >= 30 && sharedAccess;
            String sharedReason = sdk < 30 ? REASON_API : REASON_FILES;
            boolean any = shared || shizukuReady;
            String backend = shizukuReady ? BACKEND_SHIZUKU : BACKEND_NATIVE;
            String reason = !shared ? sharedReason : shizukuReason;
            for (String name : new String[]{
                    "files.list", "files.read", "files.stat", "files.write",
                    "files.realpath", "files.rename", "files.delete"}) {
                if (any) available(name, backend);
                else unavailable(name, reason);
            }
            if (shared) available("files.shared", BACKEND_NATIVE);
            else unavailable("files.shared", sharedReason);
            if (shizukuReady) available("files.privileged", BACKEND_SHIZUKU);
            else unavailable("files.privileged", shizukuReason);
        }

        void scrcpy() {
            shizukuOnly("scrcpy.start");
            shizukuOnly("scrcpy.stop");
            if (shizukuReady && hevc) available("scrcpy.h265", BACKEND_SHIZUKU);
            else unavailable("scrcpy.h265", shizukuReady ? REASON_NOT_SUPPORTED : shizukuReason);
            if (shizukuReady && sdk >= 29) available("scrcpy.audio", BACKEND_SHIZUKU);
            else unavailable("scrcpy.audio", shizukuReady ? REASON_API : shizukuReason);
            if (shizukuReady) available("scrcpy.h264", BACKEND_SHIZUKU);
            else unavailable("scrcpy.h264", shizukuReason);
        }

        private void accessibilityState(String name) {
            if (accessibility) available(name, BACKEND_NATIVE);
            else unavailable(name, REASON_ACCESSIBILITY);
        }

        private void combined(String name, boolean nativeReady, String nativeReason, boolean shizukuFallback) {
            if (nativeReady) {
                available(name, BACKEND_NATIVE);
            } else if (shizukuFallback && shizukuReady) {
                available(name, BACKEND_SHIZUKU);
            } else {
                unavailable(name, nativeReason);
            }
        }

        private void shizukuOnly(String name) {
            if (shizukuReady) available(name, BACKEND_SHIZUKU);
            else unavailable(name, shizukuReason);
        }

        private void available(String name, String backend) {
            try {
                JSONObject state = new JSONObject();
                state.put("available", true);
                state.put("backend", backend);
                operationStates.put(name, state);
                capabilities.put(name);
            } catch (Exception ignored) {
                // Static names and booleans always encode.
            }
        }

        private void unavailable(String name, String reason) {
            try {
                JSONObject state = new JSONObject();
                state.put("available", false);
                state.put("reason", reason);
                operationStates.put(name, state);
            } catch (Exception ignored) {
                // Static names and strings always encode.
            }
        }

        JSONObject build() {
            try {
                JSONObject backendStates = new JSONObject();
                backendStates.put("shizuku", shizukuStateFromFlags());
                JSONObject result = new JSONObject();
                result.put("capabilities", capabilities);
                result.put("operationStates", operationStates);
                result.put("backendStates", backendStates);
                return result;
            } catch (Exception error) {
                throw new IllegalStateException("capability snapshot encoding failed", error);
            }
        }

        private String shizukuStateFromFlags() {
            if (shizukuReady) return SHIZUKU_READY;
            switch (shizukuReason) {
                case "shizuku-not-installed":
                    return SHIZUKU_NOT_INSTALLED;
                case "shizuku-not-running":
                    return SHIZUKU_NOT_RUNNING;
                case "shizuku-not-authorized":
                    return SHIZUKU_NOT_AUTHORIZED;
                default:
                    return SHIZUKU_UNSUPPORTED;
            }
        }
    }
}
