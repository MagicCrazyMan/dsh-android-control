package com.magiccrazyman.dsh.androidcontrol.remote;

import static org.junit.Assert.assertArrayEquals;

import org.junit.Test;

public class SensitiveNotificationAccessTest {
    @Test
    public void buildsAllowCommand() {
        assertArrayEquals(
                new String[]{"/system/bin/cmd", "appops", "set", "com.example.helper",
                        "RECEIVE_SENSITIVE_NOTIFICATIONS", "allow"},
                SensitiveNotificationAccess.appOpsCommand("com.example.helper", true));
    }

    @Test
    public void buildsRevokeCommand() {
        assertArrayEquals(
                new String[]{"/system/bin/cmd", "appops", "set", "com.example.helper",
                        "RECEIVE_SENSITIVE_NOTIFICATIONS", "default"},
                SensitiveNotificationAccess.appOpsCommand("com.example.helper", false));
    }
}
