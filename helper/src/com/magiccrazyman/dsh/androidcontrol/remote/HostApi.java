package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.MalformedURLException;
import java.net.URL;
import java.security.cert.CertificateException;
import java.util.Locale;
import java.util.concurrent.TimeUnit;

import javax.net.ssl.SSLException;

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
 * the configured Origin header through its source checks.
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

    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .callTimeout(20, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .build();

    public static final class ApiException extends Exception {
        public final String code;
        public final int httpStatus;

        public ApiException(String code, int httpStatus, String message) {
            super(message);
            this.code = code;
            this.httpStatus = httpStatus;
        }
    }

    private HostApi() {}

    /** Shared HTTP client for handshake requests. WebSocket use derives its own client. */
    public static OkHttpClient sharedHttpClient() {
        return CLIENT;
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

    public static JSONObject getHostInfo(String origin) throws ApiException {
        return execute(get(origin, PATH_HOST));
    }

    public static JSONObject claim(String origin, JSONObject body) throws ApiException {
        return execute(post(origin, PATH_CLAIM, body));
    }

    public static JSONObject pairingStatus(String origin, JSONObject body) throws ApiException {
        return execute(post(origin, PATH_STATUS, body));
    }

    public static JSONObject createChallenge(String origin, JSONObject body) throws ApiException {
        return execute(post(origin, PATH_CHALLENGE, body));
    }

    public static JSONObject createSessionTicket(String origin, JSONObject body) throws ApiException {
        return execute(post(origin, PATH_SESSION, body));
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

    private static JSONObject execute(Request request) throws ApiException {
        Response response;
        try {
            response = CLIENT.newCall(request).execute();
        } catch (SSLException error) {
            throw new ApiException("tls", 0, "TLS 连接失败。请检查证书和系统时间。");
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
            return payload;
        }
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
