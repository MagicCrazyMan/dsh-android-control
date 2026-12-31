package com.magiccrazyman.dsh.androidcontrol.remote;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class DeviceNoticeFormatterTest {
    @Test
    public void oneShotToastsDescribeTheTriggeredAction() {
        assertEquals("DSH：触发截图", DeviceNoticeFormatter.screenshot());
        assertEquals("DSH：读取界面树", DeviceNoticeFormatter.uiTree());
        assertEquals("DSH：执行 shell 命令", DeviceNoticeFormatter.shell());
        assertEquals("DSH：读取设备位置", DeviceNoticeFormatter.location());
        assertEquals("DSH：充电保持唤醒：开", DeviceNoticeFormatter.screenStayAwake(true));
        assertEquals("DSH：充电保持唤醒：关", DeviceNoticeFormatter.screenStayAwake(false));
        assertEquals("DSH：设置亮度 42%", DeviceNoticeFormatter.screenBrightness(42));
        assertEquals("DSH：设置亮度 0%", DeviceNoticeFormatter.screenBrightness(-5));
        assertEquals("DSH：设置亮度 100%", DeviceNoticeFormatter.screenBrightness(140));
        assertEquals("DSH：启动应用 com.example.app",
                DeviceNoticeFormatter.appLaunch("com.example.app"));
        assertEquals("DSH：停止应用 com.example.app",
                DeviceNoticeFormatter.appStop("com.example.app"));
        assertEquals("DSH：上传文件到手机", DeviceNoticeFormatter.fileWrite());
        assertTrue(DeviceNoticeFormatter.fileRead("/sdcard/Download/report.pdf")
                .endsWith("report.pdf"));
        assertTrue(DeviceNoticeFormatter.directory("/sdcard/DCIM/Camera")
                .endsWith("/sdcard/DCIM/Camera"));
    }

    @Test
    public void longDetailsAreBoundedForToastsAndNotifications() {
        String longPackage = "com.example." + "segment".repeat(20);
        String launch = DeviceNoticeFormatter.appLaunch(longPackage);
        assertTrue(launch.length() < 80);
        assertTrue(launch.endsWith("…"));
        assertEquals("…", DeviceNoticeFormatter.shorten("abcdef", 1));
        assertEquals("abc…", DeviceNoticeFormatter.shorten("abcdef", 4));
        assertEquals("com.example.app", DeviceNoticeFormatter.shorten("com.example.app", 42));
        assertEquals("line one line two", DeviceNoticeFormatter.shorten("line one\n\tline two", 42));
        assertEquals("", DeviceNoticeFormatter.shorten(null, 10));
    }

    @Test
    public void basenameHandlesDirectoriesAndTrailingSlashes() {
        assertEquals("report.pdf", DeviceNoticeFormatter.basename("/sdcard/Download/report.pdf"));
        assertEquals("Camera", DeviceNoticeFormatter.basename("/sdcard/DCIM/Camera/"));
        assertEquals("sdcard", DeviceNoticeFormatter.basename("/sdcard"));
        assertEquals("", DeviceNoticeFormatter.basename(null));
    }

    @Test
    public void videoStreamDetailSummarizesCodecResolutionRateAndAudio() {
        assertEquals("H.264 · 1080p · 15fps", DeviceNoticeFormatter.videoStreamDetail("h264", 1080, 15, false));
        assertEquals("H.265 · 720p · 60fps · 含音频",
                DeviceNoticeFormatter.videoStreamDetail("h265", 720, 60, true));
        assertEquals("H.264 · 含音频", DeviceNoticeFormatter.videoStreamDetail("unknown", 0, 0, true));
        assertEquals("H.264 · 1080p · 15fps",
                DeviceNoticeFormatter.videoStreamText("H.264 · 1080p · 15fps"));
        assertEquals("正在传输实时画面", DeviceNoticeFormatter.videoStreamText(""));
        assertEquals("DSH 图片流进行中", DeviceNoticeFormatter.imageStreamTitle());
        assertEquals("正在持续获取屏幕画面", DeviceNoticeFormatter.imageStreamText());
    }

    @Test
    public void observationCopyCoversVideoImageAndCombinedStreams() {
        assertEquals("DSH 视频流进行中", DeviceNoticeFormatter.observationTitle(true, false));
        assertEquals("DSH 图片流进行中", DeviceNoticeFormatter.observationTitle(false, true));
        assertEquals("DSH 正在观察屏幕", DeviceNoticeFormatter.observationTitle(true, true));
        assertEquals("", DeviceNoticeFormatter.observationTitle(false, false));

        assertEquals("H.264 · 1080p · 15fps",
                DeviceNoticeFormatter.observationText(true, "H.264 · 1080p · 15fps", false));
        assertEquals(DeviceNoticeFormatter.imageStreamText(),
                DeviceNoticeFormatter.observationText(false, "", true));
        assertEquals("视频流 H.264 · 1080p · 15fps · 图片流进行中",
                DeviceNoticeFormatter.observationText(true, "H.264 · 1080p · 15fps", true));
        assertEquals("视频流 · 图片流进行中",
                DeviceNoticeFormatter.observationText(true, "", true));
        assertEquals("", DeviceNoticeFormatter.observationText(false, "", false));

        assertEquals("H.264 · 1080p · 共 2 路",
                DeviceNoticeFormatter.videoStreamSummary("H.264 · 1080p", 2));
        assertEquals("共 2 路视频流", DeviceNoticeFormatter.videoStreamSummary("", 2));
        assertEquals("H.264 · 1080p",
                DeviceNoticeFormatter.videoStreamSummary("H.264 · 1080p", 1));
    }

    @Test
    public void elapsedTimerFormatsMinutesAndHours() {
        assertEquals("00:00", DeviceNoticeFormatter.elapsedTimer(0L));
        assertEquals("00:02", DeviceNoticeFormatter.elapsedTimer(2_999L));
        assertEquals("01:05", DeviceNoticeFormatter.elapsedTimer(65_000L));
        assertEquals("1:01:05", DeviceNoticeFormatter.elapsedTimer(3_665_000L));
    }

    @Test
    public void observationBodyAppendsElapsedTimeAtTheEnd() {
        assertEquals("H.264 · 1080p · 15fps · 00:12",
                DeviceNoticeFormatter.observationBody(true, "H.264 · 1080p · 15fps", false, 12_000L));
        assertEquals("正在持续获取屏幕画面 · 00:12",
                DeviceNoticeFormatter.observationBody(false, "", true, 12_000L));
        assertEquals("视频流 H.264 · 1080p · 15fps · 图片流进行中 · 00:12",
                DeviceNoticeFormatter.observationBody(true, "H.264 · 1080p · 15fps", true, 12_000L));
        assertEquals("", DeviceNoticeFormatter.observationBody(false, "", false, 12_000L));
    }
}
