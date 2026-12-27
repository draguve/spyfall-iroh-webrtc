# Spyfall

A browser party game for 3–10 players. One player is the spy. Everyone else sees the same location. A random roll chooses who asks the first question. Ask questions aloud and vote for a suspect in the app. Everyone dealt into the round gets a ballot. The reveal shows a tally chart and who voted for whom, with the spy's ballot marked and excluded from the tally. Open **Possible locations** during the round to see the location pool and check off locations privately.

Between rounds, **Host options** lets you set the round length from 1 to 60 minutes, switch between the **SpyFall** and **SpyFall2** location presets, enable specific locations, and save custom presets. The built-in presets each contain 12 original locations for this app. They are separate from the boxed game's decks. The spy gets neither the location nor a character assignment. Other players get the location and, by default, a distinct original character role. Built-in locations have their own roles in addition to a shared set, and custom locations use the shared set. The host can turn character roles off. One checklist contains locations from every preset. Changing a checkbox immediately switches the current selection to **Custom**. You can add locations and save the selection under a new name from those same controls. Custom presets are saved in the host's browser. The active settings are shared with the room and fixed when the host starts dealing.

## Build and play

Use Python 3, Rust with the WebAssembly target, `wasm-bindgen-cli` 0.2.118, and a clang that can compile C to WebAssembly. On macOS, install one with `brew install llvm`. The build script finds Homebrew LLVM automatically. To use another compatible clang, set `CC_wasm32_unknown_unknown` to its path.

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.118 --locked
./build.sh
python3 -m http.server 8000 --directory web
```

Open [the local game](http://localhost:8000). For phones, serve `web/`, including the generated `web/pkg/`, on an HTTPS static host. Share the invite with the players. Each player needs their own browser profile or device. If the host opens the app at localhost, use **Share address** to enter the exact LAN URL other devices can open, including the port and app path. Clear the field and update the invite to use the current page address again.

## Deploy to GitHub Pages

In the repository's **Settings → Pages**, set **Source** to **GitHub Actions**. The workflow builds the WebAssembly files and publishes the game when you push a Git tag. Tag a commit that contains the workflow and push the tag to GitHub.

```sh
git tag v1.0.0
git push origin v1.0.0
```

If the `github-pages` environment restricts deployments by ref, allow your release tags under **Settings → Environments → github-pages → Deployment branches and tags**.

### Serve Spyfall at `spyfall.draguve.com`

1. In GitHub **Settings → Pages**, save `spyfall.draguve.com` as the **Custom domain**.
2. In Cloudflare **DNS → Records**, create a `CNAME` named `spyfall` pointing to `draguve.github.io` and select **DNS only** (gray cloud).
3. In GitHub **Settings → Pages**, enable **Enforce HTTPS** once the certificate is ready. [GitHub Pages custom domain setup](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site#configuring-a-subdomain)

Open `https://spyfall.draguve.com/` to create a room. Invites use the HTTPS address and path from the browser.

## Connections and returning players

The browsers try a direct WebRTC connection with SuddenlyHazel's iroh transport, then dial through an iroh relay if the direct attempt fails. The static host serves the files. Game traffic travels between the browsers using the direct or relay connection. The iroh relays are used for bootstrapping, so internet access is required. The build applies a local override to iroh-webrtc-transport 0.1.0-alpha.2 so a new direct dial reuses the browser endpoint instead of shutting down existing connections.

The roster shows the path from your device to each player. **Direct** means the peer was reached through the WebRTC-only dial. **Relay** means the peer was reached through the iroh relay dial. **Away** means the browser has gone several seconds without hearing from that player. An away player keeps their seat. A connected peer can forward the latest signed public room state if your link to the host stalls. Private roles and vote submissions still travel between the player and host. Open **Connection details** to see the latest local WebRTC error for a relay connection. A relay link periodically retries direct while continuing to carry game traffic.

The game saves your name, 32-byte iroh endpoint secret, role, vote, and public room state in local storage for this site and room. The invite carries a room ID and the host’s public endpoint ID. The secret stays on the device. To resume after closing the page, reopen the invite on the same browser profile. The default round lasts eight minutes. It uses a deadline, so the timer keeps going when the host is away. The host deals privately and waits for everyone included in the deal to acknowledge their role before starting the timer. The host can cancel a stalled deal. If the host leaves mid-round, a strict majority of the existing roster can vote to abandon that round and return to the lobby with a new host. If the nominee goes away or nominations split, players can move their vote to a higher attempt. Browsers keep signed takeover records so a player can catch up after missing multiple elections. A certified takeover supplies the next electorate even if the successor is offline. Newly admitted players catch up on the signed election history before they are eligible for a deal. When devices reconnect after a partition, they exchange newer host-signed roster revisions so an older election proof cannot erase a known kick. In an existing room from an older build, the host must load the updated app once to publish the roster used for future takeovers. The dealer knows the full assignment, so the game assumes a trusted dealer.

New guests can join in the lobby and after a reveal. Duplicate names are numbered in the roster and on the ballot. The host can stop a round and return everyone to the lobby without revealing it. The host can also remove an away or connected seat. Kicking the spy or leaving fewer than three players ends the round. Otherwise, the removed seat no longer counts toward voting, and players who voted for that seat can vote again.

## Tests

Run the build and offline checks with Node.js 22+ and uv.

```sh
uv run tests/check.py
```

The offline suite exercises the compiled Wasm rules and iroh signature verifier, plus simulated phone reconnects, missed updates, vote tallies, preset settings, round timing, late arrivals, away seats, stalled deals, kicking, and takeover partitions. The transport tests cover framing, room isolation, relay fallback, and direct path upgrades.

To also run Selenium with live iroh connections, use:

```sh
uv run tests/check.py --browser
```

Add `--require-direct` to make a direct host connection mandatory. The Selenium script opens Chrome profiles and checks the invite URL, custom presets, timer, first question, private checklist, host reconnect, vote breakdown, stopping a round, and late admission. To target a deployed site or show the browser windows, run `uv run tests/browser.py --url YOUR_URL` or `uv run tests/browser.py --headed` directly.
