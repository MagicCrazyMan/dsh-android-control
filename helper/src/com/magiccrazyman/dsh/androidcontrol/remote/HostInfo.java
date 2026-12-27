package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONException;
import org.json.JSONObject;

/** Public identity of the DSH Host that owns this pairing. */
public final class HostInfo {
    public final String hostId;
    public final String publicKey;
    public final String fingerprint;

    public HostInfo(String hostId, String publicKey, String fingerprint) {
        this.hostId = hostId;
        this.publicKey = publicKey;
        this.fingerprint = fingerprint;
    }

    public JSONObject toJson() throws JSONException {
        JSONObject object = new JSONObject();
        object.put("hostId", hostId);
        object.put("publicKey", publicKey);
        object.put("fingerprint", fingerprint);
        object.put("protocolVersion", DeviceProtocol.PROTOCOL_VERSION);
        return object;
    }

    /**
     * Parse and verify key/ID/fingerprint consistency. This does not establish
     * trust by itself; TLS and the owner's approval establish the pairing.
     */
    public static HostInfo fromJson(JSONObject object) throws JSONException {
        if (object == null) throw new JSONException("host identity is missing");
        if (object.optInt("protocolVersion", -1) != DeviceProtocol.PROTOCOL_VERSION) {
            throw new JSONException("unsupported Host protocol version");
        }
        String hostId = object.optString("hostId", "");
        String publicKey = object.optString("publicKey", "");
        String fingerprint = object.optString("fingerprint", "");
        if (hostId.isEmpty() || publicKey.isEmpty() || fingerprint.isEmpty()) {
            throw new JSONException("host identity is incomplete");
        }
        try {
            DeviceProtocol.parsePublicKey(publicKey);
        } catch (Exception error) {
            throw new JSONException("host public key is invalid");
        }
        String derivedId = DeviceProtocol.hostIdFor(publicKey);
        String derivedFingerprint = DeviceProtocol.fingerprint(publicKey);
        if (!derivedId.equals(hostId) || !derivedFingerprint.equals(fingerprint)) {
            throw new JSONException("host identity fields do not match its public key");
        }
        return new HostInfo(hostId, publicKey, fingerprint);
    }
}
