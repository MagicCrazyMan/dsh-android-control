package com.magiccrazyman.dsh.androidcontrol.remote;

import android.os.Build;
import android.os.Environment;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.IOException;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.Base64;

/**
 * Native APP-mode file access limited to the shared storage volume granted
 * through MANAGE_EXTERNAL_STORAGE (Android 11+). It never falls back to shell
 * operations and never follows a final symbolic link.
 */
final class NativeFileOperations {
    private static final int MAX_FILE_READ_BYTES = 4 * 1024 * 1024;
    private static final int MAX_FILE_READ_CHUNK = 256 * 1024;
    private static final int MAX_FILE_WRITE_CHUNK = 160 * 1024;
    private static final int MAX_FILE_LIST_ENTRIES = 500;
    private static final Path SDCARD_ALIAS = Paths.get("/sdcard");

    private NativeFileOperations() {}

    static boolean sharedStorageReady() {
        return Build.VERSION.SDK_INT >= 30 && Environment.isExternalStorageManager();
    }

    /** Lexical check used by the router before choosing the native backend. */
    static boolean isSharedPath(String rawPath) {
        if (rawPath == null || rawPath.isEmpty() || !rawPath.startsWith("/") || rawPath.indexOf('\0') >= 0) {
            return false;
        }
        try {
            Path normalized = Paths.get(rawPath).toAbsolutePath().normalize();
            Path root = sharedRoot();
            if (normalized.startsWith(SDCARD_ALIAS)) {
                Path relative = SDCARD_ALIAS.relativize(normalized);
                normalized = root.resolve(relative).normalize();
            }
            return normalized.startsWith(root);
        } catch (Exception error) {
            return false;
        }
    }

    static boolean canHandle(String method, JSONObject params) {
        if (!sharedStorageReady()) return false;
        switch (method) {
            case "files.realpath":
            case "files.stat":
            case "files.list":
            case "files.read":
            case "files.writeChunk":
            case "files.delete":
                return isSharedPath(params.optString("path", ""));
            case "files.rename": {
                String from = params.optString("from", "");
                String to = params.optString("to", "");
                return isSharedPath(from) && isSharedPath(to);
            }
            default:
                return false;
        }
    }

    static JSONObject handle(String method, JSONObject params, DeviceOperations.OperationContext operation)
            throws Exception {
        operation.requireScope("files");
        switch (method) {
            case "files.realpath":
                return realpath(params);
            case "files.stat":
                return stat(params);
            case "files.list":
                return list(params);
            case "files.writeChunk":
                return writeChunk(params, operation);
            case "files.rename":
                return rename(params);
            case "files.delete":
                return delete(params);
            default:
                throw new DeviceOperations.Failure("not-supported", "当前 APP 版本不支持该操作");
        }
    }

    static DeviceOperations.BinaryResponse read(JSONObject params,
                                                DeviceOperations.OperationContext operation) throws Exception {
        operation.requireScope("files");
        operation.checkAlive();
        String path = requirePath(params.optString("path", ""));
        int offset = params.optInt("offset", -1);
        int length = params.optInt("length", 0);
        if (offset < 0 || length <= 0 || length > MAX_FILE_READ_BYTES) {
            throw new DeviceOperations.Failure("invalid-read", "读取范围无效");
        }
        Path target = resolve(path);
        requireRegular(target, "file-not-regular", "不是普通文件");
        ByteArrayOutputStream out = new ByteArrayOutputStream(length);
        FileDescriptor fd = null;
        try {
            fd = Os.open(target.toString(), OsConstants.O_RDONLY | OsConstants.O_NOFOLLOW, 0);
            StructStat st = Os.fstat(fd);
            if ((st.st_mode & OsConstants.S_IFMT) != OsConstants.S_IFREG) {
                throw new DeviceOperations.Failure("file-not-regular", "不是普通文件");
            }
            int remaining = length;
            byte[] buffer = new byte[MAX_FILE_READ_CHUNK];
            long position = offset;
            while (remaining > 0) {
                operation.checkAlive();
                int want = Math.min(buffer.length, remaining);
                int count = Os.pread(fd, buffer, 0, want, position);
                if (count <= 0) break;
                out.write(buffer, 0, count);
                position += count;
                remaining -= count;
            }
            if (out.size() != length) {
                throw new DeviceOperations.Failure("file-read-failed", "文件读取不完整");
            }
        } catch (ErrnoException error) {
            throw fileFailure(error, "file-read-failed", "无法读取文件数据");
        } finally {
            closeQuietly(fd);
        }
        JSONObject metadata = new JSONObject();
        metadata.put("offset", offset);
        metadata.put("length", length);
        metadata.put("mediaType", "application/octet-stream");
        return new DeviceOperations.BinaryResponse(metadata, out.toByteArray(),
                "application/octet-stream");
    }

