# Bundled scrcpy server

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
