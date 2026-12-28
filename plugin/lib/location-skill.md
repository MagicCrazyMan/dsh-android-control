# Android phone location

Use `android_location` only when the task actually depends on where the phone
physically is (for example weather, nearby places, local time, or "where is my
phone"). Do not call it merely to enrich unrelated answers, and do not poll it
in the background. The phone's location is not necessarily the user's current
location.

## When and how to call

- Start with `android_location` and no arguments. It returns the freshest
  cached last-known fix when one exists; when no cached fix exists it attempts
  a fresh fix automatically.
- Check `source`, `ageMs`, `accuracyMeters`, `provider` and `mock`.
  A fix older than a few minutes (for example `ageMs` over 300000) may be stale.
  If the user asks for the current location, or the result is stale or too
  coarse for the task, call again with `fresh: true`.
- `timeoutMs` bounds the fresh wait (1000–30000 ms, default 10000). A fresh
  request may take several seconds and can still fail indoors; do not retry
  repeatedly in a loop. One or two attempts with a clear explanation is enough.
- If `fresh: true` fails but a cached fix exists, the result still has
  `source: "last-known"` and a `freshError`. Tell the user the returned
  position is the older cached fix.
- Coordinates are WGS84 decimal degrees. `accuracyMeters` is the uncertainty
  radius in metres; `provider` is typically `fused`, `gps` or `network`.
- `mock: true` means the location is being simulated/spoofed by another app or
  developer setting. Mention that instead of presenting it as a real fix.
- This tool does not reverse-geocode or look up addresses. Do not invent an
  address from coordinates; describe coordinates or use only information the
  task actually provides.

## Connection modes and permissions

- **APP connection**: the helper app reads location through the normal Android
  runtime location permission. It needs all three:
  1. the DSH owner granted the separate `location` scope to the device;
  2. the phone user accepted `location` locally when pairing;
  3. the helper app has Android Location permission (precise or approximate).
  It does not need the `shell` scope and does not use Shizuku or adb shell.
  If permission is missing, ask the user to open the DSH helper app on the phone
  and tap "授权定位权限", choose "使用应用时允许" (precise is better; approximate
  still works with lower accuracy), keep system Location on, then retry.
  If the helper app is old or the scope was never granted, ask the user to
  update the helper APK and re-pair with the `location` capability.
- **adb connection**: no phone-side app grant is involved, but Location must be
  switched on and the active transport must be adb. The result's `serial` and
  `transport` say which device answered; use `android_status` / `android_connect`
  if the wrong phone is active.
- If the helper app cannot answer because the scope or permission is missing,
  do not work around it by granting or using the `shell` scope or by running
  shell commands yourself.

## Failures

- **Location disabled** (error mentions Location is disabled / smart location
  off): ask the user to turn on system Location. Do not toggle system settings
  silently.
- **Location permission required**: ask the user to grant Location to the
  helper app (APP mode) as described above.
- **No fix / timeout**: system Location may be on but there is no recent fix.
  Ask the user to open a maps/weather app briefly or move near a window/outdoors,
  then retry with `fresh: true` and a larger `timeoutMs`. Indoors GPS alone may
  not lock; network/fused fixes may still work.
- **Scope missing / old helper**: the phone or host does not have the
  `location` capability yet. Ask the user to update the helper and re-pair; do
  not fall back to shell commands.

## Privacy and safety

- Read the location only for the requested task, not proactively.
- Prefer the least precise description that answers the user; avoid repeating
  exact coordinates in prose unless they are needed.
- Do not send coordinates to third parties or external services unless the task
  requires it.
- A fresh request may briefly activate GPS/network location and show the
  system location indicator; avoid unnecessary fresh calls.
- Never change system location settings, app permissions, or pairing scopes on
  the user's behalf without their confirmation.
