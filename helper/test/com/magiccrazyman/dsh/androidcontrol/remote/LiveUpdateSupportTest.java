package com.magiccrazyman.dsh.androidcontrol.remote;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class LiveUpdateSupportTest {
    @Test
    public void liveUpdatesRequireAndroid16() {
        assertFalse(LiveUpdateSupport.isSupported(26));
        assertFalse(LiveUpdateSupport.isSupported(35));
        assertTrue(LiveUpdateSupport.isSupported(36));
        assertTrue(LiveUpdateSupport.isSupported(37));
    }
}
