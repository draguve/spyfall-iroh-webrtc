import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { startApp } from "../web/app.js";

const { instance } = await WebAssembly.instantiate(
  await readFile(new URL("../web/pkg/spyfall_core.wasm", import.meta.url)),
);
const rules = instance.exports;
const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const players = new Map();
const aliases = new Map();
const messages = [];
const blocked = new Set();
const realNow = Date.now;
let clock = 1_000_000;
let lastId = 0;

function node() {
  return {
    hidden: true,
    textContent: "",
    setAttribute() {},
    append(...children) { this.children = children; },
    replaceChildren(...children) { this.children = children; },
  };
}

function browserAt(address) {
  const nodes = Object.fromEntries(Array.from(html.matchAll(/id="([^"]+)"/g),
    match => [match[1], node()]));
  const browser = {
    document: {
      getElementById: id => nodes[id],
      createElement: node,
      addEventListener() {},
    },
    location: new URL(address),
    history: { replaceState(_state, _title, url) { browser.location = new URL(url); } },
    addEventListener() {},
    setInterval(tick) { browser.tick = tick; },
  };
  return { browser, nodes };
}

function transport(seed, room, receive) {
  const key = JSON.stringify(seed);
  if (!aliases.has(key)) aliases.set(key, `player${String(++lastId).padStart(2, "0")}`);
  const id = aliases.get(key);
  players.set(id, { receive, room });
  return {
    id,
    send(peer, message) {
      if (blocked.has(id) || blocked.has(peer) || players.get(peer)?.room !== room) return;
      messages.push({ id, peer, message: structuredClone(message) });
    },
    reset() {},
  };
}

function settle() {
  while (messages.length) {
    const { id, peer, message } = messages.shift();
    players.get(peer)?.receive(id, message, id === "player02" || peer === "player02" ? "Relay" : "Direct");
  }
}

function pulse(tabs, advances = 1) {
  for (let i = 0; i < advances; i++) {
    clock += 1600;
    for (const tab of tabs) tab.browser.tick();
    settle();
  }
}

async function open(address, name, existingStorage) {
  const tab = browserAt(address);
  const values = existingStorage ?? new Map();
  tab.values = values;
  await startApp({
    browser: tab.browser, rules, transport,
    storage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) },
  });
  if (name) {
    tab.nodes.name.value = name;
    tab.nodes.entry.onsubmit({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
  }
  return tab;
}

function roster(tab) {
  return tab.nodes.players.children.map(row => row.children.map(cell => cell.textContent));
}

function role(tab) {
  tab.nodes["show-role"].onclick();
  return tab.nodes.role.textContent;
}

try {
  Date.now = () => clock;
  assert.equal(rules.spy_index(2, 10), -1);
  assert.equal(rules.spy_index(3, 0xffffffff), -1);
  assert.equal(rules.seconds_left(1000, 999), 1);
  assert.equal(rules.seconds_left(1000, 1001), 0);
  assert.equal(rules.has_majority(2, 4), 0);
  assert.equal(rules.has_majority(2, 3), 1);

  let host = await open("https://example.test/", "Alex");
  const invite = host.nodes.invite.value;
  const left = await open(invite, "Blair");
  const right = await open(invite, "Casey");
  let tabs = [host, left, right];
  pulse(tabs, 4);
  assert.deepEqual(roster(host), [["Alex · Host", "This device"], ["Blair", "Relay"], ["Casey", "Direct"]]);
  assert.equal(roster(left).length, 3);

  host.nodes.start.onclick();
  pulse(tabs, 3);
  assert(tabs.every(tab => tab.nodes.phase.textContent === "Round in play"));
  const roles = tabs.map(role);
  assert.equal(roles.filter(card => card === "You are the spy.").length, 1);
  const locations = roles.filter(card => card.startsWith("Location · "));
  assert.equal(locations.length, 2);
  assert.equal(locations[0], locations[1]);
  const spyTab = tabs[roles.indexOf("You are the spy.")];
  assert(!Array.from(spyTab.values.values()).some(value => value.includes(locations[0].slice(11)))
    || spyTab === host, "Only the dealer may retain the full assignment");

  blocked.add("player01");
  const previousTime = left.nodes.timer.textContent;
  pulse([left, right], 6);
  assert.equal(roster(left)[0][1], "Away");
  assert.equal(left.nodes.phase.textContent, "Round in play");
  assert.notEqual(left.nodes.timer.textContent, previousTime);

  blocked.delete("player01");
  host = await open(invite, undefined, host.values);
  tabs = [host, left, right];
  pulse(tabs, 3);
  assert.equal(role(host), roles[0]);
  assert.equal(roster(left)[0][1], "Relay");

  blocked.add("player01");
  pulse([left, right], 6);
  left.nodes.takeover.onclick();
  right.nodes.takeover.onclick();
  pulse([left, right], 4);
  assert.equal(left.nodes.phase.textContent, "Lobby");
  assert.equal(right.nodes.phase.textContent, "Lobby");
  assert.deepEqual(roster(right)[1], ["Blair · Host", "Relay"]);

  blocked.delete("player01");
  pulse(tabs, 4);
  assert.equal(host.nodes.phase.textContent, "Lobby");
  assert.equal(roster(host)[1][0], "Blair · Host");
  left.nodes.start.onclick();
  pulse(tabs, 4);
  left.nodes.reveal.onclick();
  pulse(tabs, 2);
  assert(tabs.every(tab => tab.nodes.phase.textContent === "Round revealed"));
  assert.equal(new Set(tabs.map(tab => tab.nodes.result.textContent)).size, 1);
  console.log("PASS: Rust/Wasm rules, private roles, direct/relay labels, host loss, rejoin, takeover and reveal");
} finally {
  Date.now = realNow;
}
