#!/usr/bin/env bash
# 构建 Windows 原生库 → lib/Windows.dll
# 本机 MSVC 环境需要额外设置 INCLUDE/LIB/PATH（见下）；CI 用标准 runner 无需这段。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [ -f /c/Users/Admin/.workbuddy-ai/tmp/msvclink.sh ]; then
  # shellcheck disable=SC1091
  . /c/Users/Admin/.workbuddy-ai/tmp/msvclink.sh
fi

# 本机 cargo 带 target-router，产物目录由 cargo metadata 决定，不要硬编码。
cargo build --release --manifest-path native/Cargo.toml
TARGET_DIR="$(cargo metadata --no-deps --format-version 1 --manifest-path native/Cargo.toml | python -c 'import sys,json; print(json.load(sys.stdin)["target_directory"])')"
cp "$TARGET_DIR/release/otools_kurocat_native.dll" lib/Windows.dll
ls -lh lib/Windows.dll
