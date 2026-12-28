package com.magiccrazyman.dsh.androidcontrol.remote;

/**
 * User-facing copy for helper activity notices (toasts and ongoing stream
 * notifications). Kept free of Android/JSON dependencies so the wording and
 * truncation rules can be unit tested on the host JVM.
 */
final class DeviceNoticeFormatter {
    private static final int MAX_DETAIL_CHARS = 42;

    private DeviceNoticeFormatter() {}

    static String screenshot() {
        return "DSH：触发截图";
    }

    static String uiTree() {
        return "DSH：读取界面树";
    }

    static String appsList() {
        return "DSH：读取应用列表";
    }

    static String appsCurrent() {
        return "DSH：读取前台应用";
    }

    static String location() {
        return "DSH：读取设备位置";
    }

    static String appLaunch(String packageName) {
        return "DSH：启动应用 " + shorten(packageName, MAX_DETAIL_CHARS);
    }

    static String appStop(String packageName) {
        return "DSH：停止应用 " + shorten(packageName, MAX_DETAIL_CHARS);
    }

    static String shell() {
        return "DSH：执行 shell 命令";
    }

    static String directory(String path) {
        return "DSH：浏览手机目录 " + shorten(path, MAX_DETAIL_CHARS);
    }

    static String fileRead(String path) {
        return "DSH：读取手机文件 " + shorten(basename(path), MAX_DETAIL_CHARS);
    }

    static String fileWrite() {
        return "DSH：上传文件到手机";
    }

    static String screenWake() {
        return "DSH：唤醒屏幕";
    }

    static String screenSleep() {
        return "DSH：关闭屏幕";
    }

    static String screenUnlock() {
        return "DSH：尝试解锁屏幕";
    }

    static String screenStayAwake(boolean on) {
        return "DSH：充电保持唤醒：" + (on ? "开" : "关");
    }

    static String screenBrightness(int percent) {
        return "DSH：设置亮度 " + Math.max(0, Math.min(100, percent)) + "%";
    }

    static String screenHeadless() {
        return "DSH：进入息屏保活";
    }

    static String screenRestore() {
        return "DSH：恢复屏幕亮度";
    }

    static String imageStreamTitle() {
        return "DSH 图片流进行中";
    }

    static String imageStreamText() {
        return "正在持续获取屏幕画面，关闭图片流后自动消失";
    }

    static String videoStreamTitle() {
        return "DSH 视频流进行中";
    }

    static String videoStreamDetail(String codec, int maxSize, int maxFps, boolean audio) {
        String codecLabel = "h265".equalsIgnoreCase(codec) ? "H.265" : "H.264";
        StringBuilder text = new StringBuilder();
        text.append(codecLabel);
        if (maxSize > 0) text.append(" · ").append(maxSize).append("p");
        if (maxFps > 0) text.append(" · ").append(maxFps).append("fps");
        if (audio) text.append(" · 含音频");
        return text.toString();
    }

    static String videoStreamText(String detail) {
        String value = shorten(detail, 80);
        if (value.isEmpty()) return "正在传输实时画面，停止后自动消失";
        return value + "，停止后自动消失";
    }

    static String basename(String path) {
        String value = path == null ? "" : path.trim();
        while (value.length() > 1 && value.endsWith("/")) {
            value = value.substring(0, value.length() - 1);
        }
        int slash = value.lastIndexOf('/');
        String name = slash >= 0 ? value.substring(slash + 1) : value;
        return name.isEmpty() ? shorten(value, MAX_DETAIL_CHARS) : name;
    }

    static String shorten(String value, int maxChars) {
        String text = value == null ? "" : value.replaceAll("[\\p{Cntrl}\\s]+", " ").trim();
        if (maxChars < 1 || text.length() <= maxChars) return text;
        if (maxChars == 1) return "…";
        return text.substring(0, maxChars - 1) + "…";
    }
}
