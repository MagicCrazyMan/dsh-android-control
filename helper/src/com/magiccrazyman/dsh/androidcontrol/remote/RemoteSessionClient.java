package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

/**
 * Outbound authenticated device session.
 *
 * The phone always dials DSH; it never listens for control traffic. Fresh
 * Host challenges and one-use tickets are exchanged over HTTPS before each
 * WebSocket attempt, and the Host must prove its pinned identity before any
 * RPC is accepted. Reconnect uses capped exponential backoff and never queues
 * commands while offline.
 */
public final class RemoteSessionClient {
    public interface Listener {
        void onState(String phase, String detail, List<String> scopes);
    }

    /** Host may report a wider grant than the current local intersection. */
    public interface HostScopesListener {
        void onHostScopes(List<String> hostScopes);
    }

    private static final Pattern TOKEN = Pattern.compile("^[A-Za-z0-9_-]{16,160}$");
    private static final Pattern METHOD = Pattern.compile("^[a-z][a-zA-Z0-9._-]{0,63}$");
    private static final int MAX_RESULT_BYTES = 200 * 1024;
    private static final int MAX_BINARY_BYTES = 16 * 1024 * 1024;
    private static final int BINARY_CHUNK_BYTES = 64 * 1024;
    private static final int STREAM_HEADER_BYTES = 8;
    private static final int STREAM_CHUNK_BYTES = 64 * 1024;
    private static final long STREAM_QUEUE_LIMIT = 1024 * 1024;
    private static final int MAX_DEVICE_STREAMS = 8;
    private static final int MAX_RPC_TIMEOUT_MS = 120_000;
    private static final long MAX_BACKOFF_MS = 60_000L;
    private static final SecureRandom RANDOM = new SecureRandom();
    /** All live sessions in this process, so local unpair can stop them synchronously. */
    private static final java.util.Set<RemoteSessionClient> ACTIVE_CLIENTS = ConcurrentHashMap.newKeySet();

