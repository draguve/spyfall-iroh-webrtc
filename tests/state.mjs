import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startApp } from "../web/app.js";
import { createElectorate, makeElection, recoverElectorate, verifyTakeover } from "../web/takeover.js";
import { characterPool, PRESETS } from "../web/locations.js";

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
let allowMessage = () => true;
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
          || players.get(peer)?.room !== room || !allowMessage(id, peer, message)) return;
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
        const reject = typeof rejectWrite === "function" ? rejectWrite(value) : rejectWrite;
        if (reject) throw new DOMException("Storage full", "QuotaExceededError");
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

function submit(tab, id) {
  tab.nodes[id].onsubmit({ preventDefault() {} });
}

function cutBetween(left, right, cut) {
  for (const a of left) for (const b of right) {
    const path = [seat(a), seat(b)].sort().join(":");
    if (cut) cutLinks.add(path);
    else cutLinks.delete(path);
  }
}

async function electionRoom(prefix) {
  const host = await open("https://example.test/", `${prefix} host`);
  const invite = host.nodes.invite.value;
  const guests = [];
  for (const name of ["A", "B", "C", "D"]) guests.push(await open(invite, `${prefix} ${name}`));
  pulse([host, ...guests], 6);
  return [host, ...guests];
}

function checkLocation(tab, location, enabled) {
  const check = tab.nodes["location-options"].children.map(label => label.children[0])
    .find(input => input.value === location);
  assert(check, `Location ${location} is available`);
  check.checked = enabled;
  check.onchange();
  return check;
}

