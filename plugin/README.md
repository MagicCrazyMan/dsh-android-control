# dsh-android-control

Drive a **physical Android phone** from DeepSeek Harness over adb — USB or Wi-Fi.
No root, no on-device agent, no APK (except the optional ADBKeyboard IME for
Unicode text input).

The plugin registers eleven `android_*` tools, an `android-control` skill (loaded
on demand), and a short prompt section. It runs in the Harness Host process, so
`adb` sees exactly what your terminal sees: the same `~/.android` keypair, the
same adb server, the same USB device nodes.

## Tools

| Tool | What it does |
|---|---|
| `android_status` | Connection (USB/Wi-Fi), model, Android version, display, foreground app, screen/battery state |
| `android_connect` | List adb devices, remembered wireless endpoints and mDNS-discovered endpoints; force a wireless reconnect (only reports a transport that actually came up over Wi-Fi) |
| `android_screenshot` | Capture the screen as an image block for a vision model, plus the foreground app and exact image size |
| `android_ui` | Compact UI tree (clickable/editable/scrollable nodes with text, bounds, center, id) |
| `android_tap` | Tap by point (screenshot-image pixels) or by element id |
| `android_swipe` | Scroll / drag between two points |
| `android_key` | back, home, recents, enter, delete, power, wakeup, notification, volume, … |
| `android_text` | Type into the focused field; Unicode through ADBKeyboard |
| `android_app` | Launch / force-stop / list packages, report the foreground activity |
| `android_screen` | wake, sleep, unlock, stay-awake, brightness, headless, restore |
| `android_shell` | Raw `adb shell` escape hatch (can be disabled) |

## Live mirror in the Web UI

The client half adds a floating button to the bottom-right of the Harness page
(the artwork in `icon.webp`). Opening it streams the device screen at roughly
2-3 fps; the **点击回控** switch turns clicks on the image into taps. The stream
is read with `fetch` + `AbortController`, so collapsing the panel aborts the
request and the host capture loop stops.

| Route | Purpose |
|---|---|
| `WS /android/live.ws` | primary video transport: one JSON text frame, then one binary frame per scrcpy packet |
| `GET /android/live.h264` | legacy HTTP variant of the same stream (kept for diagnostics) |
| `GET /android/live.mjpg` | `multipart/x-mixed-replace` JPEG stream (图片流/fallback) |
| `GET /android/version` | `{ name, version }` — current Host plugin version for the panel's version tooltip (no device needed; GET/HEAD only) |
| `GET /android/stay-awake` | `{ on, value }` — current Developer options "Stay awake while charging" state read from the phone (also included as `stayAwake` in `GET /android/info`) |
| `POST /android/stay-awake` | `{ on: boolean }` — toggle "Stay awake while charging" and verify by reading the setting back |
| `POST /android/tap` | `{ normalized: true, x, y }` with 0..1 coordinates |
| `POST /android/swipe` | `{ normalized: true, fromX, fromY, toX, toY, durationMs }` |

Both routes live on the Harness web server, so they work through the operator's
SSH tunnel, and both use the browser session plus the Host/Origin fence
(`connection.requestRejection`). Coordinates are normalized on purpose: the
encoded frame size can differ from the device resolution, and normalized values
survive that difference.

The mirror prefers the `sharp` binary installed for the attachment pipeline
(~15 ms/frame), then one short ffmpeg process per frame, then raw PNG frames.
The first frame records `encoder`, `width`, `height` and the device size under
`mirror` in `${DSH_HOME}/android-control/state.json` for diagnosis.

The mirror does **not** pass scrcpy's `stay_awake` option, so opening the panel
never changes the phone's Developer options → "Stay awake while charging"
setting. The user toggles it manually in the standalone 详细信息 (Details)
floating window opened from the panel; the state is synced from the phone on
connect, on device switch, and whenever the details window opens.

## Prerequisites (one-time, per computer + phone)

1. **adb** on the Host (the plugin uses `adb` from `PATH`; override with config).
2. **USB access for a normal user** — a udev rule for the vendor, e.g. OnePlus/OPPO:
   ```bash
   sudo tee /etc/udev/rules.d/99-android-oneplus.rules >/dev/null <<'EOF'
   SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="22d9", GROUP="plugdev", MODE="0660", TAG+="uaccess"
   EOF
   sudo udevadm control --reload-rules
   sudo udevadm trigger --action=change --subsystem-match=usb
   ```
   The user running Harness must be in `plugdev`.
3. **Phone**: Developer options → USB debugging. Accept the RSA prompt once
   ("始终允许来自这台计算机").
