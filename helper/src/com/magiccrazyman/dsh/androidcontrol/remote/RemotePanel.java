package com.magiccrazyman.dsh.androidcontrol.remote;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.magiccrazyman.dsh.androidcontrol.R;
import com.magiccrazyman.dsh.androidcontrol.FieldAccessibilityService;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import rikka.shizuku.Shizuku;

/**
 * Controller for the APP remote connection card in the helper activity.
 * Pairing network calls run on a background executor; all visible state is
 * updated on the main thread. The plaintext pairing code stays only in memory
 * and is cleared from the field after a successful claim.
 */
public final class RemotePanel {
    private static final String UI_PREFS = "remote_panel_ui";
    private static final String KEY_ORIGIN = "last_origin";
    private static final String KEY_NOTIFICATION_REQUESTED = "notification_permission_requested";
    private static final int REQUEST_SHIZUKU = 17325;
    private static final int REQUEST_NOTIFICATIONS = 17326;
    private static final int REQUEST_LOCATION = 17327;
    private static final Map<String, String> SCOPE_LABELS = new LinkedHashMap<>();

    static {
        SCOPE_LABELS.put("observe", "观察");
        SCOPE_LABELS.put("input", "控制");
        SCOPE_LABELS.put("files", "文件");
        SCOPE_LABELS.put("location", "定位");
        SCOPE_LABELS.put("clipboard", "剪贴板");
        SCOPE_LABELS.put("notify", "推送通知");
        SCOPE_LABELS.put("notifications", "读取通知");
        SCOPE_LABELS.put("shell", "Shell");
    }

    private final Activity activity;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService io;
    private final SharedPreferences uiPrefs;
    private final List<String> supportedLocalScopes = DeviceCapabilities.supportedLocalScopes();
    private final Map<String, CheckBox> scopeBoxes = new LinkedHashMap<>();
    private final Map<String, CheckBox> pairedScopeBoxes = new LinkedHashMap<>();
    private final Runnable storeListener;
    private final Shizuku.OnRequestPermissionResultListener shizukuListener =
            (requestCode, grantResult) -> {
                if (requestCode == REQUEST_SHIZUKU) {
                    DeviceStateMonitor.notifyChanged();
                    updateUi();
                }
            };

    private final TextView statusView;
    private final TextView detailView;
    private final TextView nativeStatusView;
    private final TextView shizukuView;
    private final Button shizukuAuthButton;
    private final TextView locationStatusView;
    private final Button locationAuthButton;
    private final TextView notificationStatusView;
    private final Button notificationAuthButton;
    private final TextView liveUpdateStatusView;
    private final Button liveUpdateAuthButton;
    private final TextView notificationAccessStatusView;
    private final Button notificationAccessButton;
    private final TextView sensitiveNotificationStatusView;
    private final Button sensitiveNotificationButton;
    private final Button filesAccessButton;
    private final LinearLayout pairingSection;
    private final EditText originInput;
    private final EditText tlsPinInput;
    private final EditText codeInput;
    private final Button claimButton;
    private final LinearLayout pendingSection;
    private final TextView pendingInfo;
    private final Button pollButton;
    private final Button cancelPendingButton;
    private final LinearLayout approvedSection;
    private final TextView approvedInfo;
    private final LinearLayout scopeContainer;
    private final Button activateButton;
    private final Button abandonButton;
    private final LinearLayout pairedSection;
    private final TextView pairedInfo;
    private final TextView pairedScopeHint;
    private final LinearLayout pairedScopeContainer;
    private final Button pairedScopeSaveButton;
    private final Button manageScopesButton;
    private final Button enableButton;
    private final Button pauseButton;
    private final Button unpairButton;

    private PendingPairing pending;
    private PairedHost paired;
    private String pendingStatus = "pending";
    private List<String> grantedScopes = new ArrayList<>();
    private String grantedKey = "";
    private String busy = "";
    private boolean polling;
    private boolean editingScopes;
    private String pairedScopeHostKey = "";
    private long lastPollAt;
    private boolean active;
    private boolean destroyed;
    private boolean fingerprintLoading;
    private volatile String ownFingerprint = "";
    private volatile boolean startAfterNotification;
    private volatile boolean startAfterLocation;
    private int lastLocationGrantState = -1;
    private String lastError = "";
    private String notice = "";
    private final Runnable ticker = new Runnable() {
        @Override
        public void run() {
            if (!active || destroyed) return;
            updateUi();
            maybeAutoPoll();
            handler.postDelayed(this, 1_000L);
        }
    };

    public RemotePanel(Activity activity) {
        this.activity = activity;
        this.io = Executors.newSingleThreadExecutor(runnable -> {
            Thread thread = new Thread(runnable, "dsh-remote-panel");
            thread.setDaemon(true);
            return thread;
        });
        this.uiPrefs = activity.getSharedPreferences(UI_PREFS, Context.MODE_PRIVATE);
        this.storeListener = () -> post(() -> {
            if (destroyed) return;
            reloadStoreState();
            updateUi();
        });
        statusView = activity.findViewById(R.id.remote_status);
        detailView = activity.findViewById(R.id.remote_detail);
        nativeStatusView = activity.findViewById(R.id.native_status);
        shizukuView = activity.findViewById(R.id.shizuku_status);
        shizukuAuthButton = activity.findViewById(R.id.shizuku_auth_button);
        locationStatusView = activity.findViewById(R.id.location_status);
        locationAuthButton = activity.findViewById(R.id.location_auth_button);
        notificationStatusView = activity.findViewById(R.id.notification_status);
        notificationAuthButton = activity.findViewById(R.id.notification_auth_button);
        liveUpdateStatusView = activity.findViewById(R.id.live_update_status);
        liveUpdateAuthButton = activity.findViewById(R.id.live_update_auth_button);
        notificationAccessStatusView = activity.findViewById(R.id.notification_access_status);
        notificationAccessButton = activity.findViewById(R.id.notification_access_button);
        sensitiveNotificationStatusView = activity.findViewById(R.id.sensitive_notification_status);
        sensitiveNotificationButton = activity.findViewById(R.id.sensitive_notification_button);
        filesAccessButton = activity.findViewById(R.id.files_access_button);
        pairingSection = activity.findViewById(R.id.remote_pairing_section);
        originInput = activity.findViewById(R.id.remote_origin);
        tlsPinInput = activity.findViewById(R.id.remote_tls_pin);
        codeInput = activity.findViewById(R.id.remote_code);
        claimButton = activity.findViewById(R.id.remote_claim_button);
        pendingSection = activity.findViewById(R.id.remote_pending_section);
        pendingInfo = activity.findViewById(R.id.remote_pending_info);
        pollButton = activity.findViewById(R.id.remote_poll_button);
        cancelPendingButton = activity.findViewById(R.id.remote_cancel_pending_button);
        approvedSection = activity.findViewById(R.id.remote_approved_section);
        approvedInfo = activity.findViewById(R.id.remote_approved_info);
        scopeContainer = activity.findViewById(R.id.remote_scope_container);
        activateButton = activity.findViewById(R.id.remote_activate_button);
        abandonButton = activity.findViewById(R.id.remote_abandon_button);
        pairedSection = activity.findViewById(R.id.remote_paired_section);
        pairedInfo = activity.findViewById(R.id.remote_paired_info);
        pairedScopeHint = activity.findViewById(R.id.remote_paired_scope_hint);
        pairedScopeContainer = activity.findViewById(R.id.remote_paired_scope_container);
        pairedScopeSaveButton = activity.findViewById(R.id.remote_scope_save_button);
        manageScopesButton = activity.findViewById(R.id.remote_manage_scopes_button);
        enableButton = activity.findViewById(R.id.remote_enable_button);
        pauseButton = activity.findViewById(R.id.remote_pause_button);
        unpairButton = activity.findViewById(R.id.remote_unpair_button);

        originInput.setText(uiPrefs.getString(KEY_ORIGIN, ""));
        originInput.setSelectAllOnFocus(false);
        tlsPinInput.setSelectAllOnFocus(false);
        claimButton.setOnClickListener(view -> beginClaim());
        shizukuAuthButton.setOnClickListener(view -> requestShizukuPermission());
        locationAuthButton.setOnClickListener(view -> requestLocationPermission());
        notificationAuthButton.setOnClickListener(view -> requestNotificationPermission());
        liveUpdateAuthButton.setOnClickListener(view -> openLiveUpdateSettings());
        notificationAccessButton.setOnClickListener(view -> openNotificationAccessSettings());
        sensitiveNotificationButton.setOnClickListener(view -> onSensitiveNotificationButton());
        filesAccessButton.setOnClickListener(view -> openAllFilesAccessSettings());
        pollButton.setOnClickListener(view -> pollPending(true));
        cancelPendingButton.setOnClickListener(view -> cancelLocalPending());
        activateButton.setOnClickListener(view -> activatePending());
        abandonButton.setOnClickListener(view -> abandonApproved());
        enableButton.setOnClickListener(view -> enableService());
        pauseButton.setOnClickListener(view -> {
            notice = "已请求暂停常驻连接。";
            RemoteDeviceService.pause(activity);
            updateUi();
        });
        unpairButton.setOnClickListener(view -> confirmUnpair());
        manageScopesButton.setOnClickListener(view -> toggleScopeEditor());
        pairedScopeSaveButton.setOnClickListener(view -> saveLocalScopes());
        try {
            Shizuku.addRequestPermissionResultListener(shizukuListener);
        } catch (Throwable ignored) {
            // Shizuku is optional; the UI reports its unavailability.
        }
    }

