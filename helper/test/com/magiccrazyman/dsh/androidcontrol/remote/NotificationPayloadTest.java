package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public final class NotificationPayloadTest {
    @Test
    public void buildsBoundedStablePayload() throws Exception {
        String key = "0|com.example.chat|123|null|10001";
        JSONObject first = NotificationPayload.build(
                key, "com.example.chat", "聊天", "张三", "你好", "现在",
                1767000000000L, false, true, "msg", false);
        JSONObject second = NotificationPayload.build(
                key, "com.example.chat", "聊天", "张三", "你好", "现在",
                1767000000001L, false, true, "msg", false);
        assertEquals(first.getString("id"), second.getString("id"));
        assertEquals("com.example.chat", first.getString("package"));
        assertEquals("聊天", first.getString("appLabel"));
        assertEquals("张三", first.getString("title"));
        assertEquals("你好", first.getString("text"));
        assertFalse(first.getBoolean("truncated"));
        assertFalse(first.getBoolean("contentMayBeRedacted"));
    }

    @Test
    public void truncatesByCodePointsAndSanitizesControlCharacters() throws Exception {
        String title = "😀".repeat(NotificationPayload.MAX_TITLE_CODE_POINTS + 5);
        JSONObject item = NotificationPayload.build(
                "key", "com.example.chat", "标签", title, "a\r\nb\u0001c", "",
                1L, true, false, "msg", true);
        assertEquals(NotificationPayload.MAX_TITLE_CODE_POINTS,
                item.getString("title").codePointCount(0, item.getString("title").length()));
        assertEquals("a\n\nb c", item.getString("text"));
        assertTrue(item.getBoolean("truncated"));
        assertTrue(item.getBoolean("ongoing"));
        assertTrue(item.getBoolean("contentMayBeRedacted"));
    }

    @Test
    public void idIsStableHashNotRawKey() throws Exception {
        String key = "very-secret-key";
        JSONObject item = NotificationPayload.build(
                key, "com.example.chat", "", "", "", "", 1L, false, true, "", false);
        assertFalse(item.getString("id").contains(key));
        assertEquals(NotificationPayload.idFor(key), item.getString("id"));
    }
}