4. **Wireless (optional but recommended)**: Developer options → Wireless
   debugging → pair the phone with this computer once:
   ```bash
   # with the pairing dialog open on the phone (IP:port + 6-digit code)
   adb pair 192.168.5.9:<pairing-port> <code>
   adb connect 192.168.5.9:<connect-port>
   ```
   After pairing, the phone keeps the key: reconnects need no user interaction.
5. **Unicode text (optional)**: install ADBKeyboard once:
   ```bash
   adb install ADBKeyboard.apk          # add --bypass-low-target-sdk-block on Android 14+ if needed
   adb shell ime enable com.android.adbkeyboard/.AdbIME
   adb shell ime set com.android.adbkeyboard/.AdbIME
   ```
   The plugin switches the IME itself when it is not current. The IME leaves a
   small "ADB Keyboard {ON}" bar at the bottom of the screen; switch back to your
   normal keyboard in Settings → System → Languages & input when you need to type
   on the phone directly.

## Configuration

Optional `${DSH_HOME}/android-control/config.json` (defaults shown):

```json
{
  "adbPath": "adb",
  "serial": "",
  "transport": "auto",
  "autoConnect": true,
  "ensureAwake": true,
  "dismissKeyguard": true,
  "allowShell": true,
  "maxNodes": 120,
  "wifiEndpoint": "",
  "wirelessFallback": "off",
  "tcpipPort": 5555
}
```

Environment overrides: `DSH_ANDROID_ADB`, `DSH_ANDROID_SERIAL`,
`DSH_ANDROID_TRANSPORT`.

- `transport: auto` prefers USB and falls back to Wi-Fi; `usb`/`wifi` are strict.
- `serial` pins the device when several are connected.
- `autoConnect` reconnects over Wi-Fi when no authorized device is present, and a
  30 s background `maintain()` restores every phone remembered in
  `state.endpoints` after an adb-server restart (remembered endpoint → configured
  endpoint → mDNS `_adb-tls-connect._tcp` services that name a known phone).
  A phone is judged on its own transports, so one phone on Wi-Fi never blocks
  the wireless fallback of another.
- `allowShell: false` removes the raw shell escape hatch.

State lives in `${DSH_HOME}/android-control/` (`state.json`, optional screenshots
under `shots/`).

## Coordinates

`android_screenshot` reports `imageWidth`/`imageHeight` (the pixels the model
sees) and `deviceWidth`/`deviceHeight` (physical display). `android_tap` and
`android_swipe` treat their coordinates as **image pixels** and scale them to the
display. Pass `device: true` to use physical pixels, or an `element` id from
`android_ui` for an exact hit target.

## Limitations

- **`FLAG_SECURE` screens** (banking, DRM) capture black; no non-root workaround.
- **Brightness / true screen-off are not controllable over plain adb on many
  OEM ROMs** (ColorOS 14 here refuses `settings put` and ignores
  `cmd display set-brightness`). The plugin wakes the phone before every action
  instead, so it sleeps between calls unless the user manually enables
  Developer options → "Stay awake while charging" from the panel's 详细信息
  (Details) floating window (the mirror no longer changes that setting on its own).
  A scrcpy-server based mirror (phase 2) can turn the display off with
  `--turn-screen-off` while still capturing.
- **Multi-touch** (pinch, two-finger rotate) is not available through `input`.
- A secure PIN/password cannot be dismissed from adb. A non-secure swipe lock is
  dismissed with `wm dismiss-keyguard`, and the plugin adds one swipe-up fallback
  for the boot charge-animation/lock window that ignores the dismiss command.
  With a password, unlock only works while Smart Lock trusts the device, and the
  ROM may force a password re-entry (ColorOS: every 72 hours); a dedicated
  automation phone is better off with no lock credential.
- While the user has never been unlocked since boot (`RUNNING_LOCKED`), `screencap`
  returns an empty image and `/sdcard` is unavailable. One manual unlock per boot
  is unavoidable when a credential is set.
- **ColorOS disables Wireless debugging on every reboot** (`adb_wifi_enabled=0`,
  not restored after unlock). USB recovers on its own in about a minute. Set
  `wirelessFallback: "tcpip"` to have the plugin run `adb tcpip 5555` over USB and
  connect to the phone's LAN address: measured 68 s (USB) and 87 s (wireless) after
  a reboot, unattended. The port is plaintext and key-authenticated, so keep it on
  a trusted network, or leave the fallback `"off"`.
- Wi-Fi adb is exposed to the LAN: both TLS pairing and `tcpip 5555` only accept
  hosts holding an authorized key, but 5555 is plaintext — enable the fallback only
  on a trusted network.
