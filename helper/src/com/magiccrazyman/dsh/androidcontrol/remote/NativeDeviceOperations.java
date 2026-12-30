package com.magiccrazyman.dsh.androidcontrol.remote;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.hardware.display.DisplayManager;
import android.media.AudioManager;
import android.os.Build;
import android.util.DisplayMetrics;
import android.view.Display;

import com.magiccrazyman.dsh.androidcontrol.FieldAccessibilityService;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * APP-mode operations implemented with public Android App APIs only:
 * accessibility, LocationManager, PackageManager, display metrics, audio
 * volume and shared-storage file access. No Shizuku or shell is used here.
 */
final class NativeDeviceOperations implements DeviceOperations {
    private static final int MAX_SCREENSHOT_BYTES = 16 * 1024 * 1024;
    private static final int MAX_TEXT_BYTES = 256 * 1024;
    private static final Pattern PACKAGE_NAME = Pattern.compile("^[A-Za-z0-9_.]+$");
    private final Context context;
    private final DeviceActivityNotifier notifier;
    private final LocationOperations locationOperations;
    private final NotificationOperations notificationOperations;
    private final NotificationReadOperations notificationReadOperations;
    private final NotificationImageOperations notificationImageOperations;
    private long lastUiTreeAt;

    NativeDeviceOperations(Context context, DeviceActivityNotifier notifier) {
        this.context = context.getApplicationContext();
        this.notifier = notifier;
        this.locationOperations = new LocationOperations(this.context);
        this.notificationOperations = new NotificationOperations(this.context);
        this.notificationReadOperations = new NotificationReadOperations(this.context);
        this.notificationImageOperations = new NotificationImageOperations(this.context);
    }

    @Override
    public List<String> availableScopes() {
        return Collections.emptyList();
    }

    @Override
    public List<String> capabilities() {
        return Collections.emptyList();
    }

