package com.magiccrazyman.dsh.androidcontrol;

import android.content.Context;
import android.content.SharedPreferences;

/** Small private preference store for the panel pairing token. */
final class HelperPrefs {
    private static final String FILE = "field_helper";
    private static final String KEY_TOKEN = "token";

    private HelperPrefs() {}

    static String getToken(Context context) {
        return context.getSharedPreferences(FILE, Context.MODE_PRIVATE)
                .getString(KEY_TOKEN, "");
    }

    static void setToken(Context context, String token) {
        SharedPreferences prefs = context.getSharedPreferences(FILE, Context.MODE_PRIVATE);
        SharedPreferences.Editor editor = prefs.edit();
        editor.putString(KEY_TOKEN, token);
        editor.apply();
    }
}
