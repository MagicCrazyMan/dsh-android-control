package com.magiccrazyman.dsh.androidcontrol.remote;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Routes each RPC to the native or optional Shizuku backend using the same
 * capability evaluator that is advertised to the Host. The selected backend
 * is always the one currently reported available; an unavailable operation
 * fails with a stable reason code instead of silently escalating privileges.
 */
final class DeviceOperationsRouter implements DeviceOperations {
    private final Context context;
    private final DeviceActivityNotifier notifier;
    private final NativeDeviceOperations nativeOperations;
    private final ShizukuDeviceOperations shizukuOperations;

    DeviceOperationsRouter(Context context) {
        this.context = context.getApplicationContext();
        this.notifier = new DeviceActivityNotifier(this.context);
        this.nativeOperations = new NativeDeviceOperations(this.context, notifier);
        this.shizukuOperations = new ShizukuDeviceOperations(this.context, notifier);
    }

    @Override
    public List<String> availableScopes() {
        return DeviceCapabilities.supportedLocalScopes();
    }

    @Override
    public List<String> capabilities() {
        JSONObject snapshot = DeviceCapabilities.snapshot(context);
        JSONArray array = snapshot.optJSONArray("capabilities");
        List<String> result = new ArrayList<>();
        if (array != null) {
            for (int index = 0; index < array.length(); index += 1) {
                Object value = array.opt(index);
                if (value instanceof String) result.add((String) value);
            }
        }
        return result;
    }

    @Override
    public JSONObject capabilitySnapshot() {
        return DeviceCapabilities.snapshot(context);
    }

    @Override
    public JSONObject handle(String method, JSONObject params, OperationContext operation) throws Exception {
        operation.checkAlive();
        if ("device.status".equals(method)) {
            JSONObject status = new JSONObject();
            status.put("model", android.os.Build.MODEL == null ? "" : android.os.Build.MODEL);
            status.put("androidVersion",
                    android.os.Build.VERSION.RELEASE == null ? "" : android.os.Build.VERSION.RELEASE);
            status.put("shizukuShell", ShizukuShell.canUse());
            JSONArray capabilities = new JSONArray();
            for (String capability : capabilities()) capabilities.put(capability);
            status.put("capabilities", capabilities);
            return status;
        }
        if (method.startsWith("files.")) {
            return handleFiles(method, params, operation);
        }
        JSONObject state = operationState(method);
        String backend = requireBackend(method, state);
        if (BACKEND_NATIVE.equals(backend)) {
            try {
                return nativeOperations.handle(method, params, operation);
            } catch (Failure failure) {
                if ("apps.launch".equals(method) && shizukuAvailable()) {
                    return shizukuOperations.handle(method, params, operation);
                }
                throw failure;
            }
        }
        return shizukuOperations.handle(method, params, operation);
    }

    @Override
    public boolean isBinaryMethod(String method) {
        return "screen.capture".equals(method) || "files.read".equals(method)
                || "notifications.image".equals(method);
    }

    @Override
    public BinaryResponse handleBinary(String method, JSONObject params, OperationContext operation)
            throws Exception {
        operation.checkAlive();
        if ("notifications.image".equals(method)) {
            JSONObject state = operationState("notifications.read");
            String backend = requireBackend("notifications.read", state);
            if (!BACKEND_NATIVE.equals(backend)) {
                throw new Failure("not-supported", "通知图片仅支持原生读取");
            }
            return nativeOperations.handleBinary(method, params, operation);
        }
        if ("files.read".equals(method)) {
            if (NativeFileOperations.canHandle(method, params)) {
                return nativeOperations.handleBinary(method, params, operation);
            }
            if (shizukuAvailable()) {
                return shizukuOperations.handleBinary(method, params, operation);
            }
            if (NativeFileOperations.isSharedPath(params.optString("path", ""))) {
                JSONObject state = operationState(method);
                String reason = state != null && !state.optBoolean("available", false)
                        ? state.optString("reason", "files-access-required")
                        : "files-access-required";
                throw new Failure(reason, failureMessage(reason));
            }
            throw new Failure(shizukuFailureReason(), shizukuFailureMessage());
        }
        if (!"screen.capture".equals(method)) {
            throw new Failure("not-supported", "当前 APP 版本不支持该操作");
        }
        JSONObject state = operationState(method);
        String backend = requireBackend(method, state);
        if (BACKEND_NATIVE.equals(backend)) {
            return nativeOperations.handleBinary(method, params, operation);
        }
        return shizukuOperations.handleBinary(method, params, operation);
    }

