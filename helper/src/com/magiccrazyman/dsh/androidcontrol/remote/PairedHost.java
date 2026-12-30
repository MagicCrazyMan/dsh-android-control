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
    /** Optional leaf-SPKI SHA-256 pin for a self-signed/private listener. */
    public final String tlsSpkiSha256;

    public PairedHost(String origin, HostInfo host, List<String> hostScopes,
                      List<String> localScopes, String deviceName, long pairedAt) {
        this(origin, host, hostScopes, localScopes, deviceName, pairedAt, null);
    }

    public PairedHost(String origin, HostInfo host, List<String> hostScopes,
                      List<String> localScopes, String deviceName, long pairedAt,
                      String tlsSpkiSha256) {
        this.origin = origin;
        this.host = host;
        this.hostScopes = DeviceProtocol.normalizeScopes(hostScopes, false);
        this.localScopes = DeviceProtocol.normalizeScopes(localScopes, false);
        this.deviceName = deviceName;
        this.pairedAt = pairedAt;
        this.tlsSpkiSha256 = ServerCertificatePin.normalize(tlsSpkiSha256);
    }

    /** Host-approved grants are independent of the scopes accepted on this phone. */
    public PairedHost withHostScopes(List<String> nextHostScopes) {
        return new PairedHost(origin, host, nextHostScopes, localScopes, deviceName, pairedAt, tlsSpkiSha256);
    }

    /** Change only the scopes accepted locally; the Host grant stays unchanged. */
    public PairedHost withLocalScopes(List<String> nextLocalScopes) {
        return new PairedHost(origin, host, hostScopes, nextLocalScopes, deviceName, pairedAt, tlsSpkiSha256);
    }

    public JSONObject toJson() throws JSONException {
        JSONObject object = new JSONObject();
        object.put("origin", origin);
        object.put("host", host.toJson());
        object.put("hostScopes", new JSONArray(hostScopes));
        object.put("localScopes", new JSONArray(localScopes));
        object.put("deviceName", deviceName);
        object.put("pairedAt", pairedAt);
        if (tlsSpkiSha256 != null) object.put("tlsSpkiSha256", tlsSpkiSha256);
        return object;
    }

    public static PairedHost fromJson(JSONObject object) throws JSONException {
        String origin = object.getString("origin");
        HostInfo host = HostInfo.fromJson(object.getJSONObject("host"));
        List<String> hostScopes = PendingPairing.parseScopes(object.getJSONArray("hostScopes"));
        List<String> localScopes = PendingPairing.parseScopes(object.getJSONArray("localScopes"));
        String deviceName = object.getString("deviceName");
        long pairedAt = object.getLong("pairedAt");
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
        try {
            return new PairedHost(origin, host, hostScopes, localScopes, deviceName, pairedAt, tlsPin);
        } catch (IllegalArgumentException error) {
            throw new JSONException("pairing scopes are inconsistent");
        }
    }
}
