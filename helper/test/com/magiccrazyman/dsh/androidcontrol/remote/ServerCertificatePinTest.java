package com.magiccrazyman.dsh.androidcontrol.remote;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.math.BigInteger;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.Principal;
import java.security.PublicKey;
import java.security.cert.CertificateExpiredException;
import java.security.cert.X509Certificate;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import java.util.Collections;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import javax.security.auth.x500.X500Principal;

import org.junit.Test;

public class ServerCertificatePinTest {
    private static String hex(byte[] bytes) {
        StringBuilder builder = new StringBuilder();
        for (byte value : bytes) builder.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        return builder.toString();
    }

    private static X509Certificate certificate(KeyPair pair, boolean expired, List<String> eku) {
        return new FakeCertificate(pair.getPublic(), expired, eku);
    }

    @Test
    public void fingerprintsNormalizeSeparatorsAndCase() {
        String hex = "0123456789ABCDEF".repeat(4);
        assertEquals(hex.toLowerCase(Locale.ROOT), ServerCertificatePin.normalize(hex));
        String spaced = hex.replaceAll("(.{2})", "$1:").replaceAll(":$", "");
        assertEquals(hex.toLowerCase(Locale.ROOT), ServerCertificatePin.normalize(spaced));
        assertEquals(hex.toLowerCase(Locale.ROOT), ServerCertificatePin.normalize("  " + spaced.replace(":", " - ") + "  "));
        assertNull(ServerCertificatePin.normalize(null));
        assertNull(ServerCertificatePin.normalize("   "));
    }

    @Test
    public void malformedFingerprintsAreRejected() {
        for (String bad : new String[] { "00", "zz" + "00".repeat(31), "00".repeat(32) + "x" }) {
            try {
                ServerCertificatePin.normalize(bad);
                fail("expected rejection for " + bad);
            } catch (IllegalArgumentException expected) {
                assertTrue(expected.getMessage().contains("服务器证书公钥指纹"));
            }
        }
    }

    @Test
    public void spkiPinMatchesOnlyThePinnedPublicKey() throws Exception {
        KeyPair first = newKeyPair();
        KeyPair second = newKeyPair();
        X509Certificate certificate = certificate(first, false, Collections.singletonList(ServerCertificatePin.SERVER_AUTH_OID));
        String pin = ServerCertificatePin.spkiSha256(certificate);
        String expected = hex(MessageDigest.getInstance("SHA-256").digest(first.getPublic().getEncoded()));
        assertEquals(expected, pin);
        assertEquals(pin, ServerCertificatePin.normalize(pin.toUpperCase(Locale.ROOT)));
        assertTrue(ServerCertificatePin.matches(pin, certificate));
        String otherPin = hex(MessageDigest.getInstance("SHA-256").digest(second.getPublic().getEncoded()));
        assertFalse(ServerCertificatePin.matches(otherPin, certificate));

        ServerCertificatePin.trustManager(pin).checkServerTrusted(new X509Certificate[] { certificate }, "ECDHE_ECDSA");
        try {
            ServerCertificatePin.trustManager(otherPin).checkServerTrusted(new X509Certificate[] { certificate }, "ECDHE_ECDSA");
            fail("mismatched pin must fail");
        } catch (ServerCertificatePin.PinMismatchException expectedError) {
            assertTrue(ServerCertificatePin.isPinMismatch(expectedError));
        }
        try {
            ServerCertificatePin.trustManager(pin).checkServerTrusted(new X509Certificate[0], "ECDHE_ECDSA");
            fail("missing chain must fail");
        } catch (java.security.cert.CertificateException expectedError) {
            // expected
        }
    }

    @Test
    public void trustManagerRejectsExpiredAndWrongUsageCertificates() throws Exception {
        KeyPair pair = newKeyPair();
        X509Certificate expired = certificate(pair, true, Collections.singletonList(ServerCertificatePin.SERVER_AUTH_OID));
        String pin = ServerCertificatePin.spkiSha256(expired);
        try {
            ServerCertificatePin.trustManager(pin).checkServerTrusted(new X509Certificate[] { expired }, "ECDHE_ECDSA");
            fail("expired certificate must fail");
        } catch (CertificateExpiredException expected) {
            assertTrue(ServerCertificatePin.isCertificateTimeInvalid(expected));
        }

        X509Certificate clientOnly = certificate(pair, false, Collections.singletonList("1.3.6.1.5.5.7.3.2"));
        try {
            ServerCertificatePin.trustManager(pin).checkServerTrusted(new X509Certificate[] { clientOnly }, "ECDHE_ECDSA");
            fail("non-server certificate must fail");
        } catch (java.security.cert.CertificateException expected) {
            assertFalse(expected instanceof ServerCertificatePin.PinMismatchException);
        }

        X509Certificate noEku = certificate(pair, false, null);
        ServerCertificatePin.trustManager(pin).checkServerTrusted(new X509Certificate[] { noEku }, "ECDHE_ECDSA");
    }

