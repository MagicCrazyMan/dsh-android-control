package com.magiccrazyman.dsh.androidcontrol.remote;

import android.app.KeyguardManager;
import android.content.Context;
import android.graphics.BitmapFactory;
import android.os.PowerManager;

import org.json.JSONArray;
import org.json.JSONObject;

import com.magiccrazyman.dsh.androidcontrol.FieldAccessibilityService;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * APP-mode operations. Shizuku's shell-UID UserService backs input, app
 * management, screen state/settings, files and raw shell; location uses the
 * helper app's own runtime location permission and never touches Shizuku.
 *
 * Every operation checks the effective session scope again on the device.
 */
final class ShizukuDeviceOperations implements DeviceOperations {
    private static final List<String> SUPPORTED_SCOPES =
            Collections.unmodifiableList(Arrays.asList("observe", "input", "files", "location", "shell"));
    private static final List<String> CAPABILITIES = Collections.unmodifiableList(Arrays.asList(
            "apps.current", "apps.launch", "apps.list", "apps.stop",
            "device.size",
            "files.list", "files.read", "files.stat", "files.write",
            "ime.get", "ime.set",
            "input.key", "input.key.repeat", "input.swipe", "input.tap", "input.text", "input.wake",
            "screen.brightness", "screen.capture", "screen.headless", "screen.mirror",
            "screen.restore",
            "screen.sleep", "screen.stayAwake", "screen.unlock", "screen.wake",
            "scrcpy.h264", "shell.exec", "ui.field"));
    private static final String STAY_ON_SETTING = "stay_on_while_plugged_in";
    private static final int STAY_ON_MASK = 7;
    private static final String ADB_KEYBOARD_PACKAGE = "com.android.adbkeyboard";
    private static final String ADB_KEYBOARD_IME = "com.android.adbkeyboard/.AdbIME";
    private static final int MAX_SCREENSHOT_BYTES = 16 * 1024 * 1024;
    private static final Pattern SCREEN_SIZE = Pattern.compile("(\\d+)x(\\d+)");
    private static final Pattern SAFE_IME = Pattern.compile("^[A-Za-z0-9_./-]+$");
    private static final String IME_STATE_SCRIPT =
            "dumpsys input_method | awk '"
            + "/^[[:space:]]*mCurMethodId=/ && !ime { print; ime=1 } "
            + "/^[[:space:]]*mServedView=/ && !served { print; served=1 } "
            + "/^[[:space:]]*mIsInputViewShown=/ && !shown { print; shown=1 } "
            + "/^[[:space:]]*mInputEditorInfo:/ && !editor { editor=1; left=16 } "
            + "editor { print; left--; if (left<=0) editor=0 }'";
    private final Context context;
    private final DeviceActivityNotifier notifier;
    private final LocationOperations locationOperations;
    private long lastUiTreeAt;
    /** Non-secret display brightness backup used only by screen.headless/restore. */
    private String displayBackup;
    private long imeCacheAt;
    private boolean adbKeyboardInstalled;
    private String currentIme = "";
    /** Original IME saved while the panel's virtual keyboard is open. */
    private String imeBackup = "";
    private static Boolean hevcEncoderAvailable;
    private final Map<String, Integer> scrcpyPorts = new ConcurrentHashMap<>();

    ShizukuDeviceOperations(Context context, DeviceActivityNotifier notifier) {
        this.context = context.getApplicationContext();
        this.notifier = notifier;
        this.locationOperations = new LocationOperations(this.context);
    }

    static List<String> supportedLocalScopes() {
        return DeviceCapabilities.supportedLocalScopes();
    }

    @Override
    public List<String> availableScopes() {
        List<String> scopes = new ArrayList<>();
        if (ShizukuShell.canUse()) {
            scopes.add("observe");
            scopes.add("input");
            scopes.add("files");
        }
        scopes.add("location");
        if (ShizukuShell.canUse()) scopes.add("shell");
        return scopes;
    }

    @Override
    public List<String> capabilities() {
        List<String> capabilities = new ArrayList<>();
        // Location uses the helper app's own runtime permission, not Shizuku.
        capabilities.add("location.get");
        if (ShizukuShell.canUse()) {
            capabilities.addAll(CAPABILITIES);
            if (hasHevcEncoder()) capabilities.add("scrcpy.h265");
            if (android.os.Build.VERSION.SDK_INT >= 29) capabilities.add("scrcpy.audio");
            if (FieldAccessibilityService.isRunning()) capabilities.add("ui.tree");
        }
        return capabilities;
    }

    /** Query MediaCodec once; scrcpy H.265 only works when an HEVC encoder exists. */
    static boolean hasHevcEncoder() {
        if (hevcEncoderAvailable != null) return hevcEncoderAvailable;
        boolean found = false;
        try {
            android.media.MediaFormat format =
                    android.media.MediaFormat.createVideoFormat("video/hevc", 1280, 720);
            android.media.MediaCodecList codecs =
                    new android.media.MediaCodecList(android.media.MediaCodecList.REGULAR_CODECS);
            found = codecs.findEncoderForFormat(format) != null;
        } catch (Throwable ignored) {
            // Missing or broken codec service: keep H.265 unadvertised.
        }
        hevcEncoderAvailable = found;
        return found;
    }