function addLocation(tab, location) {
  tab.nodes["add-location-name"].value = location;
  tab.nodes["add-location"].onclick();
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
  const spyState = JSON.parse([...spyTab.values.values()][0]);
  assert.equal(spyState.card.location, null);
  assert.equal(spyState.state.location, undefined);
  assert(spyState.state.roundLocations.includes(locations[0].slice(11)));
  if (spyTab !== host) assert.equal(spyState.deal, null);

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
  assert.equal(left.nodes["vote-flow"].children.length, 3);
  assert.equal(left.nodes["vote-flow"].children.filter(row => row.textContent.includes("excluded from tally")).length, 1);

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
  assert.match(dealer.nodes.result.textContent, /Most votes: Dana \(2\)/);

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
  assert.match(nextHost.nodes.result.textContent, /Most votes: Hale \(2\)/);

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
  const numberedDana = roster(dealer)[0][0].replace(/ · Host$/, "");
  assert.match(numberedDana, /^\d+\. Dana$/);
  assert(dealer.nodes["vote-chart"].children.some(row => row.children[0].textContent === numberedDana));
  assert(dealer.nodes["vote-flow"].children.every(row => /^\d+\. .+ → \d+\. /.test(row.textContent)));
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
  const settingsHost = await open("https://example.test/", "Settings host");
  settingsHost.nodes["location-preset"].value = "SpyFall2";
  settingsHost.nodes["location-preset"].onchange();
  const disabledLocation = PRESETS.SpyFall2[0];
  const toggled = checkLocation(settingsHost, disabledLocation, false);
  assert.equal(readState(settingsHost).state.settings.preset, "Custom");
  assert.equal(settingsHost.nodes["location-options"].children.map(label => label.children[0])
    .find(input => input.value === disabledLocation), toggled, "Auto-saving preserves the checkbox");
  settingsHost.nodes["round-minutes"].value = "4";
  settingsHost.nodes["round-minutes"].onchange();
  assert.equal(readState(settingsHost).state.settings.minutes, 4);
  assert(!readState(settingsHost).state.settings.locations.includes(disabledLocation));
  settingsHost.nodes["location-preset"].value = "SpyFall2";
  settingsHost.nodes["location-preset"].onchange();
  assert(readState(settingsHost).state.settings.locations.includes(disabledLocation));
  settingsHost.nodes["location-preset"].value = "Custom";
  settingsHost.nodes["location-preset"].onchange();
  assert(!readState(settingsHost).state.settings.locations.includes(disabledLocation));
  addLocation(settingsHost, "Corner café");
  addLocation(settingsHost, "Cycling track");
  for (const location of [...readState(settingsHost).state.settings.locations]) {
    if (!["Corner café", "Cycling track"].includes(location)) checkLocation(settingsHost, location, false);
  }
  settingsHost.nodes["round-minutes"].value = "3";
  settingsHost.nodes["round-minutes"].onchange();
  settingsHost.nodes["preset-name"].value = "Local circuit";
  settingsHost.nodes["save-preset"].onclick();
  assert.deepEqual(readState(settingsHost).state.settings.locations, ["Corner café", "Cycling track"]);
  const settingsInvite = settingsHost.nodes.invite.value;
  const settingsGuests = await Promise.all(["Observer one", "Observer two"].map(name => open(settingsInvite, name)));
  const settingsTabs = [settingsHost, ...settingsGuests];
  pulse(settingsTabs, 4);
  const acknowledgedAt = Date.now() + 1600;
  settingsHost.nodes.start.onclick();
  pulse(settingsTabs, 4);
  const preparedRound = readState(settingsHost).state;
  assert.equal(preparedRound.deadline, acknowledgedAt + 3 * 60_000);
  assert(preparedRound.voters.includes(preparedRound.starter));
  assert(preparedRound.starterRoll >= 1 && preparedRound.starterRoll <= 3);
  for (const tab of settingsTabs) {
    assert.equal(tab.nodes["question-starter"].textContent, settingsHost.nodes["question-starter"].textContent);
    assert.equal(tab.nodes["round-locations"].open, false);
    assert.deepEqual(readState(tab).state.roundLocations, ["Corner café", "Cycling track"]);
  }
  const cards = settingsTabs.map(tab => readState(tab).card);
  assert.equal(cards.filter(card => card.location === null && !card.character).length, 1);
  const characters = cards.filter(card => card.location !== null).map(card => card.character);
  assert.equal(new Set(characters).size, 2);
  assert(characters.every(role => characterPool("Corner café").includes(role)));
  assert.equal(readState(settingsHost).state.characters, undefined);
  assert.equal(readState(settingsGuests[0]).deal, null);
  const checklist = settingsGuests[0].nodes["location-reference"].children[0].children[0].children[0];
  checklist.checked = true;
  checklist.onchange();
  assert.deepEqual(readState(settingsGuests[0]).markedLocations, ["Corner café"]);
  assert.deepEqual(readState(settingsGuests[1]).markedLocations, []);
  pulse(settingsTabs, 3);
  assert.equal(settingsGuests[0].nodes["location-reference"].children[0].children[0].children[0], checklist,
    "A presence update must preserve the checkbox node and its focus");
  assert.equal(settingsHost.nodes["host-options"].hidden, true);
  console.log("PASS: custom and built-in location settings, duration, question roll and private checklist");

  const [cutHost, cutA, cutB, cutC, cutD] = await electionRoom("Kick");
  const cutGuests = [cutA, cutB, cutC, cutD];
  cutBetween([cutHost], cutGuests, true);
  pulse(cutGuests, 6);
  kick(cutHost, "Kick D");
  for (const guest of cutGuests) guest.nodes.takeover.onclick();
  pulse(cutGuests, 8);
  assert(cutGuests.every(tab => roster(tab)[1][0] === "Kick A · Host"));
  cutBetween([cutHost], cutGuests, false);
  pulse([cutHost, ...cutGuests], 10);
  assert([cutHost, cutA, cutB, cutC].every(tab => !roster(tab).some(row => row[0] === "Kick D")));
  assert.match(cutD.nodes.status.textContent, /removed you/);
  assert.equal(roster(cutHost)[1][0], "Kick A · Host");
  console.log("PASS: a takeover from a stale roster does not bring back a kicked seat");

  const cutRoundTabs = [cutHost, cutA, cutB, cutC];
  cutA.nodes.start.onclick();
  pulse(cutRoundTabs, 4);
  const beforeRoundKick = readState(cutA);
  assert.equal(beforeRoundKick.state.phase, "playing");
  assert.equal(beforeRoundKick.state.voters.length, 4);
  const roundGuests = [cutHost, cutB, cutC];
  const removedGuest = roundGuests.find(tab => seat(tab) !== beforeRoundKick.deal.spy);
  const remainingGuests = roundGuests.filter(tab => tab !== removedGuest);
  const cardsBeforeKick = remainingGuests.map(tab => readState(tab).card);
  const delayedGuest = remainingGuests[0];
  const recastingGuest = remainingGuests[1];
  const roundChecklist = delayedGuest.nodes["location-reference"].children[0].children[0].children[0];
  roundChecklist.checked = true;
  roundChecklist.onchange();
  const marksBeforeKick = readState(delayedGuest).markedLocations;
  vote(delayedGuest, seat(cutA));
  vote(recastingGuest, seat(removedGuest));
  pulse(cutRoundTabs, 2);
  assert.match(delayedGuest.nodes["vote-progress"].textContent, /Your vote is in/);
  const ballotBeforeKick = readState(delayedGuest).spyVote;
  allowMessage = (_sender, to, message) => {
    if (to === seat(delayedGuest) && message.snapshot?.kicked?.includes(seat(removedGuest))) {
      delete message.snapshot;
      delete message.snapshotSignature;
    }
    return true;
  };
  kick(cutA, readState(removedGuest).name);
  pulse(cutRoundTabs, 2);
  assert(readState(delayedGuest).state.kicked.includes(seat(removedGuest)));
  assert.equal(delayedGuest.nodes.card.hidden, true, "The roster alone does not establish that the round continued");
  allowMessage = () => true;
  pulse(cutRoundTabs, 4);
  for (const [index, guest] of remainingGuests.entries()) {
    assert.equal(readState(guest).state.round, beforeRoundKick.state.round);
    assert.equal(readState(guest).state.voters.length, 3);
    assert.deepEqual(readState(guest).card, cardsBeforeKick[index]);
    assert.equal(guest.nodes.card.hidden, false);
  }
  assert.deepEqual(readState(delayedGuest).markedLocations, marksBeforeKick);
  assert.equal(delayedGuest.nodes["location-reference"].children[0].children[0].children[0].checked, true);
  assert.deepEqual(readState(delayedGuest).spyVote, ballotBeforeKick);
  assert.equal(delayedGuest.nodes["spy-ballot"].hidden, true);
  assert.match(delayedGuest.nodes["vote-progress"].textContent, /Your vote is in/);
  assert.equal(readState(recastingGuest).spyVote, null);
  assert.equal(recastingGuest.nodes["spy-ballot"].hidden, false);
  console.log("PASS: a continuing round preserves guest cards, checklists and ballots for remaining players");

  const [reducedHost, removedSuccessor, reducedB, reducedC, removedD] = await electionRoom("Reduced");
  const reducedGuests = [removedSuccessor, reducedB, reducedC, removedD];
  cutBetween([reducedHost], reducedGuests, true);
  pulse(reducedGuests, 6);
  kick(reducedHost, "Reduced A");
  kick(reducedHost, "Reduced D");
  for (const tab of reducedGuests) tab.nodes.takeover.onclick();
  pulse(reducedGuests, 8);
  assert.equal(roster(reducedB)[1][0], "Reduced A · Host");

  cutBetween([reducedHost], reducedGuests, false);
  pulse([reducedHost, ...reducedGuests], 10);
  assert.match(removedSuccessor.nodes.status.textContent, /removed you/);
  assert.match(removedD.nodes.status.textContent, /removed you/);
  assert.equal(readState(reducedC).state.electorate.data[2].length, 3);
  blocked.add(seat(reducedHost));
  const reducedSurvivors = [reducedB, reducedC];
  pulse(reducedSurvivors, 6);
  for (const tab of reducedSurvivors) tab.nodes.takeover.onclick();
  pulse(reducedSurvivors, 10);
  assert(reducedSurvivors.every(tab => roster(tab)[1][0] === "Reduced B · Host"));
  assert(reducedSurvivors.every(tab => readState(tab).state.term === 3));
  const recoveredProofs = new Map(readState(reducedC).takeovers);
  const reducedRoom = players.get(seat(reducedC)).room;
  const verifyPeer = (peer, message, signature) => signingKeys.has(peer)
    && verify(null, Buffer.from(message), signingKeys.get(peer).publicKey, Buffer.from(signature));
  const recoveredProof = recoveredProofs.get(2);
  const verifyReducedProof = proof => verifyTakeover(reducedRoom, proof, 2, seat(removedSuccessor),
    verifyPeer, rules.has_majority, recoveredProofs.get(1));
  assert(verifyReducedProof(recoveredProof));
  const forgedRoster = structuredClone(recoveredProof);
  forgedRoster.electorate.amendment.data[3].push("invalidkick");
  assert.equal(verifyReducedProof(forgedRoster), false);
  const forgedSignedProof = structuredClone(recoveredProofs.get(1));
  forgedSignedProof.electorate.amendment = forgedRoster.electorate.amendment;
  assert.equal(verifyTakeover(reducedRoom, forgedSignedProof, 1, seat(reducedHost), verifyPeer, rules.has_majority), false);
  console.log("PASS: two of the three reconciled seats can replace a kicked successor, and forged amendments are rejected");

  const [settingsFormer, settingsSuccessor, settingsWitness, settingsThird, settingsFourth] =
    await electionRoom("Settings split");
  const settingsVoters = [settingsSuccessor, settingsWitness, settingsThird, settingsFourth];
  settingsFormer.nodes["round-minutes"].value = "5";
  submit(settingsFormer, "round-settings");
  pulse([settingsFormer, ...settingsVoters], 4);
  assert.equal(readState(settingsWitness).state.settings.minutes, 5);
  cutBetween([settingsFormer], settingsVoters, true);
  pulse(settingsVoters, 6);
  settingsFormer.nodes["round-minutes"].value = "13";
  submit(settingsFormer, "round-settings");
  for (const tab of settingsVoters) tab.nodes.takeover.onclick();
  pulse(settingsVoters, 8);
  assert.equal(readState(settingsSuccessor).state.version, 1);

  cutBetween([settingsFormer], settingsVoters, false);
  pulse([settingsFormer, ...settingsVoters], 12);
  const syncedFormer = readState(settingsFormer);
  assert.equal(syncedFormer.state.term, 2);
  assert.equal(syncedFormer.state.version, 1);
  assert.equal(syncedFormer.state.settings.minutes, 5);
  assert(syncedFormer.snapshotSignature, "The former host must retain the successor's signed snapshot");
  console.log("PASS: a successor's signed version-one snapshot replaces provisional settings");


  const [splitHost, splitA, splitB, splitC, splitD] = await electionRoom("Split");
  const splitGuests = [splitA, splitB, splitC, splitD];
  blocked.add(seat(splitHost));
  cutBetween([splitA, splitB], [splitC, splitD], true);
  pulse(splitGuests, 6);
  for (const guest of splitGuests) guest.nodes.takeover.onclick();
  pulse(splitGuests, 5);
  assert(splitGuests.every(tab => roster(tab)[0][0] === "Split host · Host"));
  cutBetween([splitA, splitB], [splitC, splitD], false);
  pulse(splitGuests, 4);
  assert(splitGuests.every(tab => !tab.nodes.takeover.disabled));
  for (const guest of splitGuests) guest.nodes.takeover.onclick();
  pulse(splitGuests, 8);
  assert(splitGuests.every(tab => roster(tab)[1][0] === "Split A · Host"));
  console.log("PASS: split takeover votes can converge after peers reconnect");

  const [oldDealer, vanished, backup, witness, last] = await electionRoom("Carry");
  const carryGuests = [vanished, backup, witness, last];
  blocked.add(seat(oldDealer));
  pulse(carryGuests, 6);
  const vanishedId = seat(vanished);
  const witnessId = seat(witness);
  allowMessage = (from, to, message) =>
    from !== vanishedId || !message.election?.proposal || to === witnessId;
  for (const guest of carryGuests) guest.nodes.takeover.onclick();
  pulse(carryGuests, 5);
  assert.equal(readState(witness).election.acceptance.value[1], vanishedId);
  assert(carryGuests.every(tab => roster(tab)[0][0] === "Carry host · Host"));
  blocked.add(vanishedId);
  allowMessage = () => true;
  const survivors = [backup, witness, last];
  pulse(survivors, 6);
  for (const guest of survivors) guest.nodes.takeover.onclick();
  pulse(survivors, 9);
  assert(survivors.every(tab => roster(tab)[1][0] === "Carry A · Host"));
  assert(survivors.every(tab => !tab.nodes.takeover.disabled));
  for (const guest of survivors) guest.nodes.takeover.onclick();
  pulse(survivors, 8);
  assert(survivors.every(tab => roster(tab)[2][0] === "Carry B · Host"));
  console.log("PASS: an offline elected successor does not prevent a further election");

  const awayHost = await open("https://example.test/", "Away host");
  const awayInvite = awayHost.nodes.invite.value;
  const awayGuests = [];
  for (const name of ["Ready one", "Ready two", "Away before deal"]) awayGuests.push(await open(awayInvite, name));
  const [readyOne, readyTwo, awayGuest] = awayGuests;
  const awayTabs = [awayHost, ...awayGuests];
  pulse(awayTabs, 5);
  blocked.add(seat(awayGuest));
  pulse([awayHost, readyOne, readyTwo], 6);
  assert.equal(roster(awayHost).at(-1)[1], "Away");
  awayHost.nodes.start.onclick();
  pulse([awayHost, readyOne, readyTwo], 4);
  assert.equal(readState(awayHost).state.voters.length, 3);
  blocked.delete(seat(awayGuest));
  pulse(awayTabs, 4);
  assert.equal(awayGuest.nodes.phase.textContent, "Round in play");
  assert.equal(awayGuest.nodes.card.hidden, true);
  assert.equal(awayGuest.nodes["spy-ballot"].hidden, true);
  vote(awayGuest, seat(awayHost));
  pulse(awayTabs, 2);
  assert.equal(readState(awayHost).state.voteCount, 0);
  awayHost.nodes.stop.onclick();
  pulse(awayTabs, 3);
  awayHost.nodes.start.onclick();
  pulse(awayTabs, 4);
  assert.equal(readState(awayHost).state.voters.length, 4);
  assert.equal(awayGuest.nodes.card.hidden, false);
  assert.equal(awayGuest.nodes["spy-ballot"].hidden, false);
  console.log("PASS: away before deal means sitting out, and the same seat can play the next round");

  awayHost.nodes.stop.onclick();
  pulse(awayTabs, 3);
  allowMessage = (from, to, message) =>
    !(from === seat(readyOne) && to === seat(awayHost) && message.type === "ready");
  awayHost.nodes.start.onclick();
  pulse(awayTabs, 5);
  assert.equal(awayHost.nodes.phase.textContent, "Lobby");
  assert.match(awayHost.nodes.notice.textContent, /3 of 4 ready/);
  assert.equal(awayHost.nodes["cancel-deal"].hidden, false);
  awayHost.nodes["cancel-deal"].onclick();
  allowMessage = () => true;
  pulse(awayTabs, 2);
  assert.equal(readState(awayHost).deal, null);
  assert.equal(awayHost.nodes["cancel-deal"].hidden, true);
  awayHost.nodes.start.onclick();
  pulse(awayTabs, 4);
  assert(awayTabs.every(tab => tab.nodes.phase.textContent === "Round in play"));
  console.log("PASS: an unacknowledged role stalls the deal, which can be canceled and retried");

  const oldChecklist = awayGuest.nodes["location-reference"].children[0].children[0].children[0];
  oldChecklist.checked = true;
  oldChecklist.onchange();
  assert.equal(readState(awayGuest).markedLocations.length, 1);
  blocked.add(seat(awayGuest));
  const stillHere = [awayHost, readyOne, readyTwo];
  awayHost.nodes.stop.onclick();
  pulse(stillHere, 6);
  awayHost.nodes.start.onclick();
  pulse(stillHere, 4);
  blocked.delete(seat(awayGuest));
  pulse(awayTabs, 5);
  assert.equal(awayGuest.nodes.phase.textContent, "Round in play");
  assert.equal(awayGuest.nodes.card.hidden, true);
  assert.deepEqual(readState(awayGuest).markedLocations, []);
  assert.equal(awayGuest.nodes["location-reference"].children[0].children[0].children[0].checked, false);
  console.log("PASS: a guest who misses a deal gets a fresh checklist");


  settingsHost.nodes.stop.onclick();
  pulse(settingsTabs, 3);
  const previousSettings = readState(settingsHost).state.settings;
  settingsHost.nodes["round-minutes"].value = "0";
  settingsHost.nodes["round-minutes"].onchange();
  assert.deepEqual(readState(settingsHost).state.settings, previousSettings);
  assert.match(settingsHost.nodes["settings-status"].textContent, /1–60/);
  settingsHost.nodes["round-minutes"].value = "3";
  settingsHost.nodes["preset-name"].value = "spyfall2";
  settingsHost.nodes["save-preset"].onclick();
  assert.deepEqual(readState(settingsHost).state.settings, previousSettings);
  addLocation(settingsHost, "CORNER CAFÉ");
  assert.deepEqual(readState(settingsHost).state.settings, previousSettings);
  checkLocation(settingsHost, "Corner café", false);
  const lastLocation = checkLocation(settingsHost, "Cycling track", false);
  assert.equal(lastLocation.checked, true);
  assert.deepEqual(readState(settingsHost).state.settings.locations, ["Cycling track"]);
  settingsHost.nodes["location-preset"].value = "Local circuit";
  settingsHost.nodes["location-preset"].onchange();
  assert.equal(settingsGuests[0].nodes["round-locations"].hidden, true);
  const restoredSettingsHost = await open(settingsInvite, undefined, settingsHost.values);
  assert.deepEqual(readState(restoredSettingsHost).state.settings, previousSettings);
  assert(restoredSettingsHost.nodes["location-preset"].children.some(option => option.value === "Local circuit"));
  console.log("PASS: settings survive reload and reject invalid timers, empty lists and duplicate locations");

  const [earlierHost, earlierA, earlierB, earlierC, earlierD] = await electionRoom("Earlier");
  const earlierGuests = [earlierA, earlierB, earlierC, earlierD];
  cutBetween([earlierHost], earlierGuests, true);
  pulse(earlierGuests, 6);
  kick(earlierHost, "Earlier B");
  for (const tab of earlierGuests) tab.nodes.takeover.onclick();
  pulse(earlierGuests, 8);
  assert.equal(readState(earlierB).state.term, 2);
  blocked.add(seat(earlierA));
  const secondVoters = [earlierB, earlierC, earlierD];
  pulse(secondVoters, 6);
  for (const tab of secondVoters) tab.nodes.takeover.onclick();
  pulse(secondVoters, 8);
  assert.equal(readState(earlierC).state.term, 3);
  assert.equal(readState(earlierC).state.host, seat(earlierB));
  const afterThirdTerm = await open(earlierB.nodes.invite.value, "Joined in term three");
  pulse([...secondVoters, afterThirdTerm], 8);
  assert.equal(readState(afterThirdTerm).takeovers.length, 2);
  assert(Array.isArray(readState(earlierC).state.electorate.signature), "Admitting a player makes the current electorate signed");

  cutBetween([earlierHost], [...earlierGuests, afterThirdTerm], false);
  pulse([earlierHost, ...secondVoters, afterThirdTerm], 12);
  assert.equal(readState(earlierHost).state.term, 3);
  assert(readState(earlierHost).state.kicked.includes(seat(earlierB)));
  assert.match(earlierB.nodes.status.textContent, /removed you/);
  assert.equal(readState(earlierC).state.electorate.signature, null);
  assert.equal(readState(earlierC).state.electorate.recovery.base.data[0], 3);
  assert.equal(readState(earlierC).state.electorate.data[2].length, 5);
  assert(readState(afterThirdTerm).state.electorate.data[2].some(([peer]) => peer === seat(afterThirdTerm)));
  blocked.delete(seat(earlierA));
  const survivorsAfterEarlierKick = [earlierHost, earlierA, earlierC, earlierD, afterThirdTerm];
  pulse(survivorsAfterEarlierKick, 7);
  for (const tab of [earlierHost, earlierC, afterThirdTerm]) tab.nodes.takeover.onclick();
  pulse(survivorsAfterEarlierKick, 10);
  assert(survivorsAfterEarlierKick.every(tab => readState(tab).state.term === 4));
  assert(survivorsAfterEarlierKick.every(tab => readState(tab).state.kicked.includes(seat(earlierB))));
  assert(survivorsAfterEarlierKick.every(tab => readState(tab).state.electorate.data[2].length === 5));
  console.log("PASS: a term-one kick survives two missed takeovers and the room can replace the removed term-three host");

  const [lateOldHost, lateNewHost, lateC, lateD, lateE] = await electionRoom("History");
  const historyGuests = [lateNewHost, lateC, lateD, lateE];
  cutBetween([lateOldHost], historyGuests, true);
  pulse(historyGuests, 6);
  kick(lateOldHost, "History A");
  for (const tab of historyGuests) tab.nodes.takeover.onclick();
  pulse(historyGuests, 9);
  let sendHistory = false;
  let blockedHistoryPeer;
  allowMessage = (_sender, to, message) => {
    if (!sendHistory && to === blockedHistoryPeer) delete message.historyProof;
    return true;
  };
  const lateHistory = await open(lateNewHost.nodes.invite.value, "Late history guest");
  blockedHistoryPeer = seat(lateHistory);
  const historyTabs = [...historyGuests, lateHistory];
  pulse(historyTabs, 6);
  assert.equal(readState(lateHistory).state.term, 2);
  assert.equal(readState(lateHistory).takeovers.length, 0);
  lateNewHost.nodes.start.onclick();
  assert(!readState(lateNewHost).deal.roster.includes(seat(lateHistory)),
    "A late guest must finish syncing election history before the host deals them in");
  lateNewHost.nodes["cancel-deal"].onclick();
  sendHistory = true;
  pulse(historyTabs, 6);
  assert.equal(readState(lateHistory).takeovers.length, 1);
  lateNewHost.nodes.start.onclick();
  assert(readState(lateNewHost).deal.roster.includes(seat(lateHistory)));
  lateNewHost.nodes["cancel-deal"].onclick();
  pulse(historyTabs, 3);
  allowMessage = () => true;
  cutBetween([lateOldHost], [...historyGuests, lateHistory], false);
  pulse([lateOldHost, ...historyTabs], 10);
  assert.match(lateNewHost.nodes.status.textContent, /removed you/);
  const afterLateKick = [lateOldHost, lateC, lateD, lateE, lateHistory];
  for (const tab of [lateOldHost, lateC, lateD]) tab.nodes.takeover.onclick();
  pulse(afterLateKick, 10);
  assert(afterLateKick.every(tab => readState(tab).state.term === 3));
  console.log("PASS: a late joiner syncs the predecessor proof before dealing and verifies the inherited election");

  const [quorumHost, quorumSuccessor, quorumB, quorumC, quorumD] = await electionRoom("Signed quorum");
  const quorumGuests = [quorumSuccessor, quorumB, quorumC, quorumD];
  cutBetween([quorumHost], quorumGuests, true);
  pulse(quorumGuests, 6);
  kick(quorumHost, "Signed quorum C");
  kick(quorumHost, "Signed quorum D");
  for (const guest of quorumGuests) guest.nodes.takeover.onclick();
  pulse(quorumGuests, 8);
  const staleRosterPeer = seat(quorumB);
  let delayRosterBase = true;
  allowMessage = (_sender, to, message) => {
    if (to === staleRosterPeer && delayRosterBase) {
      if (message.snapshot?.electorate?.data?.[2].length === 6) {
        delete message.snapshot;
        delete message.snapshotSignature;
      }
      delete message.rosterBase;
    }
    return true;
  };
  const quorumLate = await open(quorumSuccessor.nodes.invite.value, "Signed quorum late");
  cutBetween([quorumHost], [quorumLate], true);
  pulse([...quorumGuests, quorumLate], 8);
  assert.equal(readState(quorumLate).state.electorate.data[2].length, 6);
  assert(Array.isArray(readState(quorumLate).state.electorate.signature));
  assert.equal(readState(quorumB).state.electorate.data[2].length, 5);
  blocked.add(seat(quorumSuccessor));
  cutBetween([quorumHost], [...quorumGuests, quorumLate], false);
  const quorumVoters = [quorumHost, quorumB, quorumLate];
  pulse([...quorumVoters, quorumC, quorumD], 12);
  assert.equal(readState(quorumB).state.electorate.data[2].length, 3);
  assert(readState(quorumB).state.electorate.amendment);
  delayRosterBase = false;
  pulse([...quorumVoters, quorumC, quorumD], 8);
  allowMessage = () => true;
  for (const voter of quorumVoters) {
    assert.equal(readState(voter).state.electorate.data[2].length, 4);
    assert.equal(readState(voter).state.kicked.length, 2);
    assert(readState(voter).state.electorate.data[2].some(([peer]) => peer === seat(quorumLate)));
    voter.nodes.takeover.onclick();
  }
  pulse(quorumVoters, 10);
  assert(quorumVoters.every(tab => readState(tab).state.term === 3));
  console.log("PASS: a signed roster received after an inherited kick restores the successor's admitted seat");

  const [carryHost, carryA, carryB, carryC, carryD] = await electionRoom("Carry");
  const carryE = await open(carryHost.nodes.invite.value, "Carry E");
  const carryF = await open(carryHost.nodes.invite.value, "Carry F");
  const carryoverGuests = [carryA, carryB, carryC, carryD, carryE, carryF];
  pulse([carryHost, ...carryoverGuests], 6);
  cutBetween([carryHost], carryoverGuests, true);
  pulse(carryoverGuests, 6);
  kick(carryHost, "Carry D");
  const firstKick = readState(carryHost).state.electorate;
  for (const guest of carryoverGuests) guest.nodes.takeover.onclick();
  pulse(carryoverGuests, 8);
  assert.equal(readState(carryB).state.host, seat(carryA));

  const staleGuests = [carryC, carryD, carryE, carryF];
  cutBetween([carryA, carryB], staleGuests, true);
  kick(carryA, "Carry F");
  pulse([carryA, carryB], 3);
  const secondKick = readState(carryB).state.electorate;
  assert(secondKick.data[3].includes(seat(carryF)));
  const carryObserver = players.get(seat(carryB));
  carryObserver.receive(seat(carryHost), { type: "presence", rosterUpdate: firstKick }, "Direct");
  assert.deepEqual(readState(carryB).state.electorate.recovery.base, secondKick);

  pulse(staleGuests, 6);
  for (const guest of staleGuests) guest.nodes.takeover.onclick();
  pulse(staleGuests, 8);
  const staleProof = new Map(readState(carryC).takeovers).get(2);
  assert(staleProof.electorate.data[2].some(([peer]) => peer === seat(carryF)));
  carryObserver.receive(seat(carryC), { type: "presence", takeover: staleProof }, "Direct");
  const carriedRoster = readState(carryB).state;
  assert.equal(carriedRoster.term, 3);
  for (const removed of [carryD, carryF]) {
    assert(carriedRoster.kicked.includes(seat(removed)));
    assert(!carriedRoster.players.some(player => player.id === seat(removed)));
    assert(!carriedRoster.electorate.data[2].some(([peer]) => peer === seat(removed)));
  }
  console.log("PASS: a stale takeover preserves kicks from the signed roster inside a recovery electorate");

  const [amendmentHost, amendmentA, amendmentB, amendmentC, amendmentD] = await electionRoom("Amendment");
  const amendmentGuests = [amendmentA, amendmentB, amendmentC, amendmentD];
  cutBetween([amendmentHost], amendmentGuests, true);
  pulse(amendmentGuests, 6);
  kick(amendmentHost, "Amendment B");
  const firstAmendment = readState(amendmentHost).state.electorate;
  for (const guest of amendmentGuests) guest.nodes.takeover.onclick();
  pulse(amendmentGuests, 8);
  blocked.add(seat(amendmentA));
  pulse([amendmentB, amendmentC, amendmentD], 6);
  for (const guest of [amendmentB, amendmentC, amendmentD]) guest.nodes.takeover.onclick();
  pulse([amendmentB, amendmentC, amendmentD], 8);
  assert.equal(readState(amendmentC).state.term, 3);

  const observer = players.get(seat(amendmentC));
  observer.receive(seat(amendmentD), { type: "presence", rosterUpdate: firstAmendment }, "Direct");
  assert(readState(amendmentC).state.electorate.recovery);
  const previousSeats = readState(amendmentA).state.players.filter(player => player.id !== seat(amendmentB));
  const predecessorHost = seat(amendmentA);
  const laterAmendment = createElectorate(observer.room, {
    term: 2, host: predecessorHost, version: 8, kicked: [seat(amendmentB)],
    players: [...previousSeats, { id: "newlyadded", name: "Added by predecessor" }],
  }, payload => [...sign(null, Buffer.from(payload), signingKeys.get(predecessorHost).privateKey)]);
  observer.receive(predecessorHost, { type: "presence", rosterUpdate: laterAmendment }, "Direct");
  const amendedState = readState(amendmentC).state;
  assert.equal(amendedState.electorate.recovery, undefined);
  assert.deepEqual(amendedState.electorate.amendment, laterAmendment);
  assert(amendedState.electorate.data[2].some(([peer]) => peer === "newlyadded"));

  const amendmentHistory = new Map(readState(amendmentC).takeovers);
  const predecessor = amendmentHistory.get(2);
  const legacyRecovery = recoverElectorate(predecessor, { amendment: laterAmendment, updates: [firstAmendment] });
  assert.deepEqual(legacyRecovery.data, amendedState.electorate.data);
  const nominee = seat(amendmentC);
  const legacyVoters = [amendmentHost, amendmentA, amendmentC].map(tab => {
    const id = seat(tab);
    const link = { id, verify: verifyPeer,
      sign: payload => [...sign(null, Buffer.from(payload), signingKeys.get(id).privateKey)] };
    return { id, election: makeElection(observer.room, legacyRecovery, link, rules.has_majority) };
  });
  for (const { election } of legacyVoters) election.cast(nominee);
  for (let exchange = 0; exchange < 3; exchange++) {
    for (const sender of legacyVoters) for (const receiver of legacyVoters) {
      if (sender !== receiver) receiver.election.receive(sender.id, sender.election.outgoing());
    }
  }
  const legacyProof = legacyVoters.find(voter => voter.id === nominee).election.proof();
  assert(legacyProof);
  assert(verifyTakeover(observer.room, legacyProof, 3, seat(amendmentB),
    verifyPeer, rules.has_majority, predecessor, amendmentHistory));
  console.log("PASS: takeover proofs certified with a redundant host kick remain verifiable");

  blocked.add(seat(amendmentB));
  pulse([amendmentC], 6);
  assert.equal(amendmentC.nodes.takeover.hidden, false);
  console.log("PASS: a newer amendment that includes an older kick preserves the election");

  const [legacyHost, legacyA, legacyB, legacyC, legacyD] = await electionRoom("Legacy");
  const legacyGuests = [legacyA, legacyB, legacyC, legacyD];
  blocked.add(seat(legacyHost));
  pulse(legacyGuests, 6);
  for (const guest of legacyGuests) guest.nodes.takeover.onclick();
  pulse(legacyGuests, 8);
  blocked.add(seat(legacyA));
  pulse([legacyB, legacyC, legacyD], 6);
  for (const guest of [legacyB, legacyC, legacyD]) guest.nodes.takeover.onclick();
  pulse([legacyB, legacyC, legacyD], 8);
  assert.equal(readState(legacyB).state.term, 3);
  const [legacyKey, legacyValue] = [...legacyB.values.entries()][0];
  const partial = JSON.parse(legacyValue);
  partial.takeovers = partial.takeovers.filter(([term]) => term !== 1);
  delete partial.state.hostHistory;
  delete partial.snapshotSignature;
  legacyB.values.set(legacyKey, JSON.stringify(partial));
  let withholdLegacy = true;
  const legacyOwner = seat(legacyB);
  allowMessage = (_sender, to, message) => {
    if (withholdLegacy && to === legacyOwner) delete message.historyProof;
    return true;
  };
  const migrated = await open(legacyB.browser.location.href, undefined, legacyB.values);
  const newLegacyPlayer = await open(migrated.nodes.invite.value, "Joined after upgrade");
  const upgradedRoom = [migrated, legacyC, legacyD, newLegacyPlayer];
  pulse(upgradedRoom, 6);
  assert.equal(readState(migrated).takeovers.length, 1);
  assert.equal(newLegacyPlayer.nodes.status.textContent, "Syncing room history…");
  withholdLegacy = false;
  pulse(upgradedRoom, 10);
  allowMessage = () => true;
  assert.deepEqual(readState(migrated).state.hostHistory, [seat(legacyHost), seat(legacyA), seat(migrated)]);
  assert.equal(readState(migrated).takeovers.length, 2);
  assert.equal(readState(newLegacyPlayer).takeovers.length, 2);
  migrated.nodes.start.onclick();
  assert(readState(migrated).deal.roster.includes(seat(newLegacyPlayer)));
  pulse(upgradedRoom, 5);
  assert.equal(newLegacyPlayer.nodes.phase.textContent, "Round in play");
  console.log("PASS: an upgraded host restores a missing predecessor proof and deals in a new guest");

  const legacyQuotaSave = readState(migrated);
  delete legacyQuotaSave.state.hostHistory;
  delete legacyQuotaSave.snapshotSignature;
  const legacyBeforeWrite = JSON.stringify(legacyQuotaSave);
  const quotaStorage = new Map([[legacyKey, legacyBeforeWrite]]);
  const oldConsoleError = console.error;
  const quotaReports = [];
  console.error = error => quotaReports.push(error);
  try {
    const rejectedMigration = await open(migrated.browser.location.href, undefined, quotaStorage,
      value => Boolean(JSON.parse(value).state?.hostHistory));
    assert.equal(rejectedMigration.nodes.entry.hidden, false);
    assert.equal(rejectedMigration.nodes.enter.disabled, false);
    assert.equal(rejectedMigration.nodes.room.hidden, true);
    assert.match(rejectedMigration.nodes.status.textContent, /could not be saved.*storage/i);
    assert.equal(quotaReports[0]?.cause?.name, "QuotaExceededError");
    assert.equal(quotaStorage.get(legacyKey), legacyBeforeWrite);
    assert.equal(players.has(legacyOwner), false, "Close the connection if the startup migration cannot be saved");
  } finally {
    console.error = oldConsoleError;
  }
  console.log("PASS: a quota failure during startup migration leaves the form usable and closes the connection");

  const mergeHost = await open("https://example.test/", "Preset mixer");
  addLocation(mergeHost, "Home office");
  mergeHost.nodes["enable-all-locations"].onclick();
  const combined = readState(mergeHost).state.settings.locations;
  assert.equal(combined.length, 25);
  assert.equal(readState(mergeHost).state.settings.preset, "Custom");
  assert(combined.includes("Lighthouse") && combined.includes("Book fair") && combined.includes("Home office"));
  mergeHost.nodes["preset-name"].value = "Combined";
  mergeHost.nodes["save-preset"].onclick();
  assert.equal(readState(mergeHost).state.settings.preset, "Combined");
  assert.deepEqual(readState(mergeHost).state.settings.locations, combined);
  checkLocation(mergeHost, "Lighthouse", false);
  mergeHost.nodes["preset-name"].value = "  coMBined  ";
  mergeHost.nodes["save-preset"].onclick();
  assert.match(mergeHost.nodes["settings-status"].textContent, /already in use/);
  assert.equal(readState(mergeHost).state.settings.preset, "Custom");
  mergeHost.nodes["location-preset"].value = "Combined";
  mergeHost.nodes["location-preset"].onchange();
  assert.deepEqual(readState(mergeHost).state.settings.locations, combined);
  console.log("PASS: a duplicate preset name cannot overwrite the saved location list");
  for (const location of Object.values(PRESETS).flat()) {
    const pool = characterPool(location);
    assert(pool.length >= 9 && new Set(pool).size === pool.length);
  }
  assert.deepEqual(characterPool("__proto__"), characterPool("Custom venue"));
  console.log("PASS: one checklist auto-saves combinations, named presets and unique local character roles");
  mergeHost.nodes["character-roles"].checked = false;
  mergeHost.nodes["character-roles"].onchange();
  const mergeInvite = mergeHost.nodes.invite.value;
  const mergeGuests = await Promise.all(["Merge guest 1", "Merge guest 2"].map(name => open(mergeInvite, name)));
  pulse([mergeHost, ...mergeGuests], 4);
  mergeHost.nodes.start.onclick();
  pulse([mergeHost, ...mergeGuests], 5);
  for (const tab of [mergeHost, ...mergeGuests]) {
    role(tab);
    assert.equal(readState(tab).card.character, undefined);
    assert.equal(tab.nodes["character-role"].hidden, true);
  }
  console.log("PASS: hosts can turn off private character assignments");

  console.log("PASS: roles, host loss and takeover, vote ties and auto-reveal, offline kick and denied rejoin, stop and redeal");
} finally {
  Date.now = realNow;
}
