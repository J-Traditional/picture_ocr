#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

SDK="${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}"
BT="$SDK/build-tools/35.0.0"
AJ="$SDK/platforms/android-35/android.jar"
[ -x "$BT/aapt2" ] || { echo "缺少 Android SDK build-tools：$BT" >&2; exit 1; }
[ -f "$AJ" ] || { echo "缺少 Android platform：$AJ" >&2; exit 1; }

VERSION_CODE=7
VERSION_NAME="1.5.0"
RELEASE_NOTES="${APK_RELEASE_NOTES:-支持相册多选批量上传、上传前预览与已上传照片缩略图预览；自动检测应用更新并应用内安装。}"

SIGNING_FILE="${PICTURE_OCR_SIGNING_FILE:-signing.properties}"
if [ ! -f "$SIGNING_FILE" ]; then
  if [ -n "${PICTURE_OCR_SIGNING_FILE:-}" ] || [ -e picture-ocr-mobile.keystore ]; then
    echo '找不到指定的签名配置，请检查原签名文件。' >&2
    exit 1
  fi
  PASS="$(python3 -c 'import secrets;print(secrets.token_urlsafe(18))')"
  keytool -genkeypair -keystore picture-ocr-mobile.keystore -alias pictureocr -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$PASS" -keypass "$PASS" \
    -dname "CN=Picture OCR Mobile, OU=Mobile, O=Local, L=Local, ST=Local, C=CN" >/dev/null 2>&1
  printf 'KEYSTORE=picture-ocr-mobile.keystore\nALIAS=pictureocr\nSTOREPASS=%s\n' "$PASS" > signing.properties
  chmod 600 picture-ocr-mobile.keystore signing.properties
fi
PASS="$(grep '^STOREPASS=' "$SIGNING_FILE" | cut -d= -f2-)"
ALIAS="$(grep '^ALIAS=' "$SIGNING_FILE" | cut -d= -f2-)"
KEYSTORE="$(grep '^KEYSTORE=' "$SIGNING_FILE" | cut -d= -f2-)"
[ -f "$KEYSTORE" ] || { echo '找不到原签名密钥。' >&2; exit 1; }

rm -rf build
mkdir -p build/gen build/classes build/dex
"$BT/aapt2" compile --dir res -o build/res.zip
"$BT/aapt2" link -o build/app-unsigned.apk -I "$AJ" \
  --manifest AndroidManifest.xml build/res.zip \
  --java build/gen --min-sdk-version 24 --target-sdk-version 35 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME"
javac --release 17 -cp "$AJ" -d build/classes $(find src build/gen -name '*.java')
"$BT/d8" --lib "$AJ" --output build/dex $(find build/classes -name '*.class')
( cd build/dex && zip -q -j ../app-unsigned.apk classes.dex )
"$BT/zipalign" -f 4 build/app-unsigned.apk build/app-aligned.apk
SIGN_PASS="$PASS" "$BT/apksigner" sign --ks "$KEYSTORE" --ks-key-alias "$ALIAS" \
  --ks-pass env:SIGN_PASS --key-pass env:SIGN_PASS \
  --out picture-ocr-mobile.apk build/app-aligned.apk
"$BT/apksigner" verify --verbose picture-ocr-mobile.apk >/dev/null
APK_PATH="$(pwd)/picture-ocr-mobile.apk"
echo "APK 已生成：$APK_PATH"

# 发布到 picture_ocr Web 静态目录，并生成自动更新版本清单
PUBLIC_DIR="${PICTURE_OCR_PUBLIC_DIR:-$(cd "$(dirname "$0")/.." && pwd)/public}"
if [ -d "$PUBLIC_DIR" ]; then
  cp -f "$APK_PATH" "$PUBLIC_DIR/picture-ocr-mobile.apk"
  chmod 644 "$PUBLIC_DIR/picture-ocr-mobile.apk"
  rm -f "$PUBLIC_DIR/picture-ocr-mobile.zip"
  ( cd "$PUBLIC_DIR" && zip -q -j picture-ocr-mobile.zip picture-ocr-mobile.apk && chmod 644 picture-ocr-mobile.zip )
  SHA256="$(sha256sum "$APK_PATH" | awk '{print $1}')"
  SIZE="$(stat -c '%s' "$APK_PATH")"
  VERSION_CODE="$VERSION_CODE" VERSION_NAME="$VERSION_NAME" SHA256="$SHA256" SIZE="$SIZE" RELEASE_NOTES="$RELEASE_NOTES" python3 -I - "$PUBLIC_DIR/picture-ocr-mobile-version.json" <<'PYEOF'
import json, os, sys
payload = {
    "versionCode": int(os.environ["VERSION_CODE"]),
    "versionName": os.environ["VERSION_NAME"],
    "apkUrl": "picture-ocr-mobile.apk",
    "size": int(os.environ["SIZE"]),
    "sha256": os.environ["SHA256"],
    "notes": os.environ["RELEASE_NOTES"],
}
open(sys.argv[1], "w", encoding="utf-8").write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
PYEOF
  cp -f "$PUBLIC_DIR/picture-ocr-mobile-version.json" "$(pwd)/picture-ocr-mobile-version.json"
  chmod 644 "$PUBLIC_DIR/picture-ocr-mobile-version.json" "$(pwd)/picture-ocr-mobile-version.json"
  echo "已同步到 Web 静态目录：$PUBLIC_DIR"
fi