    public void onResume() {
        active = true;
        reloadStoreState();
        loadOwnFingerprint();
        DeviceStateMonitor.addListener(storeListener);
        DeviceStateMonitor.notifyChanged();
        handler.removeCallbacks(ticker);
        handler.post(ticker);
    }

    public void onPause() {
        active = false;
        DeviceStateMonitor.removeListener(storeListener);
        handler.removeCallbacks(ticker);
    }

    public void onDestroy() {
        destroyed = true;
        active = false;
        DeviceStateMonitor.removeListener(storeListener);
        handler.removeCallbacks(ticker);
        try {
            Shizuku.removeRequestPermissionResultListener(shizukuListener);
        } catch (Throwable ignored) {
            // Shizuku may not have been loaded.
        }
        io.shutdownNow();
    }

    public void onRequestPermissionsResult(int requestCode, int[] grantResults) {
        if (requestCode == REQUEST_NOTIFICATIONS) {
            boolean start = startAfterNotification;
            startAfterNotification = false;
            boolean granted = grantResults.length > 0
                    && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (start) {
                if (!granted) {
                    notice = "未授予推送通知权限；常驻服务仍可运行，但状态可能只在系统任务管理器中可见。";
                }
                startServiceAfterLocationPermission();
            } else if (!granted) {
                notice = "未授予推送通知权限；Agent 推送通知暂不可用，可在“授权推送通知权限”中重试或在系统设置中开启。";
            } else {
                notice = "";
            }
            DeviceStateMonitor.notifyChanged();
            updateUi();
            return;
        }
        if (requestCode == REQUEST_LOCATION) {
            boolean start = startAfterLocation;
            startAfterLocation = false;
            if (!hasLocationPermission()) {
                notice = "未授予定位权限；定位能力暂不可用，可在“授权定位权限”中重试。";
            } else if (start || RemoteDeviceService.isRunning()) {
                notice = "";
            }
            if (start) {
                RemoteDeviceService.enable(activity);
            } else if (hasLocationPermission() && RemoteDeviceService.isRunning()
                    && paired != null && paired.localScopes.contains("location")) {
                RemoteDeviceService.refreshForegroundType(activity);
            }
            DeviceStateMonitor.notifyChanged();
            updateUi();
        }
    }

    private void reloadStoreState() {
        PairedHost storedPaired = RemoteStore.loadPaired(activity);
        paired = storedPaired;
        if (paired == null) {
            editingScopes = false;
            pairedScopeBoxes.clear();
            if (pairedScopeContainer != null) pairedScopeContainer.removeAllViews();
            pairedScopeHostKey = "";
        }
        PendingPairing storedPending = RemoteStore.loadPending(activity);
        if (paired != null && storedPending != null) {
            RemoteStore.clearPending(activity);
            storedPending = null;
        }
        if (storedPending == null) {
            pending = null;
            pendingStatus = "pending";
            grantedScopes = new ArrayList<>();
            grantedKey = "";
            polling = false;
        } else if (pending == null || !pending.pendingId.equals(storedPending.pendingId)) {
            pending = storedPending;
            pendingStatus = "pending";
            grantedScopes = new ArrayList<>();
            grantedKey = "";
            polling = false;
            lastPollAt = 0L;
            lastError = "";
        }
    }

    private void maybeAutoPoll() {
        if (pending == null || paired != null || !"pending".equals(pendingStatus)) return;
        if (!busy.isEmpty() || polling) return;
        long now = System.currentTimeMillis();
        if (now - lastPollAt >= 2_500L) pollPending(false);
    }

    private void beginClaim() {
        if (!busy.isEmpty() || pending != null || paired != null) return;
        final String origin = originInput.getText().toString().trim();
        final String code = codeInput.getText().toString().trim();
        final String tlsPin;
        try {
            HostApi.normalizeOrigin(origin);
            DeviceProtocol.normalizePairingCode(code);
            tlsPin = ServerCertificatePin.normalize(tlsPinInput.getText().toString());
        } catch (IllegalArgumentException error) {
            String message = error.getMessage();
            setError(message != null && message.contains("服务器证书公钥指纹")
                    ? message : "请填写正确的 DSH HTTPS 地址和 12 位配对码");
            updateUi();
            return;
        } catch (HostApi.ApiException error) {
            setError(error.getMessage());
            updateUi();
            return;
        }
        if (code.length() > 24) {
            setError("配对码格式不正确");
            return;
        }
        busy = "fetch-host";
        lastError = "";
        notice = "";
        updateUi();
        io.execute(() -> {
            try {
                PairingManager.FetchedHost fetched = PairingManager.fetchHost(origin, tlsPin);
                post(() -> confirmHost(origin, code, fetched));
            } catch (Exception error) {
                post(() -> {
                    busy = "";
                    setError(friendlyError(error));
                    updateUi();
                });
            }
        });
    }