    @Override
    public JSONObject handle(String method, JSONObject params, OperationContext operation) throws Exception {
        operation.checkAlive();
        switch (method) {
            case "device.status":
                return status();
            case "location.get":
                operation.requireScope("location");
                notifier.toast(DeviceNoticeFormatter.location());
                return locationOperations.get(params, operation);
            case "device.size":
                operation.requireScope("observe");
                return deviceSize(operation);
            case "apps.list":
                operation.requireScope("observe");
                notifier.toast(DeviceNoticeFormatter.appsList());
                return appsList(params, operation);
            case "apps.current":
                operation.requireScope("observe");
                if (System.currentTimeMillis() - lastUiTreeAt > 2_000L) {
                    notifier.toast(DeviceNoticeFormatter.appsCurrent());
                }
                return appsCurrent(operation);
            case "apps.launch":
                operation.requireScope("input");
                return appsLaunch(params, operation);
            case "apps.stop":
                operation.requireScope("input");
                return appsStop(params, operation);
            case "ui.tree":
                operation.requireScope("observe");
                lastUiTreeAt = System.currentTimeMillis();
                notifier.toast(DeviceNoticeFormatter.uiTree());
                return uiTree(params, operation);
            case "ui.field":
                operation.requireScope("observe");
                return uiField(operation);
            case "ime.get":
                operation.requireAnyScope("observe", "input");
                return imeGet(operation);
            case "ime.set":
                operation.requireScope("input");
                return imeSet(params, operation);
            case "input.tap":
                operation.requireScope("input");
                return inputTap(params, operation);
            case "input.swipe":
                operation.requireScope("input");
                return inputSwipe(params, operation);
            case "input.key":
                operation.requireScope("input");
                return inputKey(params, operation);
            case "input.text":
                operation.requireScope("input");
                return inputText(params, operation);
            case "input.wake":
                operation.requireAnyScope("observe", "input");
                return inputWake(operation);
            case "screen.wake":
                operation.requireScope("input");
                notifier.toast(DeviceNoticeFormatter.screenWake());
                wakeDevice(operation);
                return new JSONObject();
            case "screen.unlock":
                operation.requireScope("input");
                notifier.toast(DeviceNoticeFormatter.screenUnlock());
                wakeDevice(operation);
                return new JSONObject();
            case "screen.sleep":
                operation.requireScope("input");
                notifier.toast(DeviceNoticeFormatter.screenSleep());
                run(new String[]{"input", "keyevent", "223"}, 10_000, operation);
                return new JSONObject();
            case "screen.stayAwake":
                operation.requireScope("input");
                return screenStayAwake(params, operation);
            case "screen.brightness":
                operation.requireScope("input");
                return screenBrightness(params, operation);
            case "screen.headless":
                operation.requireScope("input");
                return screenHeadless(operation);
            case "screen.restore":
                operation.requireScope("input");
                return screenRestore(operation);
            case "shell.exec":
                operation.requireScope("shell");
                return shellExec(params, operation);
            case "scrcpy.start":
                operation.requireScope("observe");
                operation.requireScope("input");
                return scrcpyStart(params, operation);
            case "scrcpy.stop":
                operation.requireScope("observe");
                return scrcpyStop(params);
            case "screen.mirror":
                operation.requireScope("observe");
                return screenMirror(params);
            case "files.realpath":
                operation.requireScope("files");
                return filesRealpath(params);
            case "files.stat":
                operation.requireScope("files");
                return filesStat(params);
            case "files.list":
                operation.requireScope("files");
                return filesList(params);
            case "files.writeChunk":
                operation.requireScope("files");
                return filesWriteChunk(params, operation);
            case "files.rename":
                operation.requireScope("files");
                return filesRename(params);
            case "files.delete":
                operation.requireScope("files");
                return filesDelete(params);
            default:
                throw new Failure("not-supported", "当前 APP 版本不支持该操作");
        }
    }

    @Override
    public StreamHandle openStream(JSONObject params, OperationContext operation) throws Exception {
        operation.checkAlive();
        String scid = params.optString("scid", "");
        String kind = params.optString("kind", "");
        if (!scid.matches("^[0-9a-f]{8}$")) throw new Failure("invalid-stream", "scid 无效");
        if ("video".equals(kind) || "audio".equals(kind)) {
            operation.requireScope("observe");
        } else if ("control".equals(kind)) {
            operation.requireScope("input");
        } else {
            throw new Failure("invalid-stream", "不支持的流类型");
        }
        Integer port = scrcpyPorts.get(scid);
        if (port == null) throw new Failure("stream-unavailable", "scrcpy 会话尚未启动或已停止");
        Socket socket = new Socket();
        try {
            socket.connect(new InetSocketAddress("127.0.0.1", port), 5_000);
            socket.setTcpNoDelay(true);
            return new StreamHandle(socket.getInputStream(), socket.getOutputStream(), socket);
        } catch (IOException error) {
            try {
                socket.close();
            } catch (IOException ignored) {
                // The connection failed before it was established.
            }
            throw new Failure("stream-unavailable", "无法连接本机 scrcpy 桥接端口");
        }
    }

    @Override
    public void close() {
        notifier.clearStreams();
        for (String scid : new ArrayList<>(scrcpyPorts.keySet())) {
            scrcpyPorts.remove(scid);
            try {
                ShizukuShell.stopScrcpy(context, scid);
            } catch (Exception ignored) {
                // The UserService may already be gone during shutdown.
            }
        }
    }

    @Override
    public void onSessionClosed() {
        notifier.clearStreams();
    }

