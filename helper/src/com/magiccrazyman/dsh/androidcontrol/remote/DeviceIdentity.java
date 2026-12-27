package com.magiccrazyman.dsh.androidcontrol.remote;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;

/**
 * Non-exportable device authentication key in Android Keystore.
 *
 * The private key never leaves Keystore and does not require a user
 * authentication prompt, because requests may be answered while the user is
 * away from the phone after they explicitly enabled unattended access.
 */
public final class DeviceIdentity {
    private static final String KEY_ALIAS = "dsh_helper_device_identity_v1";
    private static final Object LOCK = new Object();

    private DeviceIdentity() {}

    private static KeyStore keyStore() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        return store;
    }

    private static void ensureKey() throws Exception {
        KeyStore store = keyStore();
        if (store.containsAlias(KEY_ALIAS)) return;
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                KEY_ALIAS, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setUserAuthenticationRequired(false)
                .build();
        KeyPairGenerator generator = KeyPairGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore");
        generator.initialize(spec);
        generator.generateKeyPair();
    }

    public static ECPublicKey publicKey() throws Exception {
        synchronized (LOCK) {
            ensureKey();
            KeyStore store = keyStore();
            PublicKey key = store.getCertificate(KEY_ALIAS).getPublicKey();
            return DeviceProtocol.p256PublicKey(key);
        }
    }

    public static String publicKeyBase64Url() throws Exception {
        return DeviceProtocol.base64Url(publicKey().getEncoded());
    }

    public static String deviceId() throws Exception {
        return DeviceProtocol.deviceIdFor(publicKeyBase64Url());
    }

    public static String signText(String text) throws Exception {
        synchronized (LOCK) {
            ensureKey();
            PrivateKey key = (PrivateKey) keyStore().getKey(KEY_ALIAS, null);
            if (key == null) throw new IllegalStateException("device identity key is unavailable");
            return DeviceProtocol.signText(key, text);
        }
    }

    public static void delete() {
        synchronized (LOCK) {
            try {
                KeyStore store = keyStore();
                if (store.containsAlias(KEY_ALIAS)) store.deleteEntry(KEY_ALIAS);
            } catch (Exception ignored) {
                // Unpairing still clears the pairing record; a leftover key
                // cannot authenticate without an owner-approved grant.
            }
        }
    }
}
