#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$APP_DIR/.." && pwd)"
DIST_DIR="$ROOT_DIR/dist"
OUT_APK="$DIST_DIR/Cantor-android-v1.0.0.apk"

BUILD_ONLY=0
INSTALL_ONLY=0
PAIR_URL=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --build-only) BUILD_ONLY=1; shift ;;
    --install-only) INSTALL_ONLY=1; shift ;;
    --pair-url) PAIR_URL="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done

mkdir -p "$DIST_DIR"

if [[ "$INSTALL_ONLY" -eq 0 ]]; then
  cd "$APP_DIR"
  if [[ -x "./gradlew" ]]; then
    ./gradlew assembleRelease
  elif command -v gradle >/dev/null 2>&1; then
    gradle assembleRelease
  else
    echo "[ERROR] Neither ./gradlew nor gradle found. Open android-app in Android Studio or install Gradle + JDK 17." >&2
    exit 1
  fi
  SRC_APK="$APP_DIR/app/build/outputs/apk/release/app-release.apk"
  cp -f "$SRC_APK" "$OUT_APK"
  echo "[OK] APK exported to: $OUT_APK"
fi

if [[ "$BUILD_ONLY" -eq 0 ]]; then
  if ! command -v adb >/dev/null 2>&1; then
    echo "[INFO] adb not found; transfer $OUT_APK to your Android phone and tap to install."
    exit 0
  fi
  DEVICE="$(adb devices | awk 'NR>1 && $2=="device"{print $1; exit}')"
  if [[ -z "$DEVICE" ]]; then
    echo "[INFO] No USB Android device detected. Enable USB Debugging and run: ./android-app/build-and-install.sh --install-only"
    exit 0
  fi
  echo "[INFO] Installing to Android device ($DEVICE)..."
  adb -s "$DEVICE" install -r "$OUT_APK"
  if [[ -n "$PAIR_URL" ]]; then
    adb -s "$DEVICE" shell am start -n com.looma.remote/.MainActivity --es pairUrl "$PAIR_URL"
  else
    adb -s "$DEVICE" shell am start -n com.looma.remote/.MainActivity
  fi
  echo "[DONE] Cantor installed on Android!"
fi
