import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { initSync, verify_signature } from "../web/pkg/spyfall_net.js";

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