    private void confirmHost(String origin, String code, PairingManager.FetchedHost fetched) {
        if (destroyed || activity.isFinishing()) {
            busy = "";
            return;
        }
        CheckBox confirm = new CheckBox(activity);
        confirm.setText("我已核对服务器证书与 DSH 主机指纹和 DSH 设置页一致");
        confirm.setTextSize(13f);
        LinearLayout confirmWrap = new LinearLayout(activity);
        confirmWrap.setPadding(48, 0, 48, 0);
        confirmWrap.addView(confirm);
        AlertDialog dialog = new AlertDialog.Builder(activity)
                .setTitle("核对 DSH 主机与服务器证书")
                .setMessage(pairingConfirmMessage(origin, fetched))
                .setView(confirmWrap)
                .setPositiveButton("提交配对请求", (ignored, which) -> submitClaim(origin, code, fetched.host, fetched.tlsSpkiSha256))
                .setNegativeButton("取消", (ignored, which) -> {
                    busy = "";
                    updateUi();
                })
                .setOnCancelListener(ignored -> {
                    busy = "";
                    updateUi();
                })
                .create();
        dialog.show();
        Button positive = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        if (positive != null) positive.setEnabled(false);
        confirm.setOnCheckedChangeListener((buttonView, isChecked) -> {
            if (positive != null) positive.setEnabled(isChecked);
        });
    }

    private String pairingConfirmMessage(String origin, PairingManager.FetchedHost fetched) {
        StringBuilder text = new StringBuilder();
        text.append("地址：\n").append(origin);
        ServerCertificatePin.CertificateInfo certificate = fetched.certificate;
        if (certificate != null) {
            text.append("\n\nTLS 证书指纹（SHA-256）：\n").append(certificate.certificateSha256);
            text.append("\n证书公钥指纹（SHA-256）：\n").append(certificate.spkiSha256);
            text.append("\n证书主题：").append(certificate.subject);
            if (certificate.san != null && !certificate.san.isEmpty()) {
                text.append("\n证书 SAN：").append(certificate.san);
            }
            text.append("\n证书有效期：").append(formatCertificateTime(certificate.notBefore))
                    .append(" → ").append(formatCertificateTime(certificate.notAfter));
        } else {
            text.append("\n\n未能读取服务器证书指纹。");
        }
        text.append("\n\nDSH 主机公钥指纹：\n").append(fetched.host.fingerprint);
        if (fetched.tlsSpkiSha256 != null) {
            text.append("\n\n已固定服务器证书公钥指纹，且本次 TLS 握手校验通过。");
        } else {
            text.append("\n\n未配置服务器证书公钥指纹，使用系统 CA 校验。如 DSH 使用自签证书，请先在“服务器证书公钥指纹”中填写 DSH 设置页显示的值。");
        }
        text.append("\n\n若使用 DSH 独立 HTTPS 设备监听，请核对 TLS 证书指纹和证书公钥指纹与 DSH“设置 → Android 设备”页一致；无论哪种接入方式，都必须核对 DSH 主机公钥指纹一致。");
        text.append("\n\n提交后仍需要 DSH 所有者在设置页批准，本机不会因此自动获得权限。\n\n");
        text.append(activity.getString(R.string.remote_security_warning));
        return text.toString();
    }

