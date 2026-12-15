package com.magiccrazyman.dsh.fieldhelper;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;

/**
 * Small Shizuku-style status page for the optional accessibility helper.
 */
public class MainActivity extends Activity implements View.OnClickListener, Runnable {
    private View statusDot;
    private TextView serviceStatus;
    private TextView serverStatus;
    private TextView pairStatus;
    private final Handler handler = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        statusDot = findViewById(R.id.status_dot);
        serviceStatus = findViewById(R.id.service_status);
        serverStatus = findViewById(R.id.server_status);
        pairStatus = findViewById(R.id.pair_status);

        Button openAccessibility = findViewById(R.id.open_accessibility_button);
        openAccessibility.setOnClickListener(this);

        Button openBattery = findViewById(R.id.open_battery_button);
        openBattery.setOnClickListener(this);

        Button openAppInfo = findViewById(R.id.open_app_info_button);
        openAppInfo.setOnClickListener(this);

        Button refresh = findViewById(R.id.refresh_button);
        refresh.setOnClickListener(this);
    }

    @Override
    public void onClick(View view) {
        int id = view.getId();
        if (id == R.id.open_accessibility_button) {
            openSystemPage(Settings.ACTION_ACCESSIBILITY_SETTINGS);
        } else if (id == R.id.open_battery_button) {
            openSystemPage(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
        } else if (id == R.id.open_app_info_button) {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getPackageName()));
            try {
                startActivity(intent);
            } catch (Exception ignored) {
            }
        } else if (id == R.id.refresh_button) {
            updateStatus();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        handler.removeCallbacks(this);
        handler.post(this);
    }

    @Override
    protected void onPause() {
        super.onPause();
        handler.removeCallbacks(this);
    }

    @Override
    public void run() {
        updateStatus();
        handler.postDelayed(this, 1000);
    }

    private void openSystemPage(String action) {
        try {
            startActivity(new Intent(action));
        } catch (Exception ignored) {
        }
    }

    private boolean isAccessibilityEnabled() {
        String enabled = Settings.Secure.getString(getContentResolver(),
                Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        if (enabled == null || enabled.isEmpty()) {
            return false;
        }
        ComponentName component = new ComponentName(this, FieldAccessibilityService.class);
        String full = component.flattenToString();
        String shortName = component.flattenToShortString();
        String className = FieldAccessibilityService.class.getName();
        for (String item : enabled.split(":")) {
            if (item.equalsIgnoreCase(full) || item.equalsIgnoreCase(shortName)
                    || item.contains(className)) {
                return true;
            }
        }
        return false;
    }

    private void updateStatus() {
        boolean enabled = isAccessibilityEnabled();
        boolean running = FieldAccessibilityService.isRunning();
        boolean listening = HelperServer.isListening();

        int dotColor;
        if (running && enabled) {
            dotColor = getColor(R.color.status_green);
            serviceStatus.setText("无障碍服务：已开启并连接");
        } else if (enabled) {
            dotColor = getColor(R.color.status_amber);
            serviceStatus.setText("无障碍服务：已启用但进程未连接，请重新开关无障碍或关闭电池优化");
        } else {
            dotColor = getColor(R.color.status_red);
            serviceStatus.setText("无障碍服务：未开启");
        }
        statusDot.getBackground().setTint(dotColor);

        if (listening) {
            serverStatus.setText("本地服务：运行中 · 127.0.0.1:" + HelperServer.PORT);
            serverStatus.setTextColor(getColor(R.color.status_green));
        } else if (HelperServer.getLastError().isEmpty()) {
            serverStatus.setText("本地服务：未运行（启用无障碍服务后自动启动）");
            serverStatus.setTextColor(getColor(R.color.text_secondary));
        } else {
            serverStatus.setText("本地服务：启动失败（" + HelperServer.getLastError() + "）");
            serverStatus.setTextColor(getColor(R.color.status_red));
        }

        boolean paired = !HelperPrefs.getToken(this).isEmpty();
        if (paired) {
            pairStatus.setText("面板配对：已配置（DSH 插件通过 adb 设置）");
            pairStatus.setTextColor(getColor(R.color.text_secondary));
        } else {
            pairStatus.setText("面板配对：等待 DSH 插件配置");
            pairStatus.setTextColor(getColor(R.color.text_secondary));
        }
    }
}
