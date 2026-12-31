package com.magiccrazyman.dsh.androidcontrol.remote;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Pure state of the active observation streams triggered through a paired DSH
 * connection. Kept free of Android dependencies so the aggregation, observation
 * timer and legacy burst-inference rules can be unit tested on the host JVM.
 */
final class DeviceStreamState {
    /** Consecutive captures within this window count as an image stream. */
    static final long CAPTURE_STREAM_GAP_MS = 1_000L;
    /** Number of consecutive rapid captures needed to infer an image stream. */
    static final int CAPTURE_STREAM_THRESHOLD = 3;
    /** Inferred image-stream state expires after this much capture silence. */
    static final long CAPTURE_STREAM_IDLE_MS = 3_000L;

    enum CaptureOutcome {
        /** Explicit image stream active: the capture belongs to the stream. */
        IGNORED,
        /** Inferred image stream was already active and was kept alive. */
        KEPT_INFERRED,
        /** This capture crossed the threshold and activated the inferred image stream. */
        INFERRED_ACTIVATED,
        /** Ordinary one-shot capture; the caller should show the screenshot toast. */
        TOAST
    }

    static final class Snapshot {
        final int videoCount;
        final String videoDetail;
        final boolean videoActive;
        final boolean imageActive;
        final boolean explicitImage;
        final boolean inferredImage;
        final long startedAtWallMs;

        Snapshot(int videoCount, String videoDetail, boolean imageActive,
                 boolean explicitImage, boolean inferredImage, long startedAtWallMs) {
            this.videoCount = videoCount;
            this.videoDetail = videoDetail == null ? "" : videoDetail;
            this.videoActive = videoCount > 0;
            this.imageActive = imageActive;
            this.explicitImage = explicitImage;
            this.inferredImage = inferredImage;
            this.startedAtWallMs = startedAtWallMs;
        }
    }

    private final Map<String, String> videoDetails = new LinkedHashMap<>();
    private boolean explicitImage;
    private boolean inferredImage;
    private long lastCaptureAt;
    private int rapidCaptureCount;
    private long startedAtWallMs;

    boolean videoStarted(String scid, String detail) {
        if (scid == null || scid.isEmpty()) return false;
        String value = detail == null ? "" : detail;
        String previous = videoDetails.put(scid, value);
        return previous == null || !previous.equals(value);
    }

    boolean videoStopped(String scid) {
        if (scid == null || scid.isEmpty()) return false;
        return videoDetails.remove(scid) != null;
    }

    void setExplicitImage(boolean active) {
        explicitImage = active;
        inferredImage = false;
        lastCaptureAt = 0L;
        rapidCaptureCount = 0;
    }

    CaptureOutcome onScreenCapture(long now) {
        if (explicitImage) return CaptureOutcome.IGNORED;
        boolean burst = lastCaptureAt > 0 && now - lastCaptureAt <= CAPTURE_STREAM_GAP_MS;
        lastCaptureAt = now;
        rapidCaptureCount = burst ? rapidCaptureCount + 1 : 1;
        if (inferredImage) return CaptureOutcome.KEPT_INFERRED;
        if (burst && rapidCaptureCount >= CAPTURE_STREAM_THRESHOLD) {
            inferredImage = true;
            return CaptureOutcome.INFERRED_ACTIVATED;
        }
        return CaptureOutcome.TOAST;
    }

    boolean hasInferredImage() {
        return inferredImage;
    }

    boolean clearInferredIfIdle(long now, long idleMs) {
        if (explicitImage || !inferredImage) return false;
        if (now - lastCaptureAt < idleMs) return false;
        inferredImage = false;
        rapidCaptureCount = 0;
        return true;
    }

    /**
     * Starts the observation timer when the first stream becomes active and
     * keeps that start time until every observation has ended.
     */
    void syncSession(long wallNow) {
        boolean active = !videoDetails.isEmpty() || explicitImage || inferredImage;
        if (!active) {
            startedAtWallMs = 0L;
        } else if (startedAtWallMs == 0L) {
            startedAtWallMs = wallNow;
        }
    }

    void reset() {
        videoDetails.clear();
        explicitImage = false;
        inferredImage = false;
        lastCaptureAt = 0L;
        rapidCaptureCount = 0;
        startedAtWallMs = 0L;
    }

    Snapshot snapshot() {
        String detail = "";
        for (String value : videoDetails.values()) detail = value == null ? "" : value;
        return new Snapshot(videoDetails.size(), detail, explicitImage || inferredImage,
                explicitImage, inferredImage, startedAtWallMs);
    }
}
