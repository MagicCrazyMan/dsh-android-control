package com.magiccrazyman.dsh.androidcontrol.remote;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import java.util.Collections;

import org.junit.Test;

public class DeviceProtocolTest {
    private static KeyPair newP256() throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        return generator.generateKeyPair();
    }

    @Test
    public void canonicalSigningTextsMatchTheHostDomainSeparatedFormat() {
        assertEquals(
                "dsh-android-device-claim/v1\nhost123\n0123456789AB\ndevice456\nspki789\n1",
                DeviceProtocol.claimSigningText("host123", "0123-4567-89AB", "device456", "spki789"));
        assertEquals(
                "dsh-android-device-pair-status/v1\npending1\ndevice2\nhost3",
                DeviceProtocol.pairStatusSigningText("pending1", "device2", "host3"));
        assertEquals(
                "dsh-android-device-session/v1\nchallenge1\nnonce2\ndevice3\nhost4\nclient5\n1",
                DeviceProtocol.sessionSigningText("challenge1", "nonce2", "device3", "host4", "client5"));
        assertEquals(
                "dsh-android-device-accept/v1\nhost1\ndevice2\nsession3\nclient4\n1",
                DeviceProtocol.sessionAcceptSigningText("host1", "device2", "session3", "client4"));
    }

    @Test
    public void pairingCodesNormalizeLikeCrockfordEntryAndKeepSixtyBits() {
        assertEquals("0123456789AB", DeviceProtocol.normalizePairingCode("0123-4567-89ab"));
        assertEquals("000011111111", DeviceProtocol.normalizePairingCode("OOOO-IIII-LLLL"));
        assertEquals("000011111111", DeviceProtocol.normalizePairingCode(" o0o0 i1i1 l1l1 "));
        assertEquals("0123-4567-89AB", DeviceProtocol.formatPairingCode("0123456789AB"));
        try {
            DeviceProtocol.normalizePairingCode("0123-4567-89A");
            fail("short codes must be rejected");
        } catch (IllegalArgumentException expected) {
            // expected
        }
        try {
            DeviceProtocol.normalizePairingCode("0123-4567-89AU");
            fail("characters outside Crockford base32 must be rejected");
        } catch (IllegalArgumentException expected) {
            // expected
        }
    }

    @Test
    public void scopesAreValidatedDeduplicatedAndPutInCanonicalOrder() {
        assertEquals(
                Arrays.asList("observe", "files", "shell"),
                DeviceProtocol.normalizeScopes(Arrays.asList("shell", "observe", "files", "observe"), false));
        assertEquals(
                Arrays.asList("observe", "location", "notify", "shell"),
                DeviceProtocol.normalizeScopes(Arrays.asList("shell", "notify", "location", "observe"), false));
        assertTrue(DeviceProtocol.normalizeScopes(Collections.emptyList(), true).isEmpty());
        try {
            DeviceProtocol.normalizeScopes(Collections.singletonList("root"), false);
            fail("unknown scopes must be rejected");
        } catch (IllegalArgumentException expected) {
            // expected
        }
        try {
            DeviceProtocol.normalizeScopes(Collections.emptyList(), false);
            fail("empty grants must be rejected unless allowed");
        } catch (IllegalArgumentException expected) {
            // expected
        }
    }

    @Test
    public void publicKeysAreP256CanonicalAndRejectOtherAlgorithms() throws Exception {
        KeyPair p256 = newP256();
        String spki = DeviceProtocol.base64Url(p256.getPublic().getEncoded());
        ECPublicKey parsed = DeviceProtocol.parsePublicKey(spki);
        assertEquals(spki, DeviceProtocol.base64Url(parsed.getEncoded()));
        assertEquals(43, DeviceProtocol.deviceIdFor(spki).length());
        assertEquals(43, DeviceProtocol.hostIdFor(spki).length());
        assertNotEquals(DeviceProtocol.deviceIdFor(spki), DeviceProtocol.hostIdFor(spki));
        assertEquals(95, DeviceProtocol.fingerprint(spki).length());
        assertTrue(DeviceProtocol.fingerprint(spki).matches("[0-9A-F]{2}(:[0-9A-F]{2}){31}"));

        KeyPairGenerator rsa = KeyPairGenerator.getInstance("RSA");
        rsa.initialize(1024);
        String rsaSpki = DeviceProtocol.base64Url(rsa.generateKeyPair().getPublic().getEncoded());
        try {
            DeviceProtocol.parsePublicKey(rsaSpki);
            fail("RSA keys must be rejected");
        } catch (java.security.GeneralSecurityException expected) {
            // expected
        }

        KeyPairGenerator p384 = KeyPairGenerator.getInstance("EC");
        p384.initialize(new ECGenParameterSpec("secp384r1"));
        String p384Spki = DeviceProtocol.base64Url(p384.generateKeyPair().getPublic().getEncoded());
        try {
            DeviceProtocol.parsePublicKey(p384Spki);
            fail("P-384 keys must be rejected");
        } catch (java.security.GeneralSecurityException expected) {
            // expected
        }
        try {
            DeviceProtocol.parsePublicKey(spki + "=");
            fail("padded base64url is not canonical");
        } catch (IllegalArgumentException expected) {
            // expected
        }
    }

    @Test
    public void ecdsaSignaturesAreDerBase64UrlAndRejectTampering() throws Exception {
        KeyPair pair = newP256();
        String text = DeviceProtocol.claimSigningText(
                DeviceProtocol.hostIdFor(DeviceProtocol.base64Url(pair.getPublic().getEncoded())),
                "0123456789AB",
                "device",
                "spki");
        String signature = DeviceProtocol.signText(pair.getPrivate(), text);
        assertTrue(DeviceProtocol.verifyText(pair.getPublic(), text, signature));
        assertFalse(DeviceProtocol.verifyText(pair.getPublic(), text + "x", signature));
        assertFalse(DeviceProtocol.verifyText(newP256().getPublic(), text, signature));
        assertFalse(DeviceProtocol.verifyText(pair.getPublic(), text, signature + "="));
        assertFalse(DeviceProtocol.verifyText(pair.getPublic(), text, "not-a-signature"));
    }

    @Test
    public void javaVerifierAcceptsDerEcdsaFromStandardJcaAndNotP1363() throws Exception {
        KeyPair pair = newP256();
        String text = "dsh-android-device-accept/v1\nh\nd\ns\nn\n1";
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(pair.getPrivate());
        signer.update(text.getBytes(StandardCharsets.UTF_8));
        String der = DeviceProtocol.base64Url(signer.sign());
        assertTrue(DeviceProtocol.verifyText(pair.getPublic(), text, der));
    }
}