    private static JSONObject realpath(JSONObject params) throws DeviceOperations.Failure {
        Path target = resolve(requirePath(params.optString("path", "")));
        StructStat st = lstatOrFailure(target, "无法解析目录路径");
        if ((st.st_mode & OsConstants.S_IFMT) != OsConstants.S_IFDIR) {
            throw new DeviceOperations.Failure("file-not-directory", "不是目录");
        }
        try {
            return new JSONObject().put("path", target.toString());
        } catch (Exception error) {
            throw new DeviceOperations.Failure("file-failed", "无法解析目录路径");
        }
    }

    private static JSONObject stat(JSONObject params) throws DeviceOperations.Failure {
        Path target = resolve(requirePath(params.optString("path", "")));
        try {
            StructStat st = Os.lstat(target.toString());
            return new JSONObject()
                    .put("kind", modeKind(st.st_mode))
                    .put("size", (st.st_mode & OsConstants.S_IFMT) == OsConstants.S_IFREG
                            ? Math.max(0L, st.st_size) : 0L)
                    .put("mtimeMs", Math.max(0L, st.st_mtime) * 1000L);
        } catch (ErrnoException error) {
            if (error.errno == OsConstants.ENOENT) {
                try {
                    return new JSONObject().put("kind", "missing");
                } catch (Exception ignored) {
                    throw new DeviceOperations.Failure("file-failed", "无法读取文件状态");
                }
            }
            throw fileFailure(error, "file-failed", "无法读取文件状态");
        } catch (Exception error) {
            throw new DeviceOperations.Failure("file-failed", "无法读取文件状态");
        }
    }

    private static JSONObject list(JSONObject params) throws DeviceOperations.Failure {
        Path target = resolve(requirePath(params.optString("path", "")));
        boolean includeHidden = params.optBoolean("includeHidden", false);
        try {
            StructStat dir = Os.lstat(target.toString());
            if ((dir.st_mode & OsConstants.S_IFMT) != OsConstants.S_IFDIR) {
                throw new DeviceOperations.Failure("file-not-directory", "不是目录");
            }
            File[] files = new File(target.toString()).listFiles();
            if (files == null) {
                throw new DeviceOperations.Failure("file-failed", "无法列出目录");
            }
            JSONArray entries = new JSONArray();
            boolean truncated = false;
            for (File entry : files) {
                String name = entry.getName();
                if (!includeHidden && name.startsWith(".")) continue;
                StructStat st;
                try {
                    st = Os.lstat(entry.getPath());
                } catch (ErrnoException error) {
                    continue;
                }
                if (entries.length() >= MAX_FILE_LIST_ENTRIES) {
                    truncated = true;
                    break;
                }
                entries.put(new JSONObject()
                        .put("name", name)
                        .put("kind", modeKind(st.st_mode))
                        .put("size", (st.st_mode & OsConstants.S_IFMT) == OsConstants.S_IFREG
                                ? Math.max(0L, st.st_size) : 0L)
                        .put("mtimeMs", Math.max(0L, st.st_mtime) * 1000L));
            }
            JSONObject output = new JSONObject();
            output.put("entries", entries);
            output.put("truncated", truncated);
            return output;
        } catch (DeviceOperations.Failure failure) {
            throw failure;
        } catch (ErrnoException error) {
            throw fileFailure(error, "file-failed", "无法列出目录");
        } catch (Exception error) {
            throw new DeviceOperations.Failure("file-failed", "无法列出目录");
        }
    }

