import assert from "node:assert/strict";
import { attachTransport } from "../web/transport.js";

function queue() {
  const items = [];
  const waiting = [];
  return {
    push(item) {
      const read = waiting.shift();
      if (read) read(item);
      else items.push(item);
    },
    read() {
      return items.length ? Promise.resolve(items.shift()) : new Promise(resolve => waiting.push(resolve));
    },
  };
}

function connectionPair(local, remote) {
  const toLocal = queue();
  const toRemote = queue();
  const stream = (source, target) => ({
    read: () => source.read(),
    async send(bytes) { target.push(bytes); },
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    toLocal.push(undefined);
    toRemote.push(undefined);
  }
  return [
    { peer: () => remote, open: async () => stream(toLocal, toRemote), close },
    { peer: () => local, accept: async () => stream(toRemote, toLocal), close },
  ];
}

const mailboxes = new Map();
const dials = [];
const received = [];
let directAvailable = false;

function node(id) {
  const incoming = queue();
  mailboxes.set(id, incoming);
  return {
    id: () => id,
    accept: () => incoming.read(),
    async connect(peer, relay) {
      dials.push({ id, peer, relay });
      if (!relay && !directAvailable) throw new Error("ICE disconnected");
      const [outbound, inbound] = connectionPair(id, peer);
      mailboxes.get(peer).push(inbound);
      return outbound;
    },
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));
const room = "room-key";
const realNow = Date.now;
const realDebug = console.debug;
const debugMessages = [];
let clock = 100_000;
try {
  Date.now = () => clock;
  console.debug = (...args) => debugMessages.push(args);
  const from = attachTransport(node("A"), room, (peer, message, path) => received.push([peer, message, path]));
  const to = attachTransport(node("B"), room, (peer, message, path) => received.push([peer, message, path]));

  from.send("B", "connect");
  await flush();
  assert.deepEqual(dials.map(dial => dial.relay), [false, true]);
  assert.match(from.detail("B"), /ICE disconnected/);
  assert.match(debugMessages[0][0], /direct connection failed/);
  from.send("B", "relay message");
  to.send("A", "reply");
  await flush();
  assert.deepEqual(received, [["A", "relay message", "Relay"], ["B", "reply", "Relay"]]);

  clock += 2_999;
  from.send("B", "before retry");
  await flush();
  assert.equal(dials.length, 2);

  clock += 1;
  to.send("A", "higher peer does not retry");
  from.send("B", "early retry");
  await flush();
  assert.deepEqual(dials.map(dial => dial.relay), [false, true, false]);
  assert.deepEqual(received.at(-1), ["A", "early retry", "Relay"]);

  directAvailable = true;
  clock += 29_999;
  from.send("B", "before cooldown ends");
  await flush();
  assert.equal(dials.length, 3);

  clock += 1;
  from.send("B", "during upgrade");
  await flush();
  from.send("B", "after upgrade");
  to.send("A", "reply direct");
  await flush();
  assert.deepEqual(dials.map(dial => dial.relay), [false, true, false, false]);
  assert(received.some(message => message[1] === "during upgrade"));
  assert.deepEqual(received.slice(-2), [["A", "after upgrade", "Direct"], ["B", "reply direct", "Direct"]]);
  assert.doesNotMatch(from.detail("B"), /ICE disconnected/);

  // A second incoming relay connection must never replace a direct link.
  const [remoteRelay, inboundRelay] = connectionPair("A", "B");
  mailboxes.get("B").push(inboundRelay);
  const relayStream = await remoteRelay.open();
  await relayStream.send(new TextEncoder().encode(JSON.stringify({ room, path: "Relay" }) + "\n"));
  await flush();
  from.send("B", "still direct");
  await flush();
  assert.deepEqual(received.at(-1), ["A", "still direct", "Direct"]);
  const originalNode = node("C");
  let finishDirect;
  const delayedNode = {
    ...originalNode,
    connect(peer, relay) {
      if (relay) return originalNode.connect(peer, true);
      return new Promise(resolve => { finishDirect = () => resolve(originalNode.connect(peer, false)); });
    },
  };
  const delayed = attachTransport(delayedNode, room, () => {});
  attachTransport(node("D"), room, (peer, message, path) => received.push([peer, message, path]));
  delayed.send("D", "start slow direct connection");
  await flush();
  clock += 1_500;
  delayed.send("D", "give the relay a chance");
  await flush();
  delayed.send("D", "update while direct is pending");
  await flush();
  assert.deepEqual(received.at(-1), ["C", "update while direct is pending", "Relay"]);
  finishDirect();
  await flush();
  delayed.send("D", "update over direct");
  await flush();
  assert.deepEqual(received.at(-1), ["C", "update over direct", "Direct"]);
  console.log("PASS: a pending direct dial does not block the relay");

  const isolated = [];
  attachTransport(node("F"), room, (peer, message, path) => isolated.push([peer, message, path]));
  const encoder = new TextEncoder();
  const frame = value => encoder.encode(JSON.stringify(value) + "\n");

  const [foreign, foreignInbound] = connectionPair("Foreign", "F");
  mailboxes.get("F").push(foreignInbound);
  const foreignStream = await foreign.open();
  await foreignStream.send(frame({ room: "another-room", path: "Direct" }));
  await foreignStream.send(frame({ room, message: "discard this" }));
  await flush();
  assert.deepEqual(isolated, []);

  const [correct, correctInbound] = connectionPair("Correct", "F");
  mailboxes.get("F").push(correctInbound);
  const stream = await correct.open();
  const handshake = frame({ room, path: "Direct" });
  await stream.send(handshake.subarray(0, 5));
  await stream.send(handshake.subarray(5));
  const accented = frame({ room, message: "Café" });
  const splitAt = accented.indexOf(0xc3) + 1;
  await stream.send(accented.subarray(0, splitAt));
  await flush();
  assert.deepEqual(isolated, []);
  await stream.send(Uint8Array.from([...accented.subarray(splitAt), ...frame({ room, message: "next" })]));
  await flush();
  assert.deepEqual(isolated, [["Correct", "Café", "Direct"], ["Correct", "next", "Direct"]]);
  console.log("PASS: room isolation, split UTF-8 framing and multiple messages in a chunk");

  console.log("PASS: bootstrap failure, early direct retry, cooldown, live upgrade and direct precedence");
} finally {
  Date.now = realNow;
  console.debug = realDebug;
}
