package com.magiccrazyman.dsh.androidcontrol.remote;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class ImeStateParserTest {
    @Test
    public void parsesEditorConnectionAndMultilineState() throws Exception {
        String dump = "  mCurMethodId=com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME\n"
                + "  mServedView=com.example.app.ui.EditText{abc VFED..CL. ........ 0,0-100,100 #7f010001}\n"
                + "  mInputEditorInfo:\n"
                + "    inputType=0x20001 imeOptions=0x6 privateImeOptions=null\n"
                + "    actionLabel=null actionId=0\n"
                + "    packageName=com.example.app autofillId=1 fieldId=0x7f010001 fieldName=search\n"
                + "  mIsInputViewShown=true mStatusIcon=0\n"
                + "  mInputEditorInfo:\n"
                + "    inputType=0x0 imeOptions=0x0\n";
        JSONObject state = ImeStateParser.parse(dump);
        assertTrue(state.getBoolean("shown"));
        assertTrue(state.getBoolean("editable"));
        assertEquals(0x20001, state.getInt("inputType"));
        assertEquals(0x6, state.getInt("imeOptions"));
        assertEquals(6, state.getInt("action"));
        assertTrue(state.getBoolean("confirmable"));
        assertTrue(state.getBoolean("multiline"));
        assertEquals("com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME",
                state.getString("ime"));
        assertEquals("com.example.app.ui.EditText", state.getString("view"));
        assertEquals("0x7f010001", state.getString("fieldId"));
        assertEquals("search", state.getString("fieldName"));

        JSONObject decimal = ImeStateParser.parse(
                "  mServedView=org.chromium.chrome.browser.omnibox.UrlBarApi26{936d2aa}\n"
                + "  mInputEditorInfo:\n"
                + "    inputType=0x80011 imeOptions=0x12000002\n"
                + "    packageName=com.android.chrome autofillId=1 fieldId=2130775934 fieldName=null\n"
                + "  mIsInputViewShown=true\n");
        assertEquals("0x7f010f7e", decimal.getString("fieldId"));
        assertEquals("", decimal.getString("fieldName"));
        assertEquals("org.chromium.chrome.browser.omnibox.UrlBarApi26", decimal.getString("view"));
        assertEquals(2, decimal.getInt("action"));
        assertTrue(decimal.getBoolean("confirmable"));
        assertFalse(decimal.getBoolean("multiline"));

        JSONObject zeroId = ImeStateParser.parse(
                "  mInputEditorInfo:\n    inputType=0x1 imeOptions=0x0\n    fieldId=0 fieldName=null\n");
        assertEquals("", zeroId.getString("fieldId"));
    }

    @Test
    public void hiddenImeOrZeroInputTypeIsNotEditable() throws Exception {
        JSONObject hidden = ImeStateParser.parse(
                "  mInputEditorInfo:\n    inputType=0x1 imeOptions=0x2\n  mIsInputViewShown=false\n");
        assertFalse(hidden.getBoolean("shown"));
        assertFalse(hidden.getBoolean("editable"));
        assertFalse(hidden.getBoolean("confirmable"));
        JSONObject zero = ImeStateParser.parse(
                "  mInputEditorInfo:\n    inputType=0x0 imeOptions=0x6\n  mIsInputViewShown=true\n");
        assertTrue(zero.getBoolean("shown"));
        assertFalse(zero.getBoolean("editable"));
        assertFalse(zero.getBoolean("confirmable"));
        assertEquals("", zero.getString("view"));
        assertEquals("", zero.getString("fieldName"));
    }
}
