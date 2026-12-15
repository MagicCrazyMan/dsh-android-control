package com.magiccrazyman.dsh.fieldhelper;

import android.accessibilityservice.AccessibilityService;
import android.content.Intent;
import android.graphics.Rect;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONObject;

import java.util.ArrayDeque;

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

    static boolean isRunning() {
        return instance != null;
    }

    @Override
    public void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        if (server == null) {
            server = new HelperServer(getApplicationContext(), this);
        }
        server.start();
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
