package com.magiccrazyman.dsh.androidcontrol.remote;

import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public final class DeviceCapabilitiesTest {
    private static JSONObject snapshot(int sdk, boolean accessibility, boolean location,
                                       boolean notification, boolean shared,
                                       String shizuku, boolean hevc) {
        return snapshot(sdk, accessibility, location, notification, true,
                shared, shizuku, hevc);
    }

    private static JSONObject snapshot(int sdk, boolean accessibility, boolean location,
                                       boolean notification, boolean notificationAccess,
                                       boolean shared, String shizuku, boolean hevc) {
        return DeviceCapabilities.evaluate(
                sdk, accessibility, location, notification, notificationAccess,
                shared, shizuku, hevc);
    }

    private static JSONObject state(JSONObject snapshot, String name) throws Exception {
        return snapshot.getJSONObject("operationStates").getJSONObject(name);
    }

    @Test
    public void nativeCapabilitiesWorkWithoutShizuku() throws Exception {
        JSONObject result = snapshot(34, true, true, true, false,
                DeviceCapabilities.SHIZUKU_NOT_AUTHORIZED, false);
        assertTrue(state(result, "location.get").getBoolean("available"));
        assertTrue(state(result, "notify.post").getBoolean("available"));
        assertEquals("native", state(result, "notify.post").getString("backend"));
        assertTrue(state(result, "ui.field").getBoolean("available"));
        assertTrue(state(result, "input.tap").getBoolean("available"));
        assertEquals("native", state(result, "input.tap").getString("backend"));
        assertTrue(state(result, "input.global").getBoolean("available"));
        assertTrue(state(result, "input.volume").getBoolean("available"));
        assertTrue(state(result, "screen.capture").getBoolean("available"));
        assertEquals("native", state(result, "screen.capture").getString("backend"));
        assertTrue(state(result, "apps.list").getBoolean("available"));
        assertTrue(state(result, "device.size").getBoolean("available"));
        assertFalse(state(result, "files.shared").getBoolean("available"));
        assertEquals("files-access-required", state(result, "files.shared").getString("reason"));
        assertFalse(state(result, "files.privileged").getBoolean("available"));
        assertFalse(state(result, "input.key").getBoolean("available"));
        assertEquals("shizuku-not-authorized", state(result, "input.key").getString("reason"));
        assertFalse(state(result, "screen.stayAwake").getBoolean("available"));
        assertFalse(state(result, "scrcpy.h264").getBoolean("available"));
        assertEquals(DeviceCapabilities.SHIZUKU_NOT_AUTHORIZED,
                result.getJSONObject("backendStates").getString("shizuku"));
    }

    @Test
    public void accessibilityAndShizukuAreIndependentBackends() throws Exception {
        JSONObject accessible = snapshot(30, true, false, true, false,
                DeviceCapabilities.SHIZUKU_NOT_AUTHORIZED, false);
        assertTrue(state(accessible, "input.tap").getBoolean("available"));
        assertEquals("native", state(accessible, "input.tap").getString("backend"));
        assertTrue(state(accessible, "ui.field.setText").getBoolean("available"));
        assertFalse(state(accessible, "input.text").getBoolean("available"));

        JSONObject shizukuOnly = snapshot(29, false, false, false, true,
                DeviceCapabilities.SHIZUKU_READY, false);
        assertFalse(state(shizukuOnly, "ui.field").getBoolean("available"));
        assertEquals("accessibility-disabled", state(shizukuOnly, "ui.field").getString("reason"));
        assertTrue(state(shizukuOnly, "input.tap").getBoolean("available"));
        assertEquals("shizuku", state(shizukuOnly, "input.tap").getString("backend"));
        assertTrue(state(shizukuOnly, "input.key").getBoolean("available"));
        assertTrue(state(shizukuOnly, "files.list").getBoolean("available"));
        // Android 10 cannot take accessibility screenshots, so only Shizuku works.
        assertTrue(state(shizukuOnly, "screen.capture").getBoolean("available"));
        assertEquals("shizuku", state(shizukuOnly, "screen.capture").getString("backend"));
        assertFalse(state(shizukuOnly, "scrcpy.h265").getBoolean("available"));
        assertEquals("not-supported", state(shizukuOnly, "scrcpy.h265").getString("reason"));
    }

    @Test
    public void sharedStorageAndLowVersionReasons() throws Exception {
        JSONObject shared = snapshot(34, false, false, true, true,
                DeviceCapabilities.SHIZUKU_NOT_RUNNING, false);
        assertTrue(state(shared, "files.list").getBoolean("available"));
        assertEquals("native", state(shared, "files.list").getString("backend"));
        assertTrue(state(shared, "files.shared").getBoolean("available"));
        assertFalse(state(shared, "ui.field").getBoolean("available"));

        JSONObject old = snapshot(29, false, false, true, false,
                DeviceCapabilities.SHIZUKU_NOT_INSTALLED, false);
        assertFalse(state(old, "screen.capture").getBoolean("available"));
        assertEquals("android-version-too-low", state(old, "screen.capture").getString("reason"));
        assertFalse(state(old, "files.shared").getBoolean("available"));
        assertEquals("android-version-too-low", state(old, "files.shared").getString("reason"));
    }

    @Test
    public void notificationCapabilityFollowsAndroidPermission() throws Exception {
        JSONObject denied = snapshot(34, false, false, false, false,
                DeviceCapabilities.SHIZUKU_NOT_INSTALLED, false);
        assertFalse(state(denied, "notify.post").getBoolean("available"));
        assertEquals("notification-permission-required",
                state(denied, "notify.post").getString("reason"));

        JSONObject allowed = snapshot(33, false, false, true, false,
                DeviceCapabilities.SHIZUKU_NOT_INSTALLED, false);
        assertTrue(state(allowed, "notify.post").getBoolean("available"));
        assertEquals("native", state(allowed, "notify.post").getString("backend"));
        boolean listed = false;
        org.json.JSONArray capabilities = allowed.getJSONArray("capabilities");
        for (int index = 0; index < capabilities.length(); index += 1) {
            if ("notify.post".equals(capabilities.optString(index))) listed = true;
        }
        assertTrue(listed);
    }

    @Test
    public void notificationReadingIsIndependentFromPushPermission() throws Exception {
        JSONObject pushOnly = snapshot(34, false, false, true, false, false,
                DeviceCapabilities.SHIZUKU_NOT_INSTALLED, false);
        assertTrue(state(pushOnly, "notify.post").getBoolean("available"));
        assertFalse(state(pushOnly, "notifications.read").getBoolean("available"));
        assertEquals("notification-access-required",
                state(pushOnly, "notifications.read").getString("reason"));

        JSONObject readOnly = snapshot(34, false, false, false, true, false,
                DeviceCapabilities.SHIZUKU_NOT_INSTALLED, false);
        assertFalse(state(readOnly, "notify.post").getBoolean("available"));
        assertTrue(state(readOnly, "notifications.read").getBoolean("available"));
        assertEquals("native", state(readOnly, "notifications.read").getString("backend"));
    }
}
