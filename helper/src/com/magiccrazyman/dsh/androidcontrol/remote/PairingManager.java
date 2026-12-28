package com.magiccrazyman.dsh.androidcontrol.remote;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.provider.Settings;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

/**
 * Device-side pairing workflow. All methods perform network I/O and must be
 * called off the main thread. Nothing becomes usable before both the owner in
 * DSH approves the device and the local user explicitly activates the scopes.
 */
public final class PairingManager {
    private static final Pattern ID = Pattern.compile("^[A-Za-z0-9_-]{16,80}$");

    private PairingManager() {}

    public static final class PollResult {
        public final String status;
        public final List<String> scopes;

        PollResult(String status, List<String> scopes) {
            this.status = status;
            this.scopes = scopes;
        }
    }

    public static final class FetchedHost {
        public final HostInfo host;
        public final ServerCertificatePin.CertificateInfo certificate;
        public final String tlsSpkiSha256;

        FetchedHost(HostInfo host, ServerCertificatePin.CertificateInfo certificate, String tlsSpkiSha256) {
            this.host = host;
            this.certificate = certificate;
            this.tlsSpkiSha256 = tlsSpkiSha256;
        }
    }

    public static FetchedHost fetchHost(String origin, String tlsPin) throws Exception {
        String canonical = HostApi.normalizeOrigin(origin);
        String normalizedPin = ServerCertificatePin.normalize(tlsPin);
        HostApi.HostResponse response = HostApi.fetchHostInfo(canonical, normalizedPin);
        HostInfo host;
        try {
            host = HostInfo.fromJson(response.payload);
        } catch (JSONException error) {
            throw new HostApi.ApiException("invalid-response", 200, "DSH 主机身份响应无效");
        }
        return new FetchedHost(host, response.certificate, normalizedPin);
    }

    public static String defaultDeviceName(Context context) {
        String name = null;
        try {
            name = Settings.Global.getString(context.getContentResolver(), Settings.Global.DEVICE_NAME);
        } catch (Exception ignored) {
            // Fall back to the model below.
        }
        if (name == null || name.trim().isEmpty()) name = Build.MODEL;
        if (name == null || name.trim().isEmpty()) name = "Android";
        name = name.replaceAll("[\\u0000-\\u001f\\u007f]", "").trim();
        if (name.length() > 64) name = name.substring(0, 64);
        return name;
    }

