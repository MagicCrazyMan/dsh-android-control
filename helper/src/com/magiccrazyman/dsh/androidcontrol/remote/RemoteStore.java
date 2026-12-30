package com.magiccrazyman.dsh.androidcontrol.remote;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONObject;

import java.util.List;

/**
 * Pairing persistence. Records are authenticated-encrypted and never contain
 * the device private key, DSH session credentials or the plaintext pairing code.
 */
public final class RemoteStore {
    private static final String PREFS = "remote_helper_v1";
    private static final String KEY_PENDING = "pending";
    private static final String KEY_PAIRED = "paired";

    private RemoteStore() {}

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static PendingPairing loadPending(Context context) {
        String plaintext = SecureStore.open(prefs(context).getString(KEY_PENDING, null));
        if (plaintext == null) return null;
        try {
            return PendingPairing.fromJson(new JSONObject(plaintext));
        } catch (Exception error) {
            return null;
        }
    }

    public static void savePending(Context context, PendingPairing pending) throws Exception {
        String sealed = SecureStore.seal(pending.toJson().toString());
        if (!prefs(context).edit().putString(KEY_PENDING, sealed).commit()) {
            throw new IllegalStateException("could not persist pairing state");
        }
    }

    public static void clearPending(Context context) {
        prefs(context).edit().remove(KEY_PENDING).commit();
    }

    public static PairedHost loadPaired(Context context) {
        String plaintext = SecureStore.open(prefs(context).getString(KEY_PAIRED, null));
        if (plaintext == null) return null;
        try {
            return PairedHost.fromJson(new JSONObject(plaintext));
        } catch (Exception error) {
            return null;
        }
    }

    public static void savePaired(Context context, PairedHost paired) throws Exception {
        String sealed = SecureStore.seal(paired.toJson().toString());
        if (!prefs(context).edit().putString(KEY_PAIRED, sealed).commit()) {
            throw new IllegalStateException("could not persist pairing");
        }
    }

    public static void clearPaired(Context context) {
        prefs(context).edit().remove(KEY_PAIRED).commit();
    }

    /** Update the Host-approved set reported in hello-ack without re-pairing. */
    public static synchronized PairedHost updateHostScopes(Context context, List<String> hostScopes) throws Exception {
        PairedHost current = loadPaired(context);
        if (current == null) return null;
        PairedHost next = current.withHostScopes(hostScopes);
        if (!next.hostScopes.equals(current.hostScopes)) savePaired(context, next);
        return next;
    }

    /** Update the scopes accepted on this phone without re-pairing. */
    public static synchronized PairedHost updateLocalScopes(Context context, List<String> localScopes) throws Exception {
        PairedHost current = loadPaired(context);
        if (current == null) return null;
        PairedHost next = current.withLocalScopes(localScopes);
        savePaired(context, next);
        return next;
    }

    /** Remove all records and the device authentication key. */
    public static void unpair(Context context) {
        prefs(context).edit().remove(KEY_PENDING).remove(KEY_PAIRED).commit();
        DeviceIdentity.delete();
    }
}