    private JSONObject scrcpyStart(JSONObject params, OperationContext operation) throws Exception {
        operation.checkAlive();
        String scid = params.optString("scid", "");
        if (!scid.matches("^[0-9a-f]{8}$")) throw new Failure("invalid-scrcpy", "scid 无效");
        String codec = params.optString("codec", "");
        if (!"h264".equals(codec) && !"h265".equals(codec)) {
            throw new Failure("unsupported-codec", "APP 模式仅支持 H.264 或 H.265 视频流");
        }
        if ("h265".equals(codec) && !hasHevcEncoder()) {
            throw new Failure("unsupported-codec", "设备没有可用的 HEVC 编码器");
        }
        int maxSize = params.optInt("maxSize", 0);
        int maxFps = params.optInt("maxFps", 0);
        int videoBitRate = params.optInt("videoBitRate", 0);
        boolean audio = params.optBoolean("audio", false);
        if (maxSize < 1 || maxSize > 4096 || maxFps < 1 || maxFps > 120
                || videoBitRate < 100_000 || videoBitRate > 100_000_000) {
            throw new Failure("invalid-scrcpy", "scrcpy 视频参数超出范围");
        }
        if (scrcpyPorts.containsKey(scid)) throw new Failure("scrcpy-busy", "该 scrcpy 会话已存在");
        int port;
        try {
            port = ShizukuShell.startScrcpy(context, scid, codec, maxSize, maxFps, videoBitRate, audio);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new Failure("cancelled", "操作已取消");
        } catch (IOException error) {
            String detail = error.getMessage() == null ? "" : error.getMessage();
            if (detail.contains("unavailable") || detail.contains("failed") || detail.contains("could not")) {
                throw new Failure("scrcpy-unavailable",
                        detail.isEmpty() ? "无法启动 scrcpy 服务" : "无法启动 scrcpy 服务：" + trim(detail));
            }
            throw new Failure("scrcpy-unavailable", "无法启动 scrcpy 服务");
        }
        scrcpyPorts.put(scid, port);
        notifier.videoStreamStarted(scid,
                DeviceNoticeFormatter.videoStreamDetail(codec, maxSize, maxFps, audio));
        return new JSONObject();
    }

    private JSONObject scrcpyStop(JSONObject params) throws Exception {
        String scid = params.optString("scid", "");
        if (!scid.matches("^[0-9a-f]{8}$")) throw new Failure("invalid-scrcpy", "scid 无效");
        scrcpyPorts.remove(scid);
        notifier.videoStreamStopped(scid);
        try {
            ShizukuShell.stopScrcpy(context, scid);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new Failure("cancelled", "操作已取消");
        } catch (IOException error) {
            throw new Failure("scrcpy-stop-failed", "无法停止 scrcpy 服务");
        }
        return new JSONObject();
    }

    private JSONObject screenMirror(JSONObject params) throws Failure {
        Object raw = params.opt("active");
        if (!(raw instanceof Boolean)) {
            throw new Failure("invalid-params", "active 必须是布尔值");
        }
        notifier.setImageStream((Boolean) raw);
        return new JSONObject();
    }

    private static final int MAX_FILE_READ_BYTES = 4 * 1024 * 1024;
    private static final int MAX_FILE_READ_CHUNK = 256 * 1024;
    private static final int MAX_FILE_WRITE_CHUNK = 160 * 1024;

    private String requireFilePath(JSONObject params) throws Failure {
        String path = params.optString("path", "");
        if (path.isEmpty() || path.indexOf('\0') >= 0 || !path.startsWith("/")) {
            throw new Failure("invalid-path", "文件路径无效");
        }
        return path;
    }

    private static JSONObject parseFileResult(String json, String fallback) throws Failure {
        try {
            return new JSONObject(json);
        } catch (Exception error) {
            throw new Failure("file-failed", fallback);
        }
    }

    private static void requireFileOk(JSONObject result, String fallback) throws Failure {
        if (result.optBoolean("ok", false)) return;
        String code = result.optString("error", "");
        if ("not-found".equals(code)) throw new Failure("file-not-found", "路径不存在");
        if ("not-directory".equals(code)) throw new Failure("file-not-directory", "不是目录");
        if ("not-regular".equals(code)) throw new Failure("file-not-regular", "不是普通文件");
        if ("exists".equals(code)) throw new Failure("file-exists", "目标文件已存在");
        if ("invalid-path".equals(code)) throw new Failure("invalid-path", "文件路径无效");
        throw new Failure("file-failed", fallback);
    }

    private JSONObject filesRealpath(JSONObject params) throws Exception {
        String path = requireFilePath(params);
        JSONObject result = parseFileResult(ShizukuShell.fileRealpath(context, path), "无法解析目录路径");
        requireFileOk(result, "无法解析目录路径");
        return new JSONObject().put("path", result.optString("path", ""));
    }

    private JSONObject filesStat(JSONObject params) throws Exception {
        String path = requireFilePath(params);
        JSONObject result = parseFileResult(ShizukuShell.fileStat(context, path), "无法读取文件状态");
        if (result.has("kind") && !result.has("ok")) return result;
        requireFileOk(result, "无法读取文件状态");
        throw new Failure("file-failed", "无法读取文件状态");
    }

    private JSONObject filesList(JSONObject params) throws Exception {
        String path = requireFilePath(params);
        boolean includeHidden = params.optBoolean("includeHidden", false);
        notifier.toast(DeviceNoticeFormatter.directory(path));
        JSONObject result = parseFileResult(
                ShizukuShell.fileList(context, path, includeHidden), "无法列出目录");
        requireFileOk(result, "无法列出目录");
        JSONObject output = new JSONObject();
        output.put("entries", result.optJSONArray("entries") == null ? new JSONArray() : result.optJSONArray("entries"));
        output.put("truncated", result.optBoolean("truncated", false));
        return output;
    }

    private BinaryResponse filesRead(JSONObject params, OperationContext operation) throws Exception {
        String path = requireFilePath(params);
        int offset = params.optInt("offset", -1);
        int length = params.optInt("length", 0);
        if (offset < 0 || length <= 0 || length > MAX_FILE_READ_BYTES) {
            throw new Failure("invalid-read", "读取范围无效");
        }
        if (offset == 0) notifier.toast(DeviceNoticeFormatter.fileRead(path));
        java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream(length);
        int position = offset;
        int remaining = length;
        while (remaining > 0) {
            operation.checkAlive();
            int want = Math.min(MAX_FILE_READ_CHUNK, remaining);
            byte[] chunk = ShizukuShell.fileRead(context, path, position, want);
            if (chunk == null || chunk.length == 0 || chunk.length > want) {
                throw new Failure("file-read-failed", "无法读取文件数据");
            }
            buffer.write(chunk, 0, chunk.length);
            position += chunk.length;
            remaining -= chunk.length;
            if (chunk.length < want) break;
        }
        if (remaining > 0 || buffer.size() != length) {
            throw new Failure("file-read-failed", "文件读取不完整");
        }
        JSONObject metadata = new JSONObject();
        metadata.put("offset", offset);
        metadata.put("length", length);
        metadata.put("mediaType", "application/octet-stream");
        return new BinaryResponse(metadata, buffer.toByteArray(), "application/octet-stream");
    }

