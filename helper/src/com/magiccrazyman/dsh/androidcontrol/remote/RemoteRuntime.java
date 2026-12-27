package com.magiccrazyman.dsh.androidcontrol.remote;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * In-process, read-only-ish UI snapshot published by the foreground service.
 * It contains no credentials, pairing codes or captured content.
 */
public final class RemoteRuntime {
    public static final String STOPPED = "stopped";
    public static final String CONNECTING = "connecting";
    public static final String ONLINE = "online";
    public static final String RETRYING = "retrying";
    public static final String NEEDS_PERMISSION = "needs-permission";
    public static final String REVOKED = "revoked";
    public static final String INCOMPATIBLE = "incompatible";
    public static final String SCOPES_MISMATCH = "scopes-mismatch";
    public static final String CONFIG_ERROR = "config-error";

    public static final class Snapshot {
        public final String phase;
        public final String detail;
        public final List<String> scopes;
        public final long updatedAt;

        Snapshot(String phase, String detail, List<String> scopes, long updatedAt) {
            this.phase = phase;
            this.detail = detail == null ? "" : detail;
            this.scopes = Collections.unmodifiableList(new ArrayList<>(scopes));
            this.updatedAt = updatedAt;
        }
    }

    private static volatile Snapshot current =
            new Snapshot(STOPPED, "未启动常驻服务", Collections.emptyList(), 0L);

    private RemoteRuntime() {}

    public static void publish(String phase, String detail, List<String> scopes) {
        List<String> safe = scopes == null ? Collections.emptyList() : scopes;
        current = new Snapshot(phase, detail, safe, System.currentTimeMillis());
    }

    public static Snapshot snapshot() {
        return current;
    }
}
