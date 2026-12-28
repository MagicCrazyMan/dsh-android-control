package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.MalformedURLException;
import java.net.URL;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLException;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.Buffer;
import okio.BufferedSource;

/**
 * HTTPS client for the DSH Host's device handshake routes.
 *
 * Only HTTPS origins are accepted, redirects are disabled, and no DSH browser
 * cookie or Basic Auth credential exists in this client. The server must allow
 * the configured Origin header through its source checks. An optional leaf
 * SPKI SHA-256 pin enables self-signed / private-CA listeners without changing
 * the default system-trust behavior for ordinary public certificates.
 */
public final class HostApi {
    private static final String PATH_HOST = "/android/device/host";
    private static final String PATH_CLAIM = "/android/device/pairing/claim";
    private static final String PATH_STATUS = "/android/device/pairing/status";
    private static final String PATH_CHALLENGE = "/android/device/session/challenge";
    private static final String PATH_SESSION = "/android/device/session";
    private static final MediaType JSON = MediaType.parse("application/json; charset=utf-8");
    private static final int MAX_RESPONSE_BYTES = 256 * 1024;
    private static final String USER_AGENT = "DSH-Android-Helper/0.2";
    private static final ConcurrentHashMap<String, OkHttpClient> PINNED_CLIENTS = new ConcurrentHashMap<>();

    private static final OkHttpClient CLIENT = baseBuilder().build();

    private static OkHttpClient.Builder baseBuilder() {
        return new OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(15, TimeUnit.SECONDS)
                .writeTimeout(15, TimeUnit.SECONDS)
                .callTimeout(20, TimeUnit.SECONDS)
                .followRedirects(false)
                .followSslRedirects(false)
                .retryOnConnectionFailure(false);
    }

    public static final class ApiException extends Exception {
        public final String code;
        public final int httpStatus;

        public ApiException(String code, int httpStatus, String message) {
            super(message);
            this.code = code;
            this.httpStatus = httpStatus;
        }
    }

    public static final class HostResponse {
        public final JSONObject payload;
        public final ServerCertificatePin.CertificateInfo certificate;

        HostResponse(JSONObject payload, ServerCertificatePin.CertificateInfo certificate) {
            this.payload = payload;
            this.certificate = certificate;
        }
    }

    private static final class Executed {
        final JSONObject payload;

        Executed(JSONObject payload) {
            this.payload = payload;
        }
    }

    /** Records the leaf certificate accepted by the underlying trust manager. */
    private static final class CertificateRecorder {
        private volatile X509Certificate leaf;

        X509Certificate leaf() {
            return leaf;
        }

        X509TrustManager wrap(final X509TrustManager delegate) {
            return new X509TrustManager() {
                @Override
                public void checkClientTrusted(X509Certificate[] chain, String authType)
                        throws CertificateException {
                    delegate.checkClientTrusted(chain, authType);
                }

                @Override
                public void checkServerTrusted(X509Certificate[] chain, String authType)
                        throws CertificateException {
                    delegate.checkServerTrusted(chain, authType);
                    if (chain != null && chain.length > 0 && chain[0] != null) {
                        leaf = chain[0];
                    }
                }

                @Override
                public X509Certificate[] getAcceptedIssuers() {
                    return delegate.getAcceptedIssuers();
                }
            };
        }
    }

    private HostApi() {}

    /**
     * Client for one pairing/session. A null pin keeps the normal system-CA
     * client; a configured pin installs the explicit leaf-SPKI trust manager.
     */
    public static OkHttpClient httpClient(String pin) {
        String normalized = ServerCertificatePin.normalize(pin);
        if (normalized == null) return CLIENT;
        OkHttpClient existing = PINNED_CLIENTS.get(normalized);
        if (existing != null) return existing;
        try {
            X509TrustManager manager = ServerCertificatePin.trustManager(normalized);
            SSLContext context = SSLContext.getInstance("TLS");
            context.init(null, new TrustManager[] { manager }, null);
            OkHttpClient created = baseBuilder()
                    .sslSocketFactory(context.getSocketFactory(), manager)
                    .build();
            OkHttpClient raced = PINNED_CLIENTS.putIfAbsent(normalized, created);
            return raced == null ? created : raced;
        } catch (GeneralSecurityException error) {
            throw new IllegalStateException("cannot build pinned TLS client", error);
        }
    }

