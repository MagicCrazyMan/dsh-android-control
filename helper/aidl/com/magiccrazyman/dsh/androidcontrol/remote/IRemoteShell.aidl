package com.magiccrazyman.dsh.androidcontrol.remote;

import android.os.ParcelFileDescriptor;

// Runs our code in Shizuku's shell-UID user-service process. The reserved
// destroy transaction lets Shizuku terminate this process.
interface IRemoteShell {
    void destroy() = 16777114;

    // Executes an argv array (no implicit shell), merging stderr into stdout.
    // Returns JSON: {code, output, truncated, timedOut, started}.
    String exec(in String[] command, int timeoutMs, int maxOutputBytes) = 1;

    // Captures one PNG through screencap as the shell user. The image is held
    // in memory only until screencapClose and is returned in bounded chunks.
    String screencapOpen(int maxBytes) = 2;
    byte[] screencapRead(String id, int offset, int length) = 3;
    void screencapClose(String id) = 4;

    // Starts scrcpy-server from the app-provided jar and listens on a
    // loopback bridge port. Returns JSON: {ok, port, error}.
    String scrcpyStart(in ParcelFileDescriptor jar, String scid, String codec, int maxSize, int maxFps, int videoBitRate, boolean audio) = 5;
    void scrcpyStop(String scid) = 6;

    // File primitives for the "files" scope. The Host restricts paths to its
    // configured roots; the service reports types and never follows a final
    // symlink when reading or writing file data.
    String fileRealpath(String path) = 7;
    String fileStat(String path) = 8;
    String fileList(String path, boolean includeHidden) = 9;
    byte[] fileRead(String path, int offset, int length) = 10;
    int fileWriteChunk(String path, int offset, in byte[] data) = 11;
    String fileRename(String from, String to, boolean overwrite) = 12;
    void fileDelete(String path) = 13;
}