    private final PairedHost paired;
    private final List<String> localScopes;
    private final DeviceOperations operations;
    private final Listener listener;
    private final HostScopesListener hostScopesListener;
    private final String appVersion;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final ExecutorService rpcExecutor = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "dsh-device-rpc");
        thread.setDaemon(false);
        return thread;
    });
    private final Object attemptLock = new Object();
    private volatile Attempt current;
    private volatile Thread worker;
    private OkHttpClient webSocketClient;

    public RemoteSessionClient(PairedHost paired, List<String> localScopes,
                               DeviceOperations operations, Listener listener,
                               HostScopesListener hostScopesListener, String appVersion) {
        this.paired = paired;
        this.localScopes = Collections.unmodifiableList(new ArrayList<>(localScopes));
        this.operations = operations;
        this.listener = listener;
        this.hostScopesListener = hostScopesListener;
        this.appVersion = appVersion;
    }

    /**
     * Publish a fresh capability snapshot to the current session when the
     * Host negotiated capability updates. Older Hosts simply keep using the
     * capabilities advertised in hello.
     */
    public void notifyCapabilityChanged() {
        Attempt attempt;
        synchronized (attemptLock) {
            attempt = current;
        }
        if (attempt != null) attempt.publishCapabilityUpdate();
    }

    /** Whether any live session can receive notification events. */
    public static boolean hasNotificationEventReceiver() {
        for (RemoteSessionClient client : ACTIVE_CLIENTS) {
            Attempt attempt;
            synchronized (client.attemptLock) {
                attempt = client.current;
            }
            if (attempt != null && attempt.canSendNotificationEvent()) return true;
        }
        return false;
    }

    /** Broadcast one scoped notification event to every eligible session. */
    public static void broadcastNotificationEvent(String name, JSONObject data) {
        for (RemoteSessionClient client : ACTIVE_CLIENTS) {
            Attempt attempt;
            synchronized (client.attemptLock) {
                attempt = client.current;
            }
            if (attempt != null) attempt.sendNotificationEvent(name, data);
        }
    }

    public void start() {
        if (!running.compareAndSet(false, true)) return;
        ACTIVE_CLIENTS.add(this);
        webSocketClient = HostApi.httpClient(paired.tlsSpkiSha256).newBuilder()
                .callTimeout(0, TimeUnit.MILLISECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .connectTimeout(15, TimeUnit.SECONDS)
                .writeTimeout(15, TimeUnit.SECONDS)
                .pingInterval(20, TimeUnit.SECONDS)
                .build();
        Thread thread = new Thread(this::runLoop, "dsh-device-session");
        thread.setDaemon(false);
        worker = thread;
        thread.start();
    }

    public void stop() {
        boolean wasRunning = running.getAndSet(false);
        ACTIVE_CLIENTS.remove(this);
        if (!wasRunning) return;
        Thread thread = worker;
        if (thread != null) thread.interrupt();
        Attempt attempt;
        synchronized (attemptLock) {
            attempt = current;
        }
        if (attempt != null) attempt.closeFromLocal(1000, "helper stopped");
        rpcExecutor.shutdownNow();
    }

    /** Stop every live session immediately, regardless of service action delivery timing. */
    public static void shutdownAll() {
        for (RemoteSessionClient client : ACTIVE_CLIENTS) client.stop();
    }

    private void runLoop() {
        long backoffMs = 1_000L;
        while (running.get()) {
            Attempt attempt = null;
            boolean wasOnline = false;
            try {
                publish(RemoteRuntime.CONNECTING, "正在与 DSH 建立安全会话…", Collections.emptyList());
                SessionAuth auth = authorize();
                if (!running.get()) break;
                attempt = new Attempt(auth);
                synchronized (attemptLock) {
                    current = attempt;
                }
                attempt.connect();
                if (!attempt.awaitHello(20_000L)) {
                    if (!running.get()) break;
                    if (attempt.terminalPhase != null) {
                        terminal(attempt.terminalPhase, attempt.terminalDetail);
                        break;
                    }
                    throw new RetryableFailure("DSH 未在限定时间内确认会话", null);
                }
                if (!running.get()) break;
                if (attempt.terminalPhase != null) {
                    terminal(attempt.terminalPhase, attempt.terminalDetail);
                    break;
                }
                if (!attempt.helloAcked) {
                    throw new RetryableFailure(
                            attempt.failureMessage != null ? attempt.failureMessage : "会话在完成握手前关闭",
                            null);
                }
                wasOnline = true;
                backoffMs = 1_000L;
                publish(RemoteRuntime.ONLINE, "已连接 DSH，等待控制请求", attempt.effectiveScopes);
                synchronized (attempt.monitor) {
                    while (running.get() && !attempt.closed) {
                        attempt.monitor.wait(1_000L);
                    }
                }
                if (!running.get()) break;
                if (attempt.terminalPhase != null) {
                    terminal(attempt.terminalPhase, attempt.terminalDetail);
                    break;
                }
                throw new RetryableFailure(
                        attempt.failureMessage != null ? attempt.failureMessage : "与 DSH 的连接已断开",
                        null);
            } catch (TerminalFailure terminal) {
                if (running.get()) terminal(terminal.phase, terminal.getMessage());
                break;
            } catch (HostApi.ApiException apiError) {
                if (!running.get()) break;
                if ("certificate-pin-mismatch".equals(apiError.code)
                        || "certificate-hostname-mismatch".equals(apiError.code)
                        || "certificate-time-invalid".equals(apiError.code)) {
                    terminal(RemoteRuntime.CONFIG_ERROR,
                            apiError.getMessage() + " 若服务器证书已更换，请在 App 中解除配对后重新配对，并核对新的证书公钥指纹。");
                    break;
                }
                if ("device-not-authorized".equals(apiError.code)) {
                    terminal(RemoteRuntime.REVOKED, "DSH 已撤销此设备的配对，请在 App 中重新配对。");
                    break;
                }
                if ("protocol-version".equals(apiError.code)) {
                    terminal(RemoteRuntime.INCOMPATIBLE, "App 与 DSH 的协议版本不兼容，请更新后重试。");
                    break;
                }
                if (!isRetryable(apiError)) {
                    terminal(RemoteRuntime.CONFIG_ERROR, apiError.getMessage());
                    break;
                }
                if (wasOnline) backoffMs = 1_000L;
                publish(RemoteRuntime.RETRYING,
                        apiError.getMessage() + "，将在 " + Math.max(1, backoffMs / 1000) + " 秒后重试",
                        Collections.emptyList());
            } catch (RetryableFailure retryable) {
                if (!running.get()) break;
                publish(RemoteRuntime.RETRYING,
                        retryable.getMessage() + "，将在 " + Math.max(1, backoffMs / 1000) + " 秒后重试",
                        Collections.emptyList());
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            } catch (Exception unexpected) {
                if (!running.get()) break;
                publish(RemoteRuntime.RETRYING,
                        "会话暂时不可用，将在 " + Math.max(1, backoffMs / 1000) + " 秒后重试",
                        Collections.emptyList());
            } finally {
                synchronized (attemptLock) {
                    if (current == attempt) current = null;
                }
                if (attempt != null) attempt.closeFromLocal(1000, "session ended");
            }
            if (!running.get()) break;
            long delay = backoffMs + ThreadLocalRandom.current().nextLong(0, Math.max(250L, backoffMs / 4));
            try {
                Thread.sleep(delay);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            }
            backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
        }
    }

    private boolean isRetryable(HostApi.ApiException error) {
        if ("network".equals(error.code) || "tls".equals(error.code) || "rate-limited".equals(error.code)) {
            return true;
        }
        // A Host plugin reload briefly removes its routes (404) and makes an
        // unmatched POST fall through to 405. Keep retrying with backoff
        // instead of latching the service into a terminal error.
        if (error.httpStatus == 404 || error.httpStatus == 405 || error.httpStatus == 408
                || error.httpStatus == 425 || error.httpStatus == 429) {
            return true;
        }
        return error.httpStatus >= 500 || error.httpStatus == 0;
    }

    private void terminal(String phase, String detail) {
        if (!running.get()) return;
        listener.onState(phase, detail, Collections.emptyList());
        running.set(false);
    }

    private void publish(String phase, String detail, List<String> scopes) {
        if (!running.get()) return;
        listener.onState(phase, detail, scopes);
    }

    private SessionAuth authorize() throws Exception {
        String deviceId = DeviceIdentity.deviceId();
        JSONObject challengeRequest = new JSONObject();
        challengeRequest.put("deviceId", deviceId);
        JSONObject challenge = HostApi.createChallenge(paired.origin, challengeRequest, paired.tlsSpkiSha256);
        String challengeId = challenge.optString("challengeId", "");
        String nonce = challenge.optString("nonce", "");
        String hostId = challenge.optString("hostId", "");
        if (!TOKEN.matcher(challengeId).matches() || !TOKEN.matcher(nonce).matches()
                || challenge.optInt("protocolVersion", -1) != DeviceProtocol.PROTOCOL_VERSION) {
            throw new TerminalFailure(RemoteRuntime.INCOMPATIBLE, "DSH 会话挑战格式不兼容。");
        }
        if (!paired.host.hostId.equals(hostId)) {
            throw new TerminalFailure(RemoteRuntime.CONFIG_ERROR, "DSH 主机身份与配对记录不一致。");
        }
        byte[] nonceBytes = new byte[24];
        RANDOM.nextBytes(nonceBytes);
        String clientNonce = DeviceProtocol.base64Url(nonceBytes);
        String signature = DeviceIdentity.signText(DeviceProtocol.sessionSigningText(
                challengeId, nonce, deviceId, paired.host.hostId, clientNonce));
        JSONObject sessionRequest = new JSONObject();
        sessionRequest.put("challengeId", challengeId);
        sessionRequest.put("deviceId", deviceId);
        sessionRequest.put("clientNonce", clientNonce);
        sessionRequest.put("protocolVersion", DeviceProtocol.PROTOCOL_VERSION);
        sessionRequest.put("signature", signature);
        JSONObject session = HostApi.createSessionTicket(paired.origin, sessionRequest, paired.tlsSpkiSha256);
        String ticket = session.optString("ticket", "");
        String sessionId = session.optString("sessionId", "");
        String hostProof = session.optString("hostProof", "");
        if (!TOKEN.matcher(ticket).matches() || !TOKEN.matcher(sessionId).matches()
                || session.optInt("protocolVersion", -1) != DeviceProtocol.PROTOCOL_VERSION) {
            throw new TerminalFailure(RemoteRuntime.INCOMPATIBLE, "DSH 会话票据格式不兼容。");
        }
        try {
            boolean valid = DeviceProtocol.verifyText(
                    DeviceProtocol.parsePublicKey(paired.host.publicKey),
                    DeviceProtocol.sessionAcceptSigningText(
                            paired.host.hostId, deviceId, sessionId, clientNonce),
                    hostProof);
            if (!valid) throw new TerminalFailure(RemoteRuntime.CONFIG_ERROR,
                    "DSH 主机身份证明无效，已拒绝连接。");
        } catch (TerminalFailure failure) {
            throw failure;
        } catch (Exception error) {
            throw new TerminalFailure(RemoteRuntime.CONFIG_ERROR, "DSH 主机身份证明无效，已拒绝连接。");
        }
        List<String> hostScopes;
        try {
            hostScopes = parseScopes(session.optJSONArray("scopes"));
        } catch (IllegalArgumentException error) {
            throw new TerminalFailure(RemoteRuntime.INCOMPATIBLE, "DSH 会话权限范围无效。");
        }
        return new SessionAuth(ticket, sessionId, hostScopes);
    }

    private static List<String> parseScopes(JSONArray array) {
        if (array == null) throw new IllegalArgumentException("scopes are missing");
        List<String> values = new ArrayList<>();
        for (int index = 0; index < array.length(); index += 1) {
            Object value = array.opt(index);
            if (!(value instanceof String)) throw new IllegalArgumentException("scope is not text");
            values.add((String) value);
        }
        return DeviceProtocol.normalizeScopes(values, false);
    }

    private final class Attempt extends WebSocketListener {
        final SessionAuth auth;
        final CountDownLatch helloLatch = new CountDownLatch(1);
        final Object monitor = new Object();
        volatile WebSocket socket;
        volatile boolean closed;
        volatile boolean helloAcked;
        volatile String terminalPhase;
        volatile String terminalDetail;
        volatile String failureMessage;
        volatile List<String> effectiveScopes = Collections.emptyList();
        volatile boolean capabilityUpdatesEnabled;
        volatile boolean deviceEventsEnabled;
        volatile int closeCode = 0;
        int nextStreamId = 0;
        final Map<Integer, DeviceStream> deviceStreams = new ConcurrentHashMap<>();

        Attempt(SessionAuth auth) {
            this.auth = auth;
        }

        void connect() {
            String wsUrl = paired.origin.replaceFirst("^https://", "wss://") + "/android/device/ws";
            Request request;
            try {
                request = new Request.Builder()
                        .url(wsUrl)
                        .header("Authorization", "DSH-Device " + auth.ticket)
                        .header("Origin", paired.origin)
                        .header("User-Agent", "DSH-Android-Helper/0.2")
                        .build();
            } catch (IllegalArgumentException error) {
                markTerminal(RemoteRuntime.CONFIG_ERROR, "DSH 地址无法建立 WebSocket 连接。");
                helloLatch.countDown();
                return;
            }
            socket = webSocketClient.newWebSocket(request, this);
        }

        boolean awaitHello(long timeoutMs) throws InterruptedException {
            return helloLatch.await(timeoutMs, TimeUnit.MILLISECONDS);
        }

        void markTerminal(String phase, String detail) {
            if (terminalPhase == null) {
                terminalPhase = phase;
                terminalDetail = detail;
            }
            helloLatch.countDown();
            synchronized (monitor) {
                monitor.notifyAll();
            }
        }

        void closeFromLocal(int code, String reason) {
            WebSocket currentSocket = socket;
            if (currentSocket != null) {
                try {
                    currentSocket.close(code, reason);
                } catch (Exception ignored) {
                    // The connection is already closing.
                }
            }
        }

        void send(JSONObject message) {
            if (closed) return;
            try {
                WebSocket currentSocket = socket;
                if (currentSocket != null) currentSocket.send(message.toString());
            } catch (Exception ignored) {
                // A failed write is followed by onFailure/onClosed.
            }
        }

        boolean canSendNotificationEvent() {
            return helloAcked && deviceEventsEnabled && !closed
                    && effectiveScopes.contains("notifications");
        }

        void sendNotificationEvent(String name, JSONObject data) {
            if (!canSendNotificationEvent() || data == null) return;
            try {
                JSONObject message = new JSONObject();
                message.put("type", "event");
                message.put("name", name);
                message.put("data", data);
                send(message);
            } catch (JSONException ignored) {
                // Static keys and the validated payload always encode.
            }
        }

        void sendRpcError(Object id, String code, String message) {
            if (!(id instanceof String)) return;
            try {
                JSONObject error = new JSONObject();
                error.put("type", "result");
                error.put("id", id);
                error.put("ok", false);
                JSONObject detail = new JSONObject();
                detail.put("code", code);
                detail.put("message", message);
                error.put("error", detail);
                send(error);
            } catch (JSONException ignored) {
                // Static strings and a validated id always encode.
            }
        }

        void sendRpcResult(String id, JSONObject result) {
            try {
                JSONObject response = new JSONObject();
                response.put("type", "result");
                response.put("id", id);
                response.put("ok", true);
                response.put("result", result == null ? new JSONObject() : result);
                if (response.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8).length > MAX_RESULT_BYTES) {
                    sendRpcError(id, "result-too-large", "操作结果超出该通道的响应上限");
                    return;
                }
                send(response);
            } catch (JSONException error) {
                sendRpcError(id, "invalid-result", "操作结果无法编码");
            }
        }

        JSONObject queueBinary(byte[] data, String mediaType) throws Exception {
            if (data == null || data.length == 0) {
                throw new DeviceOperations.Failure("invalid-result", "空二进制结果");
            }
            if (data.length > MAX_BINARY_BYTES) {
                throw new DeviceOperations.Failure("result-too-large", "二进制结果超过 16 MiB 上限");
            }
            if (mediaType == null || !mediaType.matches("^[A-Za-z0-9.+-]{1,32}/[A-Za-z0-9.+-]{1,64}$")) {
                throw new DeviceOperations.Failure("invalid-result", "二进制媒体类型无效");
            }
            int streamId = ++nextStreamId;
            int sequence = 0;
            for (int offset = 0; offset < data.length; offset += BINARY_CHUNK_BYTES) {
                int count = Math.min(BINARY_CHUNK_BYTES, data.length - offset);
                boolean last = offset + count >= data.length;
                byte[] frame = new byte[13 + count];
                frame[0] = 'D';
                frame[1] = 'S';
                frame[2] = 'B';
                frame[3] = '1';
                writeInt(frame, 4, streamId);
                writeInt(frame, 8, sequence);
                frame[12] = (byte) (last ? 1 : 0);
                System.arraycopy(data, offset, frame, 13, count);
                WebSocket currentSocket = socket;
                if (closed || currentSocket == null || !currentSocket.send(ByteString.of(frame))) {
                    throw new DeviceOperations.Failure("device-offline", "设备连接已关闭");
                }
                sequence += 1;
            }
            JSONObject binary = new JSONObject();
            binary.put("streamId", streamId);
            binary.put("length", data.length);
            binary.put("mediaType", mediaType);
            binary.put("sha256", DeviceProtocol.sha256Base64Url(data));
            return binary;
        }

        private void writeInt(byte[] target, int offset, int value) {
            target[offset] = (byte) (value >>> 24);
            target[offset + 1] = (byte) (value >>> 16);
            target[offset + 2] = (byte) (value >>> 8);
            target[offset + 3] = (byte) value;
        }

        void sendHello() {
            try {
                JSONObject hello = new JSONObject();
                hello.put("type", "hello");
                hello.put("protocolVersion", DeviceProtocol.PROTOCOL_VERSION);
                hello.put("appVersion", appVersion);
                JSONArray scopes = new JSONArray();
                for (String scope : localScopes) scopes.put(scope);
                hello.put("scopes", scopes);
                JSONArray caps = new JSONArray();
                JSONObject snapshot = operations.capabilitySnapshot();
                List<String> currentCapabilities = snapshot == null
                        ? operations.capabilities() : stringArray(snapshot.optJSONArray("capabilities"));
                for (String capability : currentCapabilities) caps.put(capability);
                hello.put("capabilities", caps);
                if (snapshot != null) {
                    JSONObject states = snapshot.optJSONObject("operationStates");
                    if (states != null) hello.put("operationStates", states);
                    JSONObject backends = snapshot.optJSONObject("backendStates");
                    if (backends != null) hello.put("backendStates", backends);
                }
                send(hello);
            } catch (JSONException error) {
                markTerminal(RemoteRuntime.INCOMPATIBLE, "无法构造会话握手消息。");
                closeFromLocal(1002, "hello encoding failed");
            }
        }

        void publishCapabilityUpdate() {
            if (!helloAcked || !capabilityUpdatesEnabled || closed) return;
            JSONObject snapshot = operations.capabilitySnapshot();
            if (snapshot == null) return;
            try {
                JSONObject message = new JSONObject();
                message.put("type", "capability-update");
                message.put("capabilities", snapshot.optJSONArray("capabilities") == null
                        ? new JSONArray() : snapshot.getJSONArray("capabilities"));
                message.put("operationStates", snapshot.optJSONObject("operationStates") == null
                        ? new JSONObject() : snapshot.getJSONObject("operationStates"));
                message.put("backendStates", snapshot.optJSONObject("backendStates") == null
                        ? new JSONObject() : snapshot.getJSONObject("backendStates"));
                send(message);
            } catch (Exception ignored) {
                // A malformed snapshot is not sent; the Host keeps the last one.
            }
        }

        private List<String> stringArray(JSONArray array) {
            List<String> values = new ArrayList<>();
            if (array == null) return values;
            for (int index = 0; index < array.length(); index += 1) {
                Object value = array.opt(index);
                if (value instanceof String) values.add((String) value);
            }
            return values;
        }

        @Override
        public void onOpen(WebSocket webSocket, Response response) {
            this.socket = webSocket;
            sendHello();
        }

        @Override
        public void onMessage(WebSocket webSocket, String text) {
            JSONObject message;
            try {
                message = new JSONObject(text);
            } catch (JSONException error) {
                markTerminal(RemoteRuntime.INCOMPATIBLE, "DSH 发送了无法解析的消息。");
                webSocket.close(1007, "invalid json");
                return;
            }
            String type = message.optString("type", "");
            if ("hello-ack".equals(type)) {
                handleHelloAck(message);
                return;
            }
            if ("error".equals(type)) {
                handleHostError(message);
                return;
            }
            if ("rpc".equals(type)) {
                handleRpc(message);
                return;
            }
            if ("stream-open".equals(type)) {
                handleStreamOpen(message);
                return;
            }
            if ("stream-close".equals(type)) {
                handleStreamClose(message);
                return;
            }
            if ("pong".equals(type)) {
                return;
            }
            // Unknown server messages are ignored for forward compatibility.
        }

        @Override
        public void onMessage(WebSocket webSocket, ByteString bytes) {
            byte[] data = bytes.toByteArray();
            if (data.length < STREAM_HEADER_BYTES
                    || data[0] != 'D' || data[1] != 'S' || data[2] != 'B' || data[3] != '2') {
                markTerminal(RemoteRuntime.INCOMPATIBLE, "DSH 发送了无法识别的二进制流帧。");
                webSocket.close(1003, "unsupported binary frame");
                return;
            }
            int streamId = readInt(data, 4);
            if (streamId <= 0 || data.length <= STREAM_HEADER_BYTES) return;
            DeviceStream stream = deviceStreams.get(streamId);
            if (stream != null) {
                stream.writeFromHost(data, STREAM_HEADER_BYTES, data.length - STREAM_HEADER_BYTES);
            }
        }

        private void handleHelloAck(JSONObject message) {
            if (helloAcked) {
                markTerminal(RemoteRuntime.INCOMPATIBLE, "DSH 重复发送了会话确认。");
                socket.close(1002, "duplicate hello ack");
                return;
            }
            String hostId = message.optString("hostId", "");
            String sessionId = message.optString("sessionId", "");
            String deviceId = message.optString("deviceId", "");
            if (message.optInt("protocolVersion", -1) != DeviceProtocol.PROTOCOL_VERSION
                    || !paired.host.hostId.equals(hostId)
                    || !auth.sessionId.equals(sessionId)) {
                markTerminal(RemoteRuntime.CONFIG_ERROR, "DSH 会话确认与当前连接不一致。");
                socket.close(1008, "hello ack mismatch");
                return;
            }
            try {
                if (!deviceId.equals(DeviceIdentity.deviceId())) {
                    markTerminal(RemoteRuntime.CONFIG_ERROR, "DSH 会话确认中的设备身份不一致。");
                    socket.close(1008, "device mismatch");
                    return;
                }
            } catch (Exception error) {
                markTerminal(RemoteRuntime.CONFIG_ERROR, "本机设备密钥不可用。");
                socket.close(1011, "device identity unavailable");
                return;
            }
            List<String> scopes;
            try {
                scopes = parseScopes(message.optJSONArray("scopes"));
            } catch (IllegalArgumentException error) {
                markTerminal(RemoteRuntime.INCOMPATIBLE, "DSH 会话确认的权限范围无效。");
                socket.close(1008, "invalid scopes");
                return;
            }
            if (scopes.isEmpty()) {
                markTerminal(RemoteRuntime.SCOPES_MISMATCH, "本机接受的能力与 DSH 授权没有交集。");
                socket.close(1008, "no scopes");
                return;
            }
            if (!localScopes.containsAll(scopes)) {
                // A compromised or buggy Host must not widen what the phone
                // accepted locally by echoing an extra scope in hello-ack.
                markTerminal(RemoteRuntime.SCOPES_MISMATCH, "DSH 返回了超出本机接受范围的权限。");
                socket.close(1008, "scope widening rejected");
                return;
            }
            List<String> hostScopes = null;
            JSONArray hostScopesArray = message.optJSONArray("hostScopes");
            if (hostScopesArray != null) {
                List<String> known = new ArrayList<>();
                for (int index = 0; index < hostScopesArray.length(); index += 1) {
                    Object value = hostScopesArray.opt(index);
                    if (!(value instanceof String)) {
                        markTerminal(RemoteRuntime.INCOMPATIBLE, "DSH 会话确认的 Host 授权范围无效。");
                        socket.close(1008, "invalid host scopes");
                        return;
                    }
                    if (DeviceProtocol.SCOPES.contains(value)) known.add((String) value);
                }
                try {
                    hostScopes = DeviceProtocol.normalizeScopes(known, false);
                } catch (IllegalArgumentException error) {
                    markTerminal(RemoteRuntime.INCOMPATIBLE, "DSH 会话确认的 Host 授权范围无效。");
                    socket.close(1008, "invalid host scopes");
                    return;
                }
                if (!hostScopes.containsAll(scopes)) {
                    markTerminal(RemoteRuntime.SCOPES_MISMATCH, "DSH 返回了超出其授权范围的会话权限。");
                    socket.close(1008, "host scopes mismatch");
                    return;
                }
            }
            JSONArray features = message.optJSONArray("features");
            capabilityUpdatesEnabled = false;
            deviceEventsEnabled = false;
            if (features != null) {
                for (int index = 0; index < features.length(); index += 1) {
                    if ("capability-update".equals(features.opt(index))) {
                        capabilityUpdatesEnabled = true;
                    }
                    if ("device-events".equals(features.opt(index))) {
                        deviceEventsEnabled = true;
                    }
                }
            }
            effectiveScopes = scopes;
            if (hostScopes != null && hostScopesListener != null
                    && !hostScopes.equals(paired.hostScopes)) {
                try {
                    hostScopesListener.onHostScopes(hostScopes);
                } catch (RuntimeException ignored) {
                    // A persistence failure must not break an otherwise valid session.
                }
            }
            helloAcked = true;
            helloLatch.countDown();
            synchronized (monitor) {
                monitor.notifyAll();
            }
        }

        private void handleHostError(JSONObject message) {
            String code = message.optString("code", "error");
            String text = message.optString("message", "DSH 会话请求失败。");
            if (helloAcked) {
                failureMessage = text;
                return;
            }
            if ("protocol-version".equals(code)) {
                markTerminal(RemoteRuntime.INCOMPATIBLE, "App 与 DSH 的协议版本不兼容，请更新。");
            } else if ("no-scopes".equals(code)) {
                markTerminal(RemoteRuntime.SCOPES_MISMATCH, "当前本机接受的能力与 DSH 授权没有交集，请重新配对。");
            } else {
                failureMessage = text;
            }
        }

        private void handleRpc(JSONObject message) {
            Object rawId = message.opt("id");
            if (!(rawId instanceof String) || ((String) rawId).isEmpty() || ((String) rawId).length() > 128) {
                sendRpcError(rawId, "invalid-request", "请求 id 无效");
                return;
            }
            final String id = (String) rawId;
            final String method = message.optString("method", "");
            if (!METHOD.matcher(method).matches()) {
                sendRpcError(id, "invalid-method", "请求方法无效");
                return;
            }
            final JSONObject params;
            Object rawParams = message.opt("params");
            if (rawParams == null) {
                params = new JSONObject();
            } else if (rawParams instanceof JSONObject) {
                params = (JSONObject) rawParams;
            } else {
                sendRpcError(id, "invalid-params", "请求参数必须是对象");
                return;
            }
            if (!helloAcked) {
                sendRpcError(id, "not-ready", "会话尚未就绪");
                return;
            }
            long timeout = message.optLong("timeoutMs", 30_000L);
            if (timeout <= 0) timeout = 30_000L;
            timeout = Math.min(timeout, MAX_RPC_TIMEOUT_MS);
            final long timeoutMs = timeout;
            final List<String> scopes = effectiveScopes;
            final Attempt attempt = this;
            try {
                rpcExecutor.execute(() -> {
                    if (closed || !running.get()) {
                        sendRpcError(id, "cancelled", "连接已结束");
                        return;
                    }
                    long deadline = System.currentTimeMillis() + timeoutMs;
                    DeviceOperations.OperationContext context = new DeviceOperations.OperationContext(
                            scopes, deadline, () -> closed || !running.get() || attempt.closed);
                    try {
                        if (operations.isBinaryMethod(method)) {
                            DeviceOperations.BinaryResponse response = operations.handleBinary(method, params, context);
                            if (closed) return;
                            JSONObject result = response.result == null ? new JSONObject() : response.result;
                            result.put("binary", queueBinary(response.data, response.mediaType));
                            if (closed) return;
                            sendRpcResult(id, result);
                        } else {
                            JSONObject result = operations.handle(method, params, context);
                            if (closed) return;
                            sendRpcResult(id, result);
                        }
                    } catch (DeviceOperations.Failure failure) {
                        sendRpcError(id, failure.code, failure.getMessage() == null ? "操作失败" : failure.getMessage());
                    } catch (Exception error) {
                        sendRpcError(id, "device-error", "设备执行操作失败");
                    }
                });
            } catch (RuntimeException rejected) {
                sendRpcError(id, "cancelled", "连接已结束");
            }
        }

        private void sendStreamOpened(int streamId) {
            try {
                JSONObject message = new JSONObject();
                message.put("type", "stream-opened");
                message.put("streamId", streamId);
                send(message);
            } catch (JSONException ignored) {
                // Static keys always encode.
            }
        }

        private void sendStreamError(int streamId, String detail) {
            try {
                JSONObject message = new JSONObject();
                message.put("type", "stream-error");
                message.put("streamId", streamId);
                message.put("error", detail == null ? "操作失败" : detail);
                send(message);
            } catch (JSONException ignored) {
                // Static keys always encode.
            }
        }

        private void handleStreamOpen(JSONObject message) {
            int streamId = message.optInt("streamId", 0);
            if (!helloAcked || closed) {
                sendStreamError(streamId, "会话尚未就绪");
                return;
            }
            if (streamId <= 0) {
                sendStreamError(streamId, "无效的流编号");
                return;
            }
            if (deviceStreams.size() >= MAX_DEVICE_STREAMS || deviceStreams.containsKey(streamId)) {
                sendStreamError(streamId, "设备流数量已达上限");
                return;
            }
            final String scid = message.optString("scid", "");
            final String kind = message.optString("kind", "");
            if (!scid.matches("^[0-9a-f]{8}$")
                    || !("video".equals(kind) || "control".equals(kind) || "audio".equals(kind))) {
                sendStreamError(streamId, "无效的流请求");
                return;
            }
            final List<String> scopes = effectiveScopes;
            final Attempt attempt = this;
            Thread opener = new Thread(() -> {
                DeviceOperations.StreamHandle handle = null;
                try {
                    DeviceOperations.OperationContext context = new DeviceOperations.OperationContext(
                            scopes, 0, () -> closed || attempt.closed);
                    JSONObject params = new JSONObject();
                    params.put("scid", scid);
                    params.put("kind", kind);
                    handle = operations.openStream(params, context);
                    if (closed) {
                        handle.close();
                        return;
                    }
                    DeviceStream stream = new DeviceStream(streamId, kind, handle);
                    if (deviceStreams.putIfAbsent(streamId, stream) != null) {
                        handle.close();
                        sendStreamError(streamId, "设备流已存在");
                        return;
                    }
                    sendStreamOpened(streamId);
                    stream.start();
                } catch (DeviceOperations.Failure failure) {
                    if (handle != null) handle.close();
                    sendStreamError(streamId, failure.getMessage());
                } catch (Exception error) {
                    if (handle != null) handle.close();
                    sendStreamError(streamId, "无法打开设备流");
                }
            }, "dsh-stream-open-" + streamId);
            opener.setDaemon(true);
            opener.start();
        }

        private void handleStreamClose(JSONObject message) {
            int streamId = message.optInt("streamId", 0);
            DeviceStream stream = deviceStreams.remove(streamId);
            if (stream != null) stream.closeSilently();
        }

        private void closeDeviceStreams() {
            for (Integer id : new ArrayList<>(deviceStreams.keySet())) {
                DeviceStream stream = deviceStreams.remove(id);
                if (stream != null) stream.closeSilently();
            }
        }

        private final class DeviceStream {
            final int streamId;
            final String kind;
            final DeviceOperations.StreamHandle handle;
            final Object writeLock = new Object();
            final AtomicBoolean streamClosed = new AtomicBoolean(false);

            DeviceStream(int streamId, String kind, DeviceOperations.StreamHandle handle) {
                this.streamId = streamId;
                this.kind = kind;
                this.handle = handle;
            }

            void start() {
                Thread reader = new Thread(this::readLoop, "dsh-device-stream-" + streamId);
                reader.setDaemon(true);
                reader.start();
            }

            void writeFromHost(byte[] data, int offset, int length) {
                if (streamClosed.get()) return;
                synchronized (writeLock) {
                    if (streamClosed.get()) return;
                    try {
                        handle.output.write(data, offset, length);
                        handle.output.flush();
                    } catch (IOException error) {
                        closeFromDevice("stream-write-failed", true);
                    }
                }
            }

            void readLoop() {
                byte[] buffer = new byte[STREAM_CHUNK_BYTES];
                try {
                    int read;
                    while (!streamClosed.get() && (read = handle.input.read(buffer)) != -1) {
                        if (read <= 0) continue;
                        byte[] frame = new byte[STREAM_HEADER_BYTES + read];
                        frame[0] = 'D';
                        frame[1] = 'S';
                        frame[2] = 'B';
                        frame[3] = '2';
                        writeInt(frame, 4, streamId);
                        System.arraycopy(buffer, 0, frame, STREAM_HEADER_BYTES, read);
                        boolean sent = false;
                        while (!streamClosed.get() && !closed) {
                            WebSocket current = socket;
                            if (current == null) break;
                            if (current.queueSize() > STREAM_QUEUE_LIMIT) {
                                Thread.sleep(2);
                                continue;
                            }
                            sent = current.send(ByteString.of(frame));
                            break;
                        }
                        if (!sent) break;
                    }
                } catch (IOException ignored) {
                    // The local socket or connection closed.
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                } finally {
                    closeFromDevice("stream-ended", true);
                }
            }

            void closeFromDevice(String detail, boolean notifyHost) {
                if (!streamClosed.compareAndSet(false, true)) return;
                handle.close();
                deviceStreams.remove(streamId, this);
                if (notifyHost && !closed) {
                    try {
                        JSONObject message = new JSONObject();
                        message.put("type", "stream-close");
                        message.put("streamId", streamId);
                        if (detail != null && !detail.isEmpty()) message.put("error", detail);
                        send(message);
                    } catch (JSONException ignored) {
                        // Static keys always encode.
                    }
                }
            }

            void closeSilently() {
                closeFromDevice("", false);
            }
        }

        @Override
        public void onClosing(WebSocket webSocket, int code, String reason) {
            this.closeCode = code;
            try {
                webSocket.close(1000, null);
            } catch (Exception ignored) {
                // Closing anyway.
            }
        }

        @Override
        public void onClosed(WebSocket webSocket, int code, String reason) {
            this.closeCode = code;
            if (!helloAcked && code == 4003 && terminalPhase == null) {
                markTerminal(RemoteRuntime.SCOPES_MISMATCH, "DSH 拒绝了会话权限，请重新配对或检查授权范围。");
            }
            closed = true;
            closeDeviceStreams();
            operations.onSessionClosed();
            helloLatch.countDown();
            synchronized (monitor) {
                monitor.notifyAll();
            }
        }

        @Override
        public void onFailure(WebSocket webSocket, Throwable throwable, Response response) {
            int status = response == null ? 0 : response.code();
            if (!helloAcked && (status == 401 || status == 403)) {
                markTerminal(RemoteRuntime.CONFIG_ERROR,
                        "DSH 拒绝了设备 WebSocket（HTTP " + status + "），请检查服务端设备路由和反向代理。");
            }
            if (terminalPhase == null) {
                failureMessage = "与 DSH 的网络连接中断";
            }
            closed = true;
            closeDeviceStreams();
            operations.onSessionClosed();
            helloLatch.countDown();
            synchronized (monitor) {
                monitor.notifyAll();
            }
        }
    }

    private static int readInt(byte[] source, int offset) {
        return ((source[offset] & 0xff) << 24)
                | ((source[offset + 1] & 0xff) << 16)
                | ((source[offset + 2] & 0xff) << 8)
                | (source[offset + 3] & 0xff);
    }

    private static final class SessionAuth {
        final String ticket;
        final String sessionId;
        final List<String> scopes;

        SessionAuth(String ticket, String sessionId, List<String> scopes) {
            this.ticket = ticket;
            this.sessionId = sessionId;
            this.scopes = scopes;
        }
    }

    private static final class RetryableFailure extends Exception {
        RetryableFailure(String message, Throwable cause) {
            super(message, cause);
        }
    }

    private static final class TerminalFailure extends Exception {
        final String phase;

        TerminalFailure(String phase, String message) {
            super(message);
            this.phase = phase;
        }
    }
}
