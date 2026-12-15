#!/usr/bin/env bash
# Build the optional DSH field-helper APK with a normal Android SDK.
#
# Environment:
#   ANDROID_HOME / ANDROID_SDK_ROOT  Android SDK root (platforms + build-tools)
#   ANDROID_BUILD_TOOLS              direct path to build-tools/<version>
#   ANDROID_PLATFORM_JAR             direct path to platforms/android-34/android.jar
#   OUT                              output APK path
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
BUILD="$ROOT/.build"
SIGNING_DIR="${SIGNING_DIR:-$ROOT/.signing}"
OUT="${OUT:-$ROOT/../plugin/assets/dsh-field-helper.apk}"

SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"
BT="${ANDROID_BUILD_TOOLS:-}"
JAR="${ANDROID_PLATFORM_JAR:-}"
if [ -z "$BT" ] && [ -n "$SDK" ]; then
    BT="$(ls -d "$SDK"/build-tools/* 2>/dev/null | sort -V | tail -1)"
fi
if [ -z "$JAR" ] && [ -n "$SDK" ]; then
    JAR="$(ls -d "$SDK"/platforms/android-34* 2>/dev/null | head -1)/android.jar"
fi
if [ -z "$BT" ] || [ -z "$JAR" ] || [ ! -f "$JAR" ]; then
    echo "Android SDK not found. Set ANDROID_HOME (with platforms/android-34 and build-tools) or ANDROID_BUILD_TOOLS + ANDROID_PLATFORM_JAR." >&2
    exit 1
fi
for tool in aapt2 d8 zipalign apksigner; do
    if [ ! -x "$BT/$tool" ]; then
        echo "Missing build tool: $BT/$tool" >&2
        exit 1
    fi
done

rm -rf "$BUILD"
mkdir -p "$BUILD/gen" "$BUILD/classes" "$BUILD/dex"
mkdir -p "$SIGNING_DIR"

"$BT/aapt2" compile --dir "$ROOT/res" -o "$BUILD/res.zip"
"$BT/aapt2" link \
    -o "$BUILD/base.apk" \
    -I "$JAR" \
    --manifest "$ROOT/AndroidManifest.xml" \
    -R "$BUILD/res.zip" \
    --auto-add-overlay \
    --java "$BUILD/gen" \
    --min-sdk-version 26 \
    --target-sdk-version 34 \
    --version-code 1 \
    --version-name 1.0

find "$ROOT/src" "$BUILD/gen" -name '*.java' > "$BUILD/sources.txt"
javac -encoding UTF-8 -source 8 -target 8 -Xlint:-options \
    -bootclasspath "$JAR" \
    -d "$BUILD/classes" \
    @"$BUILD/sources.txt"

jar cf "$BUILD/classes.jar" -C "$BUILD/classes" .
"$BT/d8" --lib "$JAR" --min-api 26 --output "$BUILD/dex" "$BUILD/classes.jar"
zip -q -j "$BUILD/base.apk" "$BUILD/dex/classes.dex"
"$BT/zipalign" -f 4 "$BUILD/base.apk" "$BUILD/aligned.apk"

KEYSTORE="$SIGNING_DIR/debug.keystore"
if [ ! -f "$KEYSTORE" ]; then
    keytool -genkeypair -keystore "$KEYSTORE" -storepass android -keypass android \
        -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
        -dname "CN=DSH Field Helper,O=DSH,C=CN" >/dev/null 2>&1
fi
mkdir -p "$(dirname "$OUT")"
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android \
    --ks-key-alias androiddebugkey --v4-signing-enabled false --out "$OUT" "$BUILD/aligned.apk"
echo "Built $OUT"