    @Override
    public JSONObject handle(String method, JSONObject params, OperationContext operation) throws Exception {
        operation.checkAlive();
        switch (method) {
            case "location.get":
                operation.requireScope("location");
                notifier.toast(DeviceNoticeFormatter.location());
                return locationOperations.get(params, operation);
            case "notify.post":
                operation.requireScope("notify");
                return notificationOperations.post(params);
            case "notifications.read":
                operation.requireScope("notifications");
                return notificationReadOperations.list(params, operation);
            case "device.size":
                operation.requireScope("observe");
                return deviceSize();
            case "apps.list":
                operation.requireScope("observe");
                notifier.toast(DeviceNoticeFormatter.appsList());
                return appsList(params);
            case "apps.current":
                operation.requireScope("observe");
                if (System.currentTimeMillis() - lastUiTreeAt > 2_000L) {
                    notifier.toast(DeviceNoticeFormatter.appsCurrent());
                }
                return appsCurrent();
            case "apps.launch":
                operation.requireScope("input");
                return appsLaunch(params);
            case "ui.tree":
                operation.requireScope("observe");
                lastUiTreeAt = System.currentTimeMillis();
                notifier.toast(DeviceNoticeFormatter.uiTree());
                return uiTree(params);
            case "ui.field":
                operation.requireScope("observe");
                return uiField();
            case "ui.field.setText":
                operation.requireScope("input");
                return uiFieldSetText(params);
            case "ui.field.imeAction":
                operation.requireScope("input");
                return uiFieldImeAction();
            case "ime.get":
                operation.requireAnyScope("observe", "input");
                return imeGet();
            case "input.tap":
                operation.requireScope("input");
                return inputTap(params, operation);
            case "input.swipe":
                operation.requireScope("input");
                return inputSwipe(params, operation);
            case "input.global":
                operation.requireScope("input");
                return inputGlobal(params);
            case "input.volume":
                operation.requireScope("input");
                return inputVolume(params);
            case "screen.mirror":
                operation.requireScope("observe");
                return screenMirror(params);
            case "files.realpath":
            case "files.stat":
            case "files.list":
            case "files.writeChunk":
            case "files.rename":
            case "files.delete":
                return NativeFileOperations.handle(method, params, operation);
            default:
                throw new Failure("not-supported", "当前 APP 版本不支持该原生操作");
        }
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
            return notificationImageOperations.read(params, operation);
        }
        if ("files.read".equals(method)) {
            return NativeFileOperations.read(params, operation);
        }
        if (!"screen.capture".equals(method)) {
            throw new Failure("not-supported", "当前 APP 版本不支持该原生操作");
        }
        operation.requireScope("observe");
        notifier.onScreenCapture();
        Bitmap bitmap = null;
        try {
            bitmap = FieldAccessibilityService.captureScreenshot();
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) {
                throw new Failure("screen-capture-failed", "无法编码屏幕截图");
            }
            byte[] png = output.toByteArray();
            if (png.length == 0) {
                throw new Failure("screen-capture-failed", "抓取到的截图无效");
            }
            if (png.length > MAX_SCREENSHOT_BYTES) {
                throw new Failure("screenshot-too-large", "截图文件超过 16 MiB 上限");
            }
            JSONObject metadata = new JSONObject();
            metadata.put("width", bitmap.getWidth());
            metadata.put("height", bitmap.getHeight());
            metadata.put("deviceWidth", bitmap.getWidth());
            metadata.put("deviceHeight", bitmap.getHeight());
            metadata.put("mediaType", "image/png");
            return new BinaryResponse(metadata, png, "image/png");
        } catch (Failure failure) {
            throw failure;
        } catch (Exception error) {
            String detail = error.getMessage();
            throw new Failure("screen-capture-failed",
                    detail == null || detail.isEmpty() ? "无法抓取屏幕" : "抓取屏幕失败：" + trim(detail));
        } finally {
            if (bitmap != null) bitmap.recycle();
        }
    }

    private JSONObject deviceSize() throws Exception {
        DisplayManager manager = (DisplayManager) context.getSystemService(Context.DISPLAY_SERVICE);
        Display display = manager == null ? null : manager.getDisplay(Display.DEFAULT_DISPLAY);
        if (display == null) throw new Failure("size-unavailable", "无法读取设备显示尺寸");
        DisplayMetrics metrics = new DisplayMetrics();
        display.getRealMetrics(metrics);
        if (metrics.widthPixels <= 0 || metrics.heightPixels <= 0) {
            throw new Failure("size-unavailable", "设备返回了无效的显示尺寸");
        }
        return new JSONObject().put("width", metrics.widthPixels).put("height", metrics.heightPixels);
    }

    private JSONObject appsList(JSONObject params) throws Exception {
        boolean all = params.optBoolean("all", false);
        PackageManager pm = context.getPackageManager();
        List<PackageInfo> packages = pm.getInstalledPackages(0);
        List<String> names = new ArrayList<>();
        for (PackageInfo info : packages) {
            ApplicationInfo app = info.applicationInfo;
            if (!all && app != null && (app.flags & ApplicationInfo.FLAG_SYSTEM) != 0) continue;
            names.add(info.packageName);
        }
        Collections.sort(names);
        JSONArray array = new JSONArray();
        for (String name : names) array.put(name);
        return new JSONObject().put("packages", array);
    }

    private JSONObject appsCurrent() throws Exception {
        if (!FieldAccessibilityService.isRunning()) {
            throw new Failure("accessibility-unavailable", "需要启用本 App 的无障碍服务");
        }
        String focus = "";
        try {
            focus = FieldAccessibilityService.currentFocus();
        } catch (Exception error) {
            throw new Failure("apps-current-failed", "读取前台应用失败");
        }
        return new JSONObject().put("focus", focus == null ? "" : focus);
    }

    private JSONObject appsLaunch(JSONObject params) throws Exception {
        String packageName = requirePackage(params);
        notifier.toast(DeviceNoticeFormatter.appLaunch(packageName));
        PackageManager pm = context.getPackageManager();
        Intent intent = pm.getLaunchIntentForPackage(packageName);
        if (intent == null) intent = pm.getLeanbackLaunchIntentForPackage(packageName);
        if (intent == null) throw new Failure("app-launch-failed", "没有可启动的 Activity");
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            FieldAccessibilityService.launchIntent(intent);
        } catch (Exception error) {
            throw new Failure("app-launch-failed", "启动应用失败（可能受后台启动限制）");
        }
        return new JSONObject().put("result", "launched " + packageName);
    }

    private JSONObject uiTree(JSONObject params) throws Exception {
        Object raw = params.opt("maxNodes");
        int maxNodes = raw instanceof Number ? ((Number) raw).intValue() : 120;
        try {
            return FieldAccessibilityService.readUiTree(maxNodes);
        } catch (Exception error) {
            throw new Failure("ui-tree-failed", "读取无障碍界面树失败");
        }
    }

    private JSONObject uiField() throws Exception {
        JSONObject result;
        try {
            result = FieldAccessibilityService.readFocusedField();
        } catch (Exception error) {
            throw new Failure("field-read-failed", "读取当前焦点输入框失败");
        }
        if (!result.optBoolean("ok", false)) {
            String message = result.optString("error", "");
            throw new Failure("field-read-failed",
                    message.isEmpty() ? "读取当前焦点输入框失败" : message);
        }
        return result;
    }

    private JSONObject uiFieldSetText(JSONObject params) throws Exception {
        Object raw = params.opt("text");
        if (!(raw instanceof String)) {
            throw new Failure("invalid-params", "text 必须是字符串");
        }
        String text = (String) raw;
        if (text.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > MAX_TEXT_BYTES) {
            throw new Failure("text-too-large", "文本超过 256 KiB 上限");
        }
        int selectionStart = params.optInt("selectionStart", -1);
        int selectionEnd = params.optInt("selectionEnd", -1);
        if ((selectionStart >= 0 || selectionEnd >= 0)
                && (selectionStart < 0 || selectionEnd < selectionStart
                || selectionEnd > text.length())) {
            throw new Failure("invalid-params", "选区参数无效");
        }
        JSONObject result;
        try {
            result = FieldAccessibilityService.replaceFocusedFieldText(text, selectionStart, selectionEnd);
        } catch (Exception error) {
            throw new Failure("field-write-failed", "写入当前焦点输入框失败");
        }
        if (!result.optBoolean("ok", false)) {
            String code = result.optString("code", "field-write-failed");
            String message = result.optString("error", "写入当前焦点输入框失败");
            throw new Failure(code, message);
        }
        return result;
    }

    private JSONObject uiFieldImeAction() throws Exception {
        boolean performed;
        try {
            performed = FieldAccessibilityService.performFocusedImeAction();
        } catch (Exception error) {
            throw new Failure("ime-action-failed", "无法执行输入法动作");
        }
        if (!performed) throw new Failure("ime-action-unavailable", "当前输入框不支持输入法动作");
        return new JSONObject().put("performed", true);
    }

    private JSONObject imeGet() throws Exception {
        try {
            return FieldAccessibilityService.readImeState(context);
        } catch (Exception error) {
            throw new Failure("ime-unavailable", "无法读取输入法状态");
        }
    }

    private JSONObject inputTap(JSONObject params, OperationContext operation) throws Exception {
        float x = requireCoordinate(params, "x");
        float y = requireCoordinate(params, "y");
        long holdMs = params.optLong("holdMs", 40L);
        if (holdMs < 1 || holdMs > 10_000) throw new Failure("invalid-params", "holdMs 超出范围");
        operation.checkAlive();
        try {
            FieldAccessibilityService.tap(x, y, holdMs);
        } catch (Exception error) {
            throw gestureFailure(error);
        }
        return new JSONObject();
    }

    private JSONObject inputSwipe(JSONObject params, OperationContext operation) throws Exception {
        float fromX = requireCoordinate(params, "fromX");
        float fromY = requireCoordinate(params, "fromY");
        float toX = requireCoordinate(params, "toX");
        float toY = requireCoordinate(params, "toY");
        long durationMs = params.optLong("durationMs", 300L);
        if (durationMs < 1 || durationMs > 60_000) throw new Failure("invalid-params", "durationMs 超出范围");
        operation.checkAlive();
        try {
            FieldAccessibilityService.swipe(fromX, fromY, toX, toY, durationMs);
        } catch (Exception error) {
            throw gestureFailure(error);
        }
        return new JSONObject();
    }

    private JSONObject inputGlobal(JSONObject params) throws Exception {
        String action = params.optString("action", "");
        int globalAction;
        switch (action) {
            case "back":
                globalAction = android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_BACK;
                break;
            case "home":
                globalAction = android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_HOME;
                break;
            case "recents":
                globalAction = android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_RECENTS;
                break;
            case "notifications":
                globalAction = android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS;
                break;
            case "quick-settings":
                globalAction = android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS;
                break;
            case "lock-screen":
                if (Build.VERSION.SDK_INT < 28) {
                    throw new Failure("android-version-too-low", "锁屏需要 Android 9 或更高版本");
                }
                globalAction = android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_LOCK_SCREEN;
                break;
            default:
                throw new Failure("invalid-params", "不支持的全局动作");
        }
        boolean performed;
        try {
            performed = FieldAccessibilityService.globalAction(globalAction);
        } catch (Exception error) {
            throw new Failure("global-action-failed", "系统拒绝了全局动作");
        }
        if (!performed) throw new Failure("global-action-failed", "系统拒绝了全局动作");
        return new JSONObject().put("performed", true);
    }

    private JSONObject inputVolume(JSONObject params) throws Exception {
        String streamName = params.optString("stream", "media");
        int stream;
        if ("media".equals(streamName)) {
            stream = AudioManager.STREAM_MUSIC;
        } else if ("ring".equals(streamName)) {
            stream = AudioManager.STREAM_RING;
        } else if ("alarm".equals(streamName)) {
            stream = AudioManager.STREAM_ALARM;
        } else {
            throw new Failure("invalid-params", "不支持的音量类型");
        }
        String direction = params.optString("direction", "");
        int adjustment;
        switch (direction) {
            case "up":
                adjustment = AudioManager.ADJUST_RAISE;
                break;
            case "down":
                adjustment = AudioManager.ADJUST_LOWER;
                break;
            case "mute":
                adjustment = AudioManager.ADJUST_MUTE;
                break;
            case "unmute":
                adjustment = AudioManager.ADJUST_UNMUTE;
                break;
            case "toggle":
                adjustment = AudioManager.ADJUST_TOGGLE_MUTE;
                break;
            default:
                throw new Failure("invalid-params", "不支持的音量方向");
        }
        AudioManager manager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (manager == null) throw new Failure("volume-unavailable", "设备没有可用的音频服务");
        try {
            manager.adjustStreamVolume(stream, adjustment, 0);
        } catch (SecurityException error) {
            throw new Failure("volume-unavailable", "系统拒绝了音量调整");
        }
        return new JSONObject()
                .put("direction", direction)
                .put("volume", manager.getStreamVolume(stream));
    }

    private JSONObject screenMirror(JSONObject params) throws Failure {
        Object raw = params.opt("active");
        if (!(raw instanceof Boolean)) {
            throw new Failure("invalid-params", "active 必须是布尔值");
        }
        notifier.setImageStream((Boolean) raw);
        return new JSONObject();
    }

    private static String requirePackage(JSONObject params) throws Failure {
        String packageName = params.optString("package", "");
        if (!PACKAGE_NAME.matcher(packageName).matches() || packageName.length() > 200) {
            throw new Failure("invalid-package", "应用包名无效");
        }
        return packageName;
    }

    private static float requireCoordinate(JSONObject params, String name) throws Failure {
        Object raw = params.opt(name);
        if (!(raw instanceof Number)) throw new Failure("invalid-params", name + " 必须是数字");
        double value = ((Number) raw).doubleValue();
        if (!Double.isFinite(value) || value < 0 || value > 20_000) {
            throw new Failure("invalid-params", name + " 超出范围");
        }
        return (float) value;
    }

    private static Failure gestureFailure(Exception error) {
        String detail = error.getMessage();
        if (detail != null && detail.contains("无障碍")) {
            return new Failure("accessibility-unavailable", detail);
        }
        return new Failure("gesture-failed",
                detail == null || detail.isEmpty() ? "手势执行失败" : detail);
    }

    private static String trim(String value) {
        return value.length() > 400 ? value.substring(0, 400) : value;
    }
}
