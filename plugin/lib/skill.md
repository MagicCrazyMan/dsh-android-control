# Android phone control

Drive a physical Android phone over adb (USB or Wi-Fi) with the `android_*` tools.
Alternatively, a paired helper App can expose the phone in APP mode without adb.
The adb path runs as the device shell user: no root, no on-device agent.

## Observe → act → verify

1. `android_screenshot` shows the current screen.
2. Choose one action: `android_tap`, `android_swipe`, `android_key`, `android_text`, `android_app`.
3. Take another screenshot (or `android_ui` dump) before the next decision.

Never chain several blind taps from one screenshot. Apps animate, dialogs appear, and
a wrong tap changes the state the rest of the plan depends on.

## Fast repeated screenshots (video frame buffer)

For multi-step tasks with several screenshots, or when screenshot latency matters, call
`android_stream` with `action: "start"` first. It keeps a headless H.264 stream alive and
caches the latest GOP on the host; no video is sent to the model. While it is active,
`android_screenshot` with the default `source: "auto"` returns a decoded video frame
without adb. If the buffer is unavailable it falls back to adb; pass `source: "adb"` for
a fresh lossless screencap and foreground/lock/FLAG_SECURE metadata.

Buffered frames are lossy and use the scrcpy stream resolution (often smaller than the
physical display), and they are not auto-woken. Use `source: "adb"` when the screen is
off/locked, metadata matters, or exact pixels are required. Coordinates still scale from
`imageWidth`/`imageHeight` to `deviceWidth`/`deviceHeight`.

The buffer uses a dedicated H.264 stream with its own stream settings, independent of the
browser panel's H.265/H.264, audio, resolution and frame-rate choices.

Call `android_stream` `action: "stop"` when finished; the buffer expires after 120
seconds without use by default. `action: "status"` reports readiness, stream dimensions,
codec and frame age.

If a call fails, run `android_status` and then `android_connect` with `action: "list"`
before retrying.

## Multiple phones

- Several phones can be connected at once (USB and/or Wi-Fi). They are grouped by
  `ro.serialno`, and exactly one of them is active for the `android_*` tools; switch it
  from the panel's 📱 button when a call hits the wrong device.
- Each phone remembers its own wireless endpoint (`state.json` → `endpoints`) and the
  plugin restores them in the background after an adb-server restart. `android_connect`
  with `action: "reconnect"` re-establishes them on demand.
- `reconnect` only reports success when a **Wi-Fi** transport actually came up: a USB
  cable never counts. If it fails, the phone is off the network or Wireless debugging is
  off — not "already connected".

### APP-mode devices

- APP mode is native-first with optional Shizuku. Location, Agent notifications,
  notification reading,
  accessibility UI/fields, text replacement, single-finger tap/swipe, back/home/recents,
  volume, app list/launch, device size, Android 11+ accessibility screenshots and
  shared-storage files work with the helper's own Android permissions and no Shizuku.
- Shizuku is needed only for scrcpy video/audio/control, clipboard sync, keyboard input/key
  injection/ADBKeyboard, force-stopping apps, power/brightness/stay-awake/headless
  controls, file paths outside shared storage, and shell commands. If the helper has not
  authorized Shizuku, those operations return a clear reason instead of using adb; ask
  the user to authorize Shizuku or use the native equivalent.
- APP-mode fields are read through the helper accessibility service. Native text editing
  needs both `observe` and `input` scopes plus an enabled accessibility service; when a
  field cannot be edited that way, only an authorized Shizuku/ADBKeyboard fallback works.
- On APP devices without Shizuku, the plugin does not automatically wake the screen.
  If `android_status` or a screenshot reports the screen off/locked, ask the user to wake
  it rather than retrying.

The human can also watch, tap and drag the phone from the Harness live panel (bottom-right
button). If the screen changes between your calls, take a fresh screenshot instead of
assuming your last action was lost.

## Coordinates

- Screenshot coordinates are **image pixels of the last `android_screenshot`**, not the
  physical display. The result states `imageWidth`/`imageHeight` and
  `deviceWidth`/`deviceHeight`; the tools scale your point to the physical display.
- Prefer `android_tap` with `element: "n3"` when `android_ui` gave you an id: element
  centers are exact and do not depend on reading the image correctly.
