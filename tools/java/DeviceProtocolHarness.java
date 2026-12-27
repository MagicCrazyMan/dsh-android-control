import com.magiccrazyman.dsh.androidcontrol.remote.DeviceProtocol;

import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.Base64;

/**
 * JVM-side helper for the cross-language protocol test. It deliberately uses
 * only the pure-Java DeviceProtocol class, not Android classes.
 */
public final class DeviceProtocolHarness {
    private static String decode(String value) {
        return new String(Base64.getUrlDecoder().decode(value), StandardCharsets.UTF_8);
    }

    private static String encode(String value) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(value.getBytes(StandardCharsets.UTF_8));
    }

    public static void main(String[] args) throws Exception {
        if (args.length == 0) throw new IllegalArgumentException("mode is required");
        switch (args[0]) {
            case "sign": {
                if (args.length != 2) throw new IllegalArgumentException("sign needs encoded text");
                KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
                generator.initialize(new ECGenParameterSpec("secp256r1"));
                KeyPair pair = generator.generateKeyPair();
                String text = decode(args[1]);
                String publicKey = DeviceProtocol.base64Url(pair.getPublic().getEncoded());
                System.out.println("publicKey=" + publicKey);
                System.out.println("signature=" + DeviceProtocol.signText(pair.getPrivate(), text));
                System.out.println("deviceId=" + DeviceProtocol.deviceIdFor(publicKey));
                System.out.println("hostId=" + DeviceProtocol.hostIdFor(publicKey));
                System.out.println("fingerprint=" + DeviceProtocol.fingerprint(publicKey));
                break;
            }
            case "verify": {
                if (args.length != 4) throw new IllegalArgumentException("verify needs key, text, signature");
                PublicKey key = DeviceProtocol.parsePublicKey(args[1]);
                System.out.println(DeviceProtocol.verifyText(key, decode(args[2]), args[3]));
                break;
            }
            case "texts": {
                System.out.println("claim=" + encode(DeviceProtocol.claimSigningText(
                        "host-id", "0123-4567-89AB", "device-id", "public-key")));
                System.out.println("status=" + encode(DeviceProtocol.pairStatusSigningText(
                        "pending-id", "device-id", "host-id")));
                System.out.println("session=" + encode(DeviceProtocol.sessionSigningText(
                        "challenge-id", "nonce", "device-id", "host-id", "client")));
                System.out.println("accept=" + encode(DeviceProtocol.sessionAcceptSigningText(
                        "host-id", "device-id", "session-id", "client")));
                break;
            }
            default:
                throw new IllegalArgumentException("unknown mode: " + args[0]);
        }
    }
}
