package com.magiccrazyman.dsh.androidcontrol.remote;

import android.content.ComponentName;
import android.content.Context;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.RemoteException;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.IOException;
import java.util.Arrays;

import rikka.shizuku.Shizuku;

/**
 * App-side bridge to an official Shizuku UserService running with the shell
 * identity. Root-backed Shizuku is intentionally not used: only UID 2000 is
 * accepted, matching the adb-shell privilege boundary.
 *
 * All connect/exec calls are blocking and must run off the main thread.
 */
public final class ShizukuShell {
    private static final String USAGE_TAG = "dsh-remote-shell";
    private static final int SERVICE_VERSION = 7;
    private static final String SCRCPY_ASSET = "scrcpy-server-v5.0.1.jar";
    private static final Object JAR_LOCK = new Object();
    private static final Object LOCK = new Object();
    private static IRemoteShell shell;
    private static Context appContext;
    private static Shizuku.UserServiceArgs args;
    private static boolean binding;

    private static final ServiceConnection CONNECTION = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder service) {
            synchronized (LOCK) {
                shell = IRemoteShell.Stub.asInterface(service);
                binding = false;
                LOCK.notifyAll();
            }
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            synchronized (LOCK) {
                shell = null;
                binding = false;
                LOCK.notifyAll();
            }
        }

        @Override
        public void onBindingDied(ComponentName name) {
            synchronized (LOCK) {
                shell = null;
                binding = false;
                LOCK.notifyAll();
            }
        }

        @Override
        public void onNullBinding(ComponentName name) {
            synchronized (LOCK) {
                shell = null;
                binding = false;
                LOCK.notifyAll();
            }
        }
    };

    private ShizukuShell() {}

    /** True only when Shizuku is alive, permission is granted and it uses shell UID. */
    public static boolean canUse() {
        try {
            return apiSupported() && Shizuku.getUid() == 2000 && permissionGranted();
        } catch (Throwable error) {
            return false;
        }
    }

    /** Whether the running Shizuku API is new enough for a shell UserService. */
    public static boolean apiSupported() {
        try {
            return Shizuku.pingBinder() && !Shizuku.isPreV11() && Shizuku.getVersion() >= 10;
        } catch (Throwable error) {
            return false;
        }
    }

    /** Whether this app currently holds Shizuku's runtime-style permission. */
    public static boolean permissionGranted() {
        try {
            return Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED;
        } catch (Throwable error) {
            return false;
        }
    }

    /** Whether a binder is present but backed by root instead of adb shell. */
    public static boolean rootBacked() {
        try {
            return Shizuku.pingBinder() && Shizuku.getUid() == 0;
        } catch (Throwable error) {
            return false;
        }
    }

    public static boolean binderAlive() {
        try {
            return Shizuku.pingBinder();
        } catch (Throwable error) {
            return false;
        }
    }

    /**
     * Bind the UserService and wait until it is connected. Must not be called
     * on the main thread because the service connection is delivered there.
     */
    public static boolean connect(Context context, long timeoutMs) throws InterruptedException {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            throw new IllegalStateException("Shizuku connection must not block the main thread");
        }
        if (!canUse()) return false;
        synchronized (LOCK) {
            if (shell != null) {
                try {
                    if (shell.asBinder().isBinderAlive()) return true;
                } catch (Throwable ignored) {
                    // Rebind below.
                }
                shell = null;
            }
            appContext = context.getApplicationContext();
            ComponentName component = new ComponentName(appContext.getPackageName(), RemoteShellService.class.getName());
            args = new Shizuku.UserServiceArgs(component)
                    .daemon(false)
                    .tag(USAGE_TAG)
                    .processNameSuffix("remote")
                    .debuggable(false)
                    .version(SERVICE_VERSION);
            if (!binding) {
                binding = true;
                final Shizuku.UserServiceArgs bindArgs = args;
                final ServiceConnection connection = CONNECTION;
                new Handler(Looper.getMainLooper()).post(() -> {
                    try {
                        Shizuku.bindUserService(bindArgs, connection);
                    } catch (Throwable error) {
                        synchronized (LOCK) {
                            binding = false;
                            LOCK.notifyAll();
                        }
                    }
                });
            }
            long deadline = System.currentTimeMillis() + Math.max(500L, timeoutMs);
            while (shell == null) {
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0) break;
                LOCK.wait(remaining);
                if (!canUse()) break;
            }
            if (shell != null) return true;
            // A timed-out bind must not leave future calls permanently
            // convinced that a connection attempt is still in flight.
            binding = false;
            return false;
        }
    }

    /** Unbind and remove the UserService from the app process. Safe to call on shutdown. */
    public static void disconnect() {
        synchronized (LOCK) {
            Shizuku.UserServiceArgs currentArgs = args;
            shell = null;
            binding = false;
            if (currentArgs != null) {
                try {
                    Shizuku.unbindUserService(currentArgs, CONNECTION, true);
                } catch (Throwable ignored) {
                    // Shizuku may already be gone.
                }
            }
            args = null;
            LOCK.notifyAll();
        }
    }

    public static final class Result {
        public final int code;
        public final String output;
        public final boolean truncated;
        public final boolean timedOut;

        Result(int code, String output, boolean truncated, boolean timedOut) {
            this.code = code;
            this.output = output;
            this.truncated = truncated;
            this.timedOut = timedOut;
        }
    }

    /**
     * Execute an argv array in the shell-UID process. Never invoke a shell
     * implicitly; callers pass {@code /system/bin/sh -c ...} only for explicit
     * shell operations.
     */
    public static Result exec(Context context, String[] command, int timeoutMs, int maxOutputBytes)
            throws IOException, InterruptedException {
        if (!connect(context, 8_000L)) {
            throw new IOException("Shizuku shell service is unavailable");
        }
        IRemoteShell current;
        synchronized (LOCK) {
            current = shell;
        }
        if (current == null) throw new IOException("Shizuku shell service is unavailable");
        try {
            String json = current.exec(command, timeoutMs, maxOutputBytes);
            JSONObject result = new JSONObject(json);
            return new Result(
                    result.optInt("code", -1),
                    result.optString("output", ""),
                    result.optBoolean("truncated", false),
                    result.optBoolean("timedOut", false));
        } catch (JSONException error) {
            throw new IOException("Shizuku shell returned an invalid result");
        } catch (RemoteException error) {
            synchronized (LOCK) {
                if (shell == current) shell = null;
            }
            throw new IOException("Shizuku shell call failed", error);
        } catch (RuntimeException error) {
            synchronized (LOCK) {
                if (shell == current) shell = null;
            }
            throw new IOException("Shizuku shell call failed", error);
        }
    }

    public static Result exec(Context context, String... command) throws IOException, InterruptedException {
        return exec(context, command, 30_000, 128 * 1024);
    }

    public static Result execShell(Context context, String script, int timeoutMs, int maxOutputBytes)
            throws IOException, InterruptedException {
        return exec(context, new String[]{"/system/bin/sh", "-c", script}, timeoutMs, maxOutputBytes);
    }

    /**
     * Start scrcpy-server in the shell-UID UserService and return the loopback
     * bridge port. The jar is read from the helper APK assets and copied to a
     * private app cache file before its descriptor is handed to the service.
     */
    public static int startScrcpy(Context context, String scid, String codec, int maxSize, int maxFps,
                                  int videoBitRate, boolean audio)
            throws IOException, InterruptedException {
        File jar = ensureScrcpyJar(context);
        if (!connect(context, 8_000L)) throw new IOException("Shizuku shell service is unavailable");
        IRemoteShell current;
        synchronized (LOCK) {
            current = shell;
        }
        if (current == null) throw new IOException("Shizuku shell service is unavailable");
        ParcelFileDescriptor descriptor = ParcelFileDescriptor.open(jar, ParcelFileDescriptor.MODE_READ_ONLY);
        try {
            String json = current.scrcpyStart(descriptor, scid, codec, maxSize, maxFps, videoBitRate, audio);
            JSONObject result = new JSONObject(json);
            if (!result.optBoolean("ok", false)) {
                throw new IOException("scrcpy start failed: " + result.optString("error", "unknown"));
            }
            int port = result.optInt("port", -1);
            if (port <= 0 || port > 65535) throw new IOException("scrcpy bridge returned an invalid port");
            return port;
        } catch (JSONException error) {
            throw new IOException("scrcpy bridge returned an invalid response");
        } catch (RemoteException error) {
            synchronized (LOCK) {
                if (shell == current) shell = null;
            }
            throw new IOException("scrcpy Binder call failed", error);
        } finally {
            try {
                descriptor.close();
            } catch (IOException ignored) {
                // The binder transaction owns its dup of the descriptor.
            }
        }
    }

    /** Stop one scrcpy session in the UserService. Safe when it already exited. */
    public static void stopScrcpy(Context context, String scid) throws IOException, InterruptedException {
        if (!connect(context, 8_000L)) throw new IOException("Shizuku shell service is unavailable");
        IRemoteShell current;
        synchronized (LOCK) {
            current = shell;
        }
        if (current == null) throw new IOException("Shizuku shell service is unavailable");
        try {
            current.scrcpyStop(scid);
        } catch (RemoteException error) {
            synchronized (LOCK) {
                if (shell == current) shell = null;
            }
            throw new IOException("scrcpy stop Binder call failed", error);
        }
    }

    public static String fileRealpath(Context context, String path) throws IOException, InterruptedException {
        IRemoteShell current = requireService(context);
        try {
            return current.fileRealpath(path);
        } catch (RemoteException error) {
            invalidate(current);
            throw new IOException("file realpath Binder call failed", error);
        }
    }

    public static String fileStat(Context context, String path) throws IOException, InterruptedException {
        IRemoteShell current = requireService(context);
        try {
            return current.fileStat(path);
        } catch (RemoteException error) {
            invalidate(current);
            throw new IOException("file stat Binder call failed", error);
        }
    }

    public static String fileList(Context context, String path, boolean includeHidden)
            throws IOException, InterruptedException {
        IRemoteShell current = requireService(context);
        try {
            return current.fileList(path, includeHidden);
        } catch (RemoteException error) {
            invalidate(current);
            throw new IOException("file list Binder call failed", error);
        }
    }

    public static byte[] fileRead(Context context, String path, int offset, int length)
            throws IOException, InterruptedException {
        IRemoteShell current = requireService(context);
        try {
            return current.fileRead(path, offset, length);
        } catch (RemoteException error) {
            invalidate(current);
            throw new IOException("file read Binder call failed", error);
        }
    }

    public static int fileWriteChunk(Context context, String path, int offset, byte[] data)
            throws IOException, InterruptedException {
        IRemoteShell current = requireService(context);
        try {
            return current.fileWriteChunk(path, offset, data);
        } catch (RemoteException error) {
            invalidate(current);
            throw new IOException("file write Binder call failed", error);
        }
    }

    public static String fileRename(Context context, String from, String to, boolean overwrite)
            throws IOException, InterruptedException {
        IRemoteShell current = requireService(context);
        try {
            return current.fileRename(from, to, overwrite);
        } catch (RemoteException error) {
            invalidate(current);
            throw new IOException("file rename Binder call failed", error);
        }
    }

    public static void fileDelete(Context context, String path) throws IOException, InterruptedException {
        IRemoteShell current = requireService(context);
        try {
            current.fileDelete(path);
        } catch (RemoteException error) {
            invalidate(current);
            throw new IOException("file delete Binder call failed", error);
        }
    }

    private static IRemoteShell requireService(Context context) throws IOException, InterruptedException {
        if (!connect(context, 8_000L)) throw new IOException("Shizuku shell service is unavailable");
        synchronized (LOCK) {
            if (shell == null) throw new IOException("Shizuku shell service is unavailable");
            return shell;
        }
    }

    private static void invalidate(IRemoteShell current) {
        synchronized (LOCK) {
            if (shell == current) shell = null;
        }
    }

    private static File ensureScrcpyJar(Context context) throws IOException {
        synchronized (JAR_LOCK) {
            File target = new File(context.getCacheDir(), SCRCPY_ASSET);
            File staging = new File(context.getCacheDir(), SCRCPY_ASSET + ".tmp");
            try (InputStream input = context.getAssets().open(SCRCPY_ASSET);
                 FileOutputStream output = new FileOutputStream(staging)) {
                byte[] buffer = new byte[16 * 1024];
                int read;
                while ((read = input.read(buffer)) != -1) output.write(buffer, 0, read);
            } catch (IOException error) {
                staging.delete();
                throw new IOException("scrcpy-server asset is unavailable", error);
            }
            if (target.isFile() && target.length() == staging.length()) {
                staging.delete();
                return target;
            }
            if (!staging.renameTo(target)) {
                if (target.exists() && !target.delete()) {
                    staging.delete();
                    throw new IOException("could not replace the cached scrcpy-server jar");
                }
                if (!staging.renameTo(target)) {
                    staging.delete();
                    throw new IOException("could not cache the scrcpy-server jar");
                }
            }
            return target;
        }
    }

    /**
     * Capture one PNG through the shell-UID UserService. The image is fetched
     * in bounded Binder chunks so a full-resolution screenshot never exceeds
     * one transaction limit; the service keeps it only until close.
     */
    public static byte[] captureScreenshot(Context context, int maxBytes) throws IOException, InterruptedException {
        int limit = Math.max(1024, Math.min(16 * 1024 * 1024, maxBytes));
        if (!connect(context, 8_000L)) throw new IOException("Shizuku shell service is unavailable");
        IRemoteShell current;
        synchronized (LOCK) {
            current = shell;
        }
        if (current == null) throw new IOException("Shizuku shell service is unavailable");
        String id = null;
        try {
            String opened = current.screencapOpen(limit);
            JSONObject meta = new JSONObject(opened);
            if (!meta.optBoolean("ok", false)) {
                throw new IOException("screencap failed: " + meta.optString("error", "unknown"));
            }
            id = meta.optString("id", "");
            int length = meta.optInt("length", -1);
            if (id.isEmpty() || length <= 0 || length > limit) {
                throw new IOException("screencap returned an invalid image size");
            }
            byte[] image = new byte[length];
            int offset = 0;
            while (offset < length) {
                int want = Math.min(256 * 1024, length - offset);
                byte[] chunk = current.screencapRead(id, offset, want);
                if (chunk == null || chunk.length == 0 || chunk.length > want) {
                    throw new IOException("screencap read failed");
                }
                System.arraycopy(chunk, 0, image, offset, chunk.length);
                offset += chunk.length;
            }
            return image;
        } catch (JSONException error) {
            throw new IOException("screencap returned an invalid response");
        } catch (RemoteException error) {
            synchronized (LOCK) {
                if (shell == current) shell = null;
            }
            throw new IOException("screencap Binder call failed", error);
        } finally {
            if (id != null && !id.isEmpty()) {
                try {
                    current.screencapClose(id);
                } catch (Throwable ignored) {
                    // The service may already be gone.
                }
            }
        }
    }
}
