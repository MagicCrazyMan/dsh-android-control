package com.magiccrazyman.dsh.androidcontrol.remote;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class DeviceStreamStateTest {
    @Test
    public void videoStreamsAggregateCountAndLastDetail() {
        DeviceStreamState state = new DeviceStreamState();
        assertFalse(state.videoStarted("", "ignored"));
        assertTrue(state.videoStarted("aaaa0001", "H.264 · 1080p"));
        assertTrue(state.videoStarted("aaaa0002", "H.265 · 720p"));
        DeviceStreamState.Snapshot snapshot = state.snapshot();
        assertTrue(snapshot.videoActive);
        assertEquals(2, snapshot.videoCount);
        assertEquals("H.265 · 720p", snapshot.videoDetail);
        assertFalse(snapshot.imageActive);
        assertFalse(state.videoStarted("aaaa0002", "H.265 · 720p"));
        assertTrue(state.videoStarted("aaaa0002", "H.265 · 1080p"));
        assertEquals("H.265 · 1080p", state.snapshot().videoDetail);
        assertTrue(state.videoStopped("aaaa0002"));
        assertFalse(state.videoStopped("aaaa0002"));
        snapshot = state.snapshot();
        assertEquals(1, snapshot.videoCount);
        assertEquals("H.264 · 1080p", snapshot.videoDetail);
        assertTrue(state.videoStopped("aaaa0001"));
        assertFalse(state.snapshot().videoActive);
    }

    @Test
    public void rapidCapturesInferImageStreamAndIdleClearsIt() {
        DeviceStreamState state = new DeviceStreamState();
        assertEquals(DeviceStreamState.CaptureOutcome.TOAST, state.onScreenCapture(1_000));
        assertEquals(DeviceStreamState.CaptureOutcome.TOAST, state.onScreenCapture(1_500));
        assertEquals(DeviceStreamState.CaptureOutcome.INFERRED_ACTIVATED, state.onScreenCapture(2_000));
        DeviceStreamState.Snapshot snapshot = state.snapshot();
        assertTrue(snapshot.imageActive);
        assertFalse(snapshot.explicitImage);
        assertTrue(snapshot.inferredImage);
        assertEquals(DeviceStreamState.CaptureOutcome.KEPT_INFERRED, state.onScreenCapture(2_500));
        assertFalse(state.clearInferredIfIdle(5_000, 3_000));
        assertTrue(state.snapshot().imageActive);
        assertTrue(state.clearInferredIfIdle(5_500, 3_000));
        assertFalse(state.snapshot().imageActive);
        assertFalse(state.hasInferredImage());
        assertFalse(state.clearInferredIfIdle(6_000, 3_000));
    }

    @Test
    public void longGapResetsBurstCountAndExactGapStillCounts() {
        DeviceStreamState state = new DeviceStreamState();
        assertEquals(DeviceStreamState.CaptureOutcome.TOAST, state.onScreenCapture(1_000));
        // A gap of exactly the burst window still counts as consecutive.
        assertEquals(DeviceStreamState.CaptureOutcome.TOAST, state.onScreenCapture(2_000));
        assertEquals(DeviceStreamState.CaptureOutcome.INFERRED_ACTIVATED, state.onScreenCapture(3_000));
        state.reset();
        assertEquals(DeviceStreamState.CaptureOutcome.TOAST, state.onScreenCapture(10_000));
        // Longer than the burst window restarts the count.
        assertEquals(DeviceStreamState.CaptureOutcome.TOAST, state.onScreenCapture(11_001));
        assertEquals(DeviceStreamState.CaptureOutcome.TOAST, state.onScreenCapture(12_001));
        assertEquals(DeviceStreamState.CaptureOutcome.INFERRED_ACTIVATED, state.onScreenCapture(13_001));
    }

    @Test
    public void explicitImageStreamOverridesInferredAndKeepsVideo() {
        DeviceStreamState state = new DeviceStreamState();
        state.videoStarted("aaaa0001", "detail");
        state.setExplicitImage(true);
        assertEquals(DeviceStreamState.CaptureOutcome.IGNORED, state.onScreenCapture(1_000));
        assertEquals(DeviceStreamState.CaptureOutcome.IGNORED, state.onScreenCapture(1_100));
        assertEquals(DeviceStreamState.CaptureOutcome.IGNORED, state.onScreenCapture(1_200));
        DeviceStreamState.Snapshot snapshot = state.snapshot();
        assertTrue(snapshot.videoActive);
        assertTrue(snapshot.imageActive);
        assertTrue(snapshot.explicitImage);
        assertFalse(snapshot.inferredImage);
        state.setExplicitImage(false);
        assertFalse(state.snapshot().imageActive);
        assertTrue(state.snapshot().videoActive);
        assertEquals(DeviceStreamState.CaptureOutcome.TOAST, state.onScreenCapture(2_000));
    }

    @Test
    public void resetClearsVideoImageAndInferenceState() {
        DeviceStreamState state = new DeviceStreamState();
        state.videoStarted("aaaa0001", "detail");
        state.setExplicitImage(true);
        state.reset();
        DeviceStreamState.Snapshot snapshot = state.snapshot();
        assertFalse(snapshot.videoActive);
        assertFalse(snapshot.imageActive);
        assertEquals(0, snapshot.videoCount);
        assertEquals("", snapshot.videoDetail);
        assertEquals(DeviceStreamState.CaptureOutcome.TOAST, state.onScreenCapture(1_000));
    }

    @Test
    public void sessionTimerStartsOnFirstStreamAndResetsWhenAllEnd() {
        DeviceStreamState state = new DeviceStreamState();
        state.syncSession(1_000L);
        assertEquals(0L, state.snapshot().startedAtWallMs);
        assertTrue(state.videoStarted("aaaa0001", "H.264"));
        state.syncSession(2_000L);
        assertEquals(2_000L, state.snapshot().startedAtWallMs);
        assertTrue(state.videoStarted("aaaa0002", "H.265"));
        state.syncSession(3_000L);
        assertEquals(2_000L, state.snapshot().startedAtWallMs);
        assertTrue(state.videoStopped("aaaa0002"));
        state.setExplicitImage(true);
        state.syncSession(4_000L);
        assertEquals(1, state.snapshot().videoCount);
        assertEquals(2_000L, state.snapshot().startedAtWallMs);
        state.setExplicitImage(false);
        state.videoStopped("aaaa0001");
        state.syncSession(5_000L);
        assertEquals(0L, state.snapshot().startedAtWallMs);
        assertFalse(state.snapshot().videoActive);
        state.videoStarted("aaaa0003", "H.264");
        state.syncSession(6_000L);
        assertEquals(6_000L, state.snapshot().startedAtWallMs);
    }
}
