package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONObject;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Parses the bounded excerpt of `dumpsys input_method` produced by
 * {@link ShizukuDeviceOperations} when APP-mode native IME state is unavailable.
 */
final class ImeStateParser {
    private static final Pattern EDITOR = Pattern.compile(
            "inputType=(0x[0-9a-fA-F]+)\\s+imeOptions=(0x[0-9a-fA-F]+)",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern FIELD_ID = Pattern.compile(
            "\\bfieldId=(0x[0-9a-fA-F]+|[0-9]+)",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern FIELD_NAME = Pattern.compile(
            "\\bfieldName=([^\\s]+)",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern SERVED_VIEW = Pattern.compile(
            "^[ \\t]*mServedView=([^\\s{},]+)",
            Pattern.MULTILINE);
    private static final Pattern IME_ID = Pattern.compile(
            "^[ \\t]*mCurMethodId=([^\\s]+)",
            Pattern.MULTILINE);
    private static final Pattern SHOWN = Pattern.compile(
            "^[ \\t]*mIsInputViewShown=true",
            Pattern.MULTILINE);

    private ImeStateParser() {}

    static JSONObject parse(String dump) throws Exception {
        String text = dump == null ? "" : dump;
        boolean shown = SHOWN.matcher(text).find();
        Matcher editor = EDITOR.matcher(text);
        int inputType = 0;
        int imeOptions = 0;
        if (editor.find()) {
            inputType = Integer.parseUnsignedInt(editor.group(1).substring(2), 16);
            imeOptions = Integer.parseUnsignedInt(editor.group(2).substring(2), 16);
        }
        Matcher dedicated = FIELD_ID.matcher(text);
        Matcher named = FIELD_NAME.matcher(text);
        Matcher served = SERVED_VIEW.matcher(text);
        Matcher ime = IME_ID.matcher(text);
        String fieldId = "";
        if (dedicated.find()) {
            String raw = dedicated.group(1);
            try {
                long value = raw.startsWith("0x") || raw.startsWith("0X")
                        ? Long.parseLong(raw.substring(2), 16)
                        : Long.parseLong(raw, 10);
                if (value != 0) fieldId = "0x" + Long.toHexString(value);
            } catch (NumberFormatException ignored) {
                // Leave the field identity empty so callers fall back to view.
            }
        }
        String fieldName = "";
        if (named.find()) {
            fieldName = named.group(1);
            if ("null".equals(fieldName)) fieldName = "";
        }
        String view = served.find() ? served.group(1) : "";
        if ("null".equals(view)) view = "";
        String imeId = ime.find() ? ime.group(1) : "";
        boolean editable = shown && inputType != 0;
        int action = imeOptions & 0xff;
        JSONObject result = new JSONObject();
        result.put("shown", shown);
        result.put("editable", editable);
        result.put("inputType", inputType);
        result.put("imeOptions", imeOptions);
        result.put("action", action);
        result.put("confirmable", editable && action >= 2 && action <= 6);
        result.put("multiline", (inputType & 0x00020000) != 0);
        result.put("view", view);
        result.put("ime", imeId);
        result.put("fieldId", fieldId);
        result.put("fieldName", fieldName);
        return result;
    }
}