    private JSONObject filesWriteChunk(JSONObject params, OperationContext operation) throws Exception {
        operation.checkAlive();
        String path = requireFilePath(params);
        int offset = params.optInt("offset", -1);
        String encoded = params.optString("data", "");
        if (offset < 0) throw new Failure("invalid-write", "写入参数无效");
        byte[] data;
        try {
            data = Base64.getDecoder().decode(encoded);
        } catch (IllegalArgumentException error) {
            throw new Failure("invalid-write", "写入数据编码无效");
        }
        if (data.length > MAX_FILE_WRITE_CHUNK) {
            throw new Failure("file-write-too-large", "写入分块过大");
        }
        if (data.length == 0 && offset != 0) throw new Failure("invalid-write", "写入参数无效");
        if (offset == 0) notifier.toast(DeviceNoticeFormatter.fileWrite());
        int written = ShizukuShell.fileWriteChunk(context, path, offset, data);
        if (written != data.length) throw new Failure("file-write-failed", "无法写入文件数据");
        return new JSONObject().put("written", written);
    }

    private JSONObject filesRename(JSONObject params) throws Exception {
        String from = params.optString("from", "");
        String to = params.optString("to", "");
        if (from.isEmpty() || to.isEmpty() || from.indexOf('\0') >= 0 || to.indexOf('\0') >= 0
                || !from.startsWith("/") || !to.startsWith("/")) {
            throw new Failure("invalid-path", "文件路径无效");
        }
        boolean overwrite = params.optBoolean("overwrite", false);
        JSONObject result = parseFileResult(
                ShizukuShell.fileRename(context, from, to, overwrite), "无法完成文件改名");
        requireFileOk(result, "无法完成文件改名");
        return new JSONObject().put("result", result.optString("result", "moved"));
    }

    private JSONObject filesDelete(JSONObject params) throws Exception {
        String path = requireFilePath(params);
        ShizukuShell.fileDelete(context, path);
        return new JSONObject();
    }

    @Override
    public boolean isBinaryMethod(String method) {
        return "screen.capture".equals(method) || "files.read".equals(method);
    }

    @Override
    public BinaryResponse handleBinary(String method, JSONObject params, OperationContext operation) throws Exception {
        if ("files.read".equals(method)) {
            operation.requireScope("files");
            operation.checkAlive();
            return filesRead(params, operation);
        }
        if (!"screen.capture".equals(method)) {
            throw new Failure("not-supported", "当前 APP 版本不支持该操作");
        }
        operation.requireScope("observe");
        operation.checkAlive();
        notifier.onScreenCapture();
        byte[] png;
        try {
            png = ShizukuShell.captureScreenshot(this.context, MAX_SCREENSHOT_BYTES);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new Failure("cancelled", "操作已取消");
        } catch (IOException error) {
            String detail = error.getMessage() == null ? "" : error.getMessage();
            if (detail.contains("too-large")) {
                throw new Failure("screenshot-too-large", "截图文件超过 16 MiB 上限");
            }
            throw new Failure("screen-capture-failed",
                    detail.isEmpty() ? "无法通过 Shizuku 抓取屏幕" : "抓取屏幕失败：" + trim(detail));
        }
        operation.checkAlive();
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(png, 0, png.length, options);
        if (options.outWidth <= 0 || options.outHeight <= 0) {
            throw new Failure("screen-capture-failed", "抓取到的截图无效");
        }
        JSONObject metadata = new JSONObject();
        metadata.put("width", options.outWidth);
        metadata.put("height", options.outHeight);
        metadata.put("deviceWidth", options.outWidth);
        metadata.put("deviceHeight", options.outHeight);
        metadata.put("mediaType", "image/png");
        return new BinaryResponse(metadata, png, "image/png");
    }

    private JSONObject status() throws Exception {
        JSONObject status = new JSONObject();
        status.put("model", android.os.Build.MODEL == null ? "" : android.os.Build.MODEL);
        status.put("androidVersion", android.os.Build.VERSION.RELEASE == null ? "" : android.os.Build.VERSION.RELEASE);
        status.put("shizukuShell", ShizukuShell.canUse());
        status.put("capabilities", new JSONArray(capabilities()));
        return status;
    }

    private JSONObject deviceSize(OperationContext operation) throws Exception {
        ShizukuShell.Result result = execRaw(
                new String[]{"wm", "size"}, 10_000, 2048, operation);
        if (result.code != 0) {
            throw new Failure("size-unavailable", "无法读取设备显示尺寸");
        }
        Matcher matcher = SCREEN_SIZE.matcher(result.output);
        int width = 0;
        int height = 0;
        while (matcher.find()) {
            width = Integer.parseInt(matcher.group(1));
            height = Integer.parseInt(matcher.group(2));
        }
        if (width <= 0 || height <= 0) throw new Failure("size-unavailable", "设备返回了无效的显示尺寸");
        return new JSONObject().put("width", width).put("height", height);
    }

    private JSONObject appsList(JSONObject params, OperationContext operation) throws Exception {
        boolean all = params.optBoolean("all", false);
        String[] argv = all
                ? new String[]{"pm", "list", "packages"}
                : new String[]{"pm", "list", "packages", "-3"};
        operation.checkAlive();
        ShizukuShell.Result result = mustExec(argv, 20_000, 64 * 1024, operation);
        List<String> names = new ArrayList<>();
        for (String line : result.output.replace("\r\n", "\n").split("\n")) {
            String trimmed = line.trim();
            if (trimmed.startsWith("package:")) names.add(trimmed.substring("package:".length()));
        }
        Collections.sort(names);
        JSONArray array = new JSONArray();
        for (String name : names) array.put(name);
        JSONObject output = new JSONObject();
        output.put("packages", array);
        return output;
    }

