package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.List;

/** A durable pairing record. The device private key stays in Android Keystore. */
public final class PairedHost {
    public final String origin;
    public final HostInfo host;
    public final List<String> hostScopes;
    public final List<String> localScopes;
    public final String deviceName;
    public final long pairedAt;

    public PairedHost(String origin, HostInfo host, List<String> hostScopes,
                      List<String> localScopes, String deviceName, long pairedAt) {
        this.origin = origin;
        this.host = host;
        this.hostScopes = DeviceProtocol.normalizeScopes(hostScopes, false);
        this.localScopes = DeviceProtocol.normalizeScopes(localScopes, false);
        this.deviceName = deviceName;
        this.pairedAt = pairedAt;
        if (!this.hostScopes.containsAll(this.localScopes)) {
            throw new IllegalArgumentException("local scopes exceed the Host grant");
        }
    }

    public JSONObject toJson() throws JSONException {
        JSONObject object = new JSONObject();
        object.put("origin", origin);
        object.put("host", host.toJson());
        object.put("hostScopes", new JSONArray(hostScopes));
        object.put("localScopes", new JSONArray(localScopes));
        object.put("deviceName", deviceName);
        object.put("pairedAt", pairedAt);
        return object;
    }

    public static PairedHost fromJson(JSONObject object) throws JSONException {
        String origin = object.getString("origin");
        HostInfo host = HostInfo.fromJson(object.getJSONObject("host"));
        List<String> hostScopes = PendingPairing.parseScopes(object.getJSONArray("hostScopes"));
        List<String> localScopes = PendingPairing.parseScopes(object.getJSONArray("localScopes"));
        String deviceName = object.getString("deviceName");
        long pairedAt = object.getLong("pairedAt");
        try {
            return new PairedHost(origin, host, hostScopes, localScopes, deviceName, pairedAt);
        } catch (IllegalArgumentException error) {
            throw new JSONException("pairing scopes are inconsistent");
        }
    }
}
