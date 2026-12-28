package com.magiccrazyman.dsh.androidcontrol.remote;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.cert.CertificateEncodingException;
import java.security.cert.CertificateException;
import java.security.cert.CertificateExpiredException;
import java.security.cert.CertificateNotYetValidException;
import java.security.cert.X509Certificate;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Locale;
import javax.net.ssl.X509TrustManager;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;

/**
 * Explicit TLS certificate pinning for self-signed / private-CA DSH listeners.
 *
 * The pinned value is the lowercase hex SHA-256 of the leaf certificate's
 * SubjectPublicKeyInfo (same definition as the DSH settings page). An empty
 * pin keeps the normal system-CA behavior. A configured pin replaces chain
 * trust only for that host but never weakens hostname verification and never
 * accepts an expired certificate. There is deliberately no trust-all mode.
 */
public final class ServerCertificatePin {
    public static final String SERVER_AUTH_OID = "1.3.6.1.5.5.7.3.1";

    private ServerCertificatePin() {}

    public static final class PinMismatchException extends CertificateException {
        PinMismatchException(String message) {
            super(message);
        }
    }

    /** Public metadata of the TLS leaf certificate shown before pairing. */
    public static final class CertificateInfo {
        public final String certificateSha256;
        public final String spkiSha256;
        public final String subject;
        public final String issuer;
        public final String san;
        public final long notBefore;
        public final long notAfter;

        CertificateInfo(String certificateSha256, String spkiSha256, String subject, String issuer,
                        String san, long notBefore, long notAfter) {
            this.certificateSha256 = certificateSha256;
            this.spkiSha256 = spkiSha256;
            this.subject = subject;
            this.issuer = issuer;
            this.san = san;
            this.notBefore = notBefore;
            this.notAfter = notAfter;
        }

        public static CertificateInfo describe(X509Certificate certificate) throws CertificateException {
            if (certificate == null) throw new CertificateException("server certificate is missing");
            String subject = certificate.getSubjectX500Principal() == null
                    ? "" : certificate.getSubjectX500Principal().getName();
            String issuer = certificate.getIssuerX500Principal() == null
                    ? "" : certificate.getIssuerX500Principal().getName();
            List<String> entries = new ArrayList<>();
            try {
                Collection<List<?>> alternatives = certificate.getSubjectAlternativeNames();
                if (alternatives != null) {
                    for (List<?> entry : alternatives) {
                        if (entry == null || entry.size() < 2) continue;
                        Object type = entry.get(0);
                        Object value = entry.get(1);
                        if (value == null) continue;
                        if (type instanceof Integer && ((Integer) type) == 2) {
                            entries.add("DNS:" + value);
                        } else if (type instanceof Integer && ((Integer) type) == 7) {
                            entries.add("IP:" + value);
                        }
                    }
                }
            } catch (Exception ignored) {
                // A malformed SAN extension is left empty; the TLS handshake and
                // hostname verification still enforce the actual certificate.
            }
            return new CertificateInfo(
                    certificateSha256(certificate),
                    spkiSha256(certificate),
                    subject,
                    issuer,
                    join(entries, ", "),
                    certificate.getNotBefore().getTime(),
                    certificate.getNotAfter().getTime());
        }

        private static String join(List<String> values, String separator) {
            StringBuilder builder = new StringBuilder();
            for (String value : values) {
                if (builder.length() > 0) builder.append(separator);
                builder.append(value);
            }
            return builder.toString();
        }
    }

    /**
     * Normalize user input to 64 lowercase hex characters. Blank input means
     * "no pin configured" and returns null; a non-blank malformed value throws.
     */
    public static String normalize(String raw) {
        if (raw == null) return null;
        String compact = raw.trim().replaceAll("[:\\s-]+", "");
        if (compact.isEmpty()) return null;
        if (compact.length() != 64) {
            throw new IllegalArgumentException("服务器证书公钥指纹格式不正确：需要 64 位十六进制 SHA-256（可包含冒号分隔）");
        }
        for (int index = 0; index < compact.length(); index += 1) {
            char character = compact.charAt(index);
            boolean digit = character >= '0' && character <= '9';
            boolean lowerHex = character >= 'a' && character <= 'f';
            boolean upperHex = character >= 'A' && character <= 'F';
            if (!digit && !lowerHex && !upperHex) {
                throw new IllegalArgumentException("服务器证书公钥指纹格式不正确：需要 64 位十六进制 SHA-256（可包含冒号分隔）");
            }
        }
        return compact.toLowerCase(Locale.ROOT);
    }

