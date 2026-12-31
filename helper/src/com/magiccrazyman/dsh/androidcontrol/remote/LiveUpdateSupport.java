package com.magiccrazyman.dsh.androidcontrol.remote;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.app.NotificationManagerCompat;

/**
 * Runtime probing and settings navigation for Android 16+ Live Updates
 * (ColorOS 流体云). All promotion calls are defensive: base Android 16 or
 * vendor ROMs without the promotion pipeline fall back to the normal ongoing
 * notification instead of crashing.
 */
final class LiveUpdateSupport {
    enum Availability { UNSUPPORTED, DISABLED, ENABLED }

    private LiveUpdateSupport() {}

    static boolean isSupported(int sdk) {
        return sdk >= 36;
    }

    static Availability availability(Context context) {
        if (Build.VERSION.SDK_INT < 36) return Availability.UNSUPPORTED;
        NotificationManagerCompat manager = NotificationManagerCompat.from(context);
        try {
            return manager.canPostPromotedNotifications()
                    ? Availability.ENABLED : Availability.DISABLED;
        } catch (LinkageError | RuntimeException error) {
            return Availability.UNSUPPORTED;
        }
    }

    static boolean canPost(Context context) {
        return availability(context) == Availability.ENABLED;
    }

    /** @return whether a settings screen was opened. */
    static boolean openSettings(Activity activity) {
        if (Build.VERSION.SDK_INT >= 36) {
            try {
                activity.startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName()));
                return true;
            } catch (RuntimeException ignored) {
                // Some ROMs do not provide the per-app promotion settings screen.
            }
        }
        try {
            activity.startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName()));
            return true;
        } catch (RuntimeException ignored) {
            // Fall through to the app details page.
        }
        try {
            activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + activity.getPackageName())));
            return true;
        } catch (RuntimeException ignored) {
            return false;
        }
    }
}
