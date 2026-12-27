// One election per host term. A higher attempt can replace an unavailable
// nominee. Its proposer must carry forward any value already accepted by a quorum.
function compare(left, right) {
  if (!left || !right) return Number(Boolean(left)) - Number(Boolean(right));
  return left[0] - right[0] || (left[1] < right[1] ? -1 : Number(left[1] !== right[1]));
}

function validRank(rank, members) {
  return Array.isArray(rank) && rank.length === 2 && Number.isSafeInteger(rank[0])
    && rank[0] > 0 && members.has(rank[1]);
}

const signed = (room, kind, value) => JSON.stringify(["spyfall-takeover/1", room, kind, value]);

export function createElectorate(room, state, sign) {
  const data = [state.term, state.host, state.players.map(player => [player.id, player.name]),
    state.kicked ?? [], state.version];
  return { data, signature: sign(signed(room, "electorate", data)) };
}

export function successorElectorate(proof, amendment) {
  const [term] = proof.electorate.data;
  const [, , players, kicked] = (amendment ?? proof.electorate).data;
  return { data: [term + 1, proof.nominee, players, kicked, 0], signature: null, amendment };
}

export function recoverElectorate(predecessor, recovery) {
  const { base, amendment, updates } = recovery;
  const inherited = successorElectorate(predecessor, amendment);
  const [term, host] = inherited.data;
  const [, , players, kicked] = (base ?? inherited).data;
  const excluded = [...new Set([...kicked, ...updates.flatMap(update => update.data[3])])].sort();
  return { data: [term, host, players.filter(([peer]) => !excluded.includes(peer)), excluded, 0],
    signature: null, recovery };
}

export function electorateId(electorate) {
  return JSON.stringify(electorate?.signature ?? electorate?.data ?? null);
}

export function electorateRevision(electorate) {
  return electorate?.data?.[4] ?? 0;
}

export function verifyElectorate(room, electorate, term, host, verify, predecessor, history) {
  const data = electorate?.data;
  if (!Array.isArray(data) || ![4, 5].includes(data.length) || data[0] !== term || data[1] !== host
      || (data.length === 5 && (!Number.isSafeInteger(data[4]) || data[4] < 0))
      || !Array.isArray(data[2]) || !data[2].length || data[2].length > 10
      || !data[2].every(player => Array.isArray(player) && player.length === 2
        && typeof player[0] === "string" && typeof player[1] === "string" && player[1].length <= 24)
      || new Set(data[2].map(([peer]) => peer)).size !== data[2].length
      || !Array.isArray(data[3])
      || !data[3].every(peer => typeof peer === "string" && !data[2].some(([member]) => member === peer))) return false;
  if (electorate.signature === null) {
    if (!predecessor) return false;
    const recovery = electorate.recovery;
    const amendment = recovery?.amendment ?? electorate.amendment;
    if (amendment) {
      const [previousTerm, previousHost] = predecessor.electorate.data;
      if (!Array.isArray(amendment.signature) || electorateRevision(amendment) <= electorateRevision(predecessor.electorate)
          || !verifyElectorate(room, amendment, previousTerm, previousHost, verify)) return false;
    }
    if (recovery) {
      if (electorate.amendment !== undefined || !Array.isArray(recovery.updates) || !recovery.updates.length
          || (recovery.base && (!Array.isArray(recovery.base.signature)
            || !verifyElectorate(room, recovery.base, term, host, verify)))) return false;
      for (const update of recovery.updates) {
        const originalTerm = update?.data?.[0];
        const originalProof = history?.get(originalTerm);
        if (!originalProof || originalTerm >= term || !Array.isArray(update.signature)
            || electorateRevision(update) <= electorateRevision(originalProof.electorate)
            || !verifyElectorate(room, update, originalTerm, originalProof.electorate.data[1], verify)) return false;
      }
      const voters = (recovery.base ?? successorElectorate(predecessor, amendment)).data[2];
      // Older builds also certified recovery when a predecessor amendment
      // had already applied the update that removed the current host.
      if (!recovery.updates.some(update => update.data[3].includes(host)
          || voters.some(([peer]) => update.data[3].includes(peer)))) return false;
      return electorateId(electorate) === electorateId(recoverElectorate(predecessor, recovery));
    }
    return electorateId(electorate) === electorateId(successorElectorate(predecessor, amendment));
  }
  return electorate.amendment === undefined && electorate.recovery === undefined && data[2].some(([peer]) => peer === host)
    && Array.isArray(electorate.signature) && verify(host, signed(room, "electorate", data), electorate.signature);
}

function ballotMessage(room, electorate, kind, value) {
  return signed(room, kind, [electorate.signature ?? electorate.data, value]);
}

export function verifyTakeover(room, proof, term, host, verify, hasMajority, predecessor, history) {
  if (!verifyElectorate(room, proof?.electorate, term, host, verify, predecessor, history)) return false;
  const members = new Set(proof.electorate.data[2].map(([peer]) => peer));
  if (!validRank(proof.rank, members) || !members.has(proof.nominee) || proof.nominee === host
      || !Array.isArray(proof.votes) || proof.votes.length > members.size) return false;
  const voters = new Set();
  for (const [peer, signature] of proof.votes.filter(entry => Array.isArray(entry) && entry.length === 2)) {
    if (!members.has(peer) || !Array.isArray(signature)
        || !verify(peer, ballotMessage(room, proof.electorate, "accept", [proof.rank, proof.nominee]), signature)) {
      return false;
    }
    voters.add(peer);
  }
  return voters.size === proof.votes.length && hasMajority(voters.size, members.size);
}

