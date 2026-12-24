#!/bin/bash
set -euo pipefail

CONTAINER_NAME="${PICTURE_OCR_NAS_CONTAINER:-picture-ocr-nas}"

if ! docker ps --format '{{.Names}}' | grep -qx "$CONTAINER_NAME"; then
  echo "容器 $CONTAINER_NAME 未运行，请先启动 picture_ocr 的 nas-api 服务。" >&2
  exit 1
fi

exec docker exec "$CONTAINER_NAME" python3 -u /app/nas_server.py generate-code