- Pass `device: true` only when you computed a point from the physical resolution
  reported by `android_status`.
- The Web panel's clicks are normalized and handled by the plugin; nothing in the
  `android_*` tools changes because of it.
- Swipes: 100–300 ms scrolls (lists, feeds), 600–1200 ms drags (sliders, cards).
- The status/navigation bars are part of the image; a tap at y=0 will hit the status bar.

## UI tree vs vision

`android_ui` returns clickable/editable/scrollable nodes with text, bounds, center and an
id. Call it when:
- the screen is text-heavy (settings, forms, lists) and you need exact labels;
- you must fill several fields;
- the screenshot looks correct but a tap did nothing (the real hit target may differ).

Vision (screenshot) is better for: images, canvas/game surfaces, checking visual state,
and screens where the UI tree is noisy. The dump costs 1–3 s; a screenshot is ~0.3–0.6 s.
`uiautomator` can fail while an animation runs — retry after a short pause.

## Text input

- `android_text` types into the **currently focused field**: tap the field first.
- Unicode (Chinese, emoji) works through the ADBKeyboard IME on adb devices, which must
  be installed (the plugin reports `adbKeyboardInstalled` in `android_status`). On APP
  devices with accessibility, Unicode is written directly to the focused field without
  Shizuku; otherwise it needs authorized Shizuku plus ADBKeyboard.
- `\n` presses Enter between lines; in chat apps that sends the message.
- `clear: true` replaces the field content instead of appending.
- If nothing appears, the field is not focused or the screen is not editable: take a
  screenshot and check for a keyboard or a focused cursor.

## Screen state

- adb calls auto-wake the phone before acting. They also dismiss a non-secure keyguard and
  clear the ColorOS charge animation / "USB used for" sheet, which otherwise cover the
  screen right after a boot or a replug. APP calls auto-wake only when Shizuku is
  authorized; without Shizuku the user must wake the phone.
- A secure PIN/password cannot be dismissed from adb. When the phone is still locked,
  `android_screenshot` returns `locked: true` — ask the user to unlock it instead of
  retrying blindly.
- `android_screen` `headless` tries to keep the display composed at minimum brightness.
  The result's `dimmed` field says whether this ROM honored it; ColorOS 14 usually
  refuses, in which case the phone simply sleeps between calls and each call wakes it.
- `android_screen` `sleep` really turns the display off; screenshots return a black frame
  until something wakes the phone.

## Apps and intents

- `android_app` with `launch` takes a package name (`com.android.settings`). Find names
  with `action: "list"`; `all: true` includes system apps.
- `android_app` with `current` reports the foreground activity — use it to confirm that a
  launch or a deep link actually landed.
- `android_shell` is the escape hatch for intents, `settings get/put`, `dumpsys` and app
  specific commands. Do not use it for taps or text when the dedicated tools fit: those
  keep coordinate mapping and IME handling consistent.

## Location

- `android_location` returns the phone's physical location (last-known or fresh) with
  accuracy, age and provider. Use it only when the task depends on where the phone is;
  the `android-location` skill covers staleness, fresh-fix timeouts, APP-mode `location`
  scope/permission handling and privacy. Do not use shell commands to obtain location.

## Notifications

- `android_notify` pushes one title/text notification to the phone notification shade.
  It works only in APP connection mode: it requires a paired APP device with the `notify`
  scope and the helper app's Android notification permission. It never uses adb shell or
  Shizuku, and adb mode is not supported.
- Use it only when the user asks you to notify them or the task explicitly requires a
  phone notification. Do not use it for progress chatter or sensitive content the user
  did not ask to display; notifications stay in the shade until the user dismisses them.
- `text` is required and `title` defaults to `"DSH 通知"`. If notification permission is
  missing, ask the user to open the helper app on the phone, allow notifications (or tap
  "授权推送通知权限"), then retry. If the `notify` scope is missing, ask the user to
  enable it for this device in DSH and in the helper app under "管理本机权限"; an
  existing pairing does not need to be re-created after updating the helper and Host.
- Pushing notifications (`notify` scope, "推送通知") and reading notifications
  (`notifications` scope, "读取通知") are independent grants. Reading requires the user
  to enable the helper's notification access in Android system settings; it does not use
  Shizuku and does not work in adb mode.
