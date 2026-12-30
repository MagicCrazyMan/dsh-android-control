package com.magiccrazyman.dsh.androidcontrol.remote;

import android.app.Notification;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.Icon;
import android.os.Bundle;
import android.service.notification.StatusBarNotification;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;

/**
 * Bounded notification image extraction. Only small icon, large icon and the
 * standard BigPicture bitmap are available through public notification extras;
 * custom RemoteViews content and messaging attachments stay opaque.
 */
final class NotificationImageOperations {
    static final String KIND_SMALL_ICON = "smallIcon";
    static final String KIND_LARGE_ICON = "largeIcon";
    static final String KIND_PICTURE = "picture";
    private static final int MAX_ICON_SIZE = 160;
    private static final int MAX_PICTURE_SIZE = 512;
    private static final int MAX_ICON_BYTES = 128 * 1024;
    private static final int MAX_PICTURE_BYTES = 160 * 1024;
    private static final int PICTURE_QUALITY = 80;
    private final Context context;

    NotificationImageOperations(Context context) {
        this.context = context.getApplicationContext();
    }

    static JSONArray kindsFor(Notification notification) throws JSONException {
        JSONArray kinds = new JSONArray();
        if (notification == null) return kinds;
        if (notification.getSmallIcon() != null) kinds.put(KIND_SMALL_ICON);
        if (hasLargeIcon(notification)) kinds.put(KIND_LARGE_ICON);
        if (picture(notification) != null) kinds.put(KIND_PICTURE);
        return kinds;
    }

    DeviceOperations.BinaryResponse read(JSONObject params, DeviceOperations.OperationContext operation)
            throws Exception {
        operation.requireScope("notifications");
        operation.checkAlive();
        if (!AppNotificationListenerService.isReady(context)) {
            throw new DeviceOperations.Failure(
                    DeviceCapabilities.REASON_NOTIFICATION_ACCESS,
                    "未开启通知使用权，请在手机上打开 DSH 助手并开启通知使用权");
        }
        String id = params.optString("id", "");
        String kind = params.optString("kind", "");
        if (id.isEmpty() || id.length() > NotificationPayload.MAX_ID_CODE_POINTS) {
            throw new DeviceOperations.Failure("invalid-params", "通知 ID 无效");
        }
        if (!KIND_SMALL_ICON.equals(kind) && !KIND_LARGE_ICON.equals(kind) && !KIND_PICTURE.equals(kind)) {
            throw new DeviceOperations.Failure("invalid-params", "通知图片类型无效");
        }
        StatusBarNotification[] active = AppNotificationListenerService.activeNotifications();
        if (active == null) {
            throw new DeviceOperations.Failure(
                    DeviceCapabilities.REASON_NOTIFICATION_ACCESS,
                    "通知监听服务尚未连接，请在手机上打开 DSH 助手并确认通知使用权已开启");
        }
        StatusBarNotification target = null;
        try {
            for (StatusBarNotification sbn : active) {
                if (sbn != null && id.equals(NotificationPayload.idFor(sbn.getKey()))) {
                    target = sbn;
                    break;
                }
            }
        } catch (RuntimeException ignored) {
            target = null;
        }
        if (target == null || target.getNotification() == null) {
            throw new DeviceOperations.Failure("image-unavailable", "该通知已不在当前通知栏，图片不可获取");
        }
        Encoded encoded = extract(target.getNotification(), kind);
        if (encoded == null) {
            throw new DeviceOperations.Failure("image-unavailable", "该通知没有此类图片");
        }
        JSONObject metadata = new JSONObject();
        metadata.put("id", id);
        metadata.put("kind", kind);
        metadata.put("mediaType", encoded.mediaType);
        metadata.put("width", encoded.width);
        metadata.put("height", encoded.height);
        metadata.put("bytes", encoded.data.length);
        return new DeviceOperations.BinaryResponse(metadata, encoded.data, encoded.mediaType);
    }

    private static boolean hasLargeIcon(Notification notification) {
        if (notification.getLargeIcon() != null) return true;
        Bundle extras = notification.extras;
        if (extras == null) return false;
        Object large = extras.get(Notification.EXTRA_LARGE_ICON);
        if (large instanceof Icon || large instanceof Bitmap) return true;
        return extras.get(Notification.EXTRA_LARGE_ICON_BIG) instanceof Bitmap;
    }

    private static Bitmap picture(Notification notification) {
        Bundle extras = notification.extras;
        if (extras == null) return null;
        Object picture = extras.get(Notification.EXTRA_PICTURE);
        return picture instanceof Bitmap ? (Bitmap) picture : null;
    }