    private static String formatCertificateTime(long millis) {
        if (millis <= 0) return "—";
        return new SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.CHINA).format(new Date(millis));
    }

    private void submitClaim(String origin, String code, HostInfo host, String tlsPin) {
        if (destroyed) return;
        busy = "claim";
        updateUi();
        io.execute(() -> {
            try {
                PendingPairing created = PairingManager.claim(
                        activity, origin, code, host, PairingManager.defaultDeviceName(activity), tlsPin);
                post(() -> {
                    busy = "";
                    pending = created;
                    paired = null;
                    pendingStatus = "pending";
                    grantedScopes = new ArrayList<>();
                    grantedKey = "";
                    polling = false;
                    lastPollAt = 0L;
                    lastError = "";
                    notice = "配对请求已提交。请到 DSH 的“设置 → Android 设备”中核对指纹并批准。";
                    codeInput.setText("");
                    tlsPinInput.setText("");
                    uiPrefs.edit().putString(KEY_ORIGIN, created.origin).apply();
                    updateUi();
                });
            } catch (Exception error) {
                post(() -> {
                    busy = "";
                    setError(friendlyError(error));
                    updateUi();
                });
            }
        });
    }

    private void pollPending(boolean manual) {
        final PendingPairing snapshot = pending;
        if (snapshot == null || paired != null || polling) return;
        if (!manual && !"pending".equals(pendingStatus)) return;
        polling = true;
        lastPollAt = System.currentTimeMillis();
        updateUi();
        io.execute(() -> {
            try {
                PairingManager.PollResult result = PairingManager.poll(snapshot);
                post(() -> {
                    if (pending == null || !pending.pendingId.equals(snapshot.pendingId)) return;
                    polling = false;
                    applyPollResult(result, manual);
                    updateUi();
                });
            } catch (Exception error) {
                post(() -> {
                    if (pending == null || !pending.pendingId.equals(snapshot.pendingId)) return;
                    polling = false;
                    if (isPermanentPollError(error)) {
                        pendingStatus = "expired";
                        setError(friendlyError(error));
                    } else if (manual) {
                        setError(friendlyError(error));
                    } else {
                        lastError = friendlyError(error);
                    }
                    updateUi();
                });
            }
        });
    }

    private void applyPollResult(PairingManager.PollResult result, boolean manual) {
        lastError = "";
        pendingStatus = result.status;
        if ("approved".equals(result.status)) {
            grantedScopes = new ArrayList<>(result.scopes);
            String key = String.join(",", grantedScopes);
            if (!key.equals(grantedKey)) {
                grantedKey = key;
                rebuildScopeChoices();
            }
            notice = "";
        } else if ("denied".equals(result.status)) {
            notice = "";
            lastError = "DSH 所有者拒绝了这次配对。请取消后重新创建邀请。";
        } else if ("expired".equals(result.status)) {
            notice = "";
            lastError = "配对请求已过期或 DSH 已重启，请取消后重新配对。";
        } else if (manual) {
            notice = "";
        }
    }

    /** Only terminal states keep captured scopes; auto retry is for the transient ones. */
    private boolean isPermanentPollError(Exception error) {
        if (!(error instanceof HostApi.ApiException)) return false;
        HostApi.ApiException api = (HostApi.ApiException) error;
        if ("certificate-pin-mismatch".equals(api.code)
                || "certificate-hostname-mismatch".equals(api.code)
                || "certificate-time-invalid".equals(api.code)) {
            return true;
        }
        if ("network".equals(api.code) || "tls".equals(api.code) || "rate-limited".equals(api.code)) return false;
        return api.httpStatus >= 400 && api.httpStatus < 500 || "host-changed".equals(api.code);
    }

    private void rebuildScopeChoices() {
        scopeBoxes.clear();
        scopeContainer.removeAllViews();
        for (final String scope : grantedScopes) {
            if (!supportedLocalScopes.contains(scope)) continue;
            CheckBox box = new CheckBox(activity);
            box.setText(scopeLabel(scope) + " — " + scopeDescription(scope));
            box.setTextSize(13f);
            box.setPadding(0, 0, 0, 0);
            if (!"shell".equals(scope) && !"clipboard".equals(scope)
                    && !"location".equals(scope) && !"notify".equals(scope)
                    && !"notifications".equals(scope)) {
                box.setChecked(true);
            }
            box.setOnCheckedChangeListener((button, checked) -> updateUi());
            scopeBoxes.put(scope, box);
            scopeContainer.addView(box);
        }
        if (scopeBoxes.isEmpty()) {
            TextView text = new TextView(activity);
            text.setText("DSH 批准的能力当前版本尚不支持，请放弃这次配对，升级 App 或让 DSH 重新授予“控制”后重试。");
            text.setTextSize(12f);
            text.setTextColor(activity.getColor(R.color.text_secondary));
            scopeContainer.addView(text);
        }
    }

    private List<String> selectedLocalScopes() {
        List<String> selected = new ArrayList<>();
        for (String scope : grantedScopes) {
            CheckBox box = scopeBoxes.get(scope);
            if (box != null && box.isChecked()) selected.add(scope);
        }
        return selected;
    }

    private void toggleScopeEditor() {
        if (paired == null || !busy.isEmpty()) return;
        editingScopes = !editingScopes;
        pairedScopeHostKey = "";
        if (editingScopes) {
            rebuildPairedScopeChoices();
        } else {
            pairedScopeBoxes.clear();
            pairedScopeContainer.removeAllViews();
        }
        updateUi();
    }

    private void rebuildPairedScopeChoices() {
        if (paired == null) return;
        pairedScopeBoxes.clear();
        pairedScopeContainer.removeAllViews();
        String hostKey = String.join(",", paired.hostScopes);
        String localKey = String.join(",", paired.localScopes);
        pairedScopeHostKey = hostKey + "|" + localKey;
        for (final String scope : supportedLocalScopes) {
            boolean hostApproved = paired.hostScopes.contains(scope);
            boolean accepted = paired.localScopes.contains(scope);
            CheckBox box = new CheckBox(activity);
            String state = hostApproved
                    ? (accepted ? "已生效" : "Host 已批准，本机未接受")
                    : (accepted ? "本机已接受，等待 DSH 授权" : "等待 DSH 授权");
            box.setText(scopeLabel(scope) + " — " + scopeDescription(scope) + "\n状态：" + state);
            box.setTextSize(13f);
            box.setPadding(0, 0, 0, 0);
            box.setChecked(accepted);
            box.setEnabled(busy.isEmpty() && !polling);
            pairedScopeBoxes.put(scope, box);
            pairedScopeContainer.addView(box);
        }
    }

    private List<String> selectedPairedLocalScopes() {
        List<String> selected = new ArrayList<>();
        for (String scope : supportedLocalScopes) {
            CheckBox box = pairedScopeBoxes.get(scope);
            if (box != null && box.isChecked()) selected.add(scope);
        }
        return selected;
    }

    private void saveLocalScopes() {
        if (paired == null || !busy.isEmpty()) return;
        final List<String> selected = selectedPairedLocalScopes();
        if (selected.isEmpty()) {
            setError("至少保留一项本机愿意接受的能力；要完全停用请暂停常驻连接或解除配对。");
            updateUi();
            return;
        }
        busy = "local-scopes";
        lastError = "";
        updateUi();
        io.execute(() -> {
            try {
                PairedHost updated = RemoteStore.updateLocalScopes(activity, selected);
                if (updated == null) throw new IllegalStateException("本机尚未完成配对");
                post(() -> {
                    busy = "";
                    paired = updated;
                    editingScopes = false;
                    pairedScopeBoxes.clear();
                    pairedScopeContainer.removeAllViews();
                    pairedScopeHostKey = "";
                    notice = RemoteDeviceService.isRunning()
                            ? "本机权限已保存，正在用新的权限重连 DSH…"
                            : "本机权限已保存；下次启动常驻服务时生效。";
                    updateUi();
                    if (RemoteDeviceService.isRunning()) RemoteDeviceService.refreshSession(activity);
                });
            } catch (Exception error) {
                post(() -> {
                    busy = "";
                    setError(friendlyError(error));
                    updateUi();
                });
            }
        });
    }

    private void activatePending() {
        if (!busy.isEmpty() || pending == null || !"approved".equals(pendingStatus)) return;
        final PendingPairing snapshot = pending;
        final List<String> selected = selectedLocalScopes();
        if (selected.isEmpty()) {
            setError("至少选择一项本机愿意接受的能力");
            updateUi();
            return;
        }
        busy = "activate";
        lastError = "";
        updateUi();
        io.execute(() -> {
            try {
                PairedHost activated = PairingManager.activate(
                        activity, snapshot, grantedScopes, selected,
                        PairingManager.defaultDeviceName(activity));
                post(() -> {
                    busy = "";
                    paired = activated;
                    pending = null;
                    pendingStatus = "pending";
                    grantedScopes = new ArrayList<>();
                    grantedKey = "";
                    scopeBoxes.clear();
                    scopeContainer.removeAllViews();
                    notice = "本机已接受配对。正在启动常驻服务…";
                    updateUi();
                    startServiceWithNotificationPermission();
                });
            } catch (Exception error) {
                post(() -> {
                    busy = "";
                    setError(friendlyError(error));
                    updateUi();
                });
            }
        });
    }

    private void cancelLocalPending() {
        if (!busy.isEmpty()) return;
        RemoteStore.clearPending(activity);
        pending = null;
        pendingStatus = "pending";
        grantedScopes = new ArrayList<>();
        grantedKey = "";
        scopeBoxes.clear();
        scopeContainer.removeAllViews();
        polling = false;
        lastError = "";
        notice = "已取消本地等待。若 DSH 已批准，该记录将无法再被本机使用；可在 DSH 中撤销设备。";
        updateUi();
    }

    private void abandonApproved() {
        if (!busy.isEmpty()) return;
        busy = "abandon";
        lastError = "";
        updateUi();
        io.execute(() -> {
            RemoteStore.unpair(activity);
            post(() -> {
                busy = "";
                paired = null;
                pending = null;
                pendingStatus = "pending";
                grantedScopes = new ArrayList<>();
                grantedKey = "";
                scopeBoxes.clear();
                scopeContainer.removeAllViews();
                polling = false;
                notice = "已放弃这次配对并删除本机设备密钥。请在 DSH 中撤销或忽略该设备记录。";
                updateUi();
            });
        });
    }

    private void enableService() {
        if (!busy.isEmpty() || paired == null) return;
        lastError = "";
        notice = "正在启动常驻服务…";
        updateUi();
        startServiceWithNotificationPermission();
    }

    private void startServiceWithNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33
                && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            startAfterNotification = true;
            uiPrefs.edit().putBoolean(KEY_NOTIFICATION_REQUESTED, true).apply();
            activity.requestPermissions(
                    new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATIONS);
            return;
        }
        startServiceAfterLocationPermission();
    }

    private void startServiceAfterLocationPermission() {
        if (paired != null && paired.localScopes.contains("location") && !hasLocationPermission()) {
            startAfterLocation = true;
            requestLocationPermission();
            return;
        }
        RemoteDeviceService.enable(activity);
    }

    private boolean hasFineLocation() {
        return activity.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasCoarseLocation() {
        return activity.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasLocationPermission() {
        return hasFineLocation() || hasCoarseLocation();
    }

    private void requestLocationPermission() {
        if (hasLocationPermission()) return;
        activity.requestPermissions(new String[]{
                Manifest.permission.ACCESS_FINE_LOCATION,
                Manifest.permission.ACCESS_COARSE_LOCATION,
        }, REQUEST_LOCATION);
    }

    private void requestNotificationPermission() {
        if (NotificationOperations.hasPermission(activity)) return;
        boolean runtimeGranted = Build.VERSION.SDK_INT < 33
                || activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
        if (runtimeGranted) {
            openNotificationSettings();
            return;
        }
        boolean asked = uiPrefs.getBoolean(KEY_NOTIFICATION_REQUESTED, false);
        if (asked && !activity.shouldShowRequestPermissionRationale(
                Manifest.permission.POST_NOTIFICATIONS)) {
            openNotificationSettings();
            return;
        }
        uiPrefs.edit().putBoolean(KEY_NOTIFICATION_REQUESTED, true).apply();
        activity.requestPermissions(
                new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATIONS);
    }

    private void openNotificationSettings() {
        try {
            activity.startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName()));
        } catch (Exception error) {
            try {
                activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + activity.getPackageName())));
            } catch (Exception ignored) {
                setError("无法打开通知设置。");
                updateUi();
            }
        }
    }

    private void confirmUnpair() {
        if (paired == null || !busy.isEmpty()) return;
        new AlertDialog.Builder(activity)
                .setTitle("解除本机配对")
                .setMessage("将停止常驻连接、删除本机设备密钥和配对记录。DSH 仍会保留已批准设备的记录，请同时到 DSH 的“设置 → Android 设备”中撤销它。")
                .setPositiveButton("解除配对", (ignored, which) -> performUnpair())
                .setNegativeButton("取消", null)
                .show();
    }

    private void performUnpair() {
        busy = "unpair";
        lastError = "";
        updateUi();
        RemoteDeviceService.pause(activity);
        io.execute(() -> {
            RemoteStore.unpair(activity);
            post(() -> {
                busy = "";
                paired = null;
                pending = null;
                pendingStatus = "pending";
                grantedScopes = new ArrayList<>();
                grantedKey = "";
                scopeBoxes.clear();
                scopeContainer.removeAllViews();
                polling = false;
                notice = "已解除本机配对并删除设备密钥。请同时在 DSH 中撤销设备记录。";
                updateUi();
            });
        });
    }

    private void requestShizukuPermission() {
        try {
            if (!ShizukuShell.binderAlive()) {
                setError("Shizuku 未运行。请先在手机上安装并用无线调试/ADB 启动 Shizuku。");
            } else if (ShizukuShell.rootBacked()) {
                setError("当前 Shizuku 使用 root 身份；本 App 只使用 ADB shell 身份，请改用无线调试/ADB 启动 Shizuku。");
            } else {
                Shizuku.requestPermission(REQUEST_SHIZUKU);
                notice = "请在 Shizuku 弹窗中允许本 App。Shizuku 是可选后端；授权后回到本页会更新可用能力。";
            }
        } catch (Throwable error) {
            setError("无法请求 Shizuku 授权；请确认 Shizuku 正在运行。");
        }
        updateUi();
    }

    private void updateUi() {
        if (destroyed) return;
        RemoteRuntime.Snapshot runtime = RemoteRuntime.snapshot();
        boolean hasPaired = paired != null;
        boolean hasPending = pending != null && !hasPaired;
        boolean approved = hasPending && "approved".equals(pendingStatus);
        if (ShizukuShell.canUse() && notice.startsWith("请在 Shizuku 弹窗中允许本 App")) {
            notice = "";
        }
        if (hasPaired && RemoteRuntime.ONLINE.equals(runtime.phase)
                && (notice.startsWith("正在启动常驻服务") || notice.startsWith("本机已接受配对"))) {
            notice = "";
        }

        pairingSection.setVisibility((!hasPaired && !hasPending) ? View.VISIBLE : View.GONE);
        pendingSection.setVisibility((hasPending && !approved) ? View.VISIBLE : View.GONE);
        approvedSection.setVisibility(approved ? View.VISIBLE : View.GONE);
        pairedSection.setVisibility(hasPaired ? View.VISIBLE : View.GONE);

        String status;
        String detail;
        if (hasPaired) {
            String phase = runtime.phase;
            if (RemoteRuntime.ONLINE.equals(phase)) status = "远程连接：已连接 DSH";
            else if (RemoteRuntime.CONNECTING.equals(phase)) status = "远程连接：正在连接";
            else if (RemoteRuntime.RETRYING.equals(phase)) status = "远程连接：连接中断，正在重试";
            else if (RemoteRuntime.NEEDS_PERMISSION.equals(phase)) status = "远程连接：需要权限或 Shizuku 授权";
            else if (RemoteRuntime.REVOKED.equals(phase)) status = "远程连接：配对已被 DSH 撤销";
            else if (RemoteRuntime.INCOMPATIBLE.equals(phase)) status = "远程连接：版本不兼容";
            else if (RemoteRuntime.SCOPES_MISMATCH.equals(phase)) status = "远程连接：权限范围不匹配";
            else if (RemoteRuntime.CONFIG_ERROR.equals(phase)) status = "远程连接：连接配置需要检查";
            else status = "远程连接：已配对，常驻服务未运行";
            detail = runtime.detail == null || runtime.detail.isEmpty()
                    ? (RemoteRuntime.ONLINE.equals(phase) ? "已连接 DSH 并等待控制请求。" : "常驻服务未运行。")
                    : runtime.detail;
        } else if (hasPending) {
            if (approved) status = "远程连接：DSH 已批准，等待本机确认";
            else if ("denied".equals(pendingStatus)) status = "远程连接：配对被拒绝";
            else if ("expired".equals(pendingStatus)) status = "远程连接：配对请求已失效";
            else status = "远程连接：等待 DSH 所有者批准";
            detail = "配对尚未在本机启用，远程功能不可用。";
        } else {
            status = "远程连接：未配对";
            detail = "先让 DSH 生成一次性配对邀请，再在本页填写地址和配对码。";
        }
        statusView.setText(status);
        StringBuilder detailText = new StringBuilder(detail);
        if (!notice.isEmpty()) detailText.append("\n").append(notice);
        if (!lastError.isEmpty()) detailText.append("\n").append(lastError);
        detailView.setText(detailText.toString());

        boolean canInteract = busy.isEmpty() && !polling;
        claimButton.setEnabled(canInteract);
        originInput.setEnabled(canInteract);
        tlsPinInput.setEnabled(canInteract);
        codeInput.setEnabled(canInteract);
        updateShizukuUi();

        if (hasPending && !approved) {
            StringBuilder text = new StringBuilder();
            text.append("DSH：").append(pending.origin).append("\n");
            text.append("主机指纹：").append(pending.host.fingerprint).append("\n");
            text.append("服务器证书公钥指纹：").append(pending.tlsSpkiSha256 == null ? "未固定（系统信任）" : pending.tlsSpkiSha256).append("\n");
            text.append("本机设备指纹：").append(ownFingerprint.isEmpty() ? "计算中…" : ownFingerprint).append("\n");
            text.append("邀请允许：").append(scopeLabels(pending.allowedScopes)).append("\n");
            if ("denied".equals(pendingStatus)) {
                text.append("状态：所有者已拒绝，请取消本地等待并重新配对。");
            } else if ("expired".equals(pendingStatus)) {
                text.append("状态：已过期或 DSH 无法找到请求，请取消后重新配对。");
            } else {
                long remaining = pending.expiresAt - System.currentTimeMillis();
                text.append("状态：等待 DSH 所有者批准");
                if (remaining > 0) {
                    text.append("（").append(formatRemaining(remaining)).append("）");
                } else {
                    text.append("（即将过期）");
                }
            }
            pendingInfo.setText(text.toString());
            pollButton.setEnabled(canInteract && "pending".equals(pendingStatus));
            cancelPendingButton.setEnabled(canInteract);
        }

        if (hasPending && approved) {
            approvedInfo.setText("DSH 所有者已批准。\n已批准能力：" + scopeLabels(grantedScopes)
                    + "\n本机只应选择你确实愿意让它远程执行的能力；启用后常驻服务会立即连接 DSH。");
            boolean hasSelection = !selectedLocalScopes().isEmpty();
            activateButton.setEnabled(canInteract && hasSelection);
            abandonButton.setEnabled(canInteract);
            for (CheckBox box : scopeBoxes.values()) box.setEnabled(canInteract);
        }

        if (hasPaired) {
            StringBuilder text = new StringBuilder();
            text.append("DSH：").append(paired.origin).append("\n");
            text.append("主机指纹：").append(paired.host.fingerprint).append("\n");
            text.append("服务器证书公钥指纹：").append(paired.tlsSpkiSha256 == null ? "未固定（系统信任）" : paired.tlsSpkiSha256).append("\n");
            text.append("DSH 批准：").append(scopeLabels(paired.hostScopes)).append("\n");
            text.append("本机接受：").append(scopeLabels(paired.localScopes));
            if (!runtime.scopes.isEmpty()) {
                text.append("\n当前会话权限：").append(scopeLabels(runtime.scopes));
            }
            text.append("\n启用后需保持常驻通知；可在系统设置中允许后台运行/忽略电池优化以降低断连。Shizuku 可选：仅在启用并授权后解锁 scrcpy 视频/音频、剪贴板同步、键盘输入、强制停止、电源/亮度控制、非共享存储文件和 shell；不授权不影响原生能力。");
            pairedInfo.setText(text.toString());
            boolean editing = editingScopes;
            pairedScopeHint.setVisibility(editing ? View.VISIBLE : View.GONE);
            pairedScopeContainer.setVisibility(editing ? View.VISIBLE : View.GONE);
            pairedScopeSaveButton.setVisibility(editing ? View.VISIBLE : View.GONE);
            manageScopesButton.setText(editing
                    ? R.string.remote_manage_scopes_close : R.string.remote_manage_scopes);
            manageScopesButton.setEnabled(canInteract);
            if (editing) {
                String currentKey = String.join(",", paired.hostScopes)
                        + "|" + String.join(",", paired.localScopes);
                if (!currentKey.equals(pairedScopeHostKey)) rebuildPairedScopeChoices();
                for (CheckBox box : pairedScopeBoxes.values()) box.setEnabled(canInteract);
            }
            enableButton.setEnabled(canInteract);
            pauseButton.setEnabled(canInteract && !RemoteRuntime.STOPPED.equals(runtime.phase));
            unpairButton.setEnabled(canInteract);
        }
        updateLocationUi(canInteract);
        updateNotificationUi(canInteract);
        updateLiveUpdateUi(canInteract);
        updateNotificationAccessUi(canInteract);
        updateSensitiveNotificationUi(canInteract);
        updateNativeUi();
        updateFilesAccessButton();
    }

    private void updateNativeUi() {
        boolean accessibility = FieldAccessibilityService.isRunning();
        boolean location = hasLocationPermission();
        boolean sharedFiles = Build.VERSION.SDK_INT >= 30 && Environment.isExternalStorageManager();
        StringBuilder text = new StringBuilder();
        text.append("原生能力（不需要 Shizuku）：应用列表与启动、设备尺寸、音量、定位、通知、无障碍界面/字段/单指手势/文本编辑");
        if (Build.VERSION.SDK_INT >= 30) text.append("、原生截图");
        text.append("、共享存储文件。\n");
        text.append("无障碍服务：").append(accessibility ? "已连接（界面树、字段、手势、文本编辑可用）"
                : "未连接（界面树、字段、手势、文本编辑和原生截图需要开启）").append("\n");
        text.append("定位权限：").append(location ? "已授权" : "未授权").append("\n");
        text.append("推送通知权限：").append(NotificationOperations.hasPermission(activity)
                ? "已授权" : "未授权（Agent 推送通知需要允许通知）").append("\n");
        text.append("通知使用权：").append(notificationAccessSummary()).append("\n");
        text.append("共享存储文件：").append(sharedFiles ? "已授权" : "未授权（需 Android 11+ 并授予所有文件访问）");
        nativeStatusView.setText(text.toString());
    }

    private void updateFilesAccessButton() {
        boolean show = Build.VERSION.SDK_INT >= 30 && !Environment.isExternalStorageManager()
                && paired != null && paired.localScopes.contains("files");
        filesAccessButton.setVisibility(show ? View.VISIBLE : View.GONE);
        filesAccessButton.setEnabled(busy.isEmpty());
    }

    private void openAllFilesAccessSettings() {
        if (Build.VERSION.SDK_INT < 30) {
            setError("共享存储的原生文件访问需要 Android 11 或更高版本；低版本请使用 Shizuku。");
            updateUi();
            return;
        }
        try {
            activity.startActivity(new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                    Uri.parse("package:" + activity.getPackageName())));
        } catch (Exception error) {
            try {
                activity.startActivity(new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
            } catch (Exception ignored) {
                setError("无法打开所有文件访问权限设置。");
                updateUi();
            }
        }
    }

    private void updateLocationUi(boolean canInteract) {
        if (destroyed) return;
        boolean fine = hasFineLocation();
        boolean coarse = hasCoarseLocation();
        int state = fine ? 2 : coarse ? 1 : 0;
        if (fine) {
            locationStatusView.setText("定位权限：已授予（精确位置）");
        } else if (coarse) {
            locationStatusView.setText("定位权限：已授予（粗略位置，精度较低；可在系统应用信息中改为精确位置）");
        } else {
            locationStatusView.setText("定位权限：未授予；“定位”能力需要先在手机授予定位权限。");
        }
        locationAuthButton.setVisibility(hasLocationPermission() ? View.GONE : View.VISIBLE);
        locationAuthButton.setEnabled(canInteract);
        if (lastLocationGrantState >= 0 && lastLocationGrantState == 0 && state > 0
                && RemoteDeviceService.isRunning() && paired != null
                && paired.localScopes.contains("location")) {
            RemoteDeviceService.refreshForegroundType(activity);
        }
        lastLocationGrantState = state;
    }

    private void updateNotificationUi(boolean canInteract) {
        if (destroyed) return;
        boolean allowed = NotificationOperations.hasPermission(activity);
        notificationStatusView.setText(allowed
                ? "推送通知权限：已授予"
                : "推送通知权限：未授予；“推送通知”能力需要允许推送通知权限。");
        notificationAuthButton.setVisibility(allowed ? View.GONE : View.VISIBLE);
        notificationAuthButton.setEnabled(canInteract);
    }

    private void updateLiveUpdateUi(boolean canInteract) {
        if (destroyed) return;
        LiveUpdateSupport.Availability availability = LiveUpdateSupport.availability(activity);
        if (availability == LiveUpdateSupport.Availability.UNSUPPORTED) {
            liveUpdateStatusView.setVisibility(View.GONE);
            liveUpdateAuthButton.setVisibility(View.GONE);
            return;
        }
        boolean notifications = NotificationOperations.hasPermission(activity);
        String status;
        if (!notifications) {
            status = "流体云实时活动：需先允许通知；未允许通知时无法显示流体云或常驻观察提醒。";
        } else if (availability == LiveUpdateSupport.Availability.ENABLED) {
            status = "流体云实时活动：已开启；视频流、图片流观察会显示为流体云/实时活动。";
        } else {
            status = "流体云实时活动：未开启；观察时仅显示普通常驻通知，可在系统设置中允许实时活动。";
        }
        liveUpdateStatusView.setText(status);
        liveUpdateStatusView.setVisibility(View.VISIBLE);
        liveUpdateAuthButton.setVisibility(notifications ? View.VISIBLE : View.GONE);
        liveUpdateAuthButton.setEnabled(canInteract);
    }

    private void openLiveUpdateSettings() {
        if (destroyed) return;
        if (!LiveUpdateSupport.openSettings(activity)) {
            setError("无法打开实时活动设置，请在系统应用通知设置中手动允许。");
            updateUi();
        }
    }

    private void updateNotificationAccessUi(boolean canInteract) {
        if (destroyed) return;
        boolean access = AppNotificationListenerService.isAccessGranted(activity);
        boolean ready = AppNotificationListenerService.isReady(activity);
        notificationAccessStatusView.setText(access
                ? (ready ? "通知使用权：已开启并连接" : "通知使用权：已开启，等待监听服务连接")
                : "通知使用权：未开启；“读取通知”能力需要在系统设置中开启通知使用权。");
        notificationAccessButton.setEnabled(canInteract);
    }

    private void updateSensitiveNotificationUi(boolean canInteract) {
        if (destroyed) return;
        if (!SensitiveNotificationAccess.isSupported()) {
            sensitiveNotificationStatusView.setVisibility(View.GONE);
            sensitiveNotificationButton.setVisibility(View.GONE);
            return;
        }
        boolean allowed = SensitiveNotificationAccess.isAllowed(activity);
        boolean access = AppNotificationListenerService.isAccessGranted(activity);
        boolean shizuku = ShizukuShell.canUse();
        String status;
        if (allowed) {
            status = "敏感通知读取：已允许；助手可读取系统标记为敏感的通知正文（如银行交易、验证码）。";
        } else if (shizuku) {
            status = "敏感通知读取：未允许；Android 会隐藏银行交易、验证码等敏感通知正文，可授权后读取。";
        } else {
            status = "敏感通知读取：未允许；授权需要先启用并授权 Shizuku（ADB shell 身份）。";
        }
        if (!access) {
            status += allowed ? " 通知使用权尚未开启，暂不生效。" : " 还需开启通知使用权。";
        }
        sensitiveNotificationStatusView.setText(status);
        sensitiveNotificationStatusView.setVisibility(View.VISIBLE);
        sensitiveNotificationButton.setVisibility(shizuku ? View.VISIBLE : View.GONE);
        if (shizuku) {
            sensitiveNotificationButton.setText(allowed
                    ? R.string.remote_sensitive_notification_revoke
                    : R.string.remote_sensitive_notification_grant);
            sensitiveNotificationButton.setEnabled(canInteract);
        }
    }

    private void onSensitiveNotificationButton() {
        if (!busy.isEmpty() || destroyed) return;
        if (!SensitiveNotificationAccess.isSupported()) return;
        if (!ShizukuShell.canUse()) {
            setError("敏感通知授权需要已启用并授权的 Shizuku（ADB shell 身份）。");
            updateUi();
            return;
        }
        if (SensitiveNotificationAccess.isAllowed(activity)) {
            confirmRevokeSensitiveNotifications();
        } else {
            confirmGrantSensitiveNotifications();
        }
    }

    private void confirmGrantSensitiveNotifications() {
        if (!busy.isEmpty() || !ShizukuShell.canUse()) return;
        new AlertDialog.Builder(activity)
                .setTitle("允许读取敏感通知？")
                .setMessage("开启后，本助手将不受 Android 对敏感通知的脱敏限制，可读取被系统标记为敏感的通知正文，例如银行交易提醒、验证码和私密消息。\n\n"
                        + "如果你已在 DSH 中开启通知读取或通知触发自动化，这些完整正文会发送给 DSH，并可能记录在自动化会话中。"
                        + "授权仅对当前 DSH 助手包生效，通过 Shizuku（ADB shell 身份）写入系统 AppOps，直到你撤销、卸载/重装应用或系统重置。\n\n"
                        + "请只在你信任当前 DSH 主机和授权范围时继续。")
                .setPositiveButton("我了解风险，继续", (ignored, which) -> confirmGrantSensitiveNotificationsFinal())
                .setNegativeButton("取消", null)
                .show();
    }

    private void confirmGrantSensitiveNotificationsFinal() {
        if (!busy.isEmpty() || !ShizukuShell.canUse()) return;
        new AlertDialog.Builder(activity)
                .setTitle("再次确认")
                .setMessage("此操作将授予「DSH Android 助手」读取本机所有被 Android 标记为敏感的通知正文的能力（包括验证码）。\n\n"
                        + "再次确认要授权吗？")
                .setPositiveButton("确认授权", (ignored, which) -> applySensitiveNotificationAccess(true))
                .setNegativeButton("取消", null)
                .show();
    }

    private void confirmRevokeSensitiveNotifications() {
        if (!busy.isEmpty() || !ShizukuShell.canUse()) return;
        new AlertDialog.Builder(activity)
                .setTitle("撤销敏感通知读取？")
                .setMessage("撤销后，Android 会重新隐藏银行交易、验证码等敏感通知正文；助手的通知监听会重新连接。你可以之后再次授权。")
                .setPositiveButton("撤销", (ignored, which) -> applySensitiveNotificationAccess(false))
                .setNegativeButton("取消", null)
                .show();
    }

    private void applySensitiveNotificationAccess(boolean allow) {
        if (!busy.isEmpty()) return;
        busy = "sensitive-notification";
        lastError = "";
        notice = allow ? "正在通过 Shizuku 授权敏感通知读取…" : "正在通过 Shizuku 撤销敏感通知读取…";
        updateUi();
        io.execute(() -> {
            String successMessage = "";
            String failure = "";
            try {
                ShizukuShell.Result result = ShizukuShell.exec(
                        activity, SensitiveNotificationAccess.appOpsCommand(activity.getPackageName(), allow));
                if (result.code != 0) {
                    String detail = result.output == null ? "" : result.output.trim();
                    if (detail.length() > 200) detail = detail.substring(0, 200);
                    failure = result.timedOut
                            ? (allow ? "授权失败：Shizuku 命令超时。" : "撤销失败：Shizuku 命令超时。")
                            : (allow ? "授权失败" : "撤销失败")
                                    + "（Shizuku 命令退出码 " + result.code + "）"
                                    + (detail.isEmpty() ? "" : "：" + detail);
                } else if (SensitiveNotificationAccess.isAllowed(activity) != allow) {
                    failure = allow
                            ? "命令已执行，但系统未允许读取敏感通知；当前 Android 或 ROM 可能不支持该开关。"
                            : "命令已执行，但敏感通知读取仍处于允许状态；请检查系统设置。";
                } else if (!AppNotificationListenerService.isAccessGranted(activity)) {
                    successMessage = allow
                            ? "已允许读取敏感通知；开启通知使用权后生效。"
                            : "已撤销敏感通知读取。";
                } else {
                    String reconnectError = SensitiveNotificationAccess.reconnectListener(activity);
                    if (reconnectError.isEmpty()) {
                        successMessage = allow
                                ? "已允许读取敏感通知；通知监听正在重新连接。"
                                : "已撤销敏感通知读取；通知监听正在重新连接。";
                    } else {
                        failure = reconnectError;
                    }
                }
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                failure = "操作被中断，请重试。";
            } catch (Throwable error) {
                String detail = error.getMessage();
                failure = (allow ? "授权失败" : "撤销失败")
                        + (detail == null || detail.isEmpty() ? "" : "：" + detail);
            }
            final String success = successMessage;
            final String errorText = failure;
            post(() -> {
                busy = "";
                if (!errorText.isEmpty()) {
                    notice = "";
                    setError(errorText);
                } else {
                    lastError = "";
                    notice = success;
                }
                updateUi();
            });
        });
    }

    private String notificationAccessSummary() {
        if (!AppNotificationListenerService.isAccessGranted(activity)) return "未开启";
        return AppNotificationListenerService.isReady(activity) ? "已开启" : "已开启，等待连接";
    }

    private void openNotificationAccessSettings() {
        Intent intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
        try {
            activity.startActivity(intent);
        } catch (Exception error) {
            try {
                activity.startActivity(new Intent(Settings.ACTION_SETTINGS));
            } catch (Exception ignored) {
                // Some OEM builds hide both activities; the status stays visible.
            }
        }
    }

    private void loadOwnFingerprint() {
        if (!ownFingerprint.isEmpty() || fingerprintLoading) return;
        fingerprintLoading = true;
        io.execute(() -> {
            String fingerprint = "";
            try {
                fingerprint = DeviceProtocol.fingerprint(DeviceIdentity.publicKeyBase64Url());
            } catch (Exception ignored) {
                // The pending screen shows a placeholder if the key is unavailable.
            }
            final String value = fingerprint;
            post(() -> {
                ownFingerprint = value;
                fingerprintLoading = false;
                updateUi();
            });
        });
    }

    private void updateShizukuUi() {
        boolean showAuth = false;
        String text;
        if (ShizukuShell.rootBacked()) {
            text = "Shizuku（可选）：正在以 root 身份运行。本 App 只接受 ADB/无线调试启动的 shell 身份，不会使用 root 权限。";
        } else if (!ShizukuShell.binderAlive()) {
            text = "Shizuku（可选）：未运行或未安装。不授权仍可使用原生能力；需要 scrcpy 视频/音频、剪贴板同步、键盘输入、强制停止、电源/亮度控制、非共享存储文件或 shell 时，再安装并用无线调试/ADB 启动 Shizuku。";
        } else if (ShizukuShell.canUse()) {
            text = "Shizuku（可选）：已授权，接口为 ADB shell 身份（非 root）。已批准 scope 内的 Shizuku 专属功能可用。";
        } else {
            boolean granted = false;
            try {
                granted = Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED;
            } catch (Throwable ignored) {
                // handled as not authorized below
            }
            if (granted) {
                text = "Shizuku（可选）：接口版本或身份不受支持，需要从无线调试/ADB 启动的 Shizuku。";
            } else {
                text = "Shizuku（可选）：运行中，尚未授权本 App。原生能力不受影响；授权后可在已批准 scope 内解锁 Shizuku 专属功能。";
                showAuth = true;
            }
        }
        shizukuView.setText(text);
        shizukuAuthButton.setVisibility(showAuth ? View.VISIBLE : View.GONE);
        shizukuAuthButton.setEnabled(busy.isEmpty());
    }

    private static String scopeLabels(List<String> scopes) {
        if (scopes.isEmpty()) return "无";
        StringBuilder text = new StringBuilder();
        for (String scope : scopes) {
            if (text.length() > 0) text.append("、");
            text.append(SCOPE_LABELS.getOrDefault(scope, scope));
        }
        return text.toString();
    }

    private static String scopeLabel(String scope) {
        return SCOPE_LABELS.getOrDefault(scope, scope);
    }

    private static String scopeDescription(String scope) {
        switch (scope) {
            case "observe": return "截图、实时画面、应用列表、前台与无障碍界面树（原生可用的部分不需要 Shizuku）";
            case "input": return "点击、滑动、按键和文本（原生手势/文本编辑；键盘输入、ADBKeyboard 与强制停止等需要 Shizuku）";
            case "files": return "在允许的目录内浏览、上传和下载（共享存储可由原生实现，其他路径需要 Shizuku）";
            case "location": return "使用本 App 的系统定位权限读取手机位置，默认不启用";
            case "clipboard": return "读写手机剪贴板（当前通过 scrcpy 控制通道，需要授权 Shizuku）";
            case "notify": return "向手机通知栏推送 Agent 通知消息（需允许通知权限），默认不启用";
            case "notifications": return "读取其他 App 的通知内容与当前活跃通知（需在系统开启通知使用权），默认不启用";
            case "shell": return "以 Shizuku shell 身份执行命令，必须授权 Shizuku，风险最高";
            default: return "";
        }
    }

    private static String formatRemaining(long millis) {
        long seconds = Math.max(0L, TimeUnit.MILLISECONDS.toSeconds(millis));
        return String.format(Locale.ROOT, "%d:%02d", seconds / 60, seconds % 60);
    }

    private static String formatTime(long millis) {
        if (millis <= 0) return "—";
        return new SimpleDateFormat("MM-dd HH:mm", Locale.CHINA).format(new Date(millis));
    }

    private void setError(String text) {
        lastError = text == null ? "" : text;
    }

    private String friendlyError(Exception error) {
        if (error instanceof HostApi.ApiException) {
            HostApi.ApiException api = (HostApi.ApiException) error;
            if ("invalid-invitation".equals(api.code)) {
                return "配对码无效，或邀请已被使用/已过期。请在 DSH 中重新创建邀请。";
            }
            if ("invitation-used".equals(api.code)) {
                return "这份邀请已被其他设备使用。请在 DSH 中重新创建邀请。";
            }
            if ("pending-limit".equals(api.code)) {
                return "DSH 待处理配对请求过多，请稍后再试。";
            }
            if ("rate-limited".equals(api.code)) {
                return "请求过于频繁，请稍后再试。";
            }
            if ("device-not-authorized".equals(api.code) || "ticket-invalid".equals(api.code)) {
                return "DSH 已不再认可此设备，请重新配对。";
            }
            if (api.getMessage() != null && !api.getMessage().isEmpty()) return api.getMessage();
            return "DSH 请求失败（" + api.code + "）";
        }
        if (error instanceof IllegalArgumentException) {
            return error.getMessage() == null ? "输入无效" : error.getMessage();
        }
        return "操作失败，请检查网络后重试。";
    }

    private void post(Runnable runnable) {
        handler.post(() -> {
            if (!destroyed) runnable.run();
        });
    }
}
