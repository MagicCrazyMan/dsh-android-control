package com.magiccrazyman.dsh.androidcontrol;

import android.content.Context;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Tiny loopback HTTP server used through adb forward:
 *   adb forward tcp:0 tcp:17321
 *   GET /health                      (no token)
 *   GET /field  + X-DSH-Token header (pairing token configured by the Host)
 */
final class HelperServer implements Runnable {
    static final int PORT = 17321;
    private static final String TAG = "DshFieldHelper";
    private static volatile boolean listening = false;
    private static volatile String lastError = "";

    private final Context context;
    private final FieldAccessibilityService service;
    private final Object lock = new Object();
    private Thread thread;
    private ServerSocket serverSocket;
    private volatile boolean running = false;

    HelperServer(Context context, FieldAccessibilityService service) {
        this.context = context.getApplicationContext();
        this.service = service;
    }

    static boolean isListening() {
        return listening;
    }

    static String getLastError() {
        return lastError;
    }

    void start() {
        synchronized (lock) {
            if (running) {
                return;
            }
            running = true;
            thread = new Thread(this, "dsh-field-http");
            thread.setDaemon(true);
            thread.start();
        }
    }

    void stop() {
        synchronized (lock) {
            running = false;
            if (serverSocket != null) {
                try {
                    serverSocket.close();
                } catch (IOException ignored) {
                }
                serverSocket = null;
            }
        }
        listening = false;
    }

    @Override
    public void run() {
        try {
            ServerSocket ss = new ServerSocket();
            ss.setReuseAddress(true);
            ss.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), PORT), 8);
            synchronized (lock) {
                if (!running) {
                    try {
                        ss.close();
                    } catch (IOException ignored) {
                    }
                    return;
                }
                serverSocket = ss;
            }
            listening = true;
            lastError = "";
            while (running) {
                Socket socket;
                try {
                    socket = ss.accept();
                } catch (IOException error) {
                    if (!running) {
                        break;
                    }
                    continue;
                }
                try {
                    handle(socket);
                } catch (Exception error) {
                    lastError = String.valueOf(error);
                    Log.w(TAG, "request failed", error);
                } finally {
                    try {
                        socket.close();
                    } catch (IOException ignored) {
                    }
                }
            }
        } catch (Exception error) {
            String message = error.getMessage() == null ? error.toString() : error.getMessage();
            lastError = message;
            Log.w(TAG, "server failed", error);
        } finally {
            listening = false;
            synchronized (lock) {
                if (serverSocket != null) {
                    try {
                        serverSocket.close();
                    } catch (IOException ignored) {
                    }
                    serverSocket = null;
                }
            }
        }
    }

    private void handle(Socket socket) throws IOException {
        socket.setSoTimeout(2500);
        InputStream input = socket.getInputStream();
        ByteArrayOutputStream headerBuffer = new ByteArrayOutputStream();
        int b;
        int count = 0;
        while ((b = input.read()) != -1 && count < 8192) {
            headerBuffer.write(b);
            count += 1;
            byte[] data = headerBuffer.toByteArray();
            int length = data.length;
            if (length >= 4 && data[length - 4] == '\r' && data[length - 3] == '\n'
                    && data[length - 2] == '\r' && data[length - 1] == '\n') {
                break;
            }
        }
        String raw = new String(headerBuffer.toByteArray(), StandardCharsets.ISO_8859_1);
        String[] lines = raw.split("\r\n");
        if (lines.length == 0) {
            respond(socket, 400, "{\"ok\":false,\"error\":\"bad request\"}");
            return;
        }
        String[] requestLine = lines[0].split(" ");
        if (requestLine.length < 2) {
            respond(socket, 400, "{\"ok\":false,\"error\":\"bad request\"}");
            return;
        }
        String method = requestLine[0];
        String path = requestLine[1];
        int query = path.indexOf('?');
        if (query >= 0) {
            path = path.substring(0, query);
        }
        Map<String, String> headers = new HashMap<>();
        for (int index = 1; index < lines.length; index += 1) {
            int colon = lines[index].indexOf(':');
            if (colon > 0) {
                headers.put(
                        lines[index].substring(0, colon).trim().toLowerCase(Locale.ROOT),
                        lines[index].substring(colon + 1).trim());
            }
        }
        if (!"GET".equals(method)) {
            respond(socket, 405, "{\"ok\":false,\"error\":\"method not allowed\"}");
            return;
        }
        if ("/health".equals(path)) {
            boolean paired = !HelperPrefs.getToken(context).isEmpty();
            respond(socket, 200, "{\"ok\":true,\"service\":true,\"paired\":" + paired + ",\"version\":1}");
            return;
        }
        if ("/field".equals(path)) {
            String expected = HelperPrefs.getToken(context);
            String provided = headers.get("x-dsh-token");
            if (expected.isEmpty() || provided == null || !MessageDigest.isEqual(
                    expected.getBytes(StandardCharsets.UTF_8),
                    provided.getBytes(StandardCharsets.UTF_8))) {
                respond(socket, 401, "{\"ok\":false,\"error\":\"unauthorized\"}");
                return;
            }
            respond(socket, 200, service.readFocusedFieldJson());
            return;
        }
        respond(socket, 404, "{\"ok\":false,\"error\":\"not found\"}");
    }

    private static void respond(Socket socket, int status, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        String reason;
        if (status == 200) {
            reason = "OK";
        } else if (status == 400) {
            reason = "Bad Request";
        } else if (status == 401) {
            reason = "Unauthorized";
        } else if (status == 404) {
            reason = "Not Found";
        } else if (status == 405) {
            reason = "Method Not Allowed";
        } else {
            reason = "Error";
        }
        String head = "HTTP/1.1 " + status + " " + reason + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Cache-Control: no-store\r\n"
                + "Content-Length: " + bytes.length + "\r\n"
                + "Connection: close\r\n\r\n";
        OutputStream output = socket.getOutputStream();
        output.write(head.getBytes(StandardCharsets.ISO_8859_1));
        output.write(bytes);
        output.flush();
    }
}