    private JSONObject uiTree(JSONObject params, OperationContext operation) throws Exception {
        operation.checkAlive();
        if (!FieldAccessibilityService.isRunning()) {
            throw new Failure("accessibility-unavailable",
                    "APP 模式 UI 树需要先启用本 App 的无障碍服务");
        }
        Object raw = params.opt("maxNodes");
        int maxNodes = raw instanceof Number ? ((Number) raw).intValue() : 120;
        try {
            return FieldAccessibilityService.readUiTree(maxNodes);
        } catch (Exception error) {
            throw new Failure("ui-tree-failed", "读取无障碍界面树失败");
        }
    }

    private JSONObject uiField(OperationContext operation) throws Exception {
        operation.checkAlive();
        if (!FieldAccessibilityService.isRunning()) {
            throw new Failure("accessibility-unavailable",
                    "APP 模式读取输入框需要先启用本 App 的无障碍服务");
        }
        JSONObject result;
        try {
            result = FieldAccessibilityService.readFocusedField();
        } catch (Exception error) {
            throw new Failure("field-read-failed", "读取当前焦点输入框失败");
        }
        operation.checkAlive();
        if (!result.optBoolean("ok", false)) {
            String message = result.optString("error", "");
            throw new Failure("field-read-failed",
                    message.isEmpty() ? "读取当前焦点输入框失败" : message);
        }
        return result;
    }

    private JSONObject imeGet(OperationContext operation) throws Exception {
        operation.checkAlive();
        ShizukuShell.Result result;
        try {
            result = ShizukuShell.execShell(context, IME_STATE_SCRIPT, 10_000, 32 * 1024);
        } catch (IOException error) {
            throw new Failure("ime-unavailable", "无法读取输入法状态");
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new Failure("cancelled", "操作已取消");
        }
        if (result.timedOut) throw new Failure("timeout", "操作超时");
        if (result.code != 0) throw new Failure("ime-unavailable", "无法读取输入法状态");
        operation.checkAlive();
        return ImeStateParser.parse(result.output);
    }

    private JSONObject imeSet(JSONObject params, OperationContext operation) throws Exception {
        String action = params.optString("action", "");
        if (!"use-adb-keyboard".equals(action) && !"restore-adb-keyboard".equals(action)) {
            throw new Failure("invalid-params", "action must be use-adb-keyboard or restore-adb-keyboard");
        }
        operation.checkAlive();
        String current = mustExec(
                new String[]{"settings", "get", "secure", "default_input_method"},
                10_000, 4 * 1024, operation).output.trim();
        JSONObject result = new JSONObject();
        result.put("ok", true);
        result.put("action", action);
        if ("use-adb-keyboard".equals(action)) {
            ShizukuShell.Result list = execRaw(
                    new String[]{"ime", "list", "-s"}, 10_000, 16 * 1024, operation);
            boolean installed = list.code == 0 && list.output.contains(ADB_KEYBOARD_PACKAGE);
            result.put("installed", installed);
            if (!installed) {
                result.put("changed", false);
                result.put("current", current);
                return result;
            }
            if (ADB_KEYBOARD_IME.equals(current)) {
                result.put("changed", false);
                result.put("already", true);
                result.put("current", current);
                return result;
            }
            if (imeBackup.isEmpty()) imeBackup = current;
            mustExec(new String[]{"ime", "set", ADB_KEYBOARD_IME}, 10_000, 4 * 1024, operation);
            imeCacheAt = 0;
            sleepBriefly(180, operation);
            String after = mustExec(
                    new String[]{"settings", "get", "secure", "default_input_method"},
                    10_000, 4 * 1024, operation).output.trim();
            result.put("changed", true);
            result.put("current", after);
            result.put("previous", current);
            return result;
        }
        if (imeBackup.isEmpty() || !SAFE_IME.matcher(imeBackup).matches()) {
            imeBackup = "";
            result.put("restored", false);
            result.put("current", current);
            result.put("reason", "no saved IME");
            return result;
        }
        if (!ADB_KEYBOARD_IME.equals(current)) {
            // The user changed the IME manually while the keyboard was open;
            // never overwrite their choice.
            imeBackup = "";
            result.put("restored", false);
            result.put("current", current);
            result.put("reason", "IME changed externally");
            return result;
        }
        String backup = imeBackup;
        mustExec(new String[]{"ime", "set", backup}, 10_000, 4 * 1024, operation);
        imeBackup = "";
        imeCacheAt = 0;
        sleepBriefly(180, operation);
        String after = mustExec(
                new String[]{"settings", "get", "secure", "default_input_method"},
                10_000, 4 * 1024, operation).output.trim();
        result.put("restored", true);
        result.put("current", after);
        result.put("previous", ADB_KEYBOARD_IME);
        return result;
    }

    private JSONObject appsCurrent(OperationContext operation) throws Exception {
        operation.checkAlive();
        ShizukuShell.Result result = runShellRaw(
                "dumpsys window | grep -m1 \"mCurrentFocus=\"", 10_000, 4 * 1024, operation);
        if (result.timedOut) throw new Failure("timeout", "操作超时");
        JSONObject output = new JSONObject();
        output.put("focus", result.code == 0 ? result.output.trim() : "");
        return output;
    }

