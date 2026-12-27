package com.magiccrazyman.dsh.androidcontrol.remote;

import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import android.os.ParcelFileDescriptor;
import android.os.RemoteException;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.FileReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Shizuku UserService implementation. Shizuku instantiates this class in a
 * process running with the shell identity; it must not assume a normal Android
 * app Context. It executes argv arrays with explicit time/output limits.
 */
public class RemoteShellService extends IRemoteShell.Stub {
    private static final String SCRCPY_VERSION = "5.0.1";
    private static final int MAX_SCRCPY_SESSIONS = 4;
    private static final int MAX_SCRCPY_LOG = 8192;
    private static final int MAX_FILE_CHUNK = 256 * 1024;
    private static final int MAX_FILE_LIST_ENTRIES = 500;
    private static final int MAX_COMMAND_PARTS = 64;
    private static final int MAX_PART_CHARS = 4096;
    private static final int MIN_TIMEOUT_MS = 100;
    private static final int MAX_TIMEOUT_MS = 120_000;
    private static final int MIN_OUTPUT_BYTES = 1024;
    private static final int MAX_OUTPUT_BYTES = 256 * 1024;
    private static final int MAX_SCREENSHOT_BYTES = 16 * 1024 * 1024;
    private static final int MAX_SCREENSHOT_CHUNK = 256 * 1024;
    private byte[] captureBytes;
    private String captureId;
    private final Map<String, ScrcpySession> scrcpySessions = new ConcurrentHashMap<>();

    /** Required by Shizuku. */
    public RemoteShellService() {}

    @Override
    public void destroy() {
        for (ScrcpySession session : new ArrayList<>(scrcpySessions.values())) {
            closeScrcpy(session);
        }
        scrcpySessions.clear();
        System.exit(0);
    }