    @Override
    public StreamHandle openStream(JSONObject params, OperationContext operation) throws Exception {
        operation.checkAlive();
        if (!shizukuAvailable()) {
            throw new Failure(shizukuFailureReason(), shizukuFailureMessage());
        }
        return shizukuOperations.openStream(params, operation);
    }

    @Override
    public void close() {
        shizukuOperations.close();
        nativeOperations.close();
    }

    @Override
    public void onSessionClosed() {
        shizukuOperations.onSessionClosed();
    }

    private JSONObject handleFiles(String method, JSONObject params, OperationContext operation)
            throws Exception {
        if (NativeFileOperations.canHandle(method, params)) {
            return nativeOperations.handle(method, params, operation);
        }
        if (shizukuAvailable()) {
            return shizukuOperations.handle(method, params, operation);
        }
        boolean sharedPath = "files.rename".equals(method)
                ? NativeFileOperations.isSharedPath(params.optString("from", ""))
                    && NativeFileOperations.isSharedPath(params.optString("to", ""))
                : NativeFileOperations.isSharedPath(params.optString("path", ""));
        if (sharedPath) {
            JSONObject state = operationState(method);
            String reason = state != null && !state.optBoolean("available", false)
                    ? state.optString("reason", "files-access-required")
                    : "files-access-required";
            throw new Failure(reason, failureMessage(reason));
        }
        throw new Failure(shizukuFailureReason(), shizukuFailureMessage());
    }

    private JSONObject operationState(String capability) {
        JSONObject snapshot = DeviceCapabilities.snapshot(context);
        JSONObject states = snapshot.optJSONObject("operationStates");
        return states == null ? null : states.optJSONObject(capability);
    }

    private String requireBackend(String capability, JSONObject state) throws Failure {
        if (state == null) {
            throw new Failure("not-supported", "当前 APP 版本不支持该操作");
        }
        if (!state.optBoolean("available", false)) {
            String reason = state.optString("reason", "not-supported");
            throw new Failure(reason, failureMessage(reason));
        }
        String backend = state.optString("backend", "");
        if (!BACKEND_NATIVE.equals(backend) && !BACKEND_SHIZUKU.equals(backend)) {
            throw new Failure("not-supported", "当前 APP 版本不支持该操作");
        }
        return backend;
    }

    private boolean shizukuAvailable() {
        return ShizukuShell.canUse();
    }

    private String shizukuFailureReason() {
        return DeviceCapabilities.reasonForShizuku(DeviceCapabilities.shizukuState(context));
    }

    private String shizukuFailureMessage() {
        return failureMessage(shizukuFailureReason());
    }

    static String failureMessage(String reason) {
        switch (reason == null ? "" : reason) {
            case "shizuku-not-installed":
                return "需要 Shizuku：手机上尚未安装 Shizuku，此操作无法执行";
            case "shizuku-not-running":
                return "需要 Shizuku：Shizuku 未运行，请先启动后重试";
            case "shizuku-not-authorized":
                return "需要 Shizuku 授权：请在手机上打开 DSH 助手并授权 Shizuku";
            case "shizuku-unsupported-identity":
                return "Shizuku 身份或版本不受支持：请用 ADB/无线调试启动非 root 的受支持版本";
            case "accessibility-disabled":
                return "需要启用本 App 的无障碍服务";
            case "location-permission-required":
                return "未授予定位权限，请在手机上打开 DSH 助手并允许定位";
            case "notification-permission-required":
                return "未授予通知权限，请在手机上打开 DSH 助手并允许通知";
            case "notification-access-required":
                return "未开启通知使用权，请在手机上打开 DSH 助手并开启通知使用权";
            case "files-access-required":
                return "需要为本 App 授予所有文件访问权限，或授权 Shizuku";
            case "android-version-too-low":
                return "当前 Android 版本不支持该原生能力，可授权 Shizuku 作为替代";
            default:
                return "当前设备不支持该操作";
        }
    }

    private static final String BACKEND_NATIVE = DeviceCapabilities.BACKEND_NATIVE;
    private static final String BACKEND_SHIZUKU = DeviceCapabilities.BACKEND_SHIZUKU;
}