    private Encoded extract(Notification notification, String kind) {
        Bitmap source;
        int maxSize;
        int maxBytes;
        boolean useJpeg;
        if (KIND_SMALL_ICON.equals(kind)) {
            source = loadIcon(notification.getSmallIcon(), MAX_ICON_SIZE);
            maxSize = MAX_ICON_SIZE;
            maxBytes = MAX_ICON_BYTES;
            useJpeg = false;
        } else if (KIND_LARGE_ICON.equals(kind)) {
            source = largeIconBitmap(notification);
            maxSize = MAX_ICON_SIZE;
            maxBytes = MAX_ICON_BYTES;
            useJpeg = false;
        } else {
            source = picture(notification);
            maxSize = MAX_PICTURE_SIZE;
            maxBytes = MAX_PICTURE_BYTES;
            useJpeg = true;
        }
        if (source == null) return null;
        return encode(source, maxSize, maxBytes, useJpeg);
    }

    private Bitmap largeIconBitmap(Notification notification) {
        Icon icon = notification.getLargeIcon();
        if (icon != null) {
            Bitmap loaded = loadIcon(icon, MAX_ICON_SIZE);
            if (loaded != null) return loaded;
        }
        Bundle extras = notification.extras;
        if (extras == null) return null;
        Object large = extras.get(Notification.EXTRA_LARGE_ICON);
        if (large instanceof Icon) {
            Bitmap loaded = loadIcon((Icon) large, MAX_ICON_SIZE);
            if (loaded != null) return loaded;
        } else if (large instanceof Bitmap) {
            return (Bitmap) large;
        }
        Object big = extras.get(Notification.EXTRA_LARGE_ICON_BIG);
        return big instanceof Bitmap ? (Bitmap) big : null;
    }

    private Bitmap loadIcon(Icon icon, int maxSize) {
        if (icon == null) return null;
        try {
            Drawable drawable = icon.loadDrawable(context);
            if (drawable == null) return null;
            int width = drawable.getIntrinsicWidth();
            int height = drawable.getIntrinsicHeight();
            if (width <= 0 || height <= 0) {
                width = maxSize / 2;
                height = maxSize / 2;
            }
            float scale = Math.min(1f, maxSize / (float) Math.max(width, height));
            int targetWidth = Math.max(1, Math.round(width * scale));
            int targetHeight = Math.max(1, Math.round(height * scale));
            Bitmap bitmap = Bitmap.createBitmap(targetWidth, targetHeight, Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(bitmap);
            drawable.setBounds(0, 0, targetWidth, targetHeight);
            drawable.draw(canvas);
            return bitmap;
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static Encoded encode(Bitmap source, int maxSize, int maxBytes, boolean useJpeg) {
        try {
            Bitmap scaled = scaleDown(source, maxSize);
            if (scaled == null) return null;
            if (useJpeg) {
                for (int quality : new int[]{PICTURE_QUALITY, 70, 60}) {
                    byte[] data = compress(scaled, Bitmap.CompressFormat.JPEG, quality);
                    if (data != null && data.length > 0 && data.length <= maxBytes) {
                        return new Encoded(data, "image/jpeg", scaled.getWidth(), scaled.getHeight());
                    }
                }
                Bitmap smaller = scaleDown(scaled, 384);
                if (smaller != null) {
                    byte[] data = compress(smaller, Bitmap.CompressFormat.JPEG, 60);
                    if (data != null && data.length > 0) {
                        return new Encoded(data, "image/jpeg", smaller.getWidth(), smaller.getHeight());
                    }
                }
                return null;
            }
            byte[] png = compress(scaled, Bitmap.CompressFormat.PNG, 100);
            if (png != null && png.length > 0 && png.length <= maxBytes) {
                return new Encoded(png, "image/png", scaled.getWidth(), scaled.getHeight());
            }
            byte[] jpeg = compress(scaled, Bitmap.CompressFormat.JPEG, 85);
            if (jpeg != null && jpeg.length > 0 && jpeg.length <= maxBytes) {
                return new Encoded(jpeg, "image/jpeg", scaled.getWidth(), scaled.getHeight());
            }
            return null;
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static Bitmap scaleDown(Bitmap source, int maxSize) {
        if (source == null) return null;
        int width = source.getWidth();
        int height = source.getHeight();
        if (width <= 0 || height <= 0) return null;
        float scale = Math.min(1f, maxSize / (float) Math.max(width, height));
        if (scale >= 1f) return source;
        int targetWidth = Math.max(1, Math.round(width * scale));
        int targetHeight = Math.max(1, Math.round(height * scale));
        return Bitmap.createScaledBitmap(source, targetWidth, targetHeight, true);
    }

    private static byte[] compress(Bitmap bitmap, Bitmap.CompressFormat format, int quality) {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        bitmap.compress(format, quality, output);
        return output.toByteArray();
    }

    private static final class Encoded {
        final byte[] data;
        final String mediaType;
        final int width;
        final int height;

        Encoded(byte[] data, String mediaType, int width, int height) {
            this.data = data;
            this.mediaType = mediaType;
            this.width = width;
            this.height = height;
        }
    }
}