    private JSONObject appsLaunch(JSONObject params, OperationContext operation) throws Exception {
        String packageName = requirePackage(params);
        operation.checkAlive();
        notifier.toast(DeviceNoticeFormatter.appLaunch(packageName));
        ShizukuShell.Result monkey = execRaw(
                new String[]{"monkey", "-p", packageName, "-c", "android.intent.category.LAUNCHER", "1"},
                20_000, 16 * 1024, operation);
        String combined = monkey.output == null ? "" : monkey.output;
        if (!combined.toLowerCase(Locale.ROOT).contains("no activities found")) {
            if (monkey.timedOut) throw new Failure("timeout", "操作超时");
            if (monkey.code != 0) {
                throw new Failure("app-launch-failed", combined.trim().isEmpty() ? "启动应用失败" : trim(combined));
            }
            return new JSONObject().put("result", "launched " + packageName);
        }
        ShizukuShell.Result resolved = execRaw(
                new String[]{"cmd", "package", "resolve-activity", "--brief", packageName},
                10_000, 16 * 1024, operation);
        if (resolved.timedOut) throw new Failure("timeout", "操作超时");
        String component = "";
        for (String line : (resolved.output == null ? "" : resolved.output).replace("\r\n", "\n").split("\n")) {
            String candidate = line.trim();
            if (candidate.matches("^[A-Za-z0-9_.]+/[A-Za-z0-9_.$]+$")) component = candidate;
        }
        if (component.isEmpty()) throw new Failure("app-launch-failed", "没有可启动的 Activity");
        mustExec(new String[]{"am", "start", "-n", component}, 20_000, 16 * 1024, operation);
        return new JSONObject().put("result", "launched " + component);
    }

    private JSONObject appsStop(JSONObject params, OperationContext operation) throws Exception {
        String packageName = requirePackage(params);
        operation.checkAlive();
        notifier.toast(DeviceNoticeFormatter.appStop(packageName));
        mustExec(new String[]{"am", "force-stop", packageName}, 20_000, 8 * 1024, operation);
        return new JSONObject().put("result", "stopped " + packageName);
    }

    private JSONObject inputTap(JSONObject params, OperationContext operation) throws Exception {
        int x = requireInt(params, "x", 0, 100_000);
        int y = requireInt(params, "y", 0, 100_000);
        operation.checkAlive();
        run(new String[]{"input", "tap", Integer.toString(x), Integer.toString(y)}, 10_000, operation);
        return new JSONObject();
    }

    private JSONObject inputSwipe(JSONObject params, OperationContext operation) throws Exception {
        int fromX = requireInt(params, "fromX", 0, 100_000);
        int fromY = requireInt(params, "fromY", 0, 100_000);
        int toX = requireInt(params, "toX", 0, 100_000);
        int toY = requireInt(params, "toY", 0, 100_000);
        int duration = params.has("durationMs")
                ? requireInt(params, "durationMs", 1, 60_000)
                : 300;
        operation.checkAlive();
        run(new String[]{"input", "swipe",
                Integer.toString(fromX), Integer.toString(fromY),
                Integer.toString(toX), Integer.toString(toY),
                Integer.toString(duration)}, 20_000, operation);
        return new JSONObject();
    }

    private JSONObject inputKey(JSONObject params, OperationContext operation) throws Exception {
        int keycode = requireInt(params, "keycode", 0, 10_000);
        int repeat = params.has("repeat") ? requireInt(params, "repeat", 1, 100) : 1;
        operation.checkAlive();
        String[] argv = new String[2 + repeat];
        argv[0] = "input";
        argv[1] = "keyevent";
        for (int index = 0; index < repeat; index += 1) {
            argv[2 + index] = Integer.toString(keycode);
        }
        run(argv, 10_000 + repeat * 150, operation);
        return new JSONObject();
    }

    private JSONObject inputText(JSONObject params, OperationContext operation) throws Exception {
        String text = params.optString("text", "");
        if (text.length() > 4096) throw new Failure("invalid-params", "文本过长");
        boolean clear = params.optBoolean("clear", false);
        probeIme(operation);
        if (clear) {
            StringBuilder keys = new StringBuilder("input keyevent KEYCODE_MOVE_END; input keyevent 67");
            for (int index = 0; index < 149; index += 1) keys.append(" 67");
            ShizukuShell.Result cleared = runShellRaw(keys.toString(), 20_000, 4 * 1024, operation);
            if (cleared.timedOut) throw new Failure("timeout", "操作超时");
            if (cleared.code != 0) {
                throw new Failure("input-failed", clearableOutput(cleared.output, "清空输入框失败"));
            }
        }
        String method = adbKeyboardInstalled ? "adbkeyboard" : "input";
        int characters = text.codePointCount(0, text.length());
        JSONObject result = new JSONObject();
        result.put("method", method);
        result.put("characters", characters);
        result.put("cleared", clear);
        if (text.isEmpty()) return result;
        operation.checkAlive();
        if (adbKeyboardInstalled) {
            if (!currentIme.contains(ADB_KEYBOARD_IME)) {
                mustExec(new String[]{"ime", "set", ADB_KEYBOARD_IME}, 10_000, 4 * 1024, operation);
                currentIme = ADB_KEYBOARD_IME;
                sleepBriefly(300, operation);
            }
            String[] segments = text.split("\n", -1);
            for (int index = 0; index < segments.length; index += 1) {
                String segment = segments[index];
                if (!segment.isEmpty()) {
                    String encoded = Base64.getEncoder().encodeToString(segment.getBytes(StandardCharsets.UTF_8));
                    ShizukuShell.Result broadcast = execRaw(
                            new String[]{"am", "broadcast", "-a", "ADB_INPUT_B64", "--es", "msg", encoded},
                            10_000, 8 * 1024, operation);
                    if (broadcast.code != 0 || !broadcast.output.contains("Broadcast completed")) {
                        throw new Failure("input-failed", "ADBKeyboard 广播失败");
                    }
                }
                if (index < segments.length - 1) {
                    run(new String[]{"input", "keyevent", "KEYCODE_ENTER"}, 10_000, operation);
                }
            }
            return result;
        }
        if (text.matches("(?s).*[^\\x20-\\x7E\\n].*")) {
            throw new Failure("input-unsupported",
                    "非 ASCII 文本需要安装 ADBKeyboard 输入法；当前仅支持纯 ASCII 文本");
        }
        String escaped = text.replace("\n", " ").replace("%", "\\%").replace(" ", "%s")
                .replace("'", "'\\''");
        ShizukuShell.Result typed = runShellRaw("input text '" + escaped + "'", 20_000, 4 * 1024, operation);
        if (typed.timedOut) throw new Failure("timeout", "操作超时");
        if (typed.code != 0) {
            throw new Failure("input-failed", clearableOutput(typed.output, "文本注入失败"));
        }
        return result;
    }

