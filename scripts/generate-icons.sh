#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SOURCE_ICON="$PROJECT_DIR/assets/branding/s3finder-icon.png"
OUTPUT_DIR="$PROJECT_DIR/build/icons"
TASK_TMP="$(mktemp -d)"
ICONSET_DIR="$TASK_TMP/s3finder.iconset"

cleanup() {
  rm -rf "$TASK_TMP"
}
trap cleanup EXIT

mkdir -p "$OUTPUT_DIR" "$ICONSET_DIR"

resize_png() {
  local size="$1"
  local output="$2"
  sips -z "$size" "$size" "$SOURCE_ICON" --out "$output" >/dev/null
}

for size in 16 32 64 128 256 512 1024; do
  resize_png "$size" "$OUTPUT_DIR/s3finder-${size}.png"
done

cp "$OUTPUT_DIR/s3finder-16.png" "$ICONSET_DIR/icon_16x16.png"
cp "$OUTPUT_DIR/s3finder-32.png" "$ICONSET_DIR/icon_16x16@2x.png"
cp "$OUTPUT_DIR/s3finder-32.png" "$ICONSET_DIR/icon_32x32.png"
cp "$OUTPUT_DIR/s3finder-64.png" "$ICONSET_DIR/icon_32x32@2x.png"
cp "$OUTPUT_DIR/s3finder-128.png" "$ICONSET_DIR/icon_128x128.png"
cp "$OUTPUT_DIR/s3finder-256.png" "$ICONSET_DIR/icon_128x128@2x.png"
cp "$OUTPUT_DIR/s3finder-256.png" "$ICONSET_DIR/icon_256x256.png"
cp "$OUTPUT_DIR/s3finder-512.png" "$ICONSET_DIR/icon_256x256@2x.png"
cp "$OUTPUT_DIR/s3finder-512.png" "$ICONSET_DIR/icon_512x512.png"
cp "$OUTPUT_DIR/s3finder-1024.png" "$ICONSET_DIR/icon_512x512@2x.png"

iconutil -c icns "$ICONSET_DIR" -o "$OUTPUT_DIR/s3finder.icns"
sips -s format ico "$OUTPUT_DIR/s3finder-256.png" --out "$OUTPUT_DIR/s3finder.ico" >/dev/null

echo "Generated S3Finder icons in $OUTPUT_DIR"