    /** Validate and canonicalize a DSH origin. Only HTTPS, no path or credentials. */
    public static String normalizeOrigin(String raw) throws ApiException {
        if (raw == null) throw new ApiException("invalid-origin", 0, "DSH 地址不能为空");
        String value = raw.trim();
        if (value.isEmpty()) throw new ApiException("invalid-origin", 0, "DSH 地址不能为空");
        URL url;
        try {
            url = new URL(value);
        } catch (MalformedURLException error) {
            throw new ApiException("invalid-origin", 0, "DSH 地址格式不正确");
        }
        if (!"https".equalsIgnoreCase(url.getProtocol())) {
            throw new ApiException("invalid-origin", 0, "DSH 地址必须使用 HTTPS");
        }
        if (url.getUserInfo() != null) {
            throw new ApiException("invalid-origin", 0, "DSH 地址不能包含用户名或密码");
        }
        if ((url.getQuery() != null) || (url.getRef() != null)) {
            throw new ApiException("invalid-origin", 0, "DSH 地址不能包含查询参数或片段");
        }
        String path = url.getPath();
        if (path != null && !path.isEmpty() && !"/".equals(path)) {
            throw new ApiException("invalid-origin", 0, "请填写 DSH 的站点根地址，不要包含路径");
        }
        String host = url.getHost();
        if (host == null || host.isEmpty()) {
            throw new ApiException("invalid-origin", 0, "DSH 地址缺少主机名");
        }
        int port = url.getPort();
        if (port < -1 || port == 0 || port > 65535) {
            throw new ApiException("invalid-origin", 0, "DSH 地址端口不正确");
        }
        String hostPart = host.toLowerCase(Locale.ROOT);
        return "https://" + hostPart + ((port == -1 || port == 443) ? "" : ":" + port);
    }

    /** Fetch host identity plus the leaf TLS certificate actually presented. */
    public static HostResponse fetchHostInfo(String origin, String pin) throws ApiException {
        String normalized = ServerCertificatePin.normalize(pin);
        CertificateRecorder recorder = new CertificateRecorder();
        OkHttpClient client;
        try {
            client = recordingClient(normalized, recorder);
        } catch (GeneralSecurityException error) {
            throw new ApiException("tls", 0, "TLS 配置不可用。请检查服务器证书公钥指纹。");
        }
        JSONObject payload = execute(get(origin, PATH_HOST), client).payload;
        ServerCertificatePin.CertificateInfo certificate = null;
        X509Certificate leaf = recorder.leaf();
        if (leaf != null) {
            try {
                certificate = ServerCertificatePin.CertificateInfo.describe(leaf);
            } catch (CertificateException ignored) {
                // The TLS handshake succeeded; fall back to "unknown certificate" in the dialog.
            }
        }
        return new HostResponse(payload, certificate);
    }

    public static JSONObject getHostInfo(String origin) throws ApiException {
        return fetchHostInfo(origin, null).payload;
    }

    public static JSONObject claim(String origin, JSONObject body, String pin) throws ApiException {
        return execute(post(origin, PATH_CLAIM, body), pin).payload;
    }

    public static JSONObject pairingStatus(String origin, JSONObject body, String pin) throws ApiException {
        return execute(post(origin, PATH_STATUS, body), pin).payload;
    }

    public static JSONObject createChallenge(String origin, JSONObject body, String pin) throws ApiException {
        return execute(post(origin, PATH_CHALLENGE, body), pin).payload;
    }

    public static JSONObject createSessionTicket(String origin, JSONObject body, String pin) throws ApiException {
        return execute(post(origin, PATH_SESSION, body), pin).payload;
    }

    private static Request get(String origin, String path) throws ApiException {
        String base = normalizeOrigin(origin);
        return new Request.Builder()
                .url(base + path)
                .header("Origin", base)
                .header("Accept", "application/json")
                .header("User-Agent", USER_AGENT)
                .header("Cache-Control", "no-store")
                .get()
                .build();
    }

