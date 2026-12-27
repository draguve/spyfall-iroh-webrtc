# Spyfall

A browser party game for 3–10 players. One player is the spy. Everyone else sees the same location. Ask questions aloud and vote for a suspect in the app. The round reveals the tally and the spy when everyone dealt into the round has voted.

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

The roster shows the path from your device to each player. **Direct** means the peer was reached through the WebRTC-only dial. **Relay** means the peer was reached through the iroh relay dial. **Away** means the browser has gone several seconds without hearing from that player. An away player keeps their seat. Open **Connection details** to see the latest local WebRTC error for a relay connection. A relay link periodically retries direct while continuing to carry game traffic.

The game saves your name, 32-byte iroh endpoint secret, role, vote, and public room state in local storage for this site and room. The invite carries a room ID and the host’s public endpoint ID. The secret stays on the device. To resume after closing the page, reopen the invite on the same browser profile. The eight-minute round uses a deadline, so the timer keeps going when the host is away. The host deals privately and waits for everyone included in the deal to acknowledge their role before starting the timer. The host can cancel a stalled deal. If the host leaves mid-round, a strict majority of the existing roster can vote to abandon that round and return to the lobby with a new host. The dealer knows the full assignment, so the game assumes a trusted dealer.

The host can stop a round and return everyone to the lobby without revealing it. The host can also remove an away or connected seat. Kicking the spy or leaving fewer than three players ends the round. Otherwise, the removed seat no longer counts toward voting, and players who voted for that seat can vote again.

## Tests

```sh
./build.sh --core-only
node tests/state.mjs
node tests/transport.mjs
```

The state test runs the actual Rust/Wasm rules with simulated peer messages. It covers dealing, host disappearance, reopening, takeover, voting, kicking, and stopping. The transport test uses simulated streams to check relay fallback, automatic direct upgrade, and which connection takes priority.

```sh
./build.sh
uv run tests/browser.py
```

The standalone Selenium script uses three independent Chrome profiles and the real iroh transport. It checks connection paths, private role cards, host recovery, vote-triggered reveal, stopping a round, and kicking a disconnected seat. It serves the static files locally by default. Pass `--url` to test a hosted build, `--headed` to see the browser windows, or `--require-direct` to fail when no host connection becomes direct. It prints available WebRTC failure details for relay connections.
