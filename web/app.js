import { openIroh } from "./transport.js";
import {
  createElectorate, electorateId, electorateRevision, makeElection, recoverElectorate, successorElectorate,
  verifyElectorate, verifyTakeover,
} from "./takeover.js";

import { DEFAULT_SETTINGS, PRESETS, characterPool, locationLabel, validLocations, validSettings } from "./locations.js";

const CUSTOM = "Custom";
const CUSTOM_PRESETS_KEY = "spyfall:custom-location-presets";
const PULSE_MS = 1500;
const AWAY_MS = 7000;
const ID = /^[a-zA-Z0-9]{8,128}$/;
const ROOM = /^[0-9a-f]{32}$/;

class RoomStorageError extends Error {}

function randomHex() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
    byte.toString(16).padStart(2, "0")).join("");
}

function shareAddress(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function localOnly(url) {
  const host = url.hostname;
  return host === "localhost" || host.endsWith(".localhost") || /^127(?:\.\d{1,3}){3}$/.test(host)
    || ["[::1]", "[::]", "0.0.0.0"].includes(host);
}

function inviteUrl(base, room, host) {
  const url = new URL(base.href);
  url.hash = new URLSearchParams({ room, host });
  return url.href;
}

function load(storage, key) {
  try {
    return JSON.parse(storage.getItem(key));
  } catch {
    return null;
  }
}

function validSnapshot(value) {
  return value && Number.isSafeInteger(value.term) && Number.isSafeInteger(value.version)
    && value.term > 0 && value.version > 0 && ID.test(value.host)
    && Array.isArray(value.players) && value.players.length > 0 && value.players.length <= 10
    && value.players.every(player => player && ID.test(player.id)
      && typeof player.name === "string" && player.name.length <= 24)
    && new Set(value.players.map(player => player.id)).size === value.players.length
    && (value.players.some(player => player.id === value.host) || (Array.isArray(value.kicked) && value.kicked.includes(value.host)))
    && ["lobby", "playing", "revealed"].includes(value.phase)
    && (value.phase === "lobby" || (ROOM.test(value.round) && Number.isFinite(value.deadline)))
    && (value.kicked === undefined || (Array.isArray(value.kicked)
      && value.kicked.every(peer => typeof peer === "string" && ID.test(peer))
      && value.players.every(player => !value.kicked.includes(player.id))))
    && (value.voters === undefined || (Array.isArray(value.voters)
      && new Set(value.voters).size === value.voters.length
      && value.voters.every(peer => value.players.some(player => player.id === peer))
      && Number.isSafeInteger(value.voteCount) && value.voteCount >= 0 && value.voteCount <= value.voters.length))
    && (value.tally === undefined || (Array.isArray(value.tally)
      && value.tally.every(entry => entry && value.voters?.includes(entry.id)
        && Number.isSafeInteger(entry.count) && entry.count > 0)))
    && (value.hostHistory === undefined || (Array.isArray(value.hostHistory)
      && value.hostHistory.length === value.term
      && value.hostHistory.every(host => typeof host === "string" && ID.test(host))
      && value.hostHistory.at(-1) === value.host))
    && (value.settings === undefined || validSettings(value.settings))
    && (value.roundLocations === undefined || validLocations(value.roundLocations))
    && (value.starter === undefined || (value.voters?.includes(value.starter)
      && Number.isInteger(value.starterRoll) && value.starterRoll >= 1 && value.starterRoll <= 10))
    && (value.ballots === undefined || (value.phase === "revealed" && Array.isArray(value.ballots)
      && value.ballots.length <= (value.voters?.length ?? 0)
      && value.ballots.every(row => Array.isArray(row) && row.length === 2
        && row.every(peer => value.voters.includes(peer)))
      && new Set(value.ballots.map(([voter]) => voter)).size === value.ballots.length))
    && (value.phase !== "revealed" || ((value.roundLocations ?? DEFAULT_SETTINGS.locations).includes(value.location)
      && value.players.some(player => player.id === value.spy)));
}

function pick(rule, count) {
  let value;
  do {
    value = rule(count, crypto.getRandomValues(new Uint32Array(1))[0]);
  } while (value === -1);
  return value;
}

export async function startApp({
  browser = globalThis, transport = openIroh, storage = browser.localStorage, rules,
} = {}) {
  const { document, history, location, navigator } = browser;
  const $ = id => document.getElementById(id);
  const pageAddress = shareAddress(location.href);
  const shareUrlKey = `spyfall:share-url:${location.pathname}`;
  let shareBase = shareAddress(load(storage, shareUrlKey)) ?? pageAddress;
  const params = new URLSearchParams(location.hash.slice(1));
  const hasInvite = ROOM.test(params.get("room") ?? "") && ID.test(params.get("host") ?? "");
  const initialRoom = hasInvite ? params.get("room") : null;
  const initialHost = hasInvite ? params.get("host") : null;
  $("enter").textContent = hasInvite ? "Join room" : "Create room";

  async function enter(name, room, anchor, saved) {
    let core = rules;
    if (!core) {
      const response = await fetch("./pkg/spyfall_core.wasm");
      if (!response.ok) throw new Error("Game rules could not be loaded");
      const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
      core = instance.exports;
    }
    const seed = saved?.seed ?? Array.from(crypto.getRandomValues(new Uint8Array(32)));
    const key = "spyfall:" + room;
    let state = saved?.state ?? null;
    let latestSnapshot = saved?.snapshotSignature && state
      ? { snapshot: state, snapshotSignature: saved.snapshotSignature } : null;
    let card = saved?.card ?? null;
    let deal = saved?.deal ?? null;
    let election = null;
    const takeovers = new Map(saved?.takeovers ?? []);
    const pendingHistory = new Map();
    let receivedRosterBase = saved?.receivedRosterBase;
    const rosterUpdates = new Map(saved?.rosterUpdates ?? []);
    const enabledPresets = new Map(saved?.enabledPresets ?? []);
    let announced = false;
    let spyVote = saved?.spyVote ?? null;
    let confirmedSpyVote = null;
    let spyVotes = new Map(saved?.spyVotes ?? []);
    let renderedVoters = "";
    let renderedRoster = "";
    let renderedErrors = "";
    let showing = false;
    let renderedRound;
    let renderedLocations = "";
    let renderedVotes = "";
    let renderedPresetNames = "";
    let renderedLocationsCatalog = "";
    const extraLocations = new Set(saved?.extraLocations ?? []);
    let markedLocations = new Set(saved?.markedLocations ?? []);
    let nextRosterUpdate = 0;
    const savedPresets = load(storage, CUSTOM_PRESETS_KEY);
    const localPresets = new Map((Array.isArray(savedPresets) ? savedPresets : []).filter(entry =>
      Array.isArray(entry) && typeof entry[0] === "string" && validLocations(entry[1])));
    const seen = new Map();
    const acknowledgments = new Set();
    const link = await transport(seed, room, receive);
    const id = link.id;

    function kicked() {
      return state?.kicked?.includes(id) ?? false;
    }
    anchor ??= id;

    function save() {
      storage.setItem(key, JSON.stringify({
        name, seed, state, card, deal, spyVote, spyVotes: [...spyVotes], markedLocations: [...markedLocations],
        election: election?.saved(), takeovers: [...takeovers], rosterUpdates: [...rosterUpdates], receivedRosterBase,
        enabledPresets: [...enabledPresets], extraLocations: [...extraLocations],
        snapshotSignature: latestSnapshot?.snapshot === state ? latestSnapshot.snapshotSignature : undefined,
      }));
    }

    function syncElection(savedElection) {
      const electorate = state?.electorate;
      if (!electorate) {
        election = null;
      } else if (electorateId(election?.electorate) !== electorateId(electorate)) {
        election = verifyElectorate(room, electorate, state.term, state.host, link.verify, takeovers.get(state.term - 1), takeovers)
          ? makeElection(room, electorate, link, core.has_majority, savedElection) : null;
      }
    }

    function statusFor(peer) {
      const known = seen.get(peer);
      if (!known || Date.now() - known.at >= AWAY_MS) return "Away";
      return known.path;
    }

    function isHost() {
      return state?.host === id;
    }

    function eligible() {
      return state?.players.filter(player => player.id === id || statusFor(player.id) !== "Away") ?? [];
    }

    function nextHistoryTerm() {
      if (!state) return 1;
      for (let term = 1; term < state.term; term++) {
        if (!takeovers.has(term)) return term;
      }
      return state.term;
    }

    function requestedHistoryTerm() {
      if (isHost() && !state.hostHistory) {
        // Older saves may only know the end of the chain. Work back from
        // the current host, then verify the recovered proofs in term order.
        for (let term = state.term - 1; term >= 1; term--) {
          if (!takeovers.has(term) && !pendingHistory.has(term)) return term;
        }
      }
      return nextHistoryTerm();
    }

    function readyToDeal() {
      return eligible().filter(player => player.id === id || (seen.get(player.id)?.term === state.term
        && (state.term === 1 || seen.get(player.id)?.historyNext >= state.term)));
    }

    function candidate() {
      if (!election || !state || isHost()
          || (statusFor(state.host) !== "Away" && !state.kicked?.includes(state.host))) return null;
      const voters = new Set(election.electorate.data[2].map(([peer]) => peer));
      return eligible().filter(player => voters.has(player.id)).map(player => player.id).sort()[0] ?? null;
    }

    function canCastTakeover(nominee) {
      if (!nominee) return false;
      const previous = election.nomination();
      const latest = election.latestRank();
      return !previous || nominee !== previous[1]
        || (latest && (latest[0] > previous[0] || (latest[0] === previous[0] && latest[1] > previous[1])));
    }

    function canAdmit() {
      return isHost() && !kicked() && state.phase !== "playing" && !deal;
    }

    function render() {
      const playing = state?.phase === "playing";
      const revealed = state?.phase === "revealed";
      const roster = state?.players ?? [];
      $("room").hidden = kicked();
      $("invite").value = inviteUrl(shareBase, room, state?.host ?? anchor);
      $("phase").textContent = playing ? "Round in play" : revealed ? "Round revealed" : "Lobby";
      $("status").textContent = kicked() ? "The host removed you from the room." : !state ? "Connecting to the room…"
        : !roster.some(player => player.id === id) ? "Waiting for a seat…"
        : nextHistoryTerm() < state.term ? "Syncing room history…"
        : statusFor(state.host) === "Away" && !isHost() ? "Host is away" : "Room connected";
      $("notice").textContent = kicked() ? "" : deal && state?.phase !== "playing" && deal.round !== state?.round
        ? `Dealing roles · ${acknowledgments.size} of ${deal.roster.length} ready`
        : playing ? "Ask questions aloud. Try to identify the spy before time runs out."
        : isHost() && eligible().length >= 3 && readyToDeal().length < 3 ? "Waiting for players to sync room history."
        : revealed ? "Deal again when everyone is ready."
        : roster.length < 3 ? "Invite at least three players to begin." : "Ready to deal.";
      const left = playing ? core.seconds_left(state.deadline, Date.now()) : 0;
      $("timer").textContent = playing ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : "";
      const currentCard = !kicked() && playing && card?.round === state.round;
      const visibleRound = playing || revealed ? state.round : undefined;
      if (renderedRound !== visibleRound) {
        renderedRound = visibleRound;
        $("round-locations").open = false;
        showing = false;
      }
      $("card").hidden = !currentCard;
      $("role").hidden = !currentCard || !showing;
      $("show-role").textContent = showing ? "Hide my role" : "Show my role";
      $("show-role").setAttribute("aria-expanded", String(showing));
      $("role").textContent = currentCard && showing
        ? card.location === null ? "You are the spy." : `Location · ${card.location}` : "";
      $("character-role").hidden = !currentCard || !showing || !card.character;
      $("character-role").textContent = currentCard && showing && card.character ? `Role · ${card.character}` : "";
      const voters = state?.voters ?? [];
      const duplicateNames = new Set(roster.map(player => player.name.toLowerCase())).size < roster.length;
      const names = new Map(roster.map((player, index) =>
        [player.id, duplicateNames ? `${index + 1}. ${player.name}` : player.name]));
      const nameFor = peer => names.get(peer);
      const alreadyVoted = spyVote?.round === state?.round && voters.includes(spyVote?.suspect);
      $("spy-ballot").hidden = !playing || !voters.includes(id) || alreadyVoted;
      const voterKey = JSON.stringify(voters.map(peer => [peer, nameFor(peer)]));
      if (voterKey !== renderedVoters) {
        renderedVoters = voterKey;
        const previous = $("suspect").value;
        const prompt = document.createElement("option");
        prompt.value = "";
        prompt.textContent = "Choose a player";
        const options = voters.map(peer => {
          const option = document.createElement("option");
          option.value = peer;
          option.textContent = nameFor(peer);
          return option;
        });
        $("suspect").replaceChildren(prompt, ...options);
        $("suspect").value = voters.includes(previous) ? previous : "";
      }
      $("vote-progress").hidden = !playing || !voters.includes(id);
      const voteConfirmed = alreadyVoted && (isHost() ? spyVotes.get(id) === spyVote.suspect
        : confirmedSpyVote?.round === state.round && confirmedSpyVote.suspect === spyVote.suspect);
      $("vote-progress").textContent = playing
        ? `${state.voteCount ?? 0} of ${voters.length} voted.${voteConfirmed ? " Your vote is in."
          : alreadyVoted ? " Vote saved. Waiting for the host to confirm." : ""}` : "";
      $("result").hidden = !revealed || kicked();
      let result = revealed ? `${nameFor(state.spy)} was the spy. Location · ${state.location}` : "";
      if (revealed && state.tally?.length) {
        const highest = Math.max(...state.tally.map(entry => entry.count));
        const leaders = state.tally.filter(entry => entry.count === highest).map(entry => nameFor(entry.id));
        result += leaders.length === 1
          ? ` · Most votes: ${leaders[0]} (${highest})` : ` · Tie: ${leaders.join(", ")} (${highest} each)`;
      }
      $("result").textContent = result;
      $("question-starter").hidden = !playing || !state.starter;
      $("question-starter").textContent = playing && state.starter
        ? `Roll ${state.starterRoll} · ${nameFor(state.starter)} asks the first question.` : "";
      $("round-locations").hidden = !playing;
      renderLocationReference(playing);
      renderVoteBreakdown(revealed, nameFor);
      renderSettings();
      $("start").hidden = !isHost() || playing;
      $("start").disabled = readyToDeal().length < 3 || Boolean(deal && deal.round !== state?.round);
      $("cancel-deal").hidden = !isHost() || !deal || deal.round === state?.round;
      $("reveal").hidden = !isHost() || !playing || deal?.round !== state.round;
      $("stop").hidden = !isHost() || !playing;
      const nominee = candidate();
      $("takeover").hidden = !nominee || kicked();
      $("takeover").disabled = !canCastTakeover(nominee);
      $("takeover").textContent = canCastTakeover(nominee) ? `Vote to make ${nameFor(nominee)} host`
        : nominee ? "Waiting for takeover votes" : "";
      const rosterKey = JSON.stringify([state?.host, roster, roster.map(player => statusFor(player.id))]);
      if (rosterKey !== renderedRoster) {
        renderedRoster = rosterKey;
        $("players").replaceChildren(...roster.map(player => {
          const row = document.createElement("li");
          const label = document.createElement("span");
          label.textContent = nameFor(player.id) + (player.id === state.host ? " · Host" : "");
          const tools = document.createElement("div");
          tools.className = "player-tools";
          const path = document.createElement("span");
          path.textContent = player.id === id ? "This device" : statusFor(player.id);
          tools.append(path);
          if (isHost() && player.id !== id) {
            const kickButton = document.createElement("button");
            kickButton.type = "button";
            kickButton.className = "secondary kick";
            kickButton.textContent = "Kick";
            kickButton.setAttribute("aria-label", `Kick ${nameFor(player.id)}`);
            kickButton.onclick = () => {
              if (browser.confirm(`Kick ${nameFor(player.id)} from this room?`)) kickPlayer(player.id);
            };
            tools.append(kickButton);
          }
          row.append(label, tools);
          return row;
        }));
      }
      $("connection-details").hidden = !roster.some(player => statusFor(player.id) === "Relay");
      $("connection-info").textContent = browser.isSecureContext === false
        ? "Page loaded over HTTP." : "";
      const errors = roster.filter(player => statusFor(player.id) === "Relay").map(player =>
        `${player.name} · ${link.detail?.(player.id) ?? "Using the iroh relay"}`);
      const errorsKey = JSON.stringify(errors);
      if (renderedErrors !== errorsKey) {
        renderedErrors = errorsKey;
        $("connection-errors").replaceChildren(...errors.map(error => {
          const row = document.createElement("li");
          row.textContent = error;
          return row;
        }));
      }
    }

    function renderLocationReference(playing) {
      const locations = playing ? state.roundLocations ?? DEFAULT_SETTINGS.locations : [];
      const stamp = JSON.stringify([state?.round, locations]);
      if (stamp === renderedLocations) return;
      renderedLocations = stamp;
      $("location-reference").replaceChildren(...locations.map(location => {
        const row = document.createElement("li");
        const label = document.createElement("label");
        const check = document.createElement("input");
        check.type = "checkbox";
        check.checked = markedLocations.has(location);
        check.onchange = () => {
          if (check.checked) markedLocations.add(location);
          else markedLocations.delete(location);
          save();
        };
        const text = document.createElement("span");
        text.textContent = location;
        label.append(check, text);
        row.append(label);
        return row;
      }));
    }

    function renderVoteBreakdown(revealed, nameFor) {
      const ballots = revealed ? state.ballots ?? [] : [];
      $("vote-breakdown").hidden = !ballots.length;
      const voters = ballots.length ? state.voters : [];
      const stamp = JSON.stringify([state?.round, ballots, state?.tally, voters.map(nameFor)]);
      if (stamp === renderedVotes) return;
      renderedVotes = stamp;
      const tally = new Map((state?.tally ?? []).map(({ id, count }) => [id, count]));
      const maximum = Math.max(1, ...tally.values());
      $("vote-chart").replaceChildren(...voters.map(peer => {
        const row = document.createElement("li");
        const name = document.createElement("span");
        name.textContent = nameFor(peer);
        const bar = document.createElement("progress");
        const count = tally.get(peer) ?? 0;
        bar.max = maximum;
        bar.value = count;
        bar.setAttribute("aria-label", `${nameFor(peer)} received ${count} votes`);
        const score = document.createElement("span");
        score.textContent = String(count);
        row.append(name, bar, score);
        return row;
      }));
      $("vote-flow").replaceChildren(...ballots.map(([voter, suspect]) => {
        const row = document.createElement("li");
        row.textContent = `${nameFor(voter)} → ${nameFor(suspect)}${voter === state.spy ? " · Spy, excluded from tally" : ""}`;
        return row;
      }));
    }

    function settingsEditable() {
      return isHost() && !kicked() && state.phase !== "playing" && !deal;
    }

    function presetChoices() {
      const settings = state.settings ?? DEFAULT_SETTINGS;
      const presets = new Map([...Object.entries(PRESETS), ...localPresets]);
      if (!presets.has(settings.preset)) presets.set(settings.preset, settings.locations);
      presets.set(CUSTOM, enabledPresets.get(CUSTOM) ?? settings.locations);
      return presets;
    }

    function locationCatalog(presets) {
      const names = new Map();
      for (const [preset, locations] of presets) {
        if (preset === CUSTOM) continue;
        for (const location of locations) {
          const key = location.toLowerCase();
          if (!names.has(key)) names.set(key, { location, sources: [] });
          names.get(key).sources.push(preset);
        }
      }
      for (const location of [...extraLocations, ...presets.get(CUSTOM), ...(state.settings?.locations ?? [])]) {
        if (!names.has(location.toLowerCase())) names.set(location.toLowerCase(), { location, sources: [] });
      }
      return [...names.values()];
    }

    function updateSettings(settings) {
      if (!settingsEditable() || !validSettings(settings)) return false;
      enabledPresets.set(settings.preset, settings.locations);
      revise({ settings });
      pulse();
      return true;
    }

    function changeLocations(locations) {
      const settings = state.settings ?? DEFAULT_SETTINGS;
      if (!updateSettings({ ...settings, preset: CUSTOM, locations })) {
        $("settings-status").textContent = "Keep 1–40 locations enabled.";
        return false;
      }
      $("settings-status").textContent = "Custom locations updated.";
      return true;
    }

    function renderSettings() {
      $("host-options").hidden = !settingsEditable();
      if (!settingsEditable()) return;
      const settings = state.settings ?? DEFAULT_SETTINGS;
      if (document.activeElement !== $("round-minutes")) $("round-minutes").value = settings.minutes;
      $("character-roles").checked = settings.characterRoles ?? true;
      const presets = presetChoices();
      const names = JSON.stringify([...presets.keys()]);
      if (names !== renderedPresetNames) {
        renderedPresetNames = names;
        $("location-preset").replaceChildren(...[...presets.keys()].map(preset => {
          const option = document.createElement("option");
          option.value = option.textContent = preset;
          return option;
        }));
      }
      $("location-preset").value = settings.preset;
      const catalog = locationCatalog(presets);
      const stamp = JSON.stringify(catalog);
      if (stamp !== renderedLocationsCatalog) {
        renderedLocationsCatalog = stamp;
        $("location-options").replaceChildren(...catalog.map(({ location, sources }) => {
          const label = document.createElement("label");
          const check = document.createElement("input");
          check.type = "checkbox";
          check.value = location;
          check.onchange = () => {
            const enabled = (state.settings ?? DEFAULT_SETTINGS).locations;
            const key = location.toLowerCase();
            const without = enabled.filter(item => item.toLowerCase() !== key);
            if (!changeLocations(check.checked ? [...without, location] : without)) check.checked = !check.checked;
          };
          label.append(check, sources.length ? `${location} · ${sources.join(", ")}` : location);
          return label;
        }));
      }
      const enabled = new Set(settings.locations.map(location => location.toLowerCase()));
      for (const label of $("location-options").children) {
        const check = label.children[0];
        check.checked = enabled.has(check.value.toLowerCase());
      }
    }

    function revise(fields) {
      state = { ...state, ...fields, version: state.version + 1 };
      if (fields.players) {
        state.electorate = createElectorate(room, state, link.sign);
        syncElection();
      }
      if (announced) {
        save();
        render();
      }
    }

    function send(peer, message) {
      link.send(peer, message);
    }

    function snapshotMessage(snapshot) {
      return JSON.stringify(["spyfall-room-state/1", room, snapshot]);
    }

    function publicUpdate() {
      if (isHost() && latestSnapshot?.snapshot !== state) {
        latestSnapshot = { snapshot: state, snapshotSignature: link.sign(snapshotMessage(state)) };
      }
      return latestSnapshot?.snapshot === state ? latestSnapshot : {};
    }

    function pulse() {
      if (kicked()) {
        render();
        return;
      }
      const peers = new Set(state?.players.map(player => player.id) ?? []);
      const update = publicUpdate();
      const base = rosterBase();
      const rosterRevision = electorateRevision(base);
      const rosters = [...rosterUpdates.values()];
      const rosterUpdate = rosters.length ? rosters[nextRosterUpdate++ % rosters.length] : undefined;
      peers.add(anchor);
      peers.delete(id);
      for (const peer of peers) {
        const known = seen.get(peer);
        if (known && Date.now() - known.at >= AWAY_MS && !known.reset) {
          link.reset(peer);
          known.reset = true;
        }
        send(peer, {
          type: "presence", name, term: state?.term, version: state?.version,
          signedSnapshot: Boolean(update.snapshotSignature), historyNext: requestedHistoryTerm(),
          historyProof: known?.historyNext !== known?.term ? takeovers.get(known?.historyNext) : undefined,
          election: election?.outgoing(),
          takeover: takeovers.get(known?.term),
          rosterUpdate, rosterRevision,
          rosterBase: known?.term !== state?.term || (known?.rosterRevision ?? 0) < rosterRevision ? base : undefined,
          ...(known?.term !== state?.term || known?.version !== state?.version || !known?.signedSnapshot ? update : {}),
          spyVote: peer === state?.host ? spyVote : undefined,
          confirmedSpyVote: isHost() && state.phase === "playing" && spyVotes.has(peer)
            ? { round: state.round, suspect: spyVotes.get(peer) } : undefined,
        });
        if (isHost() && deal?.roster.includes(peer) && !acknowledgments.has(peer)) {
          send(peer, { type: "role", round: deal.round, location: deal.spy === peer ? null : deal.location,
            character: deal.spy === peer ? undefined : deal.characters?.[peer] });
        }
      }
      render();
    }

    function acceptSnapshot(peer, incoming, signature) {
      if (!validSnapshot(incoming)) return;
      if (!state) {
        if (incoming.host !== anchor) return;
      } else if (incoming.term !== state.term || incoming.host !== state.host || incoming.version < state.version) {
        return;
      }
      if (incoming.term === latestSnapshot?.snapshot.term
          && incoming.version === latestSnapshot.snapshot.version) return;
      const signed = Array.isArray(signature) && link.verify(incoming.host, snapshotMessage(incoming), signature);
      if (!signed && (signature !== undefined || incoming.host !== peer || incoming.version === state?.version)) return;
      if (incoming.round !== state?.round) markedLocations.clear();
      latestSnapshot = signed ? { snapshot: incoming, snapshotSignature: signature } : null;
      state = incoming;
      for (const update of rosterUpdates.values()) reconcileRoster(update);
      if (spyVote && (incoming.phase !== "playing" || spyVote.round !== incoming.round
          || !incoming.voters?.includes(spyVote.suspect))) spyVote = null;
      syncElection();
      if (kicked()) {
        card = spyVote = null;
        for (const player of state.players) link.reset(player.id);
      }
      save();
    }

    function finishDeal() {
      if (!deal || deal.round === state.round
          || !deal.roster.every(peer => acknowledgments.has(peer))) return;
      spyVote = null;
      spyVotes.clear();
      markedLocations.clear();
      const config = deal.settings ?? state.settings ?? DEFAULT_SETTINGS;
      revise({ phase: "playing", round: deal.round, deadline: Date.now() + config.minutes * 60_000,
        roundLocations: config.locations, starter: deal.starter, starterRoll: deal.starterRoll,
        voters: deal.roster, voteCount: 0, location: undefined, spy: undefined, tally: undefined, ballots: undefined });
      pulse();
    }

    function clearRound({ keepPrivate = false } = {}) {
      if (!keepPrivate) {
        card = spyVote = confirmedSpyVote = null;
        markedLocations.clear();
      }
      deal = null;
      spyVotes.clear();
      acknowledgments.clear();
      return { phase: "lobby", round: keepPrivate ? state.round : undefined, deadline: undefined, voters: undefined,
        voteCount: undefined, location: undefined, spy: undefined, tally: undefined, ballots: undefined,
        roundLocations: undefined, starter: undefined, starterRoll: undefined };
    }

    function revealRound() {
      if (!isHost() || state.phase !== "playing" || deal?.round !== state.round) return;
      const { spy, location } = deal;
      const ballots = [...spyVotes];
      const tally = new Map();
      for (const [voter, suspect] of ballots) {
        if (voter !== spy) tally.set(suspect, (tally.get(suspect) ?? 0) + 1);
      }
      deal = null;
      revise({ phase: "revealed", spy, location, ballots,
        tally: [...tally].map(([id, count]) => ({ id, count })) });
      pulse();
    }

    function completeVoting() {
      const voters = state.voters;
      if (!voters?.length || !voters.every(peer => spyVotes.has(peer))) return;
      revealRound();
    }

    function recordVote(peer, vote) {
      if (!isHost() || state.phase !== "playing" || vote?.round !== state.round
          || !state.voters?.includes(peer) || !state.voters.includes(vote.suspect)
          || spyVotes.has(peer)) return;
      spyVotes.set(peer, vote.suspect);
      revise({ voteCount: spyVotes.size });
      completeVoting();
    }

    function kickPlayer(peer) {
      if (!isHost() || peer === id || !state.players.some(player => player.id === peer)) return;
      const players = state.players.filter(player => player.id !== peer);
      const kickedPeers = [...(state.kicked ?? []), peer];
      const update = { players, kicked: kickedPeers };
      if (state.phase === "playing" && deal && deal.spy !== peer) {
        const voters = (state.voters ?? deal.roster).filter(voter => voter !== peer);
        if (voters.length >= 3) {
          for (const [voter, suspect] of spyVotes) {
            if (voter === peer || suspect === peer) spyVotes.delete(voter);
          }
          deal.roster = deal.roster.filter(voter => voter !== peer);
          if (spyVote?.suspect === peer) spyVote = null;
          Object.assign(update, { voters, voteCount: spyVotes.size });
          if (state.starter === peer) Object.assign(update, { starter: undefined, starterRoll: undefined });
        } else {
          Object.assign(update, clearRound());
        }
      } else if (deal || state.phase !== "lobby") {
        Object.assign(update, clearRound());
      }
      revise(update);
      send(peer, { type: "presence", term: state.term, ...publicUpdate() });
      completeVoting();
      pulse();
    }

    function rosterBase() {
      const electorate = state?.electorate;
      const local = electorate?.recovery?.base ?? (Array.isArray(electorate?.signature) ? electorate : undefined);
      if (receivedRosterBase?.data?.[0] !== state?.term
          || electorateRevision(receivedRosterBase) <= electorateRevision(local)) return local;
      return receivedRosterBase;
    }

    function receiveRosterBase(base) {
      if (!state || !Array.isArray(base?.signature) || electorateRevision(base) <= electorateRevision(rosterBase())
          || !verifyElectorate(room, base, state.term, state.host, link.verify)) return;
      receivedRosterBase = base;
      for (const update of rosterUpdates.values()) reconcileRoster(update);
      save();
    }

    function reconcileRoster(update) {
      const proof = takeovers.get(update?.data?.[0]);
      if (!proof || !update) return;
      const [, , before] = proof.electorate.data;
      const [, , after, excluded] = update.data;
      const signedBase = rosterBase();
      const [, , signedPlayers, signedKicks] = signedBase?.data ?? [];
      const kicked = [...new Set([...(state.kicked ?? []), ...excluded, ...(signedKicks ?? [])])];
      const players = state.players.filter(player => !kicked.includes(player.id));
      const additions = [...(signedPlayers ?? []), ...after.filter(([peer]) => !before.some(([old]) => old === peer))];
      for (const [peer, name] of additions) {
        if (players.length < 10 && !kicked.includes(peer) && !players.some(player => player.id === peer)) {
          players.push({ id: peer, name });
        }
      }
      const fields = { players, kicked };
      const previous = state.electorate;
      const predecessor = takeovers.get(state.term - 1);
      if (predecessor) {
        const amendment = rosterUpdates.get(state.term - 1) ?? previous?.recovery?.amendment ?? previous?.amendment;
        const base = signedBase ?? successorElectorate(predecessor, amendment);
        const voters = new Set(base.data[2].map(([peer]) => peer));
        const updates = [...rosterUpdates.values()].filter(checkpoint => checkpoint.data[0] < state.term
          && checkpoint.data[3].some(peer => voters.has(peer)));
        const electorate = updates.length
          ? recoverElectorate(predecessor, { base: signedBase, amendment, updates }) : base;
        if (electorateId(electorate) !== electorateId(previous)) fields.electorate = electorate;
      }
      if (!fields.electorate && players.length === state.players.length
          && kicked.length === (state.kicked?.length ?? 0)
          && players.every((player, index) => player.id === state.players[index].id)) return;
      if (state.voters?.some(peer => kicked.includes(peer))) {
        // The roster can arrive before the round snapshot. Keep the round ID
        // with the guest's private state so a snapshot for that round can restore play.
        const keepPrivate = !isHost() && !kicked.includes(id) && !kicked.includes(state.host)
          && state.phase === "playing" && !state.voters.some(peer => excluded.includes(peer));
        Object.assign(fields, clearRound({ keepPrivate }));
      }
      if (isHost() && !kicked.includes(id)) revise(fields);
      else {
        state = { ...state, ...fields };
        syncElection();
      }
    }

    function receiveRosterUpdate(update) {
      const term = update?.data?.[0];
      const proof = takeovers.get(term);
      if (!proof || !update || electorateRevision(update) <= electorateRevision(proof.electorate)
          || electorateRevision(update) <= electorateRevision(rosterUpdates.get(term))
          || !verifyElectorate(room, update, term, proof.electorate.data[1], link.verify)) return;
      rosterUpdates.set(term, update);
      reconcileRoster(update);
      save();
    }

    function rememberProof(term, proof) {
      takeovers.set(term, proof);
      const { amendment, recovery } = proof.electorate;
      for (const update of [amendment, recovery?.amendment, ...(recovery?.updates ?? [])]) {
        if (!update) continue;
        const originalTerm = update.data[0];
        if (electorateRevision(update) > electorateRevision(rosterUpdates.get(originalTerm))) {
          rosterUpdates.set(originalTerm, update);
        }
      }
    }

    function publishRecoveredHistory() {
      if (!isHost() || state.term <= 1 || state.hostHistory) return;
      const verified = new Map();
      const hosts = [];
      let successor;
      for (let term = 1; term < state.term; term++) {
        const proof = takeovers.get(term) ?? pendingHistory.get(term);
        const previousHost = proof?.electorate?.data?.[1];
        if (!proof) return;
        if ((successor && previousHost !== successor)
            || !verifyTakeover(room, proof, term, previousHost, link.verify,
              core.has_majority, verified.get(term - 1), verified)) {
          pendingHistory.clear();
          return;
        }
        verified.set(term, proof);
        hosts.push(previousHost);
        successor = proof.nominee;
      }
      if (successor !== state.host) {
        pendingHistory.clear();
        return;
      }
      for (const [term, proof] of verified) {
        if (!takeovers.has(term)) rememberProof(term, proof);
      }
      pendingHistory.clear();
      revise({ hostHistory: [...hosts, id] });
      for (const update of rosterUpdates.values()) reconcileRoster(update);
      syncElection();
      if (announced) save();
    }

    function receiveHistoryProof(proof) {
      if (isHost() && !state.hostHistory) {
        const term = requestedHistoryTerm();
        const next = takeovers.get(term + 1) ?? pendingHistory.get(term + 1);
        const expected = term === state.term - 1 ? id : next?.electorate?.data?.[1];
        if (term < state.term && proof.electorate?.data?.[0] === term && proof.nominee === expected) {
          pendingHistory.set(term, proof);
          publishRecoveredHistory();
        }
        return;
      }
      const term = nextHistoryTerm();
      if (!state?.hostHistory || term >= state.term || proof.nominee !== state.hostHistory[term]
          || !verifyTakeover(room, proof, term, state.hostHistory[term - 1], link.verify,
            core.has_majority, takeovers.get(term - 1), takeovers)) return;
      rememberProof(term, proof);
      for (const update of rosterUpdates.values()) reconcileRoster(update);
      syncElection();
      save();
    }

    function applyTakeover(proof) {
      if (!state || !verifyTakeover(room, proof, state.term, state.host, link.verify, core.has_majority,
        takeovers.get(state.term - 1), takeovers)) return;
      const [, , seats, excluded] = proof.electorate.data;
      const previous = rosterBase();
      rememberProof(state.term, proof);
      const previousHosts = state.hostHistory
        ?? [...takeovers].sort(([a], [b]) => a - b).map(([, entry]) => entry.electorate.data[1]);
      const hostHistory = previousHosts.length === state.term ? [...previousHosts, proof.nominee] : undefined;
      state = {
        term: state.term + 1, version: 1, host: proof.nominee, hostHistory,
        players: seats.map(([id, name]) => ({ id, name })), kicked: excluded, settings: state.settings,
        electorate: successorElectorate(proof), ...clearRound(),
      };
      syncElection();
      if (electorateRevision(previous) > electorateRevision(proof.electorate.recovery?.base)) {
        receiveRosterUpdate(previous);
      }
      for (const update of rosterUpdates.values()) reconcileRoster(update);
      anchor = state.host;
      history.replaceState(null, "", inviteUrl(pageAddress, room, state.host));
      save();
    }

    function updateElection(peer, message) {
      if (!election || !message) return;
      const before = JSON.stringify(election.saved());
      election.receive(peer, message);
      if (before !== JSON.stringify(election.saved())) save();
      const proof = election.proof();
      if (proof) applyTakeover(proof);
    }

    function receive(peer, message, path) {
      if (!announced || !message || !ID.test(peer) || peer === id || kicked()) return;
      if (message.type === "presence" && message.takeover) applyTakeover(message.takeover);
      if (message.type === "presence" && message.rosterUpdate && state) receiveRosterUpdate(message.rosterUpdate);
      if (message.type === "presence" && message.rosterBase) receiveRosterBase(message.rosterBase);
      if (kicked()) {
        render();
        return;
      }
      if (state?.kicked?.includes(peer)) {
        const removal = [...rosterUpdates.values()].find(update => update.data[3].includes(peer));
        if (message.type === "presence" && (isHost() || takeovers.has(message.term) || removal)) {
          send(peer, { type: "presence", term: state.term, takeover: takeovers.get(message.term),
            historyProof: takeovers.get(message.historyNext),
            rosterUpdate: removal ?? rosterUpdates.get(state.term - 1), ...publicUpdate() });
        }
        return;
      }
      const known = state?.players.some(player => player.id === peer) || peer === anchor;
      if (!known && (message.type !== "presence" || !canAdmit())) return;
      seen.set(peer, {
        ...seen.get(peer), at: Date.now(), path, reset: false,
        ...(message.type === "presence" ? {
          term: message.term, version: message.version, signedSnapshot: message.signedSnapshot,
          historyNext: message.historyNext, rosterRevision: message.rosterRevision,
        } : {}),
      });
      if (message.type === "presence") {
        if (known && message.term === state?.term) updateElection(peer, message.election);
        if (message.snapshot) acceptSnapshot(peer, message.snapshot, message.snapshotSignature);
        if (message.historyProof) receiveHistoryProof(message.historyProof);
        if (peer === state?.host) confirmedSpyVote = message.confirmedSpyVote ?? null;
        if (known && message.spyVote) recordVote(peer, message.spyVote);
        const remoteName = typeof message.name === "string" ? message.name.trim().slice(0, 24) : "";
        if (canAdmit() && !known && remoteName && state.players.length < 10) {
          revise({ players: [...state.players, { id: peer, name: remoteName }] });
          pulse();
        }
      }
      if (message.type === "role" && peer === state?.host && ROOM.test(message.round)
          && (message.location === null || locationLabel(message.location))) {
        card = { round: message.round, location: message.location,
          character: message.location !== null && locationLabel(message.character) ? message.character : undefined };
        save();
        send(peer, { type: "ready", round: message.round });
      }
      if (message.type === "ready" && isHost() && deal && message.round === deal.round
          && deal.roster.includes(peer)) {
        acknowledgments.add(peer);
        finishDeal();
      }
      render();
    }

    if (!state && anchor === id) {
      state = { term: 1, version: 1, host: id, phase: "lobby", players: [{ id, name }] };
    }
    if (deal?.roster.includes(id)) acknowledgments.add(id);
    if (isHost() && state.phase === "playing" && !state.voters && deal) {
      state = { ...state, voters: deal.roster, voteCount: 0, version: state.version + 1 };
    }
    if (isHost() && !state.electorate) {
      state.electorate = createElectorate(room, state, link.sign);
      state.version++;
    }
    if (state?.hostHistory && state.hostHistory.length !== state.term) {
      state = { ...state, hostHistory: undefined };
    }
    syncElection(saved?.election);
    try {
      publishRecoveredHistory();
      save();
    } catch (error) {
      void link.close?.().catch(() => {});
      throw new RoomStorageError("The room could not be saved. Free up site storage or allow local storage, then try again.",
        { cause: error });
    }
    history.replaceState(null, "", inviteUrl(pageAddress, room, state?.host ?? anchor));
    $("entry").hidden = true;
    $("room").hidden = false;
    announced = true;

    $("location-preset").onchange = () => {
      const settings = state.settings ?? DEFAULT_SETTINGS;
      const preset = $("location-preset").value;
      const locations = presetChoices().get(preset);
      if (updateSettings({ ...settings, preset, locations })) $("settings-status").textContent = "";
    };
    function updateRoundTime() {
      const settings = state.settings ?? DEFAULT_SETTINGS;
      const minutes = Number($("round-minutes").value);
      if (!updateSettings({ ...settings, minutes })) {
        $("settings-status").textContent = "Enter a round time of 1–60 minutes.";
        return;
      }
      $("settings-status").textContent = "";
    }
    $("round-minutes").onchange = updateRoundTime;
    $("round-settings").onsubmit = event => {
      event.preventDefault();
      updateRoundTime();
    };
    $("character-roles").onchange = () => {
      updateSettings({ ...(state.settings ?? DEFAULT_SETTINGS), characterRoles: $("character-roles").checked });
    };
    $("enable-all-locations").onclick = () => {
      changeLocations(locationCatalog(presetChoices()).map(({ location }) => location));
    };
    $("add-location").onclick = () => {
      if (!settingsEditable()) return;
      const location = $("add-location-name").value.trim();
      if (!locationLabel(location)) {
        $("settings-status").textContent = "Enter a location between 1 and 48 characters.";
        return;
      }
      const key = location.toLowerCase();
      const catalogEntry = locationCatalog(presetChoices()).find(entry => entry.location.toLowerCase() === key);
      const enabled = (state.settings ?? DEFAULT_SETTINGS).locations;
      if (enabled.some(item => item.toLowerCase() === key)) {
        $("settings-status").textContent = "That location is already enabled.";
        return;
      }
      if (!catalogEntry) extraLocations.add(location);
      if (changeLocations([...enabled, catalogEntry?.location ?? location])) $("add-location-name").value = "";
      else if (!catalogEntry) extraLocations.delete(location);
    };
    $("save-preset").onclick = () => {
      if (!settingsEditable()) return;
      const preset = $("preset-name").value.trim();
      const settings = { ...(state.settings ?? DEFAULT_SETTINGS), preset };
      if (!validSettings(settings)) {
        $("settings-status").textContent = "Enter a preset name up to 24 characters.";
        return;
      }
      if ([CUSTOM, ...Object.keys(PRESETS), ...localPresets.keys()].some(name => name.toLowerCase() === preset.toLowerCase())) {
        $("settings-status").textContent = "That preset name is already in use. Choose a different name.";
        return;
      }
      localPresets.set(preset, settings.locations);
      updateSettings(settings);
      try {
        storage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify([...localPresets]));
        $("settings-status").textContent = "Preset saved and selected.";
      } catch {
        $("settings-status").textContent = "Preset selected. The browser could not save it to your preset list.";
      }
    };
    $("start").onclick = () => {
      const players = readyToDeal();
      if (!settingsEditable() || players.length < 3) return;
      const spy = players[pick(core.spy_index, players.length)].id;
      const settings = state.settings ?? DEFAULT_SETTINGS;
      const location = settings.locations[pick(core.location_index, settings.locations.length)];
      const starterIndex = pick(core.spy_index, players.length);
      const round = randomHex();
      deal = { spy, location, round, roster: players.map(player => player.id), settings,
        starter: players[starterIndex].id, starterRoll: starterIndex + 1 };
      if (settings.characterRoles ?? true) {
        const characters = characterPool(location);
        deal.characters = Object.fromEntries(players.filter(player => player.id !== spy).map(player => [
          player.id, characters.splice(pick(core.location_index, characters.length), 1)[0],
        ]));
      }
      card = { round, location: spy === id ? null : location, character: deal.characters?.[id] };
      acknowledgments.clear();
      acknowledgments.add(id);
      save();
      pulse();
    };
    $("cancel-deal").onclick = () => {
      if (!isHost() || !deal || deal.round === state.round) return;
      deal = card = null;
      acknowledgments.clear();
      save();
      pulse();
    };
    $("reveal").onclick = () => revealRound();
    $("stop").onclick = () => {
      if (!isHost() || state.phase !== "playing"
          || !browser.confirm("Stop this round and return everyone to the lobby?")) return;
      revise(clearRound());
      pulse();
    };
    $("spy-ballot").onsubmit = event => {
      event.preventDefault();
      const suspect = $("suspect").value;
      if (state?.phase !== "playing" || !state.voters?.includes(id) || !state.voters.includes(suspect)
          || (spyVote?.round === state.round && state.voters.includes(spyVote.suspect))) return;
      spyVote = { round: state.round, suspect };
      save();
      if (isHost()) recordVote(id, spyVote);
      pulse();
    };
    $("takeover").onclick = () => {
      const nominee = candidate();
      if (!canCastTakeover(nominee)) return;
      election.cast(nominee);
      save();
      const proof = election.proof();
      if (proof) applyTakeover(proof);
      pulse();
    };
    $("show-role").onclick = () => {
      showing = !showing;
      render();
    };
    function explainShareAddress() {
      $("share-address-status").textContent = localOnly(shareBase)
        ? "This address only works on this device. Enter the game’s LAN or hosted URL to share it with others."
        : "";
    }

    $("share-url").placeholder = pageAddress.href;
    $("share-url").value = shareBase.href;
    $("share-address").open = localOnly(shareBase);
    explainShareAddress();
    $("share-address-form").onsubmit = event => {
      event.preventDefault();
      const input = $("share-url").value.trim();
      const next = input ? shareAddress(input) : pageAddress;
      if (!next) {
        $("share-address-status").textContent = "Enter a full game URL starting with http:// or https://.";
        return;
      }
      shareBase = next;
      $("share-url").value = shareBase.href;
      $("invite").value = inviteUrl(shareBase, room, state?.host ?? anchor);
      explainShareAddress();
      try {
        storage.setItem(shareUrlKey, JSON.stringify(shareBase.href));
      } catch {
        $("share-address-status").textContent = "The invite was updated for this tab. The address could not be saved.";
      }
    };
    $("copy").onclick = async () => {
      try {
        await navigator.clipboard.writeText($("invite").value);
        $("copy").textContent = "Copied";
        setTimeout(() => { $("copy").textContent = "Copy invite"; }, 1500);
      } catch {
        $("invite").select();
        $("status").textContent = "Copy the selected invite link.";
      }
    };

    let nextPulse = 0;
    browser.setInterval(() => {
      if (Date.now() >= nextPulse) {
        nextPulse = Date.now() + PULSE_MS;
        pulse();
      } else if (!kicked() && state?.phase === "playing") {
        const left = core.seconds_left(state.deadline, Date.now());
        $("timer").textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
      }
    }, 250);
    const resume = () => {
      if (!document.hidden) {
        showing = false;
        pulse();
      }
    };
    document.addEventListener("visibilitychange", () => {
      showing = false;
      if (document.hidden) render();
      else resume();
    });
    browser.addEventListener("pageshow", resume);
    browser.addEventListener("online", resume);
    pulse();
  }

  const saved = initialRoom ? load(storage, "spyfall:" + initialRoom) : null;
  async function join(name, room, anchor, session) {
    $("enter").disabled = true;
    $("status").textContent = "Starting connection…";
    try {
      await enter(name, room, anchor, session);
    } catch (error) {
      $("status").textContent = error instanceof RoomStorageError
        ? error.message : "Could not start the connection. Try again.";
      $("enter").disabled = false;
      console.error(error);
    }
  }

  $("entry").onsubmit = event => {
    event.preventDefault();
    const name = $("name").value.trim();
    if (name) void join(name, initialRoom ?? randomHex(), initialHost, saved);
  };
  if (saved) {
    $("name").value = saved.name;
    await join(saved.name, initialRoom, initialHost, saved);
  }
}

if (typeof document !== "undefined") void startApp();
