#!/bin/sh
set -eu
cd "$(dirname "$0")"

if [ "${1:-}" != "--core-only" ]; then
  command -v wasm-bindgen >/dev/null || {
    echo "Install wasm-bindgen-cli 0.2.118 before building the iroh transport." >&2
    exit 1
  }
  wasm_cc=${CC_wasm32_unknown_unknown:-clang}
  if [ -z "${CC_wasm32_unknown_unknown:-}" ] && command -v brew >/dev/null 2>&1; then
    llvm_prefix=$(brew --prefix llvm 2>/dev/null || true)
    if [ -n "$llvm_prefix" ] && [ -x "$llvm_prefix/bin/clang" ]; then
      wasm_cc="$llvm_prefix/bin/clang"
    fi
  fi
  if ! printf '%s\n' 'int probe(void) { return 0; }' |
    "$wasm_cc" --target=wasm32-unknown-unknown -x c -c -o /dev/null - 2>/dev/null; then
    echo "A C compiler with WebAssembly support is needed to build ring." >&2
    echo "On macOS, run 'brew install llvm' or set CC_wasm32_unknown_unknown to a compatible clang." >&2
    exit 1
  fi
  export CC_wasm32_unknown_unknown="$wasm_cc"
  if [ -z "${AR_wasm32_unknown_unknown:-}" ] && [ -x "$(dirname "$wasm_cc")/llvm-ar" ]; then
    export AR_wasm32_unknown_unknown="$(dirname "$wasm_cc")/llvm-ar"
  fi

  transport_override=$(python3 net/prepare-transport.py)
  cargo build --locked --config "$transport_override" --manifest-path net/Cargo.toml --target wasm32-unknown-unknown --release
  wasm-bindgen --target web --remove-name-section --remove-producers-section --out-dir web/pkg \
    net/target/wasm32-unknown-unknown/release/spyfall_net.wasm
fi

cargo build --locked --manifest-path core/Cargo.toml --target wasm32-unknown-unknown --release
mkdir -p web/pkg
cp core/target/wasm32-unknown-unknown/release/spyfall_core.wasm web/pkg/
