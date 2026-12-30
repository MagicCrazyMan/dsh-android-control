package com.magiccrazyman.dsh.androidcontrol.remote;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.AlgorithmParameters;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.EllipticCurve;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Wire protocol primitives shared with the DSH Host implementation.
 *
 * This class is deliberately free of Android APIs so it can be unit-tested
 * on a regular JVM. Keys are EC P-256 in X.509 SubjectPublicKeyInfo form;
 * signatures are SHA-256 with ECDSA in ASN.1 DER form. Binary fields use
 * canonical unpadded base64url. The canonical signing strings mirror
 * plugin/lib/device-auth.js exactly.
 */
public final class DeviceProtocol {
    public static final int PROTOCOL_VERSION = 1;
    public static final List<String> SCOPES = Collections.unmodifiableList(
            Arrays.asList("observe", "input", "files", "location", "clipboard", "notify", "notifications", "shell"));
    private static final String PAIR_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    private static final int PAIR_CODE_LENGTH = 12;
    private static final Pattern BASE64URL = Pattern.compile("^[A-Za-z0-9_-]+$");
    private static final int MAX_KEY_BYTES = 256;
    private static final int MAX_SIGNATURE_BYTES = 256;
    private static final Base64.Encoder ENCODER = Base64.getUrlEncoder().withoutPadding();
    private static final Base64.Decoder DECODER = Base64.getUrlDecoder();

    private DeviceProtocol() {}

    public static String base64Url(byte[] bytes) {
        return ENCODER.encodeToString(bytes);
    }

    public static byte[] decodeBase64Url(String value, String label, int maxBytes) {
        if (value == null || value.isEmpty() || value.length() > maxBytes * 2
                || !BASE64URL.matcher(value).matches()) {
            throw new IllegalArgumentException(label + " is not valid base64url");
        }
        byte[] decoded;
        try {
            decoded = DECODER.decode(value);
        } catch (IllegalArgumentException error) {
            throw new IllegalArgumentException(label + " is not valid base64url", error);
        }
        if (decoded.length > maxBytes || !ENCODER.encodeToString(decoded).equals(value)) {
            throw new IllegalArgumentException(label + " is not canonical base64url");
        }
        return decoded;
    }

