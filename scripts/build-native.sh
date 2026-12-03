#!/usr/bin/env bash
# 构建**当前平台**的原生库，落到宿主约定的 lib/<Platform>.<ext>：
#   macOS → lib/macOS.dylib，Linux → lib/Linux.so，Windows → lib/Windows.dll
#
# 宿主只加载与平台同名的那一个文件（见 src-tauri/platform/native_plugins/core.rs
# 的 platform_lib_name），所以本地想验证某个平台就必须生成对应文件名；
# 发布包里三平台齐全由 .github/workflows/release-plugin.yml 的 matrix 负责。
#
# 本机 MSVC 环境需要额外设置 INCLUDE/LIB/PATH（见下）；CI 用标准 runner 无需这段。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

case "$(uname -s)" in
  Darwin)
    OUT="lib/macOS.dylib"
    BUILT="libotools_kurocat_native.dylib"
    ;;
  Linux)
    OUT="lib/Linux.so"
    BUILT="libotools_kurocat_native.so"
    ;;
  MINGW*|MSYS*|CYGWIN*)
    OUT="lib/Windows.dll"
    BUILT="otools_kurocat_native.dll"
    if [ -f /c/Users/Admin/.workbuddy-ai/tmp/msvclink.sh ]; then
      # shellcheck disable=SC1091
      . /c/Users/Admin/.workbuddy-ai/tmp/msvclink.sh
    fi
    ;;
  *)
    echo "不支持的系统：$(uname -s)" >&2
    exit 1
    ;;
esac

# 本机 cargo 可能带 target-router，产物目录由 cargo metadata 决定，不要硬编码。
cargo build --release --manifest-path native/Cargo.toml
TARGET_DIR="$(cargo metadata --no-deps --format-version 1 --manifest-path native/Cargo.toml | python3 -c 'import sys,json; print(json.load(sys.stdin)["target_directory"])')"
mkdir -p lib
cp "$TARGET_DIR/release/$BUILT" "$OUT"
ls -lh "$OUT"