    /** Lowercase hex SHA-256 of the leaf certificate's SubjectPublicKeyInfo. */
    public static String spkiSha256(X509Certificate certificate) throws CertificateException {
        if (certificate == null) throw new CertificateException("server certificate is missing");
        try {
            byte[] encoded = certificate.getPublicKey() == null ? null : certificate.getPublicKey().getEncoded();
            if (encoded == null || encoded.length == 0) {
                throw new CertificateException("server certificate public key is missing");
            }
            return hex(sha256(encoded));
        } catch (CertificateException error) {
            throw error;
        } catch (Exception error) {
            throw new CertificateException("cannot read server certificate public key", error);
        }
    }

    /** Lowercase hex SHA-256 of the complete DER-encoded leaf certificate. */
    public static String certificateSha256(X509Certificate certificate) throws CertificateException {
        if (certificate == null) throw new CertificateException("server certificate is missing");
        try {
            return hex(sha256(certificate.getEncoded()));
        } catch (CertificateEncodingException error) {
            throw new CertificateException("cannot read server certificate", error);
        } catch (GeneralSecurityException error) {
            throw new CertificateException("cannot hash server certificate", error);
        }
    }

    public static boolean matches(String normalizedPin, X509Certificate certificate) throws CertificateException {
        if (normalizedPin == null) return false;
        String actual = spkiSha256(certificate);
        return MessageDigest.isEqual(
                normalizedPin.getBytes(StandardCharsets.US_ASCII),
                actual.getBytes(StandardCharsets.US_ASCII));
    }

    /**
     * Trust manager for an explicit pin. It verifies the leaf public-key pin,
     * certificate validity and serverAuth usage; hostname verification stays
     * with OkHttp/Android's default verifier.
     */
    public static X509TrustManager trustManager(String normalizedPin) {
        final String pin = normalize(normalizedPin);
        if (pin == null) throw new IllegalArgumentException("explicit pin is required");
        return new X509TrustManager() {
            @Override
            public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                throw new CertificateException("client certificates are not accepted");
            }

            @Override
            public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                if (chain == null || chain.length == 0 || chain[0] == null) {
                    throw new CertificateException("server certificate is missing");
                }
                X509Certificate leaf = chain[0];
                leaf.checkValidity();
                List<String> extended = leaf.getExtendedKeyUsage();
                if (extended != null && !extended.contains(SERVER_AUTH_OID)) {
                    throw new CertificateException("server certificate is not valid for serverAuth");
                }
                if (!matches(pin, leaf)) {
                    throw new PinMismatchException("服务器证书公钥指纹与配置不一致");
                }
            }

            @Override
            public X509Certificate[] getAcceptedIssuers() {
                return new X509Certificate[0];
            }
        };
    }

    /** Platform default trust manager (system CAs) for the no-pin mode. */
    public static X509TrustManager systemTrustManager() throws GeneralSecurityException {
        TrustManagerFactory factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        factory.init((KeyStore) null);
        for (TrustManager manager : factory.getTrustManagers()) {
            if (manager instanceof X509TrustManager) return (X509TrustManager) manager;
        }
        throw new GeneralSecurityException("no default X509TrustManager is available");
    }

    public static boolean isPinMismatch(Throwable error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            if (current instanceof PinMismatchException) return true;
            String message = current.getMessage();
            if (message != null && message.contains("服务器证书公钥指纹与配置不一致")) return true;
        }
        return false;
    }

    public static boolean isCertificateTimeInvalid(Throwable error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            if (current instanceof CertificateExpiredException || current instanceof CertificateNotYetValidException) {
                return true;
            }
        }
        return false;
    }

    public static boolean isHostnameMismatch(Throwable error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            String message = current.getMessage();
            if (message == null) continue;
            String lower = message.toLowerCase(Locale.ROOT);
            if (lower.contains("hostname") && (lower.contains("not verified") || lower.contains("mismatch"))) {
                return true;
            }
        }
        return false;
    }

    private static byte[] sha256(byte[] value) throws GeneralSecurityException {
        return MessageDigest.getInstance("SHA-256").digest(value);
    }

    private static String hex(byte[] bytes) {
        StringBuilder builder = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) {
            builder.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        }
        return builder.toString();
    }

    /** Uppercase colon-separated display matching common certificate tools. */
    public static String displayFingerprint(String normalized) {
        if (normalized == null || normalized.isEmpty()) return "—";
        StringBuilder builder = new StringBuilder();
        for (int index = 0; index < normalized.length(); index += 2) {
            if (index > 0) builder.append(':');
            builder.append(normalized.substring(index, Math.min(index + 2, normalized.length())).toUpperCase(Locale.ROOT));
        }
        return builder.toString();
    }
}
