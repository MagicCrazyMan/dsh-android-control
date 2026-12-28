package com.magiccrazyman.dsh.androidcontrol;

import android.accessibilityservice.AccessibilityService;
import android.content.Intent;
import android.graphics.Rect;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONObject;
import org.json.JSONArray;

import java.util.ArrayDeque;
import java.util.ArrayList;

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
    private HelperServer server;

    public static boolean isRunning() {
        return instance != null;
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
