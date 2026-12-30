package com.magiccrazyman.dsh.androidcontrol.remote;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.fail;

import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

public class PairingRecordPinTest {
    private static final String PIN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    private static HostInfo hostInfo() throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        KeyPair pair = generator.generateKeyPair();
        String publicKey = DeviceProtocol.base64Url(pair.getPublic().getEncoded());
        return new HostInfo(
                DeviceProtocol.hostIdFor(publicKey),
                publicKey,
                DeviceProtocol.fingerprint(publicKey));
    }

    @Test
    public void pendingPairingRoundTripsTheOptionalPinAndLoadsLegacyRecords() throws Exception {
        HostInfo host = hostInfo();
        PendingPairing pinned = new PendingPairing(
                "https://192.168.1.5:8443", host, "pending-1234567890",
                Arrays.asList("observe", "input"), 1234567890L, PIN);
        PendingPairing loaded = PendingPairing.fromJson(pinned.toJson());
        assertEquals(PIN, loaded.tlsSpkiSha256);
        assertEquals("https://192.168.1.5:8443", loaded.origin);

        PendingPairing legacy = new PendingPairing(
                "https://dsh.example.test", host, "pending-1234567890",
                Collections.singletonList("observe"), 1234567890L);
        JSONObject legacyJson = legacy.toJson();
        assertNull(legacyJson.opt("tlsSpkiSha256"));
        assertNull(PendingPairing.fromJson(legacyJson).tlsSpkiSha256);
    }

    @Test
    public void pendingPairingRejectsMalformedPinnedFieldsInsteadOfDowngrading() throws Exception {
        HostInfo host = hostInfo();
        PendingPairing source = new PendingPairing(
                "https://127.0.0.1:8443", host, "pending-1234567890",
                Collections.singletonList("observe"), 1234567890L, PIN);
        for (Object bad : new Object[] { "not-a-pin", "", "00".repeat(31), Integer.valueOf(7), JSONObject.NULL }) {
            JSONObject json = source.toJson();
            json.put("tlsSpkiSha256", bad);
            if (JSONObject.NULL.equals(bad)) {
                assertNull(PendingPairing.fromJson(json).tlsSpkiSha256);
                continue;
            }
            try {
                PendingPairing.fromJson(json);
                fail("malformed stored pin must fail closed: " + bad);
            } catch (JSONException expected) {
                // expected
            }
        }
    }

    @Test
    public void pairedHostRoundTripsPinAndRejectsCorruptValues() throws Exception {
        HostInfo host = hostInfo();
        PairedHost paired = new PairedHost(
                "https://192.168.1.5:8443", host,
                Arrays.asList("observe", "input"), Collections.singletonList("observe"),
                "KB2000", 1234567890L, PIN);
        PairedHost loaded = PairedHost.fromJson(paired.toJson());
        assertEquals(PIN, loaded.tlsSpkiSha256);
        assertEquals("KB2000", loaded.deviceName);

        PairedHost legacy = new PairedHost(
                "https://dsh.example.test", host,
                Collections.singletonList("observe"), Collections.singletonList("observe"),
                "KB2000", 1234567890L);
        assertNull(PairedHost.fromJson(legacy.toJson()).tlsSpkiSha256);

        JSONObject corrupt = paired.toJson();
        corrupt.put("tlsSpkiSha256", "zzzz");
        try {
            PairedHost.fromJson(corrupt);
            fail("corrupt pin must fail closed");
        } catch (JSONException expected) {
            // expected
        }
    }

    @Test
    public void hostAndLocalScopesAreIndependentWithoutChangingIdentity() throws Exception {
        HostInfo host = hostInfo();
        PairedHost paired = new PairedHost(
                "https://192.168.1.5:8443", host,
                Arrays.asList("observe", "input", "location"), Collections.singletonList("observe"),
                "KB2000", 1234567890L, PIN);
        PairedHost local = paired.withLocalScopes(Arrays.asList("observe", "notify"));
        assertEquals(Arrays.asList("observe", "input", "location"), local.hostScopes);
        assertEquals(Arrays.asList("observe", "notify"), local.localScopes);
        assertEquals(paired.origin, local.origin);
        assertEquals(paired.host.hostId, local.host.hostId);
        assertEquals(paired.deviceName, local.deviceName);
        assertEquals(paired.pairedAt, local.pairedAt);
        assertEquals(PIN, local.tlsSpkiSha256);

        PairedHost hosted = local.withHostScopes(Arrays.asList("observe", "input", "location", "shell"));
        assertEquals(Arrays.asList("observe", "input", "location", "shell"), hosted.hostScopes);
        assertEquals(Arrays.asList("observe", "notify"), hosted.localScopes);

        // A shrink on the Host side must not remove local acceptance; the
        // session simply uses the intersection.
        PairedHost narrowed = local.withHostScopes(Collections.singletonList("observe"));
        assertEquals(Collections.singletonList("observe"), narrowed.hostScopes);
        assertEquals(Arrays.asList("observe", "notify"), narrowed.localScopes);

        PairedHost legacy = new PairedHost(
                "https://dsh.example.test", host,
                Collections.singletonList("observe"), Arrays.asList("observe", "input"),
                "KB2000", 1234567890L);
        List<String> loadedLocal = PairedHost.fromJson(legacy.toJson()).localScopes;
        assertEquals(Arrays.asList("observe", "input"), loadedLocal);
    }
}