    private void probeIme(OperationContext operation) throws Failure {
        long now = System.currentTimeMillis();
        if (imeCacheAt > 0 && now - imeCacheAt <= 5_000L) return;
        ShizukuShell.Result list = execRaw(
                new String[]{"ime", "list", "-s"}, 10_000, 16 * 1024, operation);
        adbKeyboardInstalled = list.code == 0 && list.output.contains(ADB_KEYBOARD_PACKAGE);
        currentIme = "";
        if (adbKeyboardInstalled) {
            ShizukuShell.Result current = execRaw(
                    new String[]{"settings", "get", "secure", "default_input_method"},
                    10_000, 4 * 1024, operation);
            if (current.code == 0) currentIme = current.output.trim();
        }
        imeCacheAt = now;
    }

    private static String clearableOutput(String output, String fallback) {
        String value = trim(output);
        return value.isEmpty() ? fallback : value;
    }

    private JSONObject inputWake(OperationContext operation) throws Exception {
        wakeDevice(operation);
        KeyguardManager keyguard = (KeyguardManager) this.context.getSystemService(Context.KEYGUARD_SERVICE);
        PowerManager power = (PowerManager) this.context.getSystemService(Context.POWER_SERVICE);
        JSONObject result = new JSONObject();
        result.put("locked", keyguard != null && keyguard.isKeyguardLocked());
        result.put("awake", power != null && power.isInteractive());
        return result;
    }

    private void wakeDevice(OperationContext operation) throws Failure {
        operation.checkAlive();
        run(new String[]{"input", "keyevent", "224"}, 10_000, operation);
        // Non-secure keyguards can be dismissed; a secure lock screen is never
        // bypassed. The keyguard state is reported by input.wake.
        try {
            execRaw(new String[]{"wm", "dismiss-keyguard"}, 5_000, 4 * 1024, operation);
        } catch (Failure failure) {
            if ("cancelled".equals(failure.code) || "shizuku-unavailable".equals(failure.code)) {
                throw failure;
            }
            // Some ROMs reject wm dismiss-keyguard; the operation remains best-effort.
        }
    }

    private JSONObject screenStayAwake(JSONObject params, OperationContext operation) throws Exception {
        boolean requested = params.optBoolean("on", true);
        notifier.toast(DeviceNoticeFormatter.screenStayAwake(requested));
        int desired = requested ? STAY_ON_MASK : 0;
        StringBuilder details = new StringBuilder();
        ShizukuShell.Result put = execRaw(
                new String[]{"settings", "put", "global", STAY_ON_SETTING, Integer.toString(desired)},
                10_000, 4 * 1024, operation);
        if (put.code != 0) appendDetail(details, trim(put.output));
        ShizukuShell.Result state = execRaw(
                new String[]{"settings", "get", "global", STAY_ON_SETTING},
                10_000, 4 * 1024, operation);
        int parsed = state.code == 0 ? parseStayOn(state.output) : -1;
        boolean applied = state.code == 0 && (parsed > 0) == requested;
        if (!applied) {
            ShizukuShell.Result svc = execRaw(
                    new String[]{"svc", "power", "stayon", requested ? "true" : "false"},
                    10_000, 4 * 1024, operation);
            if (svc.code != 0) appendDetail(details, trim(svc.output));
            state = execRaw(
                    new String[]{"settings", "get", "global", STAY_ON_SETTING},
                    10_000, 4 * 1024, operation);
            parsed = state.code == 0 ? parseStayOn(state.output) : -1;
            applied = state.code == 0 && (parsed > 0) == requested;
            if (state.code != 0) appendDetail(details, trim(state.output));
        }
        JSONObject result = new JSONObject();
        result.put("requested", requested);
        result.put("applied", applied);
        if (state.code == 0) {
            result.put("on", parsed > 0);
            result.put("value", Integer.toString(parsed));
        } else {
            result.put("on", JSONObject.NULL);
            result.put("value", JSONObject.NULL);
        }
        if (!applied) {
            result.put("detail", details.length() > 0 ? details.toString() : STAY_ON_SETTING + " did not change");
        }
        return result;
    }

    private JSONObject screenBrightness(JSONObject params, OperationContext operation) throws Exception {
        int percent = 0;
        Object raw = params.opt("value");
        if (raw instanceof Number) {
            percent = (int) Math.round(((Number) raw).doubleValue());
        }
        percent = Math.max(0, Math.min(100, percent));
        notifier.toast(DeviceNoticeFormatter.screenBrightness(percent));
        String before = mustExec(
                new String[]{"settings", "get", "system", "screen_brightness_float"},
                10_000, 4 * 1024, operation).output.trim();
        mustExec(
                new String[]{"cmd", "display", "set-brightness", String.format(Locale.ROOT, "%.3f", percent / 100.0)},
                10_000, 4 * 1024, operation);
        sleepBriefly(400, operation);
        String after = mustExec(
                new String[]{"settings", "get", "system", "screen_brightness_float"},
                10_000, 4 * 1024, operation).output.trim();
        JSONObject result = new JSONObject();
        result.put("before", before);
        result.put("after", after);
        result.put("applied", !before.equals(after));
        return result;
    }

