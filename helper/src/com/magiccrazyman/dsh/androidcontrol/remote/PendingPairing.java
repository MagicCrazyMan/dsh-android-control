package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** Locally retained claim awaiting the owner's decision in DSH. */
public final class PendingPairing {
    public final String origin;
    public final HostInfo host;
    public final String pendingId;
    public final List<String> allowedScopes;
    public final long expiresAt;

    public PendingPairing(String origin, HostInfo host, String pendingId,
                          List<String> allowedScopes, long expiresAt) {
        this.origin = origin;
        this.host = host;
        this.pendingId = pendingId;
        this.allowedScopes = DeviceProtocol.normalizeScopes(allowedScopes, false);
        this.expiresAt = expiresAt;
    }

    public JSONObject toJson() throws JSONException {
        JSONObject object = new JSONObject();
        object.put("origin", origin);
        object.put("host", host.toJson());
        object.put("pendingId", pendingId);
        JSONArray scopes = new JSONArray();
        for (String scope : allowedScopes) scopes.put(scope);
        object.put("allowedScopes", scopes);
        object.put("expiresAt", expiresAt);
        return object;
    }

    public static PendingPairing fromJson(JSONObject object) throws JSONException {
        String origin = object.getString("origin");
        HostInfo host = HostInfo.fromJson(object.getJSONObject("host"));
        String pendingId = object.getString("pendingId");
        if (pendingId.isEmpty() || pendingId.length() > 80) throw new JSONException("pending id is invalid");
        List<String> allowed = parseScopes(object.getJSONArray("allowedScopes"));
        long expiresAt = object.getLong("expiresAt");
        return new PendingPairing(origin, host, pendingId, allowed, expiresAt);
    }

    static List<String> parseScopes(JSONArray array) throws JSONException {
        List<String> values = new ArrayList<>();
        for (int index = 0; index < array.length(); index += 1) {
            Object value = array.get(index);
            if (!(value instanceof String)) throw new JSONException("scope is not text");
            values.add((String) value);
        }
        try {
            return DeviceProtocol.normalizeScopes(values, false);
        } catch (IllegalArgumentException error) {
            throw new JSONException("scope list is invalid");
        }
    }
}
