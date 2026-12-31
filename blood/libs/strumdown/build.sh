#!/bin/sh
# Usage: sh build.sh /absolute/path/to/empty/output
set -eu
cd "$(dirname "$0")"
out=${1:?pass an external build directory}
mkdir -p "$out"
out=$(cd "$out" && pwd -P)
export BLOOD_DB=${BLOOD_DB:-"$out/store"}
export BLOOD_CACHE_DIR=${BLOOD_CACHE_DIR:-"$out/cache"}
export BLOOD_PKG_CACHE=${BLOOD_PKG_CACHE:-"$out/pkg"}
case "$(blood --version)" in
  "blood 0.0.28 "*) ;;
  *) echo "Use Blood 0.0.28" >&2; exit 1 ;;
esac
lib=strumdown
case "$(uname -s)" in
  Darwin) shared=dylib ;;
  Linux) shared=so ;;
  *) echo "Native integration supports macOS and Linux" >&2; exit 1 ;;
esac
blood pkg fetch
blood load .
blood build "$lib" --release --emit cdylib --emit-header "$out/$lib.h" \
  --rt-prefix "${lib}_rt" -o "$out/lib$lib.$shared"
blood build "$lib" --release --emit staticlib --emit-header "$out/$lib-static.h" \
  --rt-prefix "${lib}_rt" -o "$out/lib$lib.a"
blood build "$lib" --release --target wasm32-unknown-unknown --emit cdylib -o "$out/$lib.wasm"