    private static JSONObject writeChunk(JSONObject params,
                                         DeviceOperations.OperationContext operation)
            throws DeviceOperations.Failure {
        operation.checkAlive();
        Path target = resolve(requirePath(params.optString("path", "")));
        int offset = params.optInt("offset", -1);
        byte[] data;
        try {
            data = Base64.getDecoder().decode(params.optString("data", ""));
        } catch (IllegalArgumentException error) {
            throw new DeviceOperations.Failure("invalid-write", "写入数据编码无效");
        }
        if (offset < 0 || data.length > MAX_FILE_WRITE_CHUNK
                || (data.length == 0 && offset != 0)) {
            throw new DeviceOperations.Failure("invalid-write", "写入参数无效");
        }
        FileDescriptor fd = null;
        try {
            int flags = OsConstants.O_WRONLY | OsConstants.O_CREAT | OsConstants.O_NOFOLLOW;
            if (offset == 0) flags |= OsConstants.O_TRUNC;
            fd = Os.open(target.toString(), flags, 0600);
            StructStat st = Os.fstat(fd);
            if ((st.st_mode & OsConstants.S_IFMT) != OsConstants.S_IFREG) {
                throw new DeviceOperations.Failure("file-not-regular", "不是普通文件");
            }
            int written = 0;
            while (written < data.length) {
                operation.checkAlive();
                int count = Os.pwrite(fd, data, written, data.length - written, offset + (long) written);
                if (count <= 0) {
                    throw new DeviceOperations.Failure("file-write-failed", "无法写入文件数据");
                }
                written += count;
            }
            return new JSONObject().put("written", written);
        } catch (DeviceOperations.Failure failure) {
            throw failure;
        } catch (ErrnoException error) {
            throw fileFailure(error, "file-write-failed", "无法写入文件数据");
        } catch (Exception error) {
            throw new DeviceOperations.Failure("file-write-failed", "无法写入文件数据");
        } finally {
            closeQuietly(fd);
        }
    }

    private static JSONObject rename(JSONObject params) throws DeviceOperations.Failure {
        Path from = resolve(requirePath(params.optString("from", "")));
        Path to = resolve(requirePath(params.optString("to", "")));
        boolean overwrite = params.optBoolean("overwrite", false);
        try {
            StructStat source = Os.lstat(from.toString());
            if ((source.st_mode & OsConstants.S_IFMT) != OsConstants.S_IFREG) {
                throw new DeviceOperations.Failure("file-not-regular", "不是普通文件");
            }
            boolean exists = true;
            try {
                StructStat dest = Os.lstat(to.toString());
                if ((dest.st_mode & OsConstants.S_IFMT) == OsConstants.S_IFLNK) {
                    throw new DeviceOperations.Failure("file-failed", "目标路径是符号链接");
                }
                if (!overwrite) {
                    throw new DeviceOperations.Failure("file-exists", "目标文件已存在");
                }
            } catch (ErrnoException error) {
                if (error.errno == OsConstants.ENOENT) exists = false;
                else throw error;
            }
            Os.rename(from.toString(), to.toString());
            return new JSONObject().put("result", "moved");
        } catch (DeviceOperations.Failure failure) {
            throw failure;
        } catch (ErrnoException error) {
            throw fileFailure(error, "file-failed", "无法完成文件改名");
        } catch (Exception error) {
            throw new DeviceOperations.Failure("file-failed", "无法完成文件改名");
        }
    }

    private static JSONObject delete(JSONObject params) throws DeviceOperations.Failure {
        Path target = resolve(requirePath(params.optString("path", "")));
        try {
            StructStat st = Os.lstat(target.toString());
            if ((st.st_mode & OsConstants.S_IFMT) == OsConstants.S_IFLNK) {
                throw new DeviceOperations.Failure("file-failed", "拒绝删除符号链接");
            }
            if ((st.st_mode & OsConstants.S_IFMT) == OsConstants.S_IFDIR) {
                throw new DeviceOperations.Failure("file-failed", "拒绝删除目录");
            }
            Os.remove(target.toString());
            return new JSONObject();
        } catch (DeviceOperations.Failure failure) {
            throw failure;
        } catch (ErrnoException error) {
            // Best-effort cleanup: a missing staging file is already deleted.
            if (error.errno == OsConstants.ENOENT) return new JSONObject();
            throw fileFailure(error, "file-failed", "无法删除文件");
        } catch (Exception error) {
            throw new DeviceOperations.Failure("file-failed", "无法删除文件");
        }
    }

