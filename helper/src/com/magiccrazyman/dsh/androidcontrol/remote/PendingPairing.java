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
    /** Optional leaf-SPKI SHA-256 pin for a self-signed/private listener. */
    public final String tlsSpkiSha256;

    public PendingPairing(String origin, HostInfo host, String pendingId,
                          List<String> allowedScopes, long expiresAt) {
        this(origin, host, pendingId, allowedScopes, expiresAt, null);
    }

    public PendingPairing(String origin, HostInfo host, String pendingId,
                          List<String> allowedScopes, long expiresAt, String tlsSpkiSha256) {
        this.origin = origin;
        this.host = host;
        this.pendingId = pendingId;
        this.allowedScopes = DeviceProtocol.normalizeScopes(allowedScopes, false);
        this.expiresAt = expiresAt;
        this.tlsSpkiSha256 = ServerCertificatePin.normalize(tlsSpkiSha256);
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
        if (tlsSpkiSha256 != null) object.put("tlsSpkiSha256", tlsSpkiSha256);
        return object;
    }

    public static PendingPairing fromJson(JSONObject object) throws JSONException {
        String origin = object.getString("origin");
        HostInfo host = HostInfo.fromJson(object.getJSONObject("host"));
        String pendingId = object.getString("pendingId");
        if (pendingId.isEmpty() || pendingId.length() > 80) throw new JSONException("pending id is invalid");
        List<String> allowed = parseScopes(object.getJSONArray("allowedScopes"));
        long expiresAt = object.getLong("expiresAt");
        String tlsPin = null;
        if (object.has("tlsSpkiSha256") && !object.isNull("tlsSpkiSha256")) {
            Object raw = object.opt("tlsSpkiSha256");
            if (!(raw instanceof String)) throw new JSONException("tls pin is invalid");
            try {
                tlsPin = ServerCertificatePin.normalize((String) raw);
            } catch (IllegalArgumentException error) {
                throw new JSONException("tls pin is invalid");
            }
            if (tlsPin == null) throw new JSONException("tls pin is invalid");
        }
        return new PendingPairing(origin, host, pendingId, allowed, expiresAt, tlsPin);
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