    private static Request post(String origin, String path, JSONObject body) throws ApiException {
        String base = normalizeOrigin(origin);
        return new Request.Builder()
                .url(base + path)
                .header("Origin", base)
                .header("Accept", "application/json")
                .header("User-Agent", USER_AGENT)
                .header("Cache-Control", "no-store")
                .post(RequestBody.create(JSON, body == null ? "{}" : body.toString()))
                .build();
    }

    private static OkHttpClient recordingClient(String normalizedPin, CertificateRecorder recorder)
            throws GeneralSecurityException {
        X509TrustManager delegate = normalizedPin == null
                ? ServerCertificatePin.systemTrustManager()
                : ServerCertificatePin.trustManager(normalizedPin);
        X509TrustManager recording = recorder.wrap(delegate);
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null, new TrustManager[] { recording }, null);
        return baseBuilder()
                .sslSocketFactory(context.getSocketFactory(), recording)
                .build();
    }

    private static Executed execute(Request request, String pin) throws ApiException {
        return execute(request, httpClient(pin));
    }

    private static Executed execute(Request request, OkHttpClient client) throws ApiException {
        Response response;
        try {
            response = client.newCall(request).execute();
        } catch (SSLException error) {
            throw tlsFailure(error);
        } catch (IOException error) {
            throw new ApiException("network", 0, "无法连接 DSH。请检查网络和地址。");
        }
        try (Response closeable = response) {
            int status = closeable.code();
            String text = readBounded(closeable.body());
            JSONObject payload = null;
            if (text != null && !text.isEmpty()) {
                try {
                    payload = new JSONObject(text);
                } catch (JSONException ignored) {
                    // Non-JSON errors from a proxy are reported without their body.
                }
            }
            if (payload == null) {
                throw new ApiException(status >= 400 ? "http-" + status : "invalid-response", status,
                        "DSH 返回了无法识别的响应（HTTP " + status + "）");
            }
            if (status < 200 || status >= 300 || !payload.optBoolean("ok", false)) {
                JSONObject detail = payload.optJSONObject("error");
                String code = detail == null ? "http-" + status : detail.optString("code", "http-" + status);
                String message = detail == null ? "DSH 拒绝了请求（HTTP " + status + "）"
                        : detail.optString("message", "DSH 拒绝了请求（HTTP " + status + "）");
                throw new ApiException(code, status, message);
            }
            return new Executed(payload);
        }
    }

    private static ApiException tlsFailure(SSLException error) {
        if (ServerCertificatePin.isPinMismatch(error)) {
            return new ApiException("certificate-pin-mismatch", 0,
                    "服务器证书公钥指纹与配置的不一致，已拒绝连接。请核对 DSH 设置页显示的证书公钥指纹。");
        }
        if (ServerCertificatePin.isCertificateTimeInvalid(error)) {
            return new ApiException("certificate-time-invalid", 0,
                    "服务器证书已过期或尚未生效。请检查 DSH 主机时间和证书有效期。");
        }
        if (ServerCertificatePin.isHostnameMismatch(error)) {
            return new ApiException("certificate-hostname-mismatch", 0,
                    "服务器证书不包含当前 DSH 地址（证书 SAN 与地址不匹配）。请使用证书中的地址，或重新签发包含该地址的证书。");
        }
        return new ApiException("tls", 0,
                "TLS 连接失败。请检查证书、主机名和系统时间；如 DSH 使用自签证书，请填写正确的服务器证书公钥指纹。");
    }

    private static String readBounded(ResponseBody body) throws ApiException {
        if (body == null) return "";
        long declared = body.contentLength();
        if (declared > MAX_RESPONSE_BYTES) {
            throw new ApiException("response-too-large", 0, "DSH 响应过大");
        }
        try {
            BufferedSource source = body.source();
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            Buffer buffer = new Buffer();
            long total = 0;
            long read;
            while ((read = source.read(buffer, 8192)) != -1) {
                total += read;
                if (total > MAX_RESPONSE_BYTES) {
                    throw new ApiException("response-too-large", 0, "DSH 响应过大");
                }
                output.write(buffer.readByteArray());
            }
            return output.toString("UTF-8");
        } catch (IOException error) {
            throw new ApiException("network", 0, "读取 DSH 响应失败");
        }
    }
}
