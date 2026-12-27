import { openIroh } from "./transport.js";
import { createElectorate, makeElection, verifyElectorate, verifyTakeover } from "./takeover.js";

const LOCATIONS = [
  "Aquarium", "Botanical garden", "Train station", "Mountain lodge",
  "Planetarium", "Public library", "Night market", "Film studio",
  "Lighthouse", "Ice rink", "Ferry terminal", "Rooftop garden",
];
const ROUND_MS = 8 * 60_000;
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
    && value.players.some(player => player.id === value.host)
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
    && (value.phase !== "revealed" || (LOCATIONS.includes(value.location)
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
    let announced = false;
    let spyVote = saved?.spyVote ?? null;
    let confirmedSpyVote = null;
    let spyVotes = new Map(saved?.spyVotes ?? []);
    let renderedVoters = "";
    let renderedRoster = "";
    let renderedErrors = "";
    let showing = false;
    let renderedRound;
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
        name, seed, state, card, deal, spyVote, spyVotes: [...spyVotes],
        election: election?.saved(), takeovers: [...takeovers],
        snapshotSignature: latestSnapshot?.snapshot === state ? latestSnapshot.snapshotSignature : undefined,
      }));
    }

    function syncElection(savedElection) {
      const electorate = state?.electorate;
      if (!electorate) {
        election = null;
      } else if (election?.electorate !== electorate
          && JSON.stringify(election?.electorate.signature) !== JSON.stringify(electorate.signature)) {
        election = verifyElectorate(room, electorate, state.term, state.host, link.verify)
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

    function candidate() {
      if (!election || !state || isHost() || statusFor(state.host) !== "Away") return null;
      return eligible().map(player => player.id).sort()[0] ?? null;
    }

    function canCastTakeover(nominee) {
      if (!nominee) return false;
      const previous = election.nomination();
      const latest = election.latestRank();
      return !previous || statusFor(previous[1]) === "Away"
        || (nominee === previous[1] && latest?.[1] === nominee && latest[0] > previous[0]);
    }

    function canAdmit() {
      return isHost() && state.phase !== "playing" && !deal;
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
        : statusFor(state.host) === "Away" && !isHost() ? "Host is away" : "Room connected";
      $("notice").textContent = kicked() ? "" : deal && state?.phase !== "playing" && deal.round !== state?.round
        ? `Dealing roles · ${acknowledgments.size} of ${deal.roster.length} ready`
        : playing ? "Ask questions aloud. Try to identify the spy before time runs out."
        : revealed ? "Deal again when everyone is ready."
        : roster.length < 3 ? "Invite at least three players to begin." : "Ready to deal.";
      const left = playing ? core.seconds_left(state.deadline, Date.now()) : 0;
      $("timer").textContent = playing ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : "";
      const currentCard = !kicked() && playing && card?.round === state.round;
      if (renderedRound !== state?.round) {
        renderedRound = state?.round;
        showing = false;
      }
      $("card").hidden = !currentCard;
      $("role").hidden = !currentCard || !showing;
      $("show-role").textContent = showing ? "Hide my role" : "Show my role";
      $("show-role").setAttribute("aria-expanded", String(showing));
      $("role").textContent = currentCard && showing
        ? card.location === null ? "You are the spy." : `Location · ${card.location}` : "";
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
      $("start").hidden = !isHost() || playing;
      $("start").disabled = eligible().length < 3 || Boolean(deal && deal.round !== state?.round);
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

    function revise(fields) {
      state = { ...state, ...fields, version: state.version + 1 };
      if (fields.players) {
        state.electorate = createElectorate(room, state, link.sign);
        syncElection();
      }
      save();
      render();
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
          signedSnapshot: Boolean(update.snapshotSignature),
          election: election?.outgoing(),
          takeover: takeovers.get(known?.term),
          ...(known?.term !== state?.term || known?.version !== state?.version || !known?.signedSnapshot ? update : {}),
          spyVote: peer === state?.host ? spyVote : undefined,
          confirmedSpyVote: isHost() && state.phase === "playing" && spyVotes.has(peer)
            ? { round: state.round, suspect: spyVotes.get(peer) } : undefined,
        });
        if (isHost() && deal?.roster.includes(peer) && !acknowledgments.has(peer)) {
          send(peer, { type: "role", round: deal.round, location: deal.spy === peer ? null : deal.location });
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
      if (incoming.version === state?.version && latestSnapshot?.snapshot === state) return;
      const signed = Array.isArray(signature) && link.verify(incoming.host, snapshotMessage(incoming), signature);
      if (!signed && (signature !== undefined || incoming.host !== peer || incoming.version === state?.version)) return;
      if (incoming.version === state?.version && snapshotMessage(incoming) !== snapshotMessage(state)) return;
      latestSnapshot = signed ? { snapshot: incoming, snapshotSignature: signature } : null;
      state = incoming;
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
      revise({ phase: "playing", round: deal.round, deadline: Date.now() + ROUND_MS,
        voters: deal.roster, voteCount: 0, location: undefined, spy: undefined, tally: undefined });
      pulse();
    }

    function clearRound() {
      deal = card = spyVote = null;
      spyVotes.clear();
      acknowledgments.clear();
      return { phase: "lobby", round: undefined, deadline: undefined, voters: undefined,
        voteCount: undefined, location: undefined, spy: undefined, tally: undefined };
    }

    function revealRound(tally) {
      if (!isHost() || state.phase !== "playing" || deal?.round !== state.round) return;
      const { spy, location } = deal;
      deal = null;
      revise({ phase: "revealed", spy, location, tally });
      pulse();
    }

    function completeVoting() {
      const voters = state.voters;
      if (!voters?.length || !voters.every(peer => spyVotes.has(peer))) return;
      const tally = new Map();
      for (const suspect of spyVotes.values()) tally.set(suspect, (tally.get(suspect) ?? 0) + 1);
      revealRound([...tally].map(([id, count]) => ({ id, count })));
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

    function applyTakeover(proof) {
      if (!state || !verifyTakeover(room, proof, state.term, state.host, link.verify, core.has_majority)) return;
      const [, , seats, excluded] = proof.electorate.data;
      takeovers.set(state.term, proof);
      state = {
        term: state.term + 1, version: 1, host: proof.nominee,
        players: seats.map(([id, name]) => ({ id, name })), kicked: excluded, ...clearRound(),
      };
      if (isHost()) {
        state.electorate = createElectorate(room, state, link.sign);
        state.version++;
      }
      syncElection();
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
      if (state?.kicked?.includes(peer)) {
        if (message.type === "presence" && (isHost() || takeovers.has(message.term))) {
          send(peer, { type: "presence", term: state.term, takeover: takeovers.get(message.term),
            ...publicUpdate() });
        }
        return;
      }
      const known = state?.players.some(player => player.id === peer) || peer === anchor;
      if (!known && (message.type !== "presence" || !canAdmit())) return;
      seen.set(peer, {
        ...seen.get(peer), at: Date.now(), path, reset: false,
        ...(message.type === "presence" ? {
          term: message.term, version: message.version, signedSnapshot: message.signedSnapshot,
        } : {}),
      });
      if (message.type === "presence") {
        if (known && message.term === state?.term) updateElection(peer, message.election);
        if (message.snapshot) acceptSnapshot(peer, message.snapshot, message.snapshotSignature);
        if (peer === state?.host) confirmedSpyVote = message.confirmedSpyVote ?? null;
        if (known && message.spyVote) recordVote(peer, message.spyVote);
        const remoteName = typeof message.name === "string" ? message.name.trim().slice(0, 24) : "";
        if (canAdmit() && !known && remoteName && state.players.length < 10) {
          revise({ players: [...state.players, { id: peer, name: remoteName }] });
          pulse();
        }
      }
      if (message.type === "role" && peer === state?.host && ROOM.test(message.round)
          && (message.location === null || LOCATIONS.includes(message.location))) {
        card = { round: message.round, location: message.location };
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
    syncElection(saved?.election);
    try {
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

    $("start").onclick = () => {
      const players = eligible();
      if (!isHost() || state.phase === "playing" || players.length < 3) return;
      const spy = players[pick(core.spy_index, players.length)].id;
      const location = LOCATIONS[pick(core.location_index, LOCATIONS.length)];
      const round = randomHex();
      deal = { spy, location, round, roster: players.map(player => player.id) };
      card = { round, location: spy === id ? null : location };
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
