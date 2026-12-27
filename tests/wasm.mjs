import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { initSync, start_node, verify_signature } from "../web/pkg/spyfall_net.js";

const file = name => readFile(new URL(`../web/pkg/${name}`, import.meta.url));
const { instance: { exports: rules } } = await WebAssembly.instantiate(await file("spyfall_core.wasm"));

for (let players = 3; players <= 10; players++) {
  for (let index = 0; index < players; index++) {
    assert.equal(rules.spy_index(players, index), index);
  }
  const limit = 2 ** 32 - (2 ** 32 % players);
  assert.equal(rules.spy_index(players, limit - 1), players - 1);
  if (limit < 2 ** 32) assert.equal(rules.spy_index(players, limit), -1);
  assert.equal(rules.has_majority(Math.floor(players / 2), players), 0);
  assert.equal(rules.has_majority(Math.floor(players / 2) + 1, players), 1);
  assert.equal(rules.has_majority(players + 1, players), 0);
}

assert.equal(rules.spy_index(2, 0), -1);
assert.equal(rules.spy_index(11, 0), -1);
assert.equal(rules.location_index(0, 0), -1);
assert.equal(rules.location_index(1, 0xffffffff), 0);
assert.equal(rules.location_index(40, 39), 39);
assert.equal(rules.seconds_left(60_000, 0), 60);
assert.equal(rules.seconds_left(60_000, 59_999), 1);
assert.equal(rules.seconds_left(60_000, 60_000), 0);
assert.equal(rules.seconds_left(60_000, 70_000), 0);
console.log("PASS: compiled Wasm rules across every supported roster size and timer boundaries");

initSync({ module: await file("spyfall_net_bg.wasm") });
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const { publicKey: otherKey } = generateKeyPairSync("ed25519");
const endpoint = key => key.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
const encoder = new TextEncoder();
const message = encoder.encode('["spyfall-room-state/1","room-a",{"version":2}]');
const signature = sign(null, message, privateKey);
assert.equal(verify_signature(endpoint(publicKey), message, signature), true);
assert.equal(verify_signature(endpoint(otherKey), message, signature), false);
assert.equal(verify_signature(endpoint(publicKey), encoder.encode('["spyfall-room-state/1","room-b",{"version":2}]'), signature), false);
assert.equal(verify_signature(endpoint(publicKey), message, signature.subarray(1)), false);
assert.equal(verify_signature("not-an-endpoint", message, signature), false);
const altered = Uint8Array.from(signature);
altered[0] ^= 1;
assert.equal(verify_signature(endpoint(publicKey), message, altered), false);
console.log("PASS: compiled iroh/Wasm verifier rejects changed state, wrong keys and malformed signatures");

// Safari drops TLS SNI when a hostname ends with a trailing dot, breaking both /ping and /relay.
const realFetch = globalThis.fetch;
const realWebSocket = globalThis.WebSocket;
const fetchUrls = [];
const wsUrls = [];
let node;
try {
  globalThis.fetch = async input => {
    const url = typeof input === "string" ? input : input?.url ?? String(input);
    fetchUrls.push(url);
    const response = new Response("", { status: 200 });
    Object.defineProperty(response, "url", { value: url });
    return response;
  };
  globalThis.WebSocket = class FakeWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      wsUrls.push(url);
      queueMicrotask(() => {
        this.readyState = 3;
        this.dispatchEvent(new Event("close"));
      });
    }
    close() { this.readyState = 3; }
  };
  node = await start_node(new Uint8Array(32).fill(1));
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && !(fetchUrls.some(u => u.endsWith("/ping")) && wsUrls.length > 0)) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const pings = fetchUrls.filter(url => new URL(url).pathname === "/ping");
  assert(pings.length > 0, "Expected at least one relay /ping probe");
  assert(wsUrls.length > 0, "Expected at least one relay WebSocket connection");
  for (const url of [...fetchUrls, ...wsUrls]) {
    const host = new URL(url).hostname;
    assert(!host.endsWith("."), `Trailing dot in hostname breaks Safari TLS SNI: ${url}`);
  }
  console.log("PASS: relay /ping and WebSocket URLs omit trailing hostname dots (Safari TLS SNI)");
} finally {
  if (node) await node.close().catch(() => {});
  globalThis.fetch = realFetch;
  globalThis.WebSocket = realWebSocket;
}
process.exit(0);
