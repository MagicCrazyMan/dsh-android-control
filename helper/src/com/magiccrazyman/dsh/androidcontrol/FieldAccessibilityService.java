package com.magiccrazyman.dsh.androidcontrol;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.graphics.Bitmap;
import android.graphics.ColorSpace;
import android.graphics.Path;
import android.hardware.HardwareBuffer;
import android.content.Intent;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityEvent;

import org.json.JSONObject;
import org.json.JSONArray;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import com.magiccrazyman.dsh.androidcontrol.remote.DeviceStateMonitor;

/**
 * Optional accessibility helper for the DSH Android panel.
 *
 * It only reads the currently focused editable field on request from the
 * local Host server. It does not intercept keys, capture the screen, draw
 * overlays, or persist input text. Being a normal AccessibilityService it
 * does not occupy UiAutomation and can run next to GKD's accessibility and
 * automation services.
 */
public class FieldAccessibilityService extends AccessibilityService {
    private static volatile FieldAccessibilityService instance;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private HelperServer server;

    public static boolean isRunning() {
        return instance != null;
    }

    /** Perform a single-finger tap at absolute screen coordinates. */
    public static boolean tap(float x, float y, long holdMs) throws Exception {
        FieldAccessibilityService service = requireService();
        Path path = new Path();
        path.moveTo(x, y);
        long duration = Math.max(1L, Math.min(10_000L, holdMs));
        return dispatchSingleFinger(service, path, duration);
    }

    /** Perform a single-finger swipe at absolute screen coordinates. */
    public static boolean swipe(float fromX, float fromY, float toX, float toY, long durationMs)
            throws Exception {
        FieldAccessibilityService service = requireService();
        Path path = new Path();
        path.moveTo(fromX, fromY);
        path.lineTo(toX, toY);
        return dispatchSingleFinger(service, path, Math.max(1L, Math.min(60_000L, durationMs)));
    }