- `android_notifications` has two actions: `list` returns recent notifications received
  in memory by the Host while the helper was connected; `active` asks the phone for the
  current notification shade snapshot, including notifications posted before the helper
  started but still active. Dismissed history is not available, and notifications posted
  while the helper was disconnected are not replayed. Notification content is sensitive:
  never repeat it beyond what the task needs, and never write it to disk or logs.
- Each notification item carries an `images` list (`smallIcon`, `largeIcon`, `picture`).
  `android_notifications` attaches available thumbnails by default (`includeImages:
  true`, `imageLimit` default 4), prioritising pictures, then large icons, then small
  icons. These become DSH image attachments (persisted attachments, like screenshots);
  pass `includeImages: false` when only metadata is needed. Images are only fetchable
  while the notification is still in the active shade; custom RemoteViews and
  MessagingStyle embedded images are not extractable. Rule observations include the
  image-kind list but never image bytes.
- `android_notifications` results include `serial` and `deviceInfo` (paired name, model,
  manufacturer, Android/helper versions, online); notification-triggered Schedule
  observations include the source `device` object as well as `deviceId`. Use this to
  tell which phone a notification came from instead of guessing from package names.
- `android_notification_watch` creates, lists and deletes notification-triggered rules.
  A rule targets an existing active Schedule task (created with `schedule_create`) and
  delivers matching notifications as Schedule source observations to that task's
  conversation. Rules only fire for notifications received while connected; they never
  replay pre-existing active notifications. Use explicit `packages` and optional title/text
  substrings; keep `includeText: false` when only the title is needed.
- If reading fails with notification access missing, ask the user to open the helper app
  and enable 通知使用权 (notification access). If the scope is missing, ask the user to
  enable 读取通知 in DSH and in the helper's 管理本机权限; an existing pairing does not need
  to be re-created.

## Files

- `android_list_files` lists a directory; `android_pull_file` copies a phone file into the
  Session workspace; `android_push_file` copies a workspace file to the phone. List first
  when you do not already know the exact remote path.
- Only regular files are transferred. Directories are browsing/upload targets, not
  recursive transfers: archive a directory on the host first. Symbolic links are rejected.
- Remote paths must be absolute and inside the configured writable roots (`/sdcard` and
  `/data/local/tmp` by default). The shared-storage alias `/sdcard` maps to
  `/storage/emulated/0`. The destination's parent directory must already exist.
- Host paths stay inside the Session working directory; relative paths resolve against it.
  `android_pull_file` without `localPath` writes to the remote filename in that directory.
- Ask the user before setting `overwrite: true` or replacing any existing file. Nothing is
  deleted or renamed by these tools.
- Transfers are pinned to the phone that was active when the call started and run one at
  a time per phone; they do not block screenshots or panel controls. Large transfers can
  take minutes and count against the configured transfer timeout.

## Limits

- Apps with `FLAG_SECURE` (banking, DRM video, some password managers) capture as a black
  image; this cannot be bypassed without root.
- Multi-touch (pinch zoom, two-finger rotate) is not available through these
  tools: `input` only sends single-pointer gestures. The web panel can inject it
  over a live video scrcpy control channel from a touch-capable browser, but
  agents still cannot send it through these tools. Work around with double-tap
  zoom or in-app controls.
- Screenshot and UI dumps see the current display only; split-screen and floating windows
  may report elements outside the visible area.
- Text fields in some WebViews ignore broadcast input; tap the field, wait for the cursor,
  then retry. As a last resort use `android_shell` with `input text` (ASCII only).
- On adb devices, `android_text` leaves the ADBKeyboard IME selected, so the phone has no
  soft keyboard afterwards. The user can switch back manually in Settings; do not switch
  it for them unless the task requires it. APP-mode native text editing does not switch
  the IME.

## Safety

- Confirm with the user before payments, sending messages to real people, deleting data,
  uninstalling apps, changing passwords, or disabling Developer options / USB debugging
  (that would cut the agent's own connection).
- Do not accept permission or privacy dialogs on the user's behalf unless the task
  clearly requires it.
- The device may be someone's daily phone: minimize side effects, close the apps you
  opened when finished, and leave the screen state as you found it when practical.
