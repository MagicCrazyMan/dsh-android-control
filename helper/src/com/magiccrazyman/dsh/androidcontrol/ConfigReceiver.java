package com.magiccrazyman.dsh.androidcontrol;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Receives the pairing token from the DSH Host plugin over adb broadcast.
 * The receiver requires android.permission.DUMP, which the adb shell holds,
 * so ordinary apps cannot reconfigure the token.
 */
public class ConfigReceiver extends BroadcastReceiver {
    static final String ACTION_SET_TOKEN = "com.magiccrazyman.dsh.androidcontrol.SET_TOKEN";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION_SET_TOKEN.equals(intent.getAction())) {
            setResultCode(Activity.RESULT_CANCELED);
            return;
        }
        String token = intent.getStringExtra("token");
        if (token == null || token.length() < 16 || token.length() > 128
                || !token.matches("[A-Za-z0-9._-]+")) {
            setResultCode(Activity.RESULT_CANCELED);
            return;
        }
        HelperPrefs.setToken(context, token);
        setResultCode(Activity.RESULT_OK);
    }
}