    private static String requirePath(String path) throws DeviceOperations.Failure {
        if (path == null || path.isEmpty() || path.indexOf('\0') >= 0 || !path.startsWith("/")) {
            throw new DeviceOperations.Failure("invalid-path", "文件路径无效");
        }
        return path;
    }

    private static Path resolve(String rawPath) throws DeviceOperations.Failure {
        try {
            Path root = sharedRoot();
            Path normalized = Paths.get(rawPath).toAbsolutePath().normalize();
            if (normalized.startsWith(SDCARD_ALIAS)) {
                normalized = root.resolve(SDCARD_ALIAS.relativize(normalized)).normalize();
            }
            if (!normalized.startsWith(root)) {
                throw new DeviceOperations.Failure("files-outside-shared", "该路径不在共享存储内");
            }
            if (normalized.equals(root)) return root;
            Path parent = normalized.getParent();
            if (parent == null) throw new DeviceOperations.Failure("invalid-path", "文件路径无效");
            Path realParent;
            try {
                realParent = parent.toRealPath();
            } catch (IOException error) {
                throw new DeviceOperations.Failure("file-not-found", "路径不存在");
            }
            if (!realParent.startsWith(root)) {
                throw new DeviceOperations.Failure("invalid-path", "文件路径无效");
            }
            return realParent.resolve(normalized.getFileName());
        } catch (DeviceOperations.Failure failure) {
            throw failure;
        } catch (InvalidPathException | IOException error) {
            throw new DeviceOperations.Failure("invalid-path", "文件路径无效");
        }
    }

    private static Path sharedRoot() throws IOException {
        return Environment.getExternalStorageDirectory().toPath().toRealPath();
    }

    private static void requireRegular(Path target, String code, String message)
            throws DeviceOperations.Failure {
        StructStat st = lstatOrFailure(target, message);
        if ((st.st_mode & OsConstants.S_IFMT) != OsConstants.S_IFREG) {
            throw new DeviceOperations.Failure(code, message);
        }
    }

    private static StructStat lstatOrFailure(Path target, String fallback) throws DeviceOperations.Failure {
        try {
            return Os.lstat(target.toString());
        } catch (ErrnoException error) {
            if (error.errno == OsConstants.ENOENT) {
                throw new DeviceOperations.Failure("file-not-found", "路径不存在");
            }
            if (error.errno == OsConstants.EACCES || error.errno == OsConstants.EPERM) {
                throw new DeviceOperations.Failure("files-access-required", "没有访问该路径的权限");
            }
            throw new DeviceOperations.Failure("file-failed", fallback);
        }
    }

    private static DeviceOperations.Failure fileFailure(ErrnoException error, String code, String fallback) {
        if (error.errno == OsConstants.ENOENT) {
            return new DeviceOperations.Failure("file-not-found", "路径不存在");
        }
        if (error.errno == OsConstants.EACCES || error.errno == OsConstants.EPERM) {
            return new DeviceOperations.Failure("file-permission-denied", "没有访问该路径的权限");
        }
        if (error.errno == OsConstants.ELOOP) {
            return new DeviceOperations.Failure("file-not-regular", "拒绝跟随符号链接");
        }
        if (error.errno == OsConstants.EEXIST) {
            return new DeviceOperations.Failure("file-exists", "目标文件已存在");
        }
        return new DeviceOperations.Failure(code, fallback);
    }

    private static String modeKind(int mode) {
        int type = mode & OsConstants.S_IFMT;
        if (type == OsConstants.S_IFLNK) return "symlink";
        if (type == OsConstants.S_IFDIR) return "dir";
        if (type == OsConstants.S_IFREG) return "file";
        return "other";
    }

    private static void closeQuietly(FileDescriptor fd) {
        if (fd == null) return;
        try {
            Os.close(fd);
        } catch (Exception ignored) {
            // Already closed.
        }
    }
}