    public static byte[] sha256(byte[] value) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(value);
        } catch (GeneralSecurityException error) {
            throw new IllegalStateException("SHA-256 is unavailable", error);
        }
    }

    public static byte[] sha256(String text) {
        return sha256(text.getBytes(StandardCharsets.UTF_8));
    }

    public static String sha256Base64Url(byte[] value) {
        return base64Url(sha256(value));
    }

    public static String deviceIdFor(String spkiBase64Url) {
        return sha256Base64Url(concat(
                "dsh-android-device-id/v1\0".getBytes(StandardCharsets.UTF_8),
                spkiBase64Url.getBytes(StandardCharsets.UTF_8)));
    }

    public static String hostIdFor(String spkiBase64Url) {
        return sha256Base64Url(concat(
                "dsh-android-host-id/v1\0".getBytes(StandardCharsets.UTF_8),
                spkiBase64Url.getBytes(StandardCharsets.UTF_8)));
    }

    /**
     * Parse and require a canonical P-256 SubjectPublicKeyInfo public key.
     */
    public static ECPublicKey parsePublicKey(String spkiBase64Url) throws GeneralSecurityException {
        byte[] der = decodeBase64Url(spkiBase64Url, "public key", MAX_KEY_BYTES);
        PublicKey parsed = KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(der));
        if (!(parsed instanceof ECPublicKey) || !isP256((ECPublicKey) parsed)) {
            throw new GeneralSecurityException("public key must be an EC P-256 key");
        }
        if (!base64Url(parsed.getEncoded()).equals(spkiBase64Url)) {
            throw new GeneralSecurityException("public key is not canonical");
        }
        return (ECPublicKey) parsed;
    }

    public static ECPublicKey p256PublicKey(PublicKey key) throws GeneralSecurityException {
        if (!(key instanceof ECPublicKey) || !isP256((ECPublicKey) key)) {
            throw new GeneralSecurityException("not an EC P-256 key");
        }
        return (ECPublicKey) key;
    }

    public static boolean isP256(ECPublicKey key) {
        try {
            AlgorithmParameters parameters = AlgorithmParameters.getInstance("EC");
            parameters.init(new ECGenParameterSpec("secp256r1"));
            ECParameterSpec expected = parameters.getParameterSpec(ECParameterSpec.class);
            return sameCurve(key.getParams().getCurve(), expected.getCurve())
                    && key.getParams().getGenerator().getAffineX()
                    .equals(expected.getGenerator().getAffineX())
                    && key.getParams().getGenerator().getAffineY()
                    .equals(expected.getGenerator().getAffineY())
                    && key.getParams().getOrder().equals(expected.getOrder())
                    && key.getParams().getCofactor() == expected.getCofactor();
        } catch (GeneralSecurityException error) {
            return false;
        }
    }

    private static boolean sameCurve(EllipticCurve left, EllipticCurve right) {
        BigInteger pLeft = ((java.security.spec.ECFieldFp) left.getField()).getP();
        BigInteger pRight = ((java.security.spec.ECFieldFp) right.getField()).getP();
        return pLeft.equals(pRight) && left.getA().equals(right.getA()) && left.getB().equals(right.getB());
    }

    /**
     * Uppercase, colon-separated SHA-256 fingerprint of the SPKI DER bytes.
     */
    public static String fingerprint(String spkiBase64Url) {
        byte[] der = decodeBase64Url(spkiBase64Url, "public key", MAX_KEY_BYTES);
        byte[] digest = sha256(der);
        StringBuilder text = new StringBuilder();
        for (int index = 0; index < digest.length; index += 1) {
            if (index > 0) text.append(':');
            text.append(String.format(Locale.ROOT, "%02X", digest[index] & 0xff));
        }
        return text.toString();
    }

    public static String normalizePairingCode(String raw) {
        if (raw == null) throw new IllegalArgumentException("pairing code is required");
        String compact = raw.toUpperCase(Locale.ROOT)
                .replaceAll("[\\s-]+", "")
                .replace('O', '0')
                .replace('I', '1')
                .replace('L', '1');
        if (compact.length() != PAIR_CODE_LENGTH) {
            throw new IllegalArgumentException("pairing code must have 12 characters");
        }
        for (int index = 0; index < compact.length(); index += 1) {
            if (PAIR_CODE_ALPHABET.indexOf(compact.charAt(index)) < 0) {
                throw new IllegalArgumentException("pairing code contains an invalid character");
            }
        }
        return compact;
    }

    public static String formatPairingCode(String code) {
        String normalized = normalizePairingCode(code);
        return normalized.substring(0, 4) + "-" + normalized.substring(4, 8) + "-" + normalized.substring(8, 12);
    }

    public static List<String> normalizeScopes(Collection<String> scopes, boolean allowEmpty) {
        if (scopes == null) throw new IllegalArgumentException("scopes are required");
        Set<String> requested = new LinkedHashSet<>();
        for (String scope : scopes) {
            if (scope == null || !SCOPES.contains(scope)) {
                throw new IllegalArgumentException("unknown device scope");
            }
            requested.add(scope);
        }
        List<String> normalized = new ArrayList<>();
        for (String scope : SCOPES) {
            if (requested.contains(scope)) normalized.add(scope);
        }
        if (normalized.isEmpty() && !allowEmpty) {
            throw new IllegalArgumentException("at least one scope is required");
        }
        return normalized;
    }

    public static String claimSigningText(String hostId, String code, String deviceId, String publicKey) {
        return String.join("\n",
                "dsh-android-device-claim/v1",
                hostId,
                normalizePairingCode(code),
                deviceId,
                publicKey,
                Integer.toString(PROTOCOL_VERSION));
    }

    public static String pairStatusSigningText(String pendingId, String deviceId, String hostId) {
        return String.join("\n",
                "dsh-android-device-pair-status/v1",
                pendingId,
                deviceId,
                hostId);
    }

    public static String sessionSigningText(String challengeId, String nonce, String deviceId,
                                            String hostId, String clientNonce) {
        return String.join("\n",
                "dsh-android-device-session/v1",
                challengeId,
                nonce,
                deviceId,
                hostId,
                clientNonce,
                Integer.toString(PROTOCOL_VERSION));
    }

    public static String sessionAcceptSigningText(String hostId, String deviceId, String sessionId,
                                                  String clientNonce) {
        return String.join("\n",
                "dsh-android-device-accept/v1",
                hostId,
                deviceId,
                sessionId,
                clientNonce,
                Integer.toString(PROTOCOL_VERSION));
    }

    public static String signText(PrivateKey key, String text) throws GeneralSecurityException {
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(key);
        signer.update(text.getBytes(StandardCharsets.UTF_8));
        return base64Url(signer.sign());
    }

    public static boolean verifyText(PublicKey key, String text, String signatureBase64Url) {
        try {
            byte[] signature = decodeBase64Url(signatureBase64Url, "signature", MAX_SIGNATURE_BYTES);
            Signature verifier = Signature.getInstance("SHA256withECDSA");
            verifier.initVerify(key);
            verifier.update(text.getBytes(StandardCharsets.UTF_8));
            return verifier.verify(signature);
        } catch (Exception error) {
            return false;
        }
    }

    private static byte[] concat(byte[] left, byte[] right) {
        byte[] result = Arrays.copyOf(left, left.length + right.length);
        System.arraycopy(right, 0, result, left.length, right.length);
        return result;
    }
}
