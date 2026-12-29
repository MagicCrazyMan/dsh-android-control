package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.fail;

public final class AgentNotificationTest {
    private static DeviceOperations.Failure parseFailure(JSONObject params) {
        try {
            AgentNotification.parse(params);
        } catch (DeviceOperations.Failure failure) {
            return failure;
        }
        fail("expected parse failure");
        return null;
    }

    @Test
    public void defaultsTitleAndTrimsText() throws Exception {
        AgentNotification notification = AgentNotification.parse(
                new JSONObject().put("text", "  任务完成\n请查看结果  "));
        assertEquals("DSH 通知", notification.title);
        assertEquals("任务完成\n请查看结果", notification.text);
    }

    @Test
    public void acceptsExplicitTitleAndEmojiWithinCodePointLimits() throws Exception {
        String title = "😀".repeat(AgentNotification.MAX_TITLE_CODE_POINTS);
        String text = "😀".repeat(AgentNotification.MAX_TEXT_CODE_POINTS);
        AgentNotification notification = AgentNotification.parse(
                new JSONObject().put("title", "  " + title + "  ").put("text", text));
        assertEquals(title, notification.title);
        assertEquals(text, notification.text);
    }

    @Test
    public void rejectsMissingEmptyAndOversizedFields() throws Exception {
        assertEquals("invalid-params", parseFailure(new JSONObject()).code);
        assertEquals("invalid-params", parseFailure(new JSONObject().put("text", "  ")).code);
        assertEquals("invalid-params", parseFailure(new JSONObject()
                .put("title", "  ").put("text", "hello")).code);
        assertEquals("invalid-params", parseFailure(new JSONObject()
                .put("title", 42).put("text", "hello")).code);
        assertEquals("invalid-params", parseFailure(new JSONObject()
                .put("text", 42)).code);
        assertEquals("invalid-params", parseFailure(new JSONObject()
                .put("title", "a".repeat(AgentNotification.MAX_TITLE_CODE_POINTS + 1))
                .put("text", "hello")).code);
        assertEquals("invalid-params", parseFailure(new JSONObject()
                .put("text", "a".repeat(AgentNotification.MAX_TEXT_CODE_POINTS + 1))).code);
    }
}
