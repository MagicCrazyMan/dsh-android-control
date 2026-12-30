# dsh-android-control

Drive a **physical Android phone** from DeepSeek Harness over adb — USB or Wi-Fi.
No root, no on-device agent, no APK (except the optional ADBKeyboard IME for
Unicode text input).

The plugin registers seventeen `android_*` tools, `android-control` and `android-location`
skills (loaded on demand), and a short prompt section. It runs in the Harness Host process, so
`adb` sees exactly what your terminal sees: the same `~/.android` keypair, the
same adb server, the same USB device nodes.

## Install

In DSH, open **Plugins → Add plugin** and enter the npm package name
`dsh-android-control`, or run:

```
plugin_manager action=install_bundle target=dsh-android-control
```

Pin a version with `dsh-android-control@<version>`. When installed from the npm
registry, the DSH Plugins page checks for newer versions and offers an update;
updates are rolled back if installation fails. Local directory and GitHub URL
installs do not participate in npm update checks.

Installing the GitHub repository URL
`https://github.com/MagicCrazyMan/dsh-android-control`, or this repository's
local root directory or its `plugin/` directory, also works.

## Tools

| Tool | What it does |
|---|---|
| `android_status` | Connection (USB/Wi-Fi), model, Android version, display, foreground app, screen/battery state |
| `android_location` | Phone physical location (WGS84 coordinates, accuracy, age, provider); cached last-known fix by default, optional fresh fix; APP mode uses the helper app's own Android location permission and `location` scope, adb mode uses a bundled probe |
| `android_notify` | Push a title/text notification to the phone notification shade; APP mode only, requires the `notify` scope and Android notification permission |
| `android_notifications` | Read phone notifications in APP mode: `list` from the Host's in-memory buffer or `active` from the current notification shade snapshot; requires the independent `notifications` scope and Android notification access |
| `android_notification_watch` | Manage notification-triggered rules that deliver matching notifications to an existing active Schedule task as source observations; requires the `notifications` scope and the Schedule service |
| `android_connect` | List adb devices, remembered wireless endpoints and mDNS-discovered endpoints; force a wireless reconnect (only reports a transport that actually came up over Wi-Fi) |
| `android_stream` | Start, stop, or inspect the headless video frame buffer used for fast repeated screenshots |
| `android_screenshot` | Capture the screen as an image block for a vision model; uses the active video buffer by default, otherwise adb with foreground/lock/FLAG_SECURE metadata |
| `android_ui` | Compact UI tree (clickable/editable/scrollable nodes with text, bounds, center, id) |
| `android_tap` | Tap by point (screenshot-image pixels) or by element id |
| `android_swipe` | Scroll / drag between two points |
| `android_key` | back, home, recents, enter, delete, power, wakeup, notification, volume, … |
| `android_text` | Type into the focused field; Unicode through ADBKeyboard |
| `android_app` | Launch / force-stop / list packages, report the foreground activity |
| `android_screen` | wake, sleep, unlock, stay-awake, brightness, headless, restore |
| `android_shell` | Raw `adb shell` escape hatch (can be disabled) |
| `android_push_file` | Copy one regular file from the Session workspace to the phone (no overwrite by default) |
| `android_pull_file` | Copy one regular file from the phone into the Session workspace (no overwrite by default) |
| `android_list_files` | List an allowed phone directory (default `/sdcard`) to locate a file |

