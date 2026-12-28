package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONObject;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.List;
import java.util.function.BooleanSupplier;

/**
 * Device-side implementation boundary. The session layer owns authentication
 * and framing; implementations validate per-operation scopes and deadlines.
 */
public interface DeviceOperations {
    /** Local scopes that are accepted and currently supported by this device. */
    List<String> availableScopes();

    /** Non-secret capability names advertised to the Host after hello. */
    List<String> capabilities();

    /**
     * Optional richer capability snapshot (available capabilities, per-operation
     * states and backend states). The Host falls back to {@link #capabilities()}
     * for older helpers when this is absent.
     */
    default JSONObject capabilitySnapshot() {
        return null;
    }

    /**
     * Execute one typed Host request. Throw {@link Failure} for a bounded,
     * user-presentable error; any other exception becomes a generic failure.
     */
    JSONObject handle(String method, JSONObject params, OperationContext context) throws Exception;

    /** Whether this method returns one bounded binary payload with its RPC result. */
    default boolean isBinaryMethod(String method) {
        return false;
    }

    /**
     * Execute a binary-result method. The session layer sends the bytes as
     * bounded frames before the JSON result metadata and never queues them
     * across a connection.
     */
    default BinaryResponse handleBinary(String method, JSONObject params, OperationContext context) throws Exception {
        throw new Failure("not-supported", "当前 APP 版本不支持该操作");
    }

    /**
     * Open one long-lived raw byte stream (currently scrcpy video/control).
     * The returned streams stay owned by the session layer until it closes
     * the handle or the transport disconnects.
     */
    default StreamHandle openStream(JSONObject params, OperationContext context) throws Exception {
        throw new Failure("not-supported", "当前 APP 版本不支持流式通道");
    }

    default void close() {}

    /**
     * The transport session ended (disconnect, revoke or stop). Implementations
     * should clear reminders for streams the Host can no longer control.
     */
    default void onSessionClosed() {}

    final class OperationContext {
        public final List<String> scopes;
        public final long deadlineAt;
        private final BooleanSupplier cancelled;

        public OperationContext(List<String> scopes, long deadlineAt, BooleanSupplier cancelled) {
            this.scopes = scopes;
            this.deadlineAt = deadlineAt;
            this.cancelled = cancelled;
        }

        public void requireScope(String scope) throws Failure {
            if (!scopes.contains(scope)) {
                throw new Failure("scope-denied", "设备未授予执行该操作所需的能力");
            }
        }

        public void requireAnyScope(String... allowed) throws Failure {
            for (String scope : allowed) {
                if (scopes.contains(scope)) return;
            }
            throw new Failure("scope-denied", "设备未授予执行该操作所需的能力");
        }

        public void checkAlive() throws Failure {
            if (cancelled.getAsBoolean()) {
                throw new Failure("cancelled", "连接已结束");
            }
            if (deadlineAt > 0 && System.currentTimeMillis() > deadlineAt) {
                throw new Failure("timeout", "操作已超时");
            }
        }
    }

    final class Failure extends Exception {
        public final String code;

        public Failure(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    final class BinaryResponse {
        public final JSONObject result;
        public final byte[] data;
        public final String mediaType;

        public BinaryResponse(JSONObject result, byte[] data, String mediaType) {
            this.result = result == null ? new JSONObject() : result;
            this.data = data;
            this.mediaType = mediaType;
        }
    }

    final class StreamHandle {
        public final InputStream input;
        public final OutputStream output;
        private final Closeable closeable;

        public StreamHandle(InputStream input, OutputStream output, Closeable closeable) {
            this.input = input;
            this.output = output;
            this.closeable = closeable;
        }

        public void close() {
            try {
                closeable.close();
            } catch (IOException ignored) {
                // The socket may already be closed by the peer.
            }
        }
    }
}
