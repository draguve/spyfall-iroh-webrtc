# Spyfall

A browser party game for 3–10 players. One player is the spy. Everyone else sees the same location. Ask questions aloud, try to find the spy, then reveal the result.

## Build and play

Use Rust with the WebAssembly target, `wasm-bindgen-cli` 0.2.118, and a clang that can compile C to WebAssembly. On macOS, install one with `brew install llvm`. The build script finds Homebrew LLVM automatically. To use another compatible clang, set `CC_wasm32_unknown_unknown` to its path.

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.118 --locked
./build.sh
python3 -m http.server 8000 --directory web
```

Open [the local game](http://localhost:8000). For phones, serve `web/`, including the generated `web/pkg/`, on an HTTPS static host. Share the invite with the players. Each player needs their own browser profile or device.

## Connections and returning players

The browsers try a direct WebRTC connection with SuddenlyHazel's iroh transport, then dial through an iroh relay if the direct attempt fails. The static host serves the files. Game traffic travels between the browsers using the direct or relay connection. The iroh relays are used for bootstrapping, so internet access is required.

The roster shows the path from your device to each player. **Direct** means the peer was reached through the WebRTC-only dial. **Relay** means the peer was reached through the iroh relay dial. **Away** means the browser has gone several seconds without hearing from that player.

The game saves your seat, role, and public round state in browser storage. To resume after closing the page, reopen the invite on the same browser profile. The eight-minute round uses a deadline, so the timer keeps going when the host is away. The host deals privately and waits for everyone included in the deal to acknowledge their role before starting the timer. The host can cancel a stalled deal. If the host leaves mid-round, a strict majority of the existing roster can vote to abandon that round and return to the lobby with a new host. The dealer knows the full assignment, so the game assumes a trusted dealer.

## Tests

```sh
./build.sh --core-only
node tests/state.mjs
```

The state test runs the actual Rust/Wasm rules with simulated peer messages. It covers dealing, connection labels, host disappearance, reopening, takeover, and reveal.

```sh
./build.sh
uv run tests/browser.py
```

The standalone Selenium script uses three independent Chrome profiles and the real iroh transport. It checks the observed connection paths, role privacy in the UI, and closing and reopening the host. It serves the static files locally by default. Pass `--url` to test a hosted build or `--headed` to see the browser windows.
