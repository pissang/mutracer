#!/usr/bin/env bash
# Rebuild the checked-in Viewer kernel with rustup + 1.98.1 (wasm32-unknown-unknown).
# Sculta v0.6.0, https://github.com/wrong-nebula/sculta/tree/b7079ac750f59270f8466f65af9dbf2e28db71de
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d "${TMPDIR:-/tmp}/sculta.XXXXXXXX")
work=$(cd "$work" && pwd -P)
trap 'rm -rf "$work"' EXIT
curl -fsSL https://codeload.github.com/wrong-nebula/sculta/tar.gz/refs/tags/v0.6.0 -o "$work/source.tar.gz"
echo "77f10ae81955782c2370e7de2007881a4d4cb2b45cc4396a05c9fd40d9a56342  $work/source.tar.gz" | shasum -a 256 -c -
tar -xzf "$work/source.tar.gz" --strip-components=1 -C "$work"
cmp "$work/LICENSE" ../../LICENSES/Sculta-MIT.txt
# Access the private GLB packer in its own module without exposing upstream internals.
cat vertices.rs >> "$work/crates/sculta-core/src/export.rs"
cp kernel.rs "$work/crates/sculta-wasm/src/lib.rs"
(
  cd "$work"
  export RUSTFLAGS="--remap-path-prefix=$work=/src --remap-path-prefix=$HOME=/home -C target-feature=+simd128 -C link-arg=--max-memory=134217728"
  cargo +1.98.1 build --locked --profile wasm-release --target wasm32-unknown-unknown -p sculta-wasm
)
install -m 644 "$work/target/wasm32-unknown-unknown/wasm-release/sculta_wasm.wasm" sculta.wasm