export function makeElection(room, electorate, link, hasMajority, saved) {
  const id = link.id;
  const members = new Set(electorate.data[2].map(([peer]) => peer));
  const currentHost = electorate.data[1];
  const signature = electorateId(electorate);
  const volunteers = new Map();
  const accepted = new Map();
  const valueIsEligible = peer => peer !== currentHost && members.has(peer);
  let promise = saved?.signature === signature ? saved.promise : null;
  let acceptance = saved?.signature === signature ? saved.acceptance : null;
  let proposal = saved?.signature === signature ? saved.proposal : null;

  if (promise) volunteers.set(id, promise);
  if (acceptance) accepted.set(id, acceptance);

  function sign(kind, value) {
    return link.sign(ballotMessage(room, electorate, kind, value));
  }

  function verified(peer, kind, record) {
    return Array.isArray(record?.signature)
      && link.verify(peer, ballotMessage(room, electorate, kind, record.value), record.signature);
  }

  function verifyPromise(peer, record) {
    const [rank, previous] = Array.isArray(record?.value) ? record.value : [];
    return members.has(peer) && validRank(rank, members) && valueIsEligible(rank[1])
      && (previous === null || (Array.isArray(previous) && validRank(previous[0], members)
        && compare(previous[0], rank) < 0 && valueIsEligible(previous[1])))
      && verified(peer, "promise", record);
  }

  function acceptProposal(peer, value) {
    if (!members.has(id) || !promise || !value || !validRank(value.rank, members)
        || value.rank[1] !== peer || compare(promise.value[0], value.rank) !== 0
        || (acceptance && compare(acceptance.value[0], value.rank) >= 0)
        || !Array.isArray(value.promises) || value.promises.length > members.size) return;
    const voters = new Set();
    let previous = null;
    for (const entry of value.promises) {
      if (!Array.isArray(entry) || entry.length !== 2) return;
      const [voter, record] = entry;
      if (voters.has(voter) || !verifyPromise(voter, record) || compare(record.value[0], value.rank) !== 0) return;
      voters.add(voter);
      if (record.value[1] && compare(record.value[1][0], previous?.[0]) > 0) previous = record.value[1];
    }
    if (!hasMajority(voters.size, members.size)) return;
    const ballot = [value.rank, previous?.[1] ?? peer];
    acceptance = { value: ballot, signature: sign("accept", ballot) };
    accepted.set(id, acceptance);
  }

  function advance() {
    // Only the nominee can issue a proposal for its attempt number.
    const rank = promise?.value[0];
    if (rank?.[1] === id && (!proposal || compare(rank, proposal.rank) > 0)) {
      const promises = [...volunteers].filter(([, record]) => compare(record.value[0], rank) === 0);
      if (hasMajority(promises.length, members.size)) {
        proposal = { rank, promises };
        acceptProposal(id, proposal);
      }
    }
  }

  function latestRank() {
    let rank;
    for (const record of volunteers.values()) {
      if (compare(record.value[0], rank) > 0) rank = record.value[0];
    }
    return rank;
  }

  return {
    electorate,
    nomination: () => promise?.value[0],
    latestRank,
    saved: () => ({ signature, promise, acceptance, proposal }),
    outgoing: () => ({ signature, promise, acceptance, proposal }),
    cast(nominee) {
      if (!members.has(id) || !valueIsEligible(nominee)) return;
      const latest = latestRank();
      const rank = latest?.[1] === nominee ? latest : [(latest?.[0] ?? 0) + 1, nominee];
      if (compare(rank, promise?.value[0]) <= 0) return;
      const value = [rank, acceptance?.value ?? null];
      promise = { value, signature: sign("promise", value) };
      volunteers.set(id, promise);
      advance();
    },
    receive(peer, message) {
      if (!members.has(peer) || message?.signature !== signature) return;
      const { promise: next, acceptance: vote, proposal: incoming } = message;
      if (compare(next?.value?.[0], volunteers.get(peer)?.value[0]) > 0 && verifyPromise(peer, next)) {
        volunteers.set(peer, next);
      }
      const [rank, nominee] = Array.isArray(vote?.value) ? vote.value : [];
      if (validRank(rank, members) && valueIsEligible(nominee)
          && compare(rank, accepted.get(peer)?.value[0]) > 0 && verified(peer, "accept", vote)) {
        accepted.set(peer, vote);
      }
      acceptProposal(peer, incoming);
      advance();
    },
    proof() {
      for (const record of accepted.values()) {
        const [rank, nominee] = record.value;
        const votes = [...accepted].filter(([, vote]) =>
          compare(vote.value[0], rank) === 0 && vote.value[1] === nominee);
        if (hasMajority(votes.length, members.size)) {
          return { electorate, rank, nominee, votes: votes.map(([peer, vote]) => [peer, vote.signature]) };
        }
      }
      return null;
    },
  };
}
