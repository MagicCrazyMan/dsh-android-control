package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONObject;

/**
 * Validated title/body pair for one Agent-pushed notification. Kept free of
 * Android dependencies so bounds and defaults are unit-tested on the host JVM.
 * The Host enforces the same limits in plugin/lib/notifications.js.
 */
final class AgentNotification {
    static final String DEFAULT_TITLE = "DSH 通知";
    static final int MAX_TITLE_CODE_POINTS = 120;
    static final int MAX_TEXT_CODE_POINTS = 2000;

    final String title;
    final String text;

    private AgentNotification(String title, String text) {
        this.title = title;
        this.text = text;
    }

    static AgentNotification parse(JSONObject params) throws DeviceOperations.Failure {
        if (params == null) {
            throw new DeviceOperations.Failure("invalid-params", "通知参数缺失");
        }
        String title = DEFAULT_TITLE;
        if (params.has("title") && !params.isNull("title")) {
            Object rawTitle = params.opt("title");
            if (!(rawTitle instanceof String)) {
                throw new DeviceOperations.Failure("invalid-params", "title 必须是字符串");
            }
            title = ((String) rawTitle).trim();
            if (title.isEmpty()) {
                throw new DeviceOperations.Failure("invalid-params", "title 不能为空");
            }
        }
        Object rawText = params.opt("text");
        if (!(rawText instanceof String)) {
            throw new DeviceOperations.Failure("invalid-params", "text 必须是字符串");
        }
        String text = ((String) rawText).trim();
        if (text.isEmpty()) {
            throw new DeviceOperations.Failure("invalid-params", "text 不能为空");
        }
        if (codePoints(title) > MAX_TITLE_CODE_POINTS) {
            throw new DeviceOperations.Failure("invalid-params",
                    "title 超过 " + MAX_TITLE_CODE_POINTS + " 个字符上限");
        }
        if (codePoints(text) > MAX_TEXT_CODE_POINTS) {
            throw new DeviceOperations.Failure("invalid-params",
                    "text 超过 " + MAX_TEXT_CODE_POINTS + " 个字符上限");
        }
        return new AgentNotification(title, text);
    }

    private static int codePoints(String value) {
        return value.codePointCount(0, value.length());
    }
}