`android_stream` starts a dedicated headless H.264 scrcpy session (independent
of the browser panel's H.265/audio/resolution/frame-rate settings) and keeps
the latest GOP in host memory; video is never sent to the model. While it is
active, `android_screenshot` (default `source: "auto"`) decodes the latest GOP
on demand with `ffmpeg` instead of calling adb. Pass `source: "adb"` for a
fresh lossless PNG with foreground app and lock/`FLAG_SECURE` metadata, or when
the buffer falls back automatically. Buffered frames are lossy, use the
dedicated stream resolution (`streamMaxSize`), do not auto-wake, and omit
window metadata. The buffer stops on `android_stream action: "stop"` or after
`streamTtlSeconds` (default 120) without use. Buffered screenshots require
`ffmpeg` on the Host process `PATH`; without it they fall back to adb.

## Live mirror in the Web UI

The client half adds a floating button to the bottom-right of the Harness page
(the artwork in `icon.webp`). Opening it streams the device screen; the
**回控** switch turns clicks and drags on the mirror into phone input, and, in
video mode, forwards mouse-wheel scrolling as native Android scroll events.
On a touch-capable browser in video mode with the panel WebSocket open, a
second touch pointer switches the mirror into raw multi-touch (pinch/rotate,
up to 10 simultaneous pointers including a held virtual finger); moves are
coalesced per frame and every pointer lifts independently. It is injected only
through the scrcpy control channel over the WebSocket `touch` operation (no
HTTP route, no adb fallback); image mode, a closed WebSocket, or a desktop
mouse/trackpad ignores extra pointers and keeps the single-finger path.
The **回控** button has two input modes: **touch** (default) and **mouse**
(experimental). A short click toggles control; long-press (or right-click)
opens a mode menu that also reports detected input capabilities and the most
recent pointer type. The former auto mode is hidden; pointer events no longer
route by `PointerEvent.pointerType`, and a stored `auto` preference falls back
to touch. Mouse mode creates a UHID virtual HID mouse over the scrcpy
control channel, so Android draws its **native mouse pointer** and receives
real left/right/middle clicks and drags (right click opens Android's
secondary-click menu while the host context menu is suppressed; wheel
scrolling keeps using native scroll injection). It requires the video stream,
the panel WebSocket, and shell access to `/dev/uhid`; image mode falls back to
touch for the primary button and there is no adb fallback. When `/dev/uhid`
is unavailable the Host automatically falls back to scrcpy SDK mouse injection
(no system pointer; primary-only presses behave as touch), and tells the user
in the status line. Because UHID reports relative motion and Android applies
per-device pointer acceleration after 40 ms of continuous movement, the Host
rotates six 16-bit relative-motion hover mice (about 50 Hz, each idle >100 ms)
and sends buttons/drags through a seventh mouse limited to 50 ms intervals;
screen rotation recalibrates by clamping to the top-left. Extreme link jitter
can still compress two reports of one device below 40 ms and cause drift;
re-enabling mouse mode recalibrates. Hover feedback still depends on the
target app (Chrome for Android did not emit hover pointermove events in our
tests, but native pointer display, clicks, right-click and drags worked).
While **回控** is on, the mouse back/forward side buttons pressed over the
mirror are sent as Android `KEYCODE_BACK`/`KEYCODE_FORWARD`, and the browser's
own history navigation is suppressed. This relies on the browser delivering
the buttons as mouse buttons 3/4; drivers or browsers that consume or remap
them cannot be intercepted. Forward only works in apps that handle
`KEYCODE_FORWARD`.
The MJPEG image stream is read with `fetch` + `AbortController`, so
collapsing the panel aborts the request and the host capture loop stops.

| Route | Purpose |
|---|---|
| `WS /android/live.ws` | primary video transport: one JSON text frame, then one binary frame per scrcpy packet; with `?audio=opus` (opt-in synchronized sound) every binary frame is prefixed by a 1-byte channel id (0 video / 1 audio) and `audio-meta` / `audio-error` JSON text frames are added |
| `GET /android/live.h264` | legacy HTTP variant of the same stream (kept for diagnostics) |
| `GET /android/live.mjpg` | `multipart/x-mixed-replace` JPEG stream (图片流) |
| `GET /android/version` | `{ name, version }` — current Host plugin version for the panel's version tooltip (no device needed; GET/HEAD only) |
| `GET /android/info` | Device metadata used by the Details window, including `stayAwake`, `debug`, `hevcHardwareEncoder` (whether the phone reports a hardware HEVC encoder via scrcpy-server `list_encoders`) and `audioCaptureSupported` (Android 11+, shown as the sound button capability) |
| `GET /android/stay-awake` | `{ on, value }` — current Developer options "Stay awake while charging" state read from the phone (also included as `stayAwake` in `GET /android/info`) |
| `POST /android/stay-awake` | `{ on: boolean }` — toggle "Stay awake while charging" and verify by reading the setting back |
| `POST /android/tap` | `{ normalized: true, x, y }` with 0..1 coordinates |
| `POST /android/swipe` | `{ normalized: true, fromX, fromY, toX, toY, durationMs }` |
| `POST /android/scroll` | `{ x, y, hScroll?, vScroll? }` normalized position and native wheel units (-16..16); scrcpy control only |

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

## File transfer

The panel's bottom toolbar adds a folder button that opens a draggable **文件传输**
floating window (closed with the panel, the window's ✕, or when the active device
switches). It browses `/sdcard` by default, supports parent/breadcrumb navigation and
switching to `/data/local/tmp`, shows hidden files on request, and rejects symbolic
links and non-regular files.

- **Upload**: pick multiple files or drag them onto the window; they upload to the
  current directory through a per-device queue. The panel shows browser→host progress,
  then an indeterminate "writing to phone" phase. Conflicts offer overwrite/skip per
  file; queued/running jobs can be cancelled, failed jobs retried. While the window is
  open it claims external file drags in the capture phase: only drops on the window
  upload, drops elsewhere are ignored, and the host's session drop mask/attachment
  intake is bypassed (so one drag cannot also attach a copy to the chat). Closing the
  window restores the host's normal drag-and-drop behavior.
- **Download**: files stream through `POST /android/files/download`. Chromium/Edge
  with the File System Access API prompt for a save location and stream directly to
  disk with progress/cancel. Other browsers fall back to an in-memory `Blob` download
  and reject files above 256 MiB with a browser hint.
- **Routes** (registered on the Harness web server with the same session + Host/Origin
  admission as the mirror): `POST /android/files/list` `{path, includeHidden?}`,
  `POST /android/files/upload?dir=...&name=...&overwrite=0|1` (raw request body), and
  `POST /android/files/download` `{path}` (binary response).
- **Agent tools**: `android_list_files`, `android_push_file`, `android_pull_file` use
  the same transfer engine. Host paths must resolve inside the Session working
  directory after `realpath`; remote paths must be under `fileRoots`. Overwrite is
  opt-in and the skill asks the user first. Transfers are pinned to the device active
  when the call starts and run one at a time per device without blocking the mirror or
  input tools.

Staging is atomic: uploads go to a hidden sibling `.dsh-part-*` file on the phone and
are renamed after size verification; downloads go to
`${DSH_HOME}/android-control/transfers/` (mode 0700, cleaned on startup and after each
request) before streaming or atomic host publication. Cancel/failure removes staging
files and never leaves a truncated target. Only regular files are supported (no
directory transfer, delete, rename, mkdir, resume, or APK installation), all operations
run as the shell user without root, and `transferMaxBytes` (default 2 GiB) /
`transferTimeoutMs` (default 30 min) bound each transfer.

## Prerequisites (one-time, per computer + phone)

1. **adb** (and optionally **ffmpeg**) available to the process running the DSH
   Host. Open the DSH Plugins page, select the `android-control` row of
   `dsh-android-control`, and set the adb/ffmpeg paths in its configuration
   (blank by default; saving applies immediately). A blank path falls back to
   `DSH_ANDROID_ADB` / `DSH_FFMPEG`, then `adb` / `ffmpeg` from the Host
   process `PATH` (not necessarily your interactive shell's; systemd, desktop
   launchers, and containers often have a different `PATH`). The plugin does
   not scan common SDK directories; a missing binary fails with
   `spawn adb ENOENT`.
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
  "tcpipPort": 5555,
  "ffmpegPath": "ffmpeg",
  "scrcpyMaxSize": 1080,
  "scrcpyBitRate": 8000000,
  "scrcpyMaxFps": 60,
  "streamMaxSize": 1080,
  "streamBitRate": 8000000,
  "streamMaxFps": 15,
  "streamTtlSeconds": 120,
  "fileRoots": ["/sdcard", "/data/local/tmp"],
  "transferMaxBytes": 2147483648,
  "transferTimeoutMs": 1800000
}
```

Environment overrides: `DSH_ANDROID_ADB`, `DSH_FFMPEG`, `DSH_ANDROID_SERIAL`,
`DSH_ANDROID_TRANSPORT`.

- `adbPath` and `ffmpegPath` resolve as: DSH plugin settings (`adbPath` /
  `ffmpegPath` in the `android-control` row configuration, live-reloaded) →
  `DSH_ANDROID_ADB` / `DSH_FFMPEG` → `config.json` → `adb` / `ffmpeg` on the
  Host process `PATH`. Leave the settings blank to use the environment
  variables.
- `transport: auto` prefers USB and falls back to Wi-Fi; `usb`/`wifi` are strict.
- `serial` pins the device when several are connected.
- `autoConnect` reconnects over Wi-Fi when no authorized device is present, and a
  30 s background `maintain()` restores every phone remembered in
  `state.endpoints` after an adb-server restart (remembered endpoint → configured
  endpoint → mDNS `_adb-tls-connect._tcp` services that name a known phone).
  A phone is judged on its own transports, so one phone on Wi-Fi never blocks
  the wireless fallback of another.
- `allowShell: false` removes the raw shell escape hatch.
- `fileRoots` lists the allowed remote directories (defaults to internal shared
  storage and `/data/local/tmp`); `transferMaxBytes` caps one file transfer and
  `transferTimeoutMs` caps one adb transfer. Reverse proxies must allow the upload
  body size, otherwise the route answers 413.

State lives in `${DSH_HOME}/android-control/` (`state.json`, optional screenshots
under `shots/`, transient transfer staging under `transfers/`).

## Paired Android app and dedicated HTTPS listener

The optional paired App device plane can be reached either through the normal
DSH web server / reverse proxy or, when the DSH host has no public domain
(including DSH Desktop), through a **dedicated HTTPS listener** opened by this
plugin. The listener is configured in the `android-control` row's Plugins-page
settings (`listenerEnabled` default `false`, `listeners` as explicit
`{address, port}` entries up to 16, and absolute `tlsCertPath` / `tlsKeyPath`
paths for a PEM certificate chain and key). Wildcard binds (`0.0.0.0`, `::`),
hostnames, duplicate entries and non-HTTPS listeners are rejected. Only the six
anonymous `/android/device/*` routes are served; DSH Web pages and
`/android/app/*` owner routes are 404 on this listener. The certificate must
cover every bound IP in its SAN, be currently valid, use a supported key
(RSA >= 2048, EC P-256/P-384/P-521 or Ed25519), and the private key file must
be unencrypted PEM with `0600` permissions on POSIX. The private key is read
from disk only and never appears in plugin config, logs or owner responses.

The "Settings → Android devices" page and the plugin settings page show the
listener endpoints, per-listener errors, SAN/validity, the DER SHA-256
certificate fingerprint and the SPKI SHA-256 public-key fingerprint (both
copyable), plus a reload/retry action. Owner-only status and reload routes are
`GET /android/app/listener` and `POST /android/app/listener/reload`; they live
only on the DSH main server.

The Helper app accepts an optional "server certificate public-key fingerprint"
field (leaf SPKI SHA-256, 64 hex characters, optional separators). Empty keeps
the existing system-CA behavior. When set, all pairing and session HTTP/WS
clients require the leaf certificate to match that pin, verify validity and
serverAuth EKU, and still enforce strict hostname verification; there is no
trust-all mode and user-installed CAs are not trusted implicitly. The pairing
confirmation dialog shows the TLS certificate fingerprint, SPKI fingerprint,
subject/SAN/validity and the DSH host identity fingerprint and requires an
explicit confirmation checkbox. The pin is stored encrypted with pending/paired
records; malformed stored pins fail closed. Renewing a certificate with the
same key needs only "reload certificate"; changing the key requires unpairing
and re-pairing after verifying the new fingerprint. For details see
[`docs/app-connection.md`](../docs/app-connection.md).

## Location

`android_location` reports the phone's physical location from the cached last-known
fix, or requests a fresh fix when `fresh: true` (or when no cached fix exists).
`timeoutMs` bounds the wait (1000–30000 ms, default 10000). Results include WGS84
`latitude`/`longitude`, `accuracyMeters`, `ageMs`, `fixTime`, `provider`, `source`
(`fresh` or `last-known`), and `mock`. A failed fresh request falls back to the cached
fix with `freshError` when one exists.

- **APP connection**: the helper app uses its normal Android runtime location
  permission (`ACCESS_FINE_LOCATION` / `ACCESS_COARSE_LOCATION`) and a `location`
  foreground service type. It requires the separate `location` scope granted by the
  DSH owner, accepted on the phone during pairing, and Location permission granted to
  the helper app ("授权定位权限"). It does not need the `shell` scope or Shizuku and
  never runs adb shell commands. Existing pairings can add `location` from DSH device
  permissions and the helper's "管理本机权限" without re-pairing; missing
  scope/permission yields a clear error.
- **adb connection**: a bundled probe jar is pushed to `/data/local/tmp` and run via
  `app_process` as the shell user (which already holds location grants). ColorOS 14
  redacts coordinates in `dumpsys location`, so the probe reads LocationManager
  directly instead.
- System Location must be on. Fresh fixes may activate GPS/network location and can
  time out indoors; coordinates are WGS84 with no reverse geocoding, and `mock: true`
  flags simulated locations. The `android-location` skill covers when to call, stale
  data, permissions and privacy; coordinates are not logged or persisted by the plugin.

## Notifications

`android_notify` pushes a notification to the phone's notification shade in APP
connection mode. `text` is required (non-empty, up to 2000 characters) and `title` is
optional (defaults to `DSH 通知`, up to 120 characters). The helper posts it on a
separate `DSH 代理通知` channel with expandable BigText; tapping opens the helper app,
and the user dismisses it normally.

- **APP connection**: requires the separate `notify` scope granted by the DSH owner,
  accepted on the phone during pairing, and Android notification permission
  (`POST_NOTIFICATIONS` on Android 13+, plus app/channel notifications not disabled).
  The helper app shows notification permission status and an "授权推送通知权限" button. It
  uses the app's native notification backend, never Shizuku or adb shell. Existing
  pairings can add `notify` from DSH device permissions and the helper's "管理本机权限"
  without re-pairing; missing scope/permission yields a clear error.
- **adb connection**: `android_notify` is not supported and returns a clear error.
- Notification title/body validation is enforced on both the Host and the helper; the
  body is sent only over the authenticated device channel and is not written to plugin
  logs or `state.json`.

### Reading notifications and automating tasks

The separate `notifications` scope (displayed as `读取通知`) is independent from
`notify` (`推送通知`). The helper declares a `NotificationListenerService` that the
user must enable in Android system notification-access settings; the helper shows
the status and an "打开通知使用权设置" button. There is no Shizuku or adb fallback.

- `android_notifications` `list` returns recent notifications held in memory by the
  Host (at most 100 entries / 15 minutes); `active` queries the current shade,
  including notifications posted before the helper started but still active.
  Dismissed history and notifications posted while disconnected are unavailable.
- Results include `serial` and `deviceInfo` (paired name, model, manufacturer,
  Android/helper versions, online). Notification-triggered Schedule observations
  carry a source `device` object with the same host-trusted identity.
- Notification items list available `images` (`smallIcon`, `largeIcon`, `picture`).
  By default the tool fetches up to `imageLimit` (default 4) bounded thumbnails via the
  binary `notifications.image` RPC and returns them as DSH image attachments
  (`includeImages: false` returns metadata only). Images are fetched only for
  notifications still in the active shade; custom RemoteViews and MessagingStyle
  embedded images are not extractable. Attachments are persisted by DSH like
  screenshot attachments; rule observations include image kinds but not image bytes.
- `android_notification_watch` creates rules bound to an existing active Schedule
  task (`schedule_create` first). Rules match by package allowlist plus optional
  title/text substrings and minimum interval, then submit an observation via
  `ctx.schedule.submit`. Rules are stored in
  `${DSH_HOME}/android-control/app-notification-rules.json` (0600) with only matching
  conditions, device id and task id; notification text is never persisted. Only new
  events received while connected trigger rules; pre-existing notifications are not
  replayed. Android 15 may redact OTP text and marks it `contentMayBeRedacted`. The
  Android helper app offers an optional Shizuku-gated AppOps grant (Android 15+, with a
  warning and two-step confirmation) that lets that helper package read sensitive
  notification content; it is not a DSH scope and does not change Host permissions.
- The Settings → Android devices page shows a "通知规则" section with each rule's
  name/description, source device, package/keyword/interval conditions, target Schedule
  task and prompt, last match/delivery error and delivery count. It supports pause/
  enable, delete, and creating a rule from an eligible device and active Schedule task
  without using the Agent tool. Only configuration and runtime counters are returned;
  notification bodies are never shown in this page.
- The helper filters its own notifications and sends bounded fields only (no image
  bytes, PendingIntents, actions or raw extras). Notification text stays in Host
  process memory; notification content is logged only into the target Schedule
  conversation when a rule delivers it. Requested images are bounded thumbnails
  returned on demand through the authenticated binary RPC.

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
- **Multi-touch** (pinch, two-finger rotate) is unavailable to the
  `android_*` tools and adb `input`. The web panel can inject it over a live
  video scrcpy control channel when a touch-capable browser supplies real
  multi-pointer events (up to 10 fingers), but not over adb, image mode, or
  with a desktop mouse/trackpad. Target apps must handle the gestures; agent
  tools should work around with double-tap zoom or in-app controls.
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
- **The dedicated HTTPS listener is off by default** and exposes only the App
  device endpoints. It has no HTTP fallback or trust-all mode; self-signed
  certificates must be pinned by SPKI SHA-256 in the Helper and managed by the
  owner (generation, renewal, key protection). Direct public binding lacks an
  edge proxy's DDoS protection, so bind only trusted LAN/Tailscale/VPN
  addresses.
- **Location is on demand only**: APP mode needs the updated helper APK, `location`
  accepted on both sides (existing pairings can add it without re-pairing), and the
  phone runtime Location permission; adb mode needs Location enabled and
  `app_process`. Fresh fixes may time out indoors; no reverse geocoding, background
  tracking, or coordinate logging.
- **Notifications are APP-mode only**: requires the updated helper APK, `notify`
  accepted on both sides (existing pairings can add it without re-pairing), and
  Android notification permission. Adb mode is unsupported; old helpers or missing
  permission return an error. No scheduled delivery, cancel/list history, or custom
  icon/action support; notifications stay in the shade until the user dismisses them.
- **Notification reading is live-only**: requires the updated helper APK,
  `notifications` accepted on both sides (existing pairings can add it without
  re-pairing), the system notification-access grant, and an online helper. Only the
  current shade and notifications posted while connected are available; removed or
  rebooted-away history cannot be read. Rules require an active Schedule task and the
  Schedule service; event delivery is throttled per rule and may drop observations
  when the task is busy/within the interval.
- **Scope changes do not re-pair**: DSH stores the Host-approved set and the helper
  stores the locally accepted set; the session uses their intersection. Each side can
  change its own set, including adding scopes after an app/plugin update; new scopes
  are never granted automatically. `hello-ack.hostScopes` carries the full Host grant
  so the helper can show "Host approved / local not accepted" or "waiting for DSH grant".
- **File transfer is file-only**: directories are browse/upload targets, not
  recursive transfers; no delete/rename/mkdir/resume; symbolic links and special
  files are rejected; only configured writable roots are reachable (no `/data/data`,
  SAF `content://` URIs, or cloud providers). Agent tool host paths stay inside the
  Session workspace. Downloads in browsers without the File System Access API are
  buffered in memory and capped at 256 MiB. The adb phase reports phases, not exact
  byte progress.