    @Test
    public void certificateInfoDescribesTheLeafForTheConfirmationDialog() throws Exception {
        KeyPair pair = newKeyPair();
        FakeCertificate leaf = new FakeCertificate(pair.getPublic(), false,
                Collections.singletonList(ServerCertificatePin.SERVER_AUTH_OID));
        leaf.sans = Arrays.asList(
                Arrays.asList(Integer.valueOf(2), "dsh.example.test"),
                Arrays.asList(Integer.valueOf(7), "192.168.1.5"));
        ServerCertificatePin.CertificateInfo info = ServerCertificatePin.CertificateInfo.describe(leaf);
        assertEquals(ServerCertificatePin.certificateSha256(leaf), info.certificateSha256);
        assertEquals(ServerCertificatePin.spkiSha256(leaf), info.spkiSha256);
        assertEquals("CN=dsh-test", info.subject);
        assertEquals("CN=dsh-test", info.issuer);
        assertEquals("DNS:dsh.example.test, IP:192.168.1.5", info.san);
        assertEquals(leaf.getNotBefore().getTime(), info.notBefore);
        assertEquals(leaf.getNotAfter().getTime(), info.notAfter);
        assertTrue(info.certificateSha256.matches("^[0-9a-f]{64}$"));
    }

    private static KeyPair newKeyPair() throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        return generator.generateKeyPair();
    }

    private static final class FakeCertificate extends X509Certificate {
        private final PublicKey publicKey;
        private final boolean expired;
        private final List<String> eku;
        List<List<?>> sans = Collections.emptyList();

        FakeCertificate(PublicKey publicKey, boolean expired, List<String> eku) {
            this.publicKey = publicKey;
            this.expired = expired;
            this.eku = eku;
        }

        @Override
        public void checkValidity() throws CertificateExpiredException {
            if (expired) throw new CertificateExpiredException("expired for test");
        }

        @Override
        public void checkValidity(Date date) throws CertificateExpiredException {
            checkValidity();
        }

        @Override
        public List<String> getExtendedKeyUsage() {
            return eku;
        }

        @Override
        public PublicKey getPublicKey() {
            return publicKey;
        }

        @Override
        public byte[] getEncoded() {
            return new byte[] { 1, 2, 3, 4 };
        }

        @Override
        public X500Principal getSubjectX500Principal() {
            return new X500Principal("CN=dsh-test");
        }

        @Override
        public X500Principal getIssuerX500Principal() {
            return new X500Principal("CN=dsh-test");
        }

        @Override
        public java.util.Collection<List<?>> getSubjectAlternativeNames() {
            return sans;
        }

        @Override
        public Date getNotBefore() {
            return new Date(1_700_000_000_000L);
        }

        @Override
        public Date getNotAfter() {
            return new Date(1_800_000_000_000L);
        }

        @Override public int getVersion() { return 3; }
        @Override public BigInteger getSerialNumber() { return BigInteger.ONE; }
        @Override public Principal getIssuerDN() { return getIssuerX500Principal(); }
        @Override public Principal getSubjectDN() { return getSubjectX500Principal(); }
        @Override public byte[] getTBSCertificate() { return new byte[] { 1 }; }
        @Override public byte[] getSignature() { return new byte[] { 1 }; }
        @Override public String getSigAlgName() { return "test"; }
        @Override public String getSigAlgOID() { return "1.2.3"; }
        @Override public byte[] getSigAlgParams() { return null; }
        @Override public boolean[] getIssuerUniqueID() { return null; }
        @Override public boolean[] getSubjectUniqueID() { return null; }
        @Override public boolean[] getKeyUsage() { return null; }
        @Override public int getBasicConstraints() { return -1; }
        @Override public void verify(PublicKey key) throws java.security.cert.CertificateException { }
        @Override public void verify(PublicKey key, String provider) throws java.security.cert.CertificateException { }
        @Override public String toString() { return "FakeCertificate"; }
        @Override public java.util.Set<String> getCriticalExtensionOIDs() { return null; }
        @Override public java.util.Set<String> getNonCriticalExtensionOIDs() { return null; }
        @Override public byte[] getExtensionValue(String oid) { return null; }
        @Override public boolean hasUnsupportedCriticalExtension() { return false; }
    }
}
