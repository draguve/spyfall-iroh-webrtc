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

Open [the local game](http://localhost:8000). For phones, serve `web/`, including the generated `web/pkg/`, on an HTTPS static host. Share the invite with the players. Each player needs their own browser profile or device. If the host opens the app at localhost, use **Share address** to enter the exact LAN URL other devices can open, including the port and app path. Clear the field and update the invite to use the current page address again.

For a GitHub Pages project site, publish the built contents of `web/`. Opening the app at `https://OWNER.github.io/REPO/` automatically uses that HTTPS host and repository path in invites. A Pages custom domain works the same way.

## Connections and returning players

The browsers try a direct WebRTC connection with SuddenlyHazel's iroh transport, then dial through an iroh relay if the direct attempt fails. The static host serves the files. Game traffic travels between the browsers using the direct or relay connection. The iroh relays are used for bootstrapping, so internet access is required.

The roster shows the path from your device to each player. **Direct** means the peer was reached through the WebRTC-only dial. **Relay** means the peer was reached through the iroh relay dial. **Away** means the browser has gone several seconds without hearing from that player. An away player keeps their seat. A connected peer can forward the latest signed public room state if your link to the host stalls. Private roles and vote submissions still travel between the player and host. Open **Connection details** to see the latest local WebRTC error for a relay connection. A relay link periodically retries direct while continuing to carry game traffic.

The game saves your name, 32-byte iroh endpoint secret, role, vote, and public room state in local storage for this site and room. The invite carries a room ID and the host’s public endpoint ID. The secret stays on the device. To resume after closing the page, reopen the invite on the same browser profile. The eight-minute round uses a deadline, so the timer keeps going when the host is away. The host deals privately and waits for everyone included in the deal to acknowledge their role before starting the timer. The host can cancel a stalled deal. If the host leaves mid-round, a strict majority of the existing roster can vote to abandon that round and return to the lobby with a new host. If the nominee goes away, players can vote for a replacement. Browsers keep signed takeover records so a player can catch up after missing multiple elections. In an existing room from an older build, the host must load the updated app once to publish the roster used for future takeovers. The dealer knows the full assignment, so the game assumes a trusted dealer.

New guests can join in the lobby and after a reveal. Duplicate names are numbered in the roster and on the ballot. The host can stop a round and return everyone to the lobby without revealing it. The host can also remove an away or connected seat. Kicking the spy or leaving fewer than three players ends the round. Otherwise, the removed seat no longer counts toward voting, and players who voted for that seat can vote again.

## Tests

```sh
./build.sh --core-only
node tests/state.mjs
node tests/transport.mjs
```

The state test runs the actual Rust/Wasm rules with simulated peer messages. It covers dealing, host disappearance, reopening, takeover retries and catch-up, voting, kicking, stopping, late arrivals, duplicate names, and a full storage quota. The transport test uses simulated streams to check relay fallback, automatic direct upgrade, and which connection takes priority.

```sh
./build.sh
uv run tests/browser.py
```

The standalone Selenium script uses three independent Chrome profiles and the real iroh transport. It checks connection paths, private role cards, host recovery, vote-triggered reveal, stopping a round, and kicking a disconnected seat. It serves the static files locally by default. Pass `--url` to test a hosted build, `--headed` to see the browser windows, or `--require-direct` to fail when no host connection becomes direct. It prints available WebRTC failure details for relay connections.