    @Override
    public String exec(String[] command, int timeoutMs, int maxOutputBytes) throws RemoteException {
        if (command == null || command.length == 0 || command.length > MAX_COMMAND_PARTS) {
            throw new IllegalArgumentException("invalid command");
        }
        String[] argv = new String[command.length];
        for (int index = 0; index < command.length; index += 1) {
            String part = command[index];
            if (part == null || part.isEmpty() || part.length() > MAX_PART_CHARS) {
                throw new IllegalArgumentException("invalid command argument");
            }
            argv[index] = part;
        }
        int timeout = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, timeoutMs));
        int limit = Math.max(MIN_OUTPUT_BYTES, Math.min(MAX_OUTPUT_BYTES, maxOutputBytes));
        JSONObject result = new JSONObject();
        Process process = null;
        try {
            ProcessBuilder builder = new ProcessBuilder(argv);
            builder.redirectErrorStream(true);
            process = builder.start();
            final Process running = process;
            final int byteLimit = limit;
            final ByteArrayOutputStream output = new ByteArrayOutputStream();
            final boolean[] truncated = new boolean[1];
            Thread reader = new Thread(() -> readBounded(running.getInputStream(), output, byteLimit, truncated),
                    "dsh-shell-output");
            reader.setDaemon(true);
            reader.start();
            boolean finished = process.waitFor(timeout, TimeUnit.MILLISECONDS);
            if (!finished) {
                process.destroyForcibly();
                result.put("timedOut", true);
                result.put("code", -1);
            } else {
                result.put("timedOut", false);
                result.put("code", process.exitValue());
            }
            reader.join(250);
            process.getInputStream().close();
            String text;
            synchronized (output) {
                text = new String(output.toByteArray(), StandardCharsets.UTF_8);
                result.put("truncated", truncated[0]);
            }
            result.put("output", text);
            result.put("started", true);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            if (process != null) process.destroyForcibly();
            try {
                result.put("timedOut", true);
                result.put("code", -1);
                result.put("started", false);
                result.put("output", "");
                result.put("truncated", false);
            } catch (JSONException ignored) {
                // Static keys always encode.
            }
        } catch (Exception error) {
            if (process != null) process.destroyForcibly();
            try {
                result.put("started", false);
                result.put("code", -1);
                result.put("timedOut", false);
                result.put("truncated", false);
                result.put("output", "");
                result.put("error", error.getClass().getSimpleName());
            } catch (JSONException ignored) {
                // Static keys always encode.
            }
        }
        return result.toString();
    }

    @Override
    public synchronized String screencapOpen(int maxBytes) throws RemoteException {
        clearCapture();
        int limit = Math.max(1024, Math.min(MAX_SCREENSHOT_BYTES, maxBytes));
        Process process = null;
        ByteArrayOutputStream stdout = new ByteArrayOutputStream();
        ByteArrayOutputStream stderr = new ByteArrayOutputStream();
        boolean[] tooLarge = new boolean[1];
        boolean[] errorTruncated = new boolean[1];
        try {
            process = new ProcessBuilder("/system/bin/screencap", "-p")
                    .redirectErrorStream(false)
                    .start();
            final Process running = process;
            Thread outputThread = new Thread(
                    () -> readBounded(running.getInputStream(), stdout, limit, tooLarge),
                    "dsh-screencap-out");
            Thread errorThread = new Thread(
                    () -> readBounded(running.getErrorStream(), stderr, 4096, errorTruncated),
                    "dsh-screencap-err");
            outputThread.setDaemon(true);
            errorThread.setDaemon(true);
            outputThread.start();
            errorThread.start();
            boolean finished = process.waitFor(20, TimeUnit.SECONDS);
            if (!finished) process.destroyForcibly();
            outputThread.join(1000);
            errorThread.join(400);
            if (tooLarge[0]) return screencapError("too-large");
            if (!finished || outputThread.isAlive()) return screencapError("timeout");
            if (process.exitValue() != 0) return screencapError("exit " + process.exitValue());
            byte[] data;
            synchronized (stdout) {
                data = stdout.toByteArray();
            }
            byte[] signature = {(byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A};
            if (data.length < signature.length
                    || !Arrays.equals(Arrays.copyOf(data, signature.length), signature)) {
                return screencapError("invalid image");
            }
            captureId = UUID.randomUUID().toString();
            captureBytes = data;
            JSONObject result = new JSONObject();
            result.put("ok", true);
            result.put("id", captureId);
            result.put("length", data.length);
            return result.toString();
        } catch (Exception error) {
            if (process != null) process.destroyForcibly();
            return screencapError(error.getClass().getSimpleName());
        }
    }

    @Override
    public synchronized byte[] screencapRead(String id, int offset, int length) throws RemoteException {
        if (captureBytes == null || captureId == null || !captureId.equals(id)
                || offset < 0 || length <= 0) {
            return null;
        }
        int count = Math.min(length, MAX_SCREENSHOT_CHUNK);
        if (offset >= captureBytes.length || offset + count > captureBytes.length) return null;
        return Arrays.copyOfRange(captureBytes, offset, offset + count);
    }

    @Override
    public synchronized void screencapClose(String id) throws RemoteException {
        if (captureId != null && captureId.equals(id)) clearCapture();
    }

    @Override
    public synchronized String scrcpyStart(ParcelFileDescriptor jar, String scid, String codec, int maxSize,
                                           int maxFps, int videoBitRate, boolean audio) throws RemoteException {
        if (jar == null || scid == null || !scid.matches("^[0-9a-f]{8}$")
                || codec == null || !("h264".equals(codec) || "h265".equals(codec))
                || maxSize < 1 || maxSize > 4096 || maxFps < 1 || maxFps > 120
                || videoBitRate < 100_000 || videoBitRate > 100_000_000) {
            if (jar != null) closeQuietly(jar);
            return scrcpyError("invalid-parameters");
        }
        if (scrcpySessions.size() >= MAX_SCRCPY_SESSIONS || scrcpySessions.containsKey(scid)) {
            closeQuietly(jar);
            return scrcpyError("too-many-sessions");
        }
        String socketName = "scrcpy_" + scid;
        String jarPath = "/data/local/tmp/dsh-app-scrcpy-" + scid + ".jar";
        File jarFile = new File(jarPath);
        ScrcpySession session = null;
        try {
            try (InputStream input = new ParcelFileDescriptor.AutoCloseInputStream(jar);
                 FileOutputStream output = new FileOutputStream(jarFile)) {
                byte[] buffer = new byte[16 * 1024];
                int read;
                while ((read = input.read(buffer)) != -1) output.write(buffer, 0, read);
            }
            jar = null;
            String[] command = {
                    "/system/bin/app_process", "/", "com.genymobile.scrcpy.Server", SCRCPY_VERSION,
                    "scid=" + scid, "log_level=info", "control=true", "audio=" + audio,
                    "clipboard_autosync=false", "video_codec=" + codec,
                    "max_size=" + maxSize, "max_fps=" + maxFps, "video_bit_rate=" + videoBitRate,
                    "tunnel_forward=true", "send_device_meta=true", "send_frame_meta=true",
                    "send_stream_meta=true", "video_codec_options=i-frame-interval=1",
            };
            java.util.List<String> argv = new ArrayList<>(Arrays.asList(command));
            if (audio) {
                argv.add("audio_codec=opus");
                argv.add("audio_source=output");
                argv.add("audio_bit_rate=128000");
            }
            ProcessBuilder builder = new ProcessBuilder(argv);
            builder.environment().put("CLASSPATH", jarPath);
            builder.redirectErrorStream(true);
            Process process = builder.start();
            final ByteArrayOutputStream log = new ByteArrayOutputStream();
            Thread logReader = new Thread(() -> readScrcpyLog(process.getInputStream(), log),
                    "dsh-scrcpy-log");
            logReader.setDaemon(true);
            logReader.start();
            long deadline = System.currentTimeMillis() + 5_000;
            boolean bound = false;
            while (System.currentTimeMillis() < deadline) {
                if (!process.isAlive()) break;
                if (abstractSocketExists(socketName)) {
                    bound = true;
                    break;
                }
                Thread.sleep(50);
            }
            if (!bound) {
                process.destroyForcibly();
                String detail;
                synchronized (log) {
                    detail = new String(log.toByteArray(), StandardCharsets.UTF_8).trim();
                }
                return scrcpyError(detail.isEmpty() ? "server-not-bound" : "server-not-bound: " + trimLog(detail));
            }
            ServerSocket listener = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
            session = new ScrcpySession(scid, jarPath, process, listener, log);
            scrcpySessions.put(scid, session);
            startAcceptLoop(session);
            JSONObject result = new JSONObject();
            result.put("ok", true);
            result.put("port", listener.getLocalPort());
            return result.toString();
        } catch (Exception error) {
            if (session != null) {
                scrcpySessions.remove(scid, session);
                closeScrcpy(session);
            } else {
                jarFile.delete();
            }
            return scrcpyError("start-failed: " + error.getClass().getSimpleName());
        } finally {
            if (jar != null) closeQuietly(jar);
        }
    }

    @Override
    public synchronized void scrcpyStop(String scid) throws RemoteException {
        if (scid == null) return;
        ScrcpySession session = scrcpySessions.remove(scid);
        if (session != null) closeScrcpy(session);
    }

    @Override
    public String fileRealpath(String path) throws RemoteException {
        try {
            if (path == null || path.isEmpty() || path.indexOf('\0') >= 0) return fileError("invalid-path");
            File file = new File(path);
            if (!file.exists()) return fileError("not-found");
            String canonical = file.getCanonicalPath();
            StructStat stat = Os.lstat(canonical);
            if ((stat.st_mode & OsConstants.S_IFMT) != OsConstants.S_IFDIR) {
                return fileError("not-directory");
            }
            JSONObject result = new JSONObject();
            result.put("ok", true);
            result.put("path", canonical);
            return result.toString();
        } catch (Exception error) {
            return fileError("realpath-failed");
        }
    }

    @Override
    public String fileStat(String path) throws RemoteException {
        try {
            StructStat stat = Os.lstat(path);
            JSONObject result = new JSONObject();
            result.put("kind", modeKind(stat.st_mode));
            result.put("size", (stat.st_mode & OsConstants.S_IFMT) == OsConstants.S_IFREG ? stat.st_size : 0);
            result.put("mtimeMs", Math.max(0L, stat.st_mtime) * 1000L);
            return result.toString();
        } catch (ErrnoException error) {
            if (error.errno == OsConstants.ENOENT) {
                try {
                    return new JSONObject().put("kind", "missing").toString();
                } catch (JSONException ignored) {
                    return "{\"kind\":\"missing\"}";
                }
            }
            return fileError("stat-failed");
        } catch (Exception error) {
            return fileError("stat-failed");
        }
    }

    @Override
    public String fileList(String path, boolean includeHidden) throws RemoteException {
        try {
            StructStat directory = Os.lstat(path);
            if ((directory.st_mode & OsConstants.S_IFMT) != OsConstants.S_IFDIR) {
                return fileError("not-directory");
            }
            File[] files = new File(path).listFiles();
            if (files == null) return fileError("list-failed");
            JSONArray entries = new JSONArray();
            boolean truncated = false;
            for (File entry : files) {
                String name = entry.getName();
                if (!includeHidden && name.startsWith(".")) continue;
                StructStat stat;
                try {
                    stat = Os.lstat(entry.getPath());
                } catch (ErrnoException error) {
                    continue;
                }
                if (entries.length() >= MAX_FILE_LIST_ENTRIES) {
                    truncated = true;
                    break;
                }
                JSONObject item = new JSONObject();
                item.put("name", name);
                item.put("kind", modeKind(stat.st_mode));
                item.put("size", (stat.st_mode & OsConstants.S_IFMT) == OsConstants.S_IFREG ? stat.st_size : 0);
                item.put("mtimeMs", Math.max(0L, stat.st_mtime) * 1000L);
                entries.put(item);
            }
            JSONObject result = new JSONObject();
            result.put("ok", true);
            result.put("entries", entries);
            result.put("truncated", truncated);
            return result.toString();
        } catch (Exception error) {
            return fileError("list-failed");
        }
    }

    @Override
    public byte[] fileRead(String path, int offset, int length) throws RemoteException {
        if (path == null || path.isEmpty() || offset < 0 || length <= 0 || length > MAX_FILE_CHUNK) {
            return null;
        }
        FileDescriptor descriptor = null;
        try {
            descriptor = Os.open(path, OsConstants.O_RDONLY | OsConstants.O_NOFOLLOW, 0);
            StructStat stat = Os.fstat(descriptor);
            if ((stat.st_mode & OsConstants.S_IFMT) != OsConstants.S_IFREG) return null;
            byte[] buffer = new byte[length];
            int read = Os.pread(descriptor, buffer, 0, length, offset);
            if (read < 0) return null;
            return Arrays.copyOf(buffer, read);
        } catch (Exception error) {
            return null;
        } finally {
            if (descriptor != null) {
                try {
                    Os.close(descriptor);
                } catch (ErrnoException ignored) {
                    // Closing an already failed descriptor.
                }
            }
        }
    }

    @Override
    public int fileWriteChunk(String path, int offset, byte[] data) throws RemoteException {
        if (path == null || path.isEmpty() || data == null
                || data.length > MAX_FILE_CHUNK || offset < 0) {
            return -1;
        }
        FileDescriptor descriptor = null;
        try {
            int flags = OsConstants.O_WRONLY | OsConstants.O_CREAT | OsConstants.O_NOFOLLOW;
            if (offset == 0) flags |= OsConstants.O_TRUNC;
            descriptor = Os.open(path, flags, 0600);
            StructStat stat = Os.fstat(descriptor);
            if ((stat.st_mode & OsConstants.S_IFMT) != OsConstants.S_IFREG) return -1;
            int written = 0;
            while (written < data.length) {
                int count = Os.pwrite(descriptor, data, written, data.length - written, offset + (long) written);
                if (count <= 0) return -1;
                written += count;
            }
            return written;
        } catch (Exception error) {
            return -1;
        } finally {
            if (descriptor != null) {
                try {
                    Os.close(descriptor);
                } catch (ErrnoException ignored) {
                    // Closing an already failed descriptor.
                }
            }
        }
    }

    @Override
    public String fileRename(String from, String to, boolean overwrite) throws RemoteException {
        try {
            if (from == null || to == null || from.isEmpty() || to.isEmpty()) return fileError("invalid-path");
            StructStat source = Os.lstat(from);
            if ((source.st_mode & OsConstants.S_IFMT) != OsConstants.S_IFREG) {
                return fileError("not-regular");
            }
            boolean targetExists = true;
            try {
                Os.lstat(to);
            } catch (ErrnoException error) {
                if (error.errno == OsConstants.ENOENT) targetExists = false;
                else return fileError("stat-failed");
            }
            if (targetExists && !overwrite) return fileError("exists");
            Os.rename(from, to);
            JSONObject result = new JSONObject();
            result.put("ok", true);
            result.put("result", "moved");
            return result.toString();
        } catch (Exception error) {
            return fileError("rename-failed");
        }
    }

    @Override
    public void fileDelete(String path) throws RemoteException {
        if (path == null || path.isEmpty()) return;
        try {
            new File(path).delete();
        } catch (Exception ignored) {
            // Best-effort cleanup of staging paths.
        }
    }

    private static String modeKind(int mode) {
        int type = mode & OsConstants.S_IFMT;
        if (type == OsConstants.S_IFLNK) return "symlink";
        if (type == OsConstants.S_IFDIR) return "dir";
        if (type == OsConstants.S_IFREG) return "file";
        return "other";
    }

    private static String fileError(String code) {
        try {
            JSONObject result = new JSONObject();
            result.put("ok", false);
            result.put("error", code);
            return result.toString();
        } catch (JSONException ignored) {
            return "{\"ok\":false,\"error\":\"file-failed\"}";
        }
    }

    private void startAcceptLoop(ScrcpySession session) {
        Thread accept = new Thread(() -> {
            while (!session.closed.get()) {
                try {
                    Socket client = session.listener.accept();
                    client.setTcpNoDelay(true);
                    session.clients.add(client);
                    Thread bridge = new Thread(() -> bridgeScrcpy(session, client),
                            "dsh-scrcpy-bridge-" + session.scid);
                    bridge.setDaemon(true);
                    bridge.start();
                } catch (IOException error) {
                    break;
                } catch (RuntimeException error) {
                    break;
                }
            }
        }, "dsh-scrcpy-accept-" + session.scid);
        accept.setDaemon(true);
        accept.start();
    }

    private void bridgeScrcpy(ScrcpySession session, Socket client) {
        LocalSocket upstream = new LocalSocket();
        Thread upload = null;
        try {
            upstream.connect(new LocalSocketAddress("scrcpy_" + session.scid,
                    LocalSocketAddress.Namespace.ABSTRACT));
            InputStream clientIn = client.getInputStream();
            OutputStream clientOut = client.getOutputStream();
            InputStream upstreamIn = upstream.getInputStream();
            OutputStream upstreamOut = upstream.getOutputStream();
            final Thread copyToServer = new Thread(() -> pump(clientIn, upstreamOut),
                    "dsh-scrcpy-up-" + session.scid);
            copyToServer.setDaemon(true);
            copyToServer.start();
            upload = copyToServer;
            pump(upstreamIn, clientOut);
        } catch (IOException ignored) {
            // A failed bridge connection closes the loopback client below.
        } finally {
            closeQuietly(upstream);
            closeQuietly(client);
            session.clients.remove(client);
            if (upload != null) {
                try {
                    upload.join(250);
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                }
            }
        }
    }

    private static void pump(InputStream input, OutputStream output) {
        byte[] buffer = new byte[32 * 1024];
        try {
            int read;
            while ((read = input.read(buffer)) != -1) {
                output.write(buffer, 0, read);
                output.flush();
            }
        } catch (IOException ignored) {
            // Either direction closing ends this bridge.
        }
    }

    private static boolean abstractSocketExists(String socketName) {
        try (BufferedReader reader = new BufferedReader(new FileReader("/proc/net/unix"))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.contains("@" + socketName)) return true;
            }
        } catch (IOException ignored) {
            // Fall through to not bound.
        }
        return false;
    }

    private static void readScrcpyLog(InputStream input, ByteArrayOutputStream output) {
        byte[] buffer = new byte[4096];
        try {
            int read;
            while ((read = input.read(buffer)) != -1) {
                synchronized (output) {
                    if (output.size() + read > MAX_SCRCPY_LOG) {
                        byte[] existing = output.toByteArray();
                        int keep = Math.max(0, MAX_SCRCPY_LOG - read);
                        output.reset();
                        output.write(existing, Math.max(0, existing.length - keep),
                                Math.min(existing.length, keep));
                    }
                    output.write(buffer, 0, read);
                }
            }
        } catch (IOException ignored) {
            // The server exited or stopped.
        }
    }

    private static String trimLog(String log) {
        String last = log;
        int newline = last.lastIndexOf('\n');
        if (newline >= 0 && newline + 1 < last.length()) last = last.substring(newline + 1);
        return last.length() > 300 ? last.substring(last.length() - 300) : last;
    }

    private static void closeScrcpy(ScrcpySession session) {
        if (!session.closed.compareAndSet(false, true)) return;
        closeQuietly(session.listener);
        synchronized (session.clients) {
            for (Socket client : session.clients) closeQuietly(client);
            session.clients.clear();
        }
        session.process.destroy();
        try {
            session.process.waitFor(500, TimeUnit.MILLISECONDS);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        }
        if (session.process.isAlive()) session.process.destroyForcibly();
        new File(session.jarPath).delete();
    }

    private static String scrcpyError(String code) {
        try {
            JSONObject result = new JSONObject();
            result.put("ok", false);
            result.put("error", code);
            return result.toString();
        } catch (JSONException ignored) {
            return "{\"ok\":false,\"error\":\"scrcpy failed\"}";
        }
    }

    private static void closeQuietly(java.io.Closeable closeable) {
        if (closeable == null) return;
        try {
            closeable.close();
        } catch (IOException ignored) {
            // Already closed.
        }
    }

    private static final class ScrcpySession {
        final String scid;
        final String jarPath;
        final Process process;
        final ServerSocket listener;
        final List<Socket> clients = Collections.synchronizedList(new ArrayList<>());
        final AtomicBoolean closed = new AtomicBoolean(false);
        final ByteArrayOutputStream log;

        ScrcpySession(String scid, String jarPath, Process process, ServerSocket listener,
                      ByteArrayOutputStream log) {
            this.scid = scid;
            this.jarPath = jarPath;
            this.process = process;
            this.listener = listener;
            this.log = log;
        }
    }

    private void clearCapture() {
        if (captureBytes != null) Arrays.fill(captureBytes, (byte) 0);
        captureBytes = null;
        captureId = null;
    }

    private static String screencapError(String code) {
        try {
            JSONObject result = new JSONObject();
            result.put("ok", false);
            result.put("error", code);
            return result.toString();
        } catch (JSONException ignored) {
            return "{\"ok\":false,\"error\":\"capture failed\"}";
        }
    }

    private static void readBounded(InputStream input, ByteArrayOutputStream output, int limit, boolean[] truncated) {
        byte[] buffer = new byte[8192];
        try (InputStream stream = input) {
            int read;
            while ((read = stream.read(buffer)) != -1) {
                synchronized (output) {
                    int remaining = limit - output.size();
                    if (remaining > 0) {
                        output.write(buffer, 0, Math.min(read, remaining));
                    }
                    if (read > remaining) truncated[0] = true;
                }
            }
        } catch (Exception ignored) {
            // A killed process closes its output; the result still reports the exit status.
        }
    }
}
