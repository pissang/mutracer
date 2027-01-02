#!/usr/bin/env bash
# Emscripten 7.0.5. Compile just the geometric kernel and the procedural API.
set -euo pipefail
cd "$(dirname "$0")"
revision=dfa51cad871bfa3c50f9e6d822d67ddcb65f9d25
root=${1:-../../.cache/usd-brep/$revision}
if [[ ! -f "$root/source/SMLib/inc/SmSurface.h" && $# == 0 ]]; then
  git init -q "$root"
  git -C "$root" fetch --depth 1 https://github.com/NVIDIA-Omniverse/usd-brep.git "$revision"
  git -C "$root" checkout --detach FETCH_HEAD
fi
test "$(git -C "$root" rev-parse HEAD)" = "$revision" || { echo "Expected $revision" >&2; exit 1; }
git -C "$root" diff --quiet HEAD -- source/SMLib source/SM_API
cmp "$root/LICENSE" LICENSE.txt
export src="$(cd "$root/source" && pwd)"
out=$(mktemp -d)
export out
trap 'find "$out" -name "*.o" -delete; rmdir "$out"' EXIT
printf '%s\0' "$src"/{SMLib,SM_API}/src/*.cpp | xargs -0 -P "${JOBS:-8}" -n 1 bash -ec '
  name=$(basename "$0" .cpp)
  dir=$(basename "$(dirname "$(dirname "$0")")")
  em++ -std=c++17 -Oz -w -I"$src/$dir/inc" -I"$src/SMLib/inc" -c "$0" -o "$out/$dir-$name.o"
'
em++ -std=c++17 -Oz -I"$src/SMLib/inc" -I"$src/SM_API/inc" surface.cpp "$out"/*.o \
  -sEXPORTED_RUNTIME_METHODS=HEAPF64 -sMODULARIZE -sEXPORT_ES6 -sENVIRONMENT=worker \
  -sALLOW_MEMORY_GROWTH -sSTACK_SIZE=8388608 -o native.mjs
chmod 644 native.wasm
