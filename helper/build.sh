#!/usr/bin/env bash
# Compatibility entry point for older docs/scripts. The real build is Gradle:
#   ./helper/gradlew -p helper assembleDebug
# This script intentionally builds the debug variant with the .dev
# applicationId and never replaces the bundled production APK.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
./gradlew assembleDebug --console=plain "$@"
echo "Built helper/build/outputs/apk/debug/dsh-field-helper-debug.apk"
