# Bundled assets

`scrcpy-server-v5.0.1.jar` is the unmodified server component of
[scrcpy](https://github.com/Genymobile/scrcpy) v5.0.1, downloaded from the
official release:

<https://github.com/Genymobile/scrcpy/releases/download/v5.0.1/scrcpy-server-v5.0.1>

- License: Apache-2.0 (see <https://github.com/Genymobile/scrcpy/blob/master/LICENSE>)
- Size: 733930 bytes
- sha256: `764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536`

The plugin pushes this jar to `/data/local/tmp/dsh-android-control-scrcpy.jar`
on demand and starts it with `app_process`; scrcpy-server removes its own jar
when it starts, so every session pushes a fresh copy.

## Release-injected helper APK

`dsh-android-control-helper.apk` and `helper-manifest.json` are **not committed to git**.
They are injected into the npm package by the `Release Plugin` GitHub Actions workflow:
the workflow downloads the signed APK and manifest from the matching
`helper-v<version>` GitHub Release, verifies the signature, package metadata and
manifest sha256, and stages them here before `npm publish`. Local builds only create
the debug APK under `helper/build/outputs/apk/debug/`; download a signed APK from
GitHub Releases for manual installation.

## Bundled location probe

`dsh-location-probe.jar` is built from this repository's
`tools/java/LocationProbe.java` by `node tools/build-location-probe.mjs`
(JDK 8 target, Android SDK 35 `android.jar`, d8 `--min-api 26`). It is pushed
to `/data/local/tmp/dsh-android-control-location.jar` only on the adb path and
executed with `app_process` as the shell user to read LocationManager state;
APP-mode location goes through the helper app's own Android location
permission and never uses this jar.

- License: GPL-3.0-or-later (same as this repository)
- Size: 5714 bytes
- sha256: `2559230b016db1291bf8688f0b92a48fe0b63a02e845b55ca68ef515010d788d`