    private static String appVersion(Context context) {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            String version = info.versionName;
            return version == null || version.length() > 40 ? "unknown" : version;
        } catch (Exception error) {
            return "unknown";
        }
    }

    public static JSONObject deviceInfo(Context context, String deviceName) throws JSONException {
        JSONObject info = new JSONObject();
        info.put("name", deviceName);
        info.put("model", Build.MODEL == null ? "" : Build.MODEL);
        info.put("manufacturer", Build.MANUFACTURER == null ? "" : Build.MANUFACTURER);
        info.put("androidVersion", Build.VERSION.RELEASE == null ? "" : Build.VERSION.RELEASE);
        info.put("appVersion", appVersion(context));
        return info;
    }

    /**
     * Submit a claim using the Host identity the user just reviewed. The code
     * is normalized and never persisted or logged.
     */
    public static PendingPairing claim(Context context, String origin, String code, HostInfo expectedHost,
                                       String deviceName, String tlsPin) throws Exception {
        String canonicalOrigin = HostApi.normalizeOrigin(origin);
        String normalizedPin = ServerCertificatePin.normalize(tlsPin);
        String normalizedCode = DeviceProtocol.normalizePairingCode(code);
        String publicKey = DeviceIdentity.publicKeyBase64Url();
        String deviceId = DeviceProtocol.deviceIdFor(publicKey);
        String signingText = DeviceProtocol.claimSigningText(
                expectedHost.hostId, normalizedCode, deviceId, publicKey);
        String signature = DeviceIdentity.signText(signingText);
        JSONObject body = new JSONObject();
        body.put("code", normalizedCode);
        body.put("hostId", expectedHost.hostId);
        body.put("deviceId", deviceId);
        body.put("publicKey", publicKey);
        body.put("protocolVersion", DeviceProtocol.PROTOCOL_VERSION);
        body.put("deviceInfo", deviceInfo(context, deviceName));
        body.put("signature", signature);

        JSONObject response = HostApi.claim(canonicalOrigin, body, normalizedPin);
        JSONObject hostObject = response.optJSONObject("host");
        if (hostObject == null) throw new HostApi.ApiException("invalid-response", 200, "DSH 响应缺少主机身份");
        HostInfo returnedHost = HostInfo.fromJson(hostObject);
        if (!returnedHost.hostId.equals(expectedHost.hostId)
                || !returnedHost.publicKey.equals(expectedHost.publicKey)) {
            throw new HostApi.ApiException("host-changed", 200, "DSH 主机身份发生变化，请重新发起配对");
        }
        String pendingId = response.optString("pendingId", "");
        if (!ID.matcher(pendingId).matches()) {
            throw new HostApi.ApiException("invalid-response", 200, "DSH 响应中的配对请求无效");
        }
        List<String> allowed = parseScopes(response.optJSONArray("allowedScopes"));
        if (allowed.isEmpty()) throw new HostApi.ApiException("invalid-response", 200, "DSH 响应未包含授权范围");
        long expiresAt = response.optLong("expiresAt", 0L);
        if (expiresAt <= 0) throw new HostApi.ApiException("invalid-response", 200, "DSH 响应中的有效期无效");
        PendingPairing pending = new PendingPairing(
                canonicalOrigin, returnedHost, pendingId, allowed, expiresAt, normalizedPin);
        RemoteStore.savePending(context, pending);
        return pending;
    }

    /** Ask DSH whether the owner has decided, proving this device's key. */
    public static PollResult poll(PendingPairing pending) throws Exception {
        String deviceId = DeviceIdentity.deviceId();
        String signature = DeviceIdentity.signText(DeviceProtocol.pairStatusSigningText(
                pending.pendingId, deviceId, pending.host.hostId));
        JSONObject body = new JSONObject();
        body.put("pendingId", pending.pendingId);
        body.put("deviceId", deviceId);
        body.put("signature", signature);
        JSONObject response = HostApi.pairingStatus(pending.origin, body, pending.tlsSpkiSha256);
        if (!pending.host.hostId.equals(response.optString("hostId", ""))) {
            throw new HostApi.ApiException("host-changed", 200, "DSH 主机身份不一致");
        }
        String status = response.optString("status", "");
        if ("pending".equals(status) || "denied".equals(status) || "expired".equals(status)) {
            return new PollResult(status, new ArrayList<>());
        }
        if (!"approved".equals(status)) {
            throw new HostApi.ApiException("invalid-response", 200, "DSH 返回了未知的配对状态");
        }
        List<String> granted = parseScopes(response.optJSONArray("scopes"));
        if (granted.isEmpty() || !pending.allowedScopes.containsAll(granted)) {
            throw new HostApi.ApiException("invalid-response", 200, "DSH 批准的权限超出邀请范围");
        }
        return new PollResult("approved", granted);
    }

    /**
     * Local acceptance step. Saves only scopes the user selected and drops the
     * pending claim. Starting the persistent service is the caller's next step.
     */
    public static PairedHost activate(Context context, PendingPairing pending, List<String> granted,
                                      List<String> selectedLocally, String deviceName) throws Exception {
        List<String> hostGrant = DeviceProtocol.normalizeScopes(granted, false);
        List<String> local = DeviceProtocol.normalizeScopes(selectedLocally, false);
        if (!pending.allowedScopes.containsAll(hostGrant)) {
            throw new IllegalArgumentException("Host grant exceeds the invitation");
        }
        if (!hostGrant.containsAll(local)) {
            throw new IllegalArgumentException("Local scopes exceed the Host grant");
        }
        String name = deviceName == null ? "" : deviceName.replaceAll("[\\u0000-\\u001f\\u007f]", "").trim();
        if (name.isEmpty()) name = defaultDeviceName(context);
        if (name.length() > 64) throw new IllegalArgumentException("device name is too long");
        PairedHost paired = new PairedHost(
                pending.origin, pending.host, hostGrant, local, name, System.currentTimeMillis(),
                pending.tlsSpkiSha256);
        RemoteStore.savePaired(context, paired);
        RemoteStore.clearPending(context);
        return paired;
    }

    private static List<String> parseScopes(JSONArray array) throws HostApi.ApiException {
        if (array == null) throw new HostApi.ApiException("invalid-response", 200, "DSH 响应缺少权限范围");
        try {
            return PendingPairing.parseScopes(array);
        } catch (JSONException error) {
            throw new HostApi.ApiException("invalid-response", 200, "DSH 响应的权限范围无效");
        }
    }
}
