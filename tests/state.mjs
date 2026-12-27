import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startApp } from "../web/app.js";

const { instance } = await WebAssembly.instantiate(
  await readFile(new URL("../web/pkg/spyfall_core.wasm", import.meta.url)),
);
const rules = instance.exports;
const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const players = new Map();
const aliases = new Map();
const signingKeys = new Map();
const messages = [];
const blocked = new Set();
const cutLinks = new Set();
const realNow = Date.now;
let clock = 1_000_000;
let lastId = 0;

function node() {
  return {
    hidden: true,
    textContent: "",
    children: [],
    setAttribute() {},
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
  };
}

function browserAt(address) {
  const nodes = Object.fromEntries(Array.from(html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g),
    ([tag, id]) => [id, { ...node(), hidden: /\bhidden\b/.test(tag) }]));
  const browser = {
    document: {
      getElementById: id => nodes[id],
      createElement: node,
      addEventListener() {},
    },
    location: new URL(address),
    history: { replaceState(_state, _title, url) { browser.location = new URL(url); } },
    addEventListener() {},
    confirm() { return true; },
    setInterval(tick) { browser.tick = tick; },
  };
  return { browser, nodes };
}

function transport(seed, room, receive) {
  const key = JSON.stringify(seed);
  if (!aliases.has(key)) aliases.set(key, `player${String(++lastId).padStart(2, "0")}`);
  const id = aliases.get(key);
  players.set(id, { receive, room });
  if (!signingKeys.has(id)) signingKeys.set(id, generateKeyPairSync("ed25519"));
  return {
    id,
    send(peer, message) {
      if (blocked.has(id) || blocked.has(peer) || cutLinks.has([id, peer].sort().join(":"))
          || players.get(peer)?.room !== room) return;
      messages.push({ id, peer, message: structuredClone(message) });
    },
    reset() {},
    async close() { players.delete(id); },
    sign: message => [...sign(null, Buffer.from(message), signingKeys.get(id).privateKey)],
    verify: (peer, message, signature) => signingKeys.has(peer)
      && verify(null, Buffer.from(message), signingKeys.get(peer).publicKey, Buffer.from(signature)),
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

async function open(address, name, existingStorage, rejectWrite = false) {
  const tab = browserAt(address);
  const values = existingStorage ?? new Map();
  tab.values = values;
  await startApp({
    browser: tab.browser, rules, transport,
    storage: {
      getItem: key => values.get(key) ?? null,
      setItem(key, value) {
        if (rejectWrite) throw new DOMException("Storage full", "QuotaExceededError");
        values.set(key, value);
      },
    },
  });
  if (name) {
    tab.nodes.name.value = name;
    tab.nodes.entry.onsubmit({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
  }
  return tab;
}

function roster(tab) {
  return tab.nodes.players.children.map(row => [row.children[0].textContent, row.children[1].children[0].textContent]);
}

function role(tab) {
  tab.nodes["show-role"].onclick();
  return tab.nodes.role.textContent;
}

function vote(tab, seat) {
  tab.nodes.suspect.value = seat;
  tab.nodes["spy-ballot"].onsubmit({ preventDefault() {} });
}

function kick(tab, name) {
  const row = tab.nodes.players.children.find(entry => entry.children[0].textContent === name);
  row.children[1].children[1].onclick();
}

function seat(tab) {
  const stored = JSON.parse([...tab.values.values()][0]);
  assert.equal(stored.seed.length, 32);
  return aliases.get(JSON.stringify(stored.seed));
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
  vote(left, seat(host));
  vote(left, seat(right)); // A submitted vote cannot be changed.
  vote(host, seat(right));
  pulse(tabs, 2);
  assert(tabs.every(tab => tab.nodes.phase.textContent === "Round in play"));
  assert.match(right.nodes["vote-progress"].textContent, /^2 of 3 voted/);
  vote(right, seat(left));
  pulse(tabs, 2);
  assert(tabs.every(tab => tab.nodes.phase.textContent === "Round revealed"));
  assert.equal(new Set(tabs.map(tab => tab.nodes.result.textContent)).size, 1);
  assert.match(left.nodes.result.textContent, /Tie: .*\(1 each\)/);

  const dealer = await open("https://example.test/", "Dana");
  const lobby = dealer.nodes.invite.value;
  const guests = await Promise.all(["Eli", "Fran", "Gray"].map(name => open(lobby, name)));
  const newTabs = [dealer, ...guests];
  pulse(newTabs, 5);
  const cast = guests.find(tab => tab.nodes.players.children.length === 4);
  assert(cast);
  assert(cast.nodes.players.children.every(row => row.children[1].children.length === 1),
    "Guests must not have kick controls");

  dealer.nodes.start.onclick();
  pulse(newTabs, 3);
  assert(newTabs.every(tab => tab.nodes.phase.textContent === "Round in play"));
  const removed = guests.find(tab => role(tab) !== "You are the spy.");
  const remaining = newTabs.filter(tab => tab !== removed);
  const removedId = seat(removed);
  const removedName = JSON.parse([...removed.values.values()][0]).name;
  vote(dealer, removedId);
  blocked.add(removedId);
  pulse(remaining, 6);
  assert.equal(roster(dealer).find(row => row[0] === removedName)[1], "Away");
  kick(dealer, removedName);
  pulse(remaining, 2);
  assert(remaining.every(tab => tab.nodes.phase.textContent === "Round in play"));
  assert.match(dealer.nodes["vote-progress"].textContent, /^0 of 3 voted/);
  assert.equal(dealer.nodes["spy-ballot"].hidden, false, "Votes for a kicked suspect must be recast");
  blocked.delete(removedId);
  const rejected = await open(lobby, undefined, removed.values);
  pulse([...remaining, rejected], 3);
  assert.equal(rejected.nodes.status.textContent, "The host removed you from the room.");
  assert.equal(rejected.nodes.room.hidden, true);
  assert.equal(roster(dealer).length, 3);

  dealer.nodes.stop.onclick();
  pulse(remaining, 2);
  assert(remaining.every(tab => tab.nodes.phase.textContent === "Lobby"));
  assert(remaining.every(tab => tab.nodes.result.hidden && tab.nodes.card.hidden));
  dealer.nodes.start.onclick();
  pulse(remaining, 4);
  assert(remaining.every(tab => tab.nodes.phase.textContent === "Round in play"));
  assert.match(dealer.nodes["vote-progress"].textContent, /^0 of 3 voted/);
  for (const voter of remaining) vote(voter, seat(dealer));
  pulse(remaining, 4);
  assert.match(dealer.nodes.result.textContent, /Most votes: Dana \(3\)/);

  const nextHost = await open("https://example.test/", "Hale");
  const nextInvite = nextHost.nodes.invite.value;
  const nextGuests = await Promise.all(["Ira", "Jules", "Kai"].map(name => open(nextInvite, name)));
  const everyone = [nextHost, ...nextGuests];
  pulse(everyone, 5);
  nextHost.nodes.start.onclick();
  pulse(everyone, 4);
  const absent = nextGuests.find(tab => role(tab) !== "You are the spy.");
  const absentId = seat(absent);
  const active = everyone.filter(tab => tab !== absent);
  blocked.add(absentId);
  for (const tab of active) vote(tab, seat(nextHost));
  pulse(active, 6);
  assert.match(nextHost.nodes["vote-progress"].textContent, /^3 of 4 voted/);
  assert.equal(nextHost.nodes.phase.textContent, "Round in play");
  kick(nextHost, JSON.parse([...absent.values.values()][0]).name);
  pulse(active, 3);
  assert(active.every(tab => tab.nodes.phase.textContent === "Round revealed"));
  assert.match(nextHost.nodes.result.textContent, /Most votes: Hale \(3\)/);

  const originalHost = await open("https://example.test/", "Original host");
  const electionInvite = originalHost.nodes.invite.value;
  const nominees = [];
  for (const name of ["First nominee", "Replacement", "Third guest", "Fourth guest"]) {
    nominees.push(await open(electionInvite, name));
  }
  const [first, replacement, third, fourth] = nominees;
  pulse([originalHost, ...nominees], 6);
  const oldHostId = seat(originalHost);
  blocked.add(oldHostId);
  pulse(nominees, 6);
  third.nodes.takeover.onclick();
  pulse(nominees, 2);
  assert.equal(third.nodes.takeover.disabled, true);
  assert.match(third.nodes.takeover.textContent, /Waiting/);

  const firstId = seat(first);
  blocked.add(firstId);
  const threeGuests = [replacement, third, fourth];
  pulse(threeGuests, 6);
  assert.equal(third.nodes.takeover.disabled, false, "A vote for an away nominee can be revised");
  assert.match(third.nodes.takeover.textContent, /Replacement/);
  for (const tab of threeGuests) tab.nodes.takeover.onclick();
  pulse(threeGuests, 8);
  assert(threeGuests.every(tab => roster(tab)[2][0] === "Replacement · Host"));

  blocked.delete(firstId);
  pulse(nominees, 5);
  assert.equal(roster(first)[2][0], "Replacement · Host");
  blocked.add(seat(replacement));
  const secondElectorate = [first, third, fourth];
  pulse(secondElectorate, 6);
  for (const tab of secondElectorate) tab.nodes.takeover.onclick();
  pulse(secondElectorate, 8);
  assert(secondElectorate.every(tab => roster(tab)[1][0] === "First nominee · Host"));

  blocked.delete(oldHostId);
  const recovered = await open(electionInvite, undefined, originalHost.values);
  pulse([...secondElectorate, recovered], 12);
  assert.equal(roster(recovered)[1][0], "First nominee · Host");
  assert.equal(recovered.nodes.start.hidden, true, "The old host must step down");
  assert.equal(JSON.parse([...recovered.values.values()][0]).state.term, 3);

  const late = await open(lobby, "Late arrival");
  pulse([...remaining, late], 6);
  assert(roster(dealer).some(row => row[0] === "Late arrival"));
  assert.equal(late.nodes.phase.textContent, "Round revealed");

  const duplicate = await open(lobby, "Dana");
  pulse([...remaining, late, duplicate], 6);
  dealer.nodes.start.onclick();
  pulse([...remaining, late, duplicate], 5);
  const options = dealer.nodes.suspect.children.slice(1);
  const matching = options.filter(option => option.textContent.endsWith(". Dana"));
  assert.equal(matching.length, 2);
  assert.equal(new Set(matching.map(option => option.textContent)).size, 2);
  assert.deepEqual(matching.map(option => option.value), [seat(dealer), seat(duplicate)]);

  const originalError = console.error;
  const reports = [];
  console.error = error => reports.push(error);
  try {
    const full = await open(lobby, "Storage full", new Map(), true);
    assert.equal(full.nodes.entry.hidden, false);
    assert.equal(full.nodes.enter.disabled, false);
    assert.equal(full.nodes.room.hidden, true);
    assert.match(full.nodes.status.textContent, /could not be saved.*storage/i);
    assert.equal(reports[0]?.cause?.name, "QuotaExceededError");
  } finally {
    console.error = originalError;
  }

  const syncHost = await open("https://example.test/", "Ritwik");
  const syncInvite = syncHost.nodes.invite.value;
  const bridge = await open(syncInvite, "Batman");
  const phone = await open(syncInvite, "Pphone");
  const syncTabs = [syncHost, bridge, phone];
  pulse(syncTabs, 4);
  syncHost.nodes.start.onclick();
  pulse(syncTabs, 4);
  assert(syncTabs.every(tab => tab.nodes.phase.textContent === "Round in play"));
  const phoneHostPath = [seat(syncHost), seat(phone)].sort().join(":");
  cutLinks.add(phoneHostPath);
  vote(phone, seat(syncHost));
  pulse(syncTabs, 2);
  assert.match(phone.nodes["vote-progress"].textContent, /Waiting for the host to confirm/);
  assert.match(syncHost.nodes["vote-progress"].textContent, /^0 of 3 voted/);
  const readState = tab => JSON.parse([...tab.values.values()][0]);

  const forged = readState(bridge);
  forged.state.version++;
  forged.state.deadline += 60_000;
  players.get(seat(phone)).receive(seat(bridge), {
    type: "presence", term: forged.state.term, snapshot: forged.state, snapshotSignature: forged.snapshotSignature,
  }, "Direct");
  assert.notEqual(readState(phone).state.deadline, forged.state.deadline,
    "A connected player may only forward state the host signed");

  syncHost.nodes.reveal.onclick();
  pulse(syncTabs, 7);
  assert.equal(roster(phone)[0][1], "Away");
  assert.equal(roster(phone)[1][1], "Direct");
  assert.equal(phone.nodes.phase.textContent, "Round revealed");
  assert.equal(phone.nodes.result.textContent, syncHost.nodes.result.textContent);
  assert.equal(readState(phone).state.version, readState(syncHost).state.version);
  console.log("PASS: phone catches up through another player without a host link and rejects forged updates");

  const pages = await open("https://example.github.io/Spyfall/", "Pages host");
  const pagesInvite = new URL(pages.nodes.invite.value);
  assert.equal(pagesInvite.origin, "https://example.github.io");
  assert.equal(pagesInvite.pathname, "/Spyfall/");
  assert.equal(new URLSearchParams(pagesInvite.hash.slice(1)).get("host"), seat(pages));

  let local = await open("http://localhost:8000/", "Local host");
  const localInvite = new URL(local.nodes.invite.value);
  assert.match(local.nodes["share-address-status"].textContent, /only works on this device/);
  local.nodes["share-url"].value = "http://192.168.1.9:8000/Spyfall/#old";
  local.nodes["share-address-form"].onsubmit({ preventDefault() {} });
  const lanInvite = new URL(local.nodes.invite.value);
  assert.equal(lanInvite.origin, "http://192.168.1.9:8000");
  assert.equal(lanInvite.pathname, "/Spyfall/");
  assert.equal(lanInvite.hash, localInvite.hash);
  assert.equal(local.browser.location.origin, localInvite.origin, "Invite override must not move the host tab");

  local = await open(local.browser.location.href, undefined, local.values);
  assert.equal(local.nodes.invite.value, lanInvite.href);
  local.nodes["share-url"].value = "javascript:alert(1)";
  local.nodes["share-address-form"].onsubmit({ preventDefault() {} });
  assert.equal(local.nodes.invite.value, lanInvite.href);
  assert.match(local.nodes["share-address-status"].textContent, /full game URL/);
  local.nodes["share-url"].value = "";
  local.nodes["share-address-form"].onsubmit({ preventDefault() {} });
  assert.equal(local.nodes.invite.value, localInvite.href);
  console.log("PASS: GitHub Pages path, LAN invite override, persistence and reset");

  console.log("PASS: takeover recast, two missed elections, late admission, duplicate names and full storage");
  console.log("PASS: roles, host loss and takeover, vote ties and auto-reveal, offline kick and denied rejoin, stop and redeal");
} finally {
  Date.now = realNow;
}