    /** Perform one accessibility global action on the main thread. */
    public static boolean globalAction(int action) throws Exception {
        FieldAccessibilityService service = requireService();
        AtomicReference<Boolean> performed = new AtomicReference<>(false);
        CountDownLatch latch = new CountDownLatch(1);
        MAIN.post(() -> {
            try {
                performed.set(service.performGlobalAction(action));
            } finally {
                latch.countDown();
            }
        });
        if (!latch.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("global action timed out");
        return Boolean.TRUE.equals(performed.get());
    }

    /** Return "package/activity" for the active window when the lock screen is absent. */
    public static String currentFocus() throws Exception {
        FieldAccessibilityService service = requireService();
        AccessibilityNodeInfo root = service.getRootInActiveWindow();
        if (root == null) return "";
        String pkg = safe(root.getPackageName());
        // Keep the same shape the Host parses from `dumpsys window`; the
        // accessibility API exposes the package but not the activity name.
        return pkg.isEmpty() ? "" : "mCurrentFocus=Window{0 u0 " + pkg + "/.}";
    }

    /** Native IME editor state derived from the focused accessibility node. */
    public static JSONObject readImeState(android.content.Context context) throws Exception {
        FieldAccessibilityService service = requireService();
        AccessibilityNodeInfo node = service.findFocusedEditableNode();
        JSONObject result = new JSONObject();
        boolean editable = node != null && (node.isEditable() || isEditableClass(safe(node.getClassName())));
        int inputType = node == null ? 0 : node.getInputType();
        boolean supportsImeEnter = Build.VERSION.SDK_INT >= 30 && node != null
                && supportsImeEnter(node);
        int action = supportsImeEnter ? 6 : 0;
        String imeId = "";
        try {
            imeId = Settings.Secure.getString(context.getContentResolver(),
                    Settings.Secure.DEFAULT_INPUT_METHOD);
        } catch (Throwable ignored) {
            // Report an empty IME id if the setting is unavailable.
        }
        String className = node == null ? "" : safe(node.getClassName());
        String resourceId = node == null ? "" : safe(node.getViewIdResourceName());
        result.put("shown", node != null);
        result.put("editable", editable && node != null);
        result.put("inputType", inputType);
        result.put("imeOptions", 0);
        result.put("action", action);
        result.put("confirmable", editable && supportsImeEnter);
        result.put("multiline", (inputType & 0x00020000) != 0);
        result.put("view", className.replace("android.widget.", ""));
        result.put("ime", imeId == null ? "" : imeId);
        result.put("fieldId", "");
        result.put("fieldName", resourceId);
        return result;
    }

    /**
     * Replace the focused editable field's text and (optionally) selection.
     * Only the focused non-password node is modified. Returns the same shape
     * as {@link #readFocusedField()} so the Host can verify the write.
     */
    public static JSONObject replaceFocusedFieldText(String text, int selectionStart, int selectionEnd)
            throws Exception {
        FieldAccessibilityService service = requireService();
        AccessibilityNodeInfo node = service.findFocusedEditableNode();
        if (node == null) {
            JSONObject out = new JSONObject();
            out.put("ok", false);
            out.put("code", "field-not-found");
            out.put("error", "当前没有焦点可编辑输入框");
            return out;
        }
        if (node.isPassword()) {
            JSONObject out = new JSONObject();
            out.put("ok", false);
            out.put("code", "field-password");
            out.put("error", "密码输入框不支持通过无障碍写入");
            return out;
        }
        Bundle arguments = new Bundle();
        arguments.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        if (!node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments)) {
            JSONObject out = new JSONObject();
            out.put("ok", false);
            out.put("code", "field-set-text-unsupported");
            out.put("error", "当前输入框不支持无障碍文本替换");
            return out;
        }
        if (selectionStart >= 0 && selectionEnd >= selectionStart) {
            try {
                Bundle selection = new Bundle();
                selection.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, selectionStart);
                selection.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, selectionEnd);
                node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, selection);
            } catch (Throwable ignored) {
                // Selection is best-effort; the text replacement already happened.
            }
        }
        return new JSONObject(service.readFocusedFieldJson());
    }

    /** Send the focused editor's IME action (for example Enter/Done). */
    public static boolean performFocusedImeAction() throws Exception {
        FieldAccessibilityService service = requireService();
        AccessibilityNodeInfo node = service.findFocusedEditableNode();
        if (node == null || Build.VERSION.SDK_INT < 30) return false;
        if (!supportsImeEnter(node)) return false;
        return node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId());
    }

    /** Start an activity from the accessibility service context. */
    public static void launchIntent(Intent intent) throws Exception {
        FieldAccessibilityService service = requireService();
        service.startActivity(intent);
    }

    /** Capture the full display as a software ARGB bitmap (Android 11+). */
    public static Bitmap captureScreenshot() throws Exception {
        FieldAccessibilityService service = requireService();
        if (Build.VERSION.SDK_INT < 30) throw new IllegalStateException("screenshot requires Android 11");
        AtomicReference<Bitmap> bitmap = new AtomicReference<>();
        AtomicReference<String> failure = new AtomicReference<>("");
        CountDownLatch latch = new CountDownLatch(1);
        MAIN.post(() -> {
            try {
                service.takeScreenshot(Display.DEFAULT_DISPLAY, service.getMainExecutor(),
                        new TakeScreenshotCallback() {
                            @Override
                            public void onSuccess(ScreenshotResult result) {
                                try {
                                    HardwareBuffer buffer = result.getHardwareBuffer();
                                    Bitmap wrapped = Bitmap.wrapHardwareBuffer(buffer, result.getColorSpace());
                                    if (wrapped != null) {
                                        Bitmap copy = wrapped.copy(Bitmap.Config.ARGB_8888, false);
                                        bitmap.set(copy);
                                    }
                                    try {
                                        buffer.close();
                                    } catch (Throwable ignored) {
                                        // Closed by the framework on some versions.
                                    }
                                } catch (Throwable error) {
                                    failure.set("截图解码失败");
                                } finally {
                                    latch.countDown();
                                }
                            }

                            @Override
                            public void onFailure(int errorCode) {
                                failure.set(screenshotError(errorCode));
                                latch.countDown();
                            }
                        });
            } catch (Throwable error) {
                failure.set("截图请求失败");
                latch.countDown();
            }
        });
        if (!latch.await(15, TimeUnit.SECONDS)) throw new IllegalStateException("截图超时");
        if (bitmap.get() == null) {
            String detail = failure.get();
            throw new IllegalStateException(detail == null || detail.isEmpty() ? "无法抓取屏幕" : detail);
        }
        return bitmap.get();
    }

    /**
     * Read a compact snapshot of the active window's accessibility tree for
     * APP-mode android_ui. Called off the main thread; no event stream or
     * persistent screen state is kept. Password field text is omitted.
     */
    public static JSONObject readUiTree(int maxNodes) throws Exception {
        FieldAccessibilityService service = instance;
        if (service == null) throw new IllegalStateException("accessibility service is not connected");
        return service.collectUiTree(maxNodes);
    }

    /**
     * Read the currently focused editable field for APP-mode input sync.
     * Returns the same bounded JSON shape as the legacy loopback /field API.
     */
    public static JSONObject readFocusedField() throws Exception {
        FieldAccessibilityService service = instance;
        if (service == null) throw new IllegalStateException("accessibility service is not connected");
        return new JSONObject(service.readFocusedFieldJson());
    }

    private static final class PendingNode {
        final AccessibilityNodeInfo node;
        final int depth;

        PendingNode(AccessibilityNodeInfo node, int depth) {
            this.node = node;
            this.depth = depth;
        }
    }

    private static FieldAccessibilityService requireService() throws Exception {
        FieldAccessibilityService service = instance;
        if (service == null) throw new IllegalStateException("无障碍服务未启用或未连接");
        return service;
    }

    private static boolean isEditableClass(String className) {
        return className.contains("EditText") || className.contains("AutoCompleteTextView")
                || className.contains("SearchAutoComplete") || className.contains("TextInputEditText");
    }

    private static boolean supportsImeEnter(AccessibilityNodeInfo node) {
        if (Build.VERSION.SDK_INT < 30) return false;
        List<AccessibilityNodeInfo.AccessibilityAction> actions = node.getActionList();
        if (actions == null) return false;
        for (AccessibilityNodeInfo.AccessibilityAction action : actions) {
            if (action.getId() == AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId()) return true;
        }
        return false;
    }

    private static String screenshotError(int code) {
        if (Build.VERSION.SDK_INT >= 30) {
            if (code == AccessibilityService.ERROR_TAKE_SCREENSHOT_NO_ACCESSIBILITY_ACCESS) {
                return "无障碍截图权限不可用";
            }
            if (code == AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR) {
                return "系统截图服务返回错误";
            }
            if (code == AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT) {
                return "截图请求过于频繁";
            }
            if (code == AccessibilityService.ERROR_TAKE_SCREENSHOT_INVALID_DISPLAY) {
                return "显示不可用";
            }
        }
        return "系统拒绝了截图请求（可能受锁屏或 FLAG_SECURE 保护）";
    }

    private static boolean dispatchSingleFinger(FieldAccessibilityService service, Path path, long durationMs)
            throws Exception {
        AtomicReference<Boolean> completed = new AtomicReference<>(false);
        AtomicReference<String> failure = new AtomicReference<>("");
        CountDownLatch latch = new CountDownLatch(1);
        MAIN.post(() -> {
            try {
                GestureDescription.StrokeDescription stroke =
                        new GestureDescription.StrokeDescription(path, 0, durationMs);
                GestureDescription gesture = new GestureDescription.Builder().addStroke(stroke).build();
                boolean accepted = service.dispatchGesture(gesture,
                        new AccessibilityService.GestureResultCallback() {
                            @Override
                            public void onCompleted(GestureDescription description) {
                                completed.set(true);
                                latch.countDown();
                            }

                            @Override
                            public void onCancelled(GestureDescription description) {
                                failure.set("手势被系统取消");
                                latch.countDown();
                            }
                        }, null);
                if (!accepted) {
                    failure.set("系统拒绝了手势");
                    latch.countDown();
                }
            } catch (Throwable error) {
                failure.set("手势发送失败");
                latch.countDown();
            }
        });
        if (!latch.await(Math.max(5_000L, durationMs + 3_000L), TimeUnit.MILLISECONDS)) {
            throw new IllegalStateException("手势执行超时");
        }
        if (!Boolean.TRUE.equals(completed.get())) {
            throw new IllegalStateException(failure.get().isEmpty() ? "手势未完成" : failure.get());
        }
        return true;
    }

    private AccessibilityNodeInfo findFocusedEditableNode() {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return null;
        AccessibilityNodeInfo node = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        if (node == null) node = findFocusedEditable(root);
        if (node == null) return null;
        String className = safe(node.getClassName());
        if (!node.isEditable() && !isEditableClass(className)) return null;
        return node;
    }

    private JSONObject collectUiTree(int requestedMaxNodes) throws Exception {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) throw new IllegalStateException("no active window");
        int maxNodes = Math.max(1, Math.min(300, requestedMaxNodes));
        int visited = 0;
        boolean truncated = false;
        String packageName = safe(root.getPackageName());
        JSONArray nodes = new JSONArray();
        ArrayList<PendingNode> stack = new ArrayList<>();
        stack.add(new PendingNode(root, 0));
        while (!stack.isEmpty() && visited < 4000) {
            PendingNode pending = stack.remove(stack.size() - 1);
            visited += 1;
            AccessibilityNodeInfo node = pending.node;
            if (node == null) continue;
            String className = safe(node.getClassName());
            String text = safe(node.getText());
            boolean password = node.isPassword();
            String description = safe(node.getContentDescription());
            String resourceId = safe(node.getViewIdResourceName());
            boolean clickable = node.isClickable();
            boolean scrollable = node.isScrollable();
            boolean checkable = node.isCheckable();
            boolean checked = node.isChecked();
            boolean focused = node.isFocused();
            boolean editable = node.isEditable()
                    || className.matches(".*(EditText|AutoCompleteTextView|SearchAutoComplete).*");
            Rect bounds = new Rect();
            node.getBoundsInScreen(bounds);
            int width = bounds.width();
            int height = bounds.height();
            if (!password && text.length() > 240) text = text.substring(0, 240);
            if (description.length() > 240) description = description.substring(0, 240);
            if (resourceId.length() > 240) resourceId = resourceId.substring(0, 240);
            if (packageName.isEmpty()) packageName = safe(node.getPackageName());
            boolean interesting = node.isVisibleToUser() && width >= 8 && height >= 8
                    && (clickable || editable || scrollable || checkable
                    || !text.isEmpty() || !description.isEmpty());
            if (interesting) {
                if (nodes.length() < maxNodes) {
                    JSONObject item = new JSONObject();
                    item.put("class", className);
                    // Never export a password field's value, even if an app
                    // incorrectly exposes it as plain text.
                    item.put("text", password ? "" : text);
                    item.put("desc", description);
                    item.put("resourceId", resourceId);
                    item.put("clickable", clickable);
                    item.put("editable", editable);
                    item.put("scrollable", scrollable);
                    item.put("checkable", checkable);
                    item.put("checked", checked);
                    item.put("focused", focused);
                    JSONArray boundsArray = new JSONArray();
                    boundsArray.put(bounds.left);
                    boundsArray.put(bounds.top);
                    boundsArray.put(bounds.right);
                    boundsArray.put(bounds.bottom);
                    item.put("bounds", boundsArray);
                    nodes.put(item);
                } else {
                    truncated = true;
                }
            }
            int childCount = node.getChildCount();
            if (childCount > 0) {
                if (pending.depth >= 80) {
                    truncated = true;
                } else {
                    for (int index = childCount - 1; index >= 0; index -= 1) {
                        AccessibilityNodeInfo child = node.getChild(index);
                        if (child != null) stack.add(new PendingNode(child, pending.depth + 1));
                    }
                }
            }
        }
        if (!stack.isEmpty()) truncated = true;
        JSONObject result = new JSONObject();
        result.put("package", packageName);
        result.put("nodes", nodes);
        result.put("truncated", truncated);
        return result;
    }

    @Override
    public void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        // The .dev variant is installed next to production during real-device
        // testing; it shares the legacy loopback port and only serves APP-mode
        // UI-tree reads, so it must not start the old adb field HTTP server.
        boolean developmentVariant = getApplicationInfo().packageName.endsWith(".dev");
        if (server == null && !developmentVariant) {
            server = new HelperServer(getApplicationContext(), this);
        }
        if (server != null) server.start();
        DeviceStateMonitor.notifyChanged();
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        // Read on demand from the local server; no event stream is stored.
    }

    @Override
    public void onInterrupt() {
        // Nothing to interrupt: reads are short, synchronous calls.
    }

    @Override
    public boolean onUnbind(Intent intent) {
        shutdown();
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        shutdown();
        super.onDestroy();
    }

    private void shutdown() {
        if (server != null) {
            server.stop();
            server = null;
        }
        if (instance == this) {
            instance = null;
            DeviceStateMonitor.notifyChanged();
        }
    }

    /**
     * Serialize the focused editable field as a single JSON object.
     * Called on the helper's HTTP thread.
     */
    String readFocusedFieldJson() {
        try {
            AccessibilityNodeInfo root = getRootInActiveWindow();
            if (root == null) {
                return notFound("no active window");
            }
            AccessibilityNodeInfo node = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
            if (node == null) {
                node = findFocusedEditable(root);
            }
            if (node == null) {
                return notFound("no focused input field");
            }
            String className = safe(node.getClassName());
            boolean editable = node.isEditable();
            if (!editable && !className.contains("EditText")
                    && !className.contains("AutoCompleteTextView")
                    && !className.contains("SearchAutoComplete")) {
                return notFound("focused node is not editable");
            }

            CharSequence textChars = node.getText();
            String text = textChars == null ? "" : textChars.toString();
            CharSequence hintChars = node.getHintText();
            String hint = hintChars == null ? "" : hintChars.toString();
            boolean password = node.isPassword();
            boolean masked = password || (!text.isEmpty() && text.matches("[\\u2022\\u00b7*]+"));
            if (masked) {
                text = "";
            }
            // Some SearchAutoComplete widgets expose the hint/placeholder as
            // their text; do not prefill the panel with the placeholder.
            if (!hint.isEmpty() && text.equals(hint)) {
                text = "";
            }

            int selectionStart = -1;
            int selectionEnd = -1;
            if (!masked) {
                try {
                    selectionStart = node.getTextSelectionStart();
                    selectionEnd = node.getTextSelectionEnd();
                } catch (Exception ignored) {
                    // Some providers do not implement selection; keep -1.
                }
            }

            Rect bounds = new Rect();
            node.getBoundsInScreen(bounds);
            String packageName = safe(node.getPackageName());
            String resourceId = node.getViewIdResourceName();
            if (resourceId == null) {
                resourceId = "";
            }
            int windowId = node.getWindowId();
            String fieldKey = packageName + "|" + resourceId + "|" + className + "|" + windowId;

            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("found", true);
            out.put("editable", editable);
            out.put("masked", masked);
            out.put("text", text);
            out.put("hint", hint);
            out.put("selectionStart", selectionStart);
            out.put("selectionEnd", selectionEnd);
            out.put("packageName", packageName);
            out.put("className", className.replace("android.widget.", ""));
            out.put("resourceId", resourceId);
            out.put("windowId", windowId);
            out.put("bounds", bounds.left + "," + bounds.top + "," + bounds.right + "," + bounds.bottom);
            out.put("fieldKey", fieldKey);
            return out.toString();
        } catch (Exception error) {
            return errorJson("read failed: " + error);
        }
    }

    private AccessibilityNodeInfo findFocusedEditable(AccessibilityNodeInfo root) {
        ArrayDeque<AccessibilityNodeInfo> queue = new ArrayDeque<>();
        queue.add(root);
        int visited = 0;
        while (!queue.isEmpty() && visited < 250) {
            AccessibilityNodeInfo node = queue.removeFirst();
            visited += 1;
            if (node == null) {
                continue;
            }
            if (node.isEditable() && node.isFocused()) {
                return node;
            }
            int count = node.getChildCount();
            for (int index = 0; index < count; index += 1) {
                AccessibilityNodeInfo child = node.getChild(index);
                if (child != null) {
                    queue.addLast(child);
                }
            }
        }
        return null;
    }

    private static String safe(CharSequence value) {
        return value == null ? "" : value.toString();
    }

    private static String notFound(String reason) {
        try {
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("found", false);
            out.put("masked", false);
            out.put("text", "");
            out.put("className", "");
            out.put("fieldKey", "");
            out.put("reason", reason);
            return out.toString();
        } catch (Exception ignored) {
            return "{\"ok\":true,\"found\":false}";
        }
    }

    private static String errorJson(String message) {
        try {
            JSONObject out = new JSONObject();
            out.put("ok", false);
            out.put("found", false);
            out.put("masked", false);
            out.put("text", "");
            out.put("error", message);
            return out.toString();
        } catch (Exception ignored) {
            return "{\"ok\":false,\"found\":false,\"error\":\"read failed\"}";
        }
    }
}
