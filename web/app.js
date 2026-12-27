import { openIroh } from "./transport.js";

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

function randomHex() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
    byte.toString(16).padStart(2, "0")).join("");
}

function inviteUrl(location, room, host) {
  const url = new URL(location.href);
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
    let card = saved?.card ?? null;
    let deal = saved?.deal ?? null;
    let ballot = saved?.ballot ?? null;
    let spyVote = saved?.spyVote ?? null;
    let spyVotes = new Map(saved?.spyVotes ?? []);
    let renderedVoters = "";
    let renderedRoster = "";
    let renderedErrors = "";
    let showing = false;
    let renderedRound;
    const seen = new Map();
    const votes = new Map();
    const acknowledgments = new Set();
    const link = await transport(seed, room, receive);
    const id = link.id;

    function kicked() {
      return state?.kicked?.includes(id) ?? false;
    }
    anchor ??= id;

    function save() {
      storage.setItem(key, JSON.stringify({ name, seed, state, card, deal, ballot, spyVote, spyVotes: [...spyVotes] }));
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
      if (!state || isHost() || statusFor(state.host) !== "Away") return null;
      return eligible().map(player => player.id).sort()[0] ?? null;
    }

    function render() {
      const playing = state?.phase === "playing";
      const revealed = state?.phase === "revealed";
      const roster = state?.players ?? [];
      $("room").hidden = kicked();
      $("invite").value = inviteUrl(location, room, state?.host ?? anchor);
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
      const nameFor = peer => roster.find(player => player.id === peer)?.name;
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
      $("vote-progress").textContent = playing
        ? `${state.voteCount ?? 0} of ${voters.length} voted.${alreadyVoted ? " Your vote is in." : ""}` : "";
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
      $("takeover").disabled = ballot?.term === state?.term;
      $("takeover").textContent = ballot?.term === state?.term ? "Waiting for takeover votes"
        : nominee ? `Vote to make ${roster.find(player => player.id === nominee).name} host` : "";
      const rosterKey = JSON.stringify([state?.host, roster, roster.map(player => statusFor(player.id))]);
      if (rosterKey !== renderedRoster) {
        renderedRoster = rosterKey;
        $("players").replaceChildren(...roster.map(player => {
          const row = document.createElement("li");
          const label = document.createElement("span");
          label.textContent = player.name + (player.id === state.host ? " · Host" : "");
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
            kickButton.setAttribute("aria-label", `Kick ${player.name}`);
            kickButton.onclick = () => {
              if (browser.confirm(`Kick ${player.name} from this room?`)) kickPlayer(player.id);
            };
            tools.append(kickButton);
          }
          row.append(label, tools);
          return row;
        }));
      }
      $("connection-details").hidden = !roster.some(player => statusFor(player.id) === "Relay");
      $("connection-info").textContent = browser.isSecureContext === false
        ? "This page is on an insecure origin. Try the same game over HTTPS to compare." : "";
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
      save();
      render();
    }

    function send(peer, message) {
      link.send(peer, message);
    }

    function pulse() {
      if (kicked()) {
        render();
        return;
      }
      const peers = new Set(state?.players.map(player => player.id) ?? []);
      peers.add(anchor);
      peers.delete(id);
      for (const peer of peers) {
        const known = seen.get(peer);
        if (known && Date.now() - known.at >= AWAY_MS && !known.reset) {
          link.reset(peer);
          known.reset = true;
        }
        send(peer, {
          type: "presence", name, vote: ballot,
          snapshot: isHost() ? state : undefined,
          spyVote: peer === state?.host ? spyVote : undefined,
        });
        if (isHost() && deal?.roster.includes(peer) && !acknowledgments.has(peer)) {
          send(peer, { type: "role", round: deal.round, location: deal.spy === peer ? null : deal.location });
        }
      }
      render();
    }

    function acceptSnapshot(peer, incoming) {
      if (!validSnapshot(incoming) || incoming.host !== peer) return;
      if (!state) {
        if (peer !== anchor) return;
      } else if (incoming.term !== state.term || peer !== state.host || incoming.version <= state.version) {
        return;
      }
      state = incoming;
      if (spyVote && (incoming.phase !== "playing" || spyVote.round !== incoming.round
          || !incoming.voters?.includes(spyVote.suspect))) spyVote = null;
      if (ballot && !incoming.players.some(player => player.id === ballot.candidate)) {
        votes.delete(id);
        ballot = null;
      }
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
      votes.delete(peer);
      if (ballot?.candidate === peer) ballot = null;
      revise(update);
      send(peer, { type: "presence", snapshot: state });
      completeVoting();
      pulse();
    }

    function confirmTakeover() {
      if (!state) return;
      const roster = state.players;
      for (const player of roster) {
        if (player.id === state.host) continue;
        const selected = roster.filter(voter => votes.get(voter.id)?.term === state.term
          && votes.get(voter.id).candidate === player.id).length;
        if (!core.has_majority(selected, roster.length)) continue;
        // A majority abandons the current round and opens a fresh lobby.
        state = { term: state.term + 1, version: 1, host: player.id, players: roster,
          kicked: state.kicked, ...clearRound() };
        votes.clear();
        history.replaceState(null, "", inviteUrl(location, room, state.host));
        anchor = state.host;
        save();
        break;
      }
    }

    function receive(peer, message, path) {
      if (!message || !ID.test(peer) || peer === id || kicked()) return;
      if (state?.kicked?.includes(peer)) {
        if (isHost() && message.type === "presence") send(peer, { type: "presence", snapshot: state });
        return;
      }
      const known = state?.players.some(player => player.id === peer) || peer === anchor;
      if (!known && (!isHost() || message.type !== "presence" || state.phase !== "lobby")) return;
      seen.set(peer, { at: Date.now(), path });
      if (message.type === "presence") {
        if (known && state && message.vote?.term === state.term
            && state.players.some(player => player.id === message.vote.candidate)) {
          if (!votes.has(peer)) votes.set(peer, message.vote);
          confirmTakeover();
        }
        if (message.snapshot) acceptSnapshot(peer, message.snapshot);
        if (known && message.spyVote) recordVote(peer, message.spyVote);
        const remoteName = typeof message.name === "string" ? message.name.trim().slice(0, 24) : "";
        if (isHost() && state.phase === "lobby" && !deal && !known && remoteName && state.players.length < 10) {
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
      revise({ voters: deal.roster, voteCount: 0 });
    }
    if (ballot) votes.set(id, ballot);
    history.replaceState(null, "", inviteUrl(location, room, state?.host ?? anchor));
    $("entry").hidden = true;
    $("room").hidden = false;
    save();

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
      if (!nominee || ballot?.term === state.term) return;
      ballot = { term: state.term, candidate: nominee };
      votes.set(id, ballot);
      save();
      confirmTakeover();
      pulse();
    };
    $("show-role").onclick = () => {
      showing = !showing;
      render();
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
      $("status").textContent = "Could not start the connection. Try again.";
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
