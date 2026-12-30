package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;

/**
 * Pure-JVM normalization of one posted notification. Android extraction stays
 * in AppNotificationListenerService; this class owns the bounded wire shape
 * shared with the DSH Host.
 */
final class NotificationPayload {
    static final int MAX_ID_CODE_POINTS = 64;
    static final int MAX_APP_LABEL_CODE_POINTS = 100;
    static final int MAX_PACKAGE_CODE_POINTS = 256;
    static final int MAX_TITLE_CODE_POINTS = 200;
    static final int MAX_TEXT_CODE_POINTS = 2000;
    static final int MAX_SUBTEXT_CODE_POINTS = 200;
    static final int MAX_CATEGORY_CODE_POINTS = 64;

    private NotificationPayload() {}

    static JSONObject build(String rawKey, String packageName, String appLabel, String title,
                            String text, String subText, long postedAt, boolean ongoing,
                            boolean clearable, String category, boolean contentMayBeRedacted)
            throws JSONException {
        boolean[] truncated = new boolean[1];
        JSONObject item = new JSONObject();
        item.put("id", idFor(rawKey));
        item.put("package", truncate(clean(packageName), MAX_PACKAGE_CODE_POINTS, truncated));
        item.put("appLabel", truncate(clean(appLabel), MAX_APP_LABEL_CODE_POINTS, truncated));
        item.put("title", truncate(clean(title), MAX_TITLE_CODE_POINTS, truncated));
        item.put("text", truncate(clean(text), MAX_TEXT_CODE_POINTS, truncated));
        item.put("subText", truncate(clean(subText), MAX_SUBTEXT_CODE_POINTS, truncated));
        item.put("postedAt", postedAt);
        item.put("ongoing", ongoing);
        item.put("clearable", clearable);
        item.put("category", truncate(clean(category), MAX_CATEGORY_CODE_POINTS, truncated));
        item.put("truncated", truncated[0]);
        item.put("contentMayBeRedacted", contentMayBeRedacted);
        return item;
    }

    static String idFor(String rawKey) {
        return DeviceProtocol.sha256Base64Url(
                (rawKey == null ? "" : rawKey).getBytes(StandardCharsets.UTF_8));
    }

    static String clean(String value) {
        if (value == null) return "";
        StringBuilder out = new StringBuilder(value.length());
        int index = 0;
        while (index < value.length()) {
            int codePoint = value.codePointAt(index);
            index += Character.charCount(codePoint);
            if (codePoint == '\r') {
                out.append('\n');
            } else if (codePoint == '\n' || codePoint == '\t'
                    || (codePoint >= 0x20 && codePoint != 0x7f)) {
                out.appendCodePoint(codePoint);
            } else {
                out.append(' ');
            }
        }
        return out.toString().trim();
    }

    static String truncate(String value, int maxCodePoints, boolean[] truncated) {
        if (value == null) return "";
        int count = value.codePointCount(0, value.length());
        if (count <= maxCodePoints) return value;
        if (truncated != null && truncated.length > 0) truncated[0] = true;
        int end = value.offsetByCodePoints(0, maxCodePoints);
        return value.substring(0, end);
    }
}