    private JSONObject screenHeadless(OperationContext operation) throws Exception {
        operation.checkAlive();
        notifier.toast(DeviceNoticeFormatter.screenHeadless());
        wakeDevice(operation);
        execRaw(new String[]{"svc", "power", "stayon", "true"}, 10_000, 4 * 1024, operation);
        String before = mustExec(
                new String[]{"settings", "get", "system", "screen_brightness_float"},
                10_000, 4 * 1024, operation).output.trim();
        mustExec(new String[]{"cmd", "display", "set-brightness", "0"}, 10_000, 4 * 1024, operation);
        sleepBriefly(400, operation);
        String after = mustExec(
                new String[]{"settings", "get", "system", "screen_brightness_float"},
                10_000, 4 * 1024, operation).output.trim();
        boolean dimmed = !before.equals(after);
        if (dimmed) displayBackup = before;
        return new JSONObject().put("dimmed", dimmed);
    }

    private JSONObject screenRestore(OperationContext operation) throws Exception {
        notifier.toast(DeviceNoticeFormatter.screenRestore());
        if (displayBackup == null || displayBackup.isEmpty()) {
            return new JSONObject().put("restored", false);
        }
        mustExec(new String[]{"cmd", "display", "set-brightness", displayBackup},
                10_000, 4 * 1024, operation);
        String brightness = displayBackup;
        displayBackup = null;
        return new JSONObject().put("restored", true).put("brightness", brightness);
    }

    private JSONObject shellExec(JSONObject params, OperationContext operation) throws Exception {
        String command = params.optString("command", "");
        if (command.isEmpty() || command.length() > 4096) {
            throw new Failure("invalid-params", "shell 命令长度无效");
        }
        notifier.toast(DeviceNoticeFormatter.shell());
        long remaining = operation.deadlineAt > 0 ? operation.deadlineAt - System.currentTimeMillis() : 30_000L;
        if (remaining <= 0) throw new Failure("timeout", "操作已超时");
        int timeoutMs = (int) Math.max(100L, Math.min(60_000L, remaining));
        Number requested = params.opt("timeoutMs") instanceof Number
                ? (Number) params.opt("timeoutMs") : null;
        if (requested != null) timeoutMs = Math.max(100, Math.min(timeoutMs, requested.intValue()));
        operation.checkAlive();
        ShizukuShell.Result result = runShellRaw(command, timeoutMs, 128 * 1024, operation);
        JSONObject output = new JSONObject();
        output.put("code", result.code);
        output.put("output", result.output);
        output.put("truncated", result.truncated);
        output.put("timedOut", result.timedOut);
        return output;
    }

    private ShizukuShell.Result execRaw(String[] argv, int timeoutMs, int maxOutput,
                                        OperationContext operation) throws Failure {
        operation.checkAlive();
        try {
            ShizukuShell.Result result = ShizukuShell.exec(
                    this.context, argv, timeoutMs, maxOutput);
            if (result.timedOut) throw new Failure("timeout", "操作超时");
            return result;
        } catch (IOException error) {
            throw new Failure("shizuku-unavailable", "需要已授权的 Shizuku shell 服务");
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new Failure("cancelled", "操作已取消");
        }
    }

    private ShizukuShell.Result run(String[] argv, int timeoutMs, OperationContext operation) throws Failure {
        ShizukuShell.Result result = execRaw(argv, timeoutMs, 16 * 1024, operation);
        if (result.code != 0) {
            throw new Failure("device-error", result.output.isEmpty() ? "设备命令执行失败" : trim(result.output));
        }
        return result;
    }

    private ShizukuShell.Result mustExec(String[] argv, int timeoutMs, int maxOutput,
                                         OperationContext operation) throws Failure {
        ShizukuShell.Result result = execRaw(argv, timeoutMs, maxOutput, operation);
        if (result.code != 0) {
            throw new Failure("device-error", result.output.isEmpty() ? "设备命令执行失败" : trim(result.output));
        }
        return result;
    }

    private ShizukuShell.Result runShellRaw(String command, int timeoutMs, int maxOutput,
                                            OperationContext operation) throws Failure {
        operation.checkAlive();
        try {
            ShizukuShell.Result result = ShizukuShell.execShell(
                    this.context, command, timeoutMs, maxOutput);
            return result;
        } catch (IOException error) {
            throw new Failure("shizuku-unavailable", "需要已授权的 Shizuku shell 服务");
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new Failure("cancelled", "操作已取消");
        }
    }

    private void sleepBriefly(long millis, OperationContext operation) throws Failure {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new Failure("cancelled", "操作已取消");
        }
        operation.checkAlive();
    }

    private static int parseStayOn(String output) {
        String raw = output == null ? "" : output.trim();
        if (raw.isEmpty() || "null".equals(raw)) return 0;
        try {
            int value = Integer.parseInt(raw);
            return Math.max(0, value);
        } catch (NumberFormatException error) {
            return 0;
        }
    }

    private static void appendDetail(StringBuilder builder, String text) {
        if (text == null || text.isEmpty()) return;
        if (builder.length() > 0) builder.append("; ");
        builder.append(text);
    }

    private static String requirePackage(JSONObject params) throws Failure {
        String packageName = params.optString("package", "");
        if (!packageName.matches("^[A-Za-z0-9_.]+$") || packageName.length() > 255) {
            throw new Failure("invalid-params", "package 名称无效");
        }
        return packageName;
    }

    private static String trim(String text) {
        String value = (text == null ? "" : text)
                .replaceAll("[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f]", "").trim();
        return value.length() > 400 ? value.substring(0, 400) : value;
    }

    private static int requireInt(JSONObject params, String name, int min, int max) throws Failure {
        Object value = params.opt(name);
        if (!(value instanceof Number)) throw new Failure("invalid-params", "参数 " + name + " 必须是整数");
        double number = ((Number) value).doubleValue();
        if (!Double.isFinite(number) || number != Math.rint(number)) {
            throw new Failure("invalid-params", "参数 " + name + " 必须是整数");
        }
        long parsed = ((Number) value).longValue();
        if (parsed < min || parsed > max) {
            throw new Failure("invalid-params", "参数 " + name + " 超出范围");
        }
        return (int) parsed;
    }
}
