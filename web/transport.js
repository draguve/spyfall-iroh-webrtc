const MAX_FRAME = 32_768;
const FALLBACK_WAIT_MS = 1_500;
const FIRST_RELAY_RETRY_MS = 3_000;
const DIRECT_RETRY_MS = 30_000;
const encoder = new TextEncoder();

export async function openIroh(seed, room, onMessage) {
  const { default: init, start_node, verify_signature } = await import("./pkg/spyfall_net.js");
  await init();
  const node = await start_node(Uint8Array.from(seed));
  return {
    ...attachTransport(node, room, onMessage),
    sign: message => Array.from(node.sign(encoder.encode(message))),
    verify: (peer, message, signature) => verify_signature(peer, encoder.encode(message), Uint8Array.from(signature)),
    close: () => node.close(),
  };
}

export function attachTransport(node, room, onMessage) {
  const id = node.id();
  const links = new Map();
  const directDials = new Map();
  const relayDials = new Set();
  const retryAt = new Map();
  const directErrors = new Map();

  function close(link) {
    if (links.get(link.peer) === link) links.delete(link.peer);
    void link.connection.close().catch(() => {});
  }

  function write(link, value) {
    const bytes = encoder.encode(JSON.stringify(value) + "\n");
    if (bytes.length > MAX_FRAME) return;
    link.pending = link.pending.then(() => link.stream.send(bytes));
    void link.pending.catch(() => close(link));
  }

  function install(link) {
    const existing = links.get(link.peer);
    // Keep the link initiated by the lower endpoint when both peers dial.
    if (existing) {
      if (existing.path === "Direct" && link.path === "Relay") return false;
      if (existing.path === link.path && existing.outbound === (id < link.peer)) return false;
    }
    if (link.path === "Direct") {
      retryAt.delete(link.peer);
      directErrors.delete(link.peer);
    } else if (existing?.path !== "Relay") {
      // A live relay link confirms the peer is reachable for signaling.
      const earlyRetry = Date.now() + FIRST_RELAY_RETRY_MS;
      retryAt.set(link.peer, Math.min(retryAt.get(link.peer) ?? earlyRetry, earlyRetry));
    }
    if (existing) close(existing);
    links.set(link.peer, link);
    return true;
  }

  async function read(link) {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    try {
      for (;;) {
        const chunk = await link.stream.read();
        if (!chunk) break;
        buffer += decoder.decode(chunk, { stream: true });
        let newline;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          if (newline > MAX_FRAME) return;
          const frame = JSON.parse(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          if (!frame || frame.room !== room) return;
          if (link.path === null) {
            if (!["Direct", "Relay"].includes(frame.path)) return;
            link.path = frame.path;
            if (!install(link)) return;
          } else if (links.get(link.peer) === link) {
            onMessage(link.peer, frame.message, link.path);
          }
        }
        if (buffer.length > MAX_FRAME) return;
      }
    } catch (error) {
      console.debug("Spyfall connection closed", error);
    } finally {
      close(link);
    }
  }

  async function accept() {
    for (;;) {
      let connection;
      try {
        connection = await node.accept();
      } catch (error) {
        console.error("Spyfall listener stopped", error);
        return;
      }
      void (async () => {
        try {
          const stream = await connection.accept();
          await read({
            connection, stream, peer: connection.peer(), path: null,
            outbound: false, pending: Promise.resolve(),
          });
        } catch {
          await connection.close().catch(() => {});
        }
      })();
    }
  }

  async function dial(peer, path) {
    const connection = await node.connect(peer, path === "Relay");
    try {
      const stream = await connection.open();
      const link = { connection, stream, peer, path, outbound: true, pending: Promise.resolve() };
      if (!install(link)) {
        close(link);
        return;
      }
      write(link, { room, path });
      void read(link);
    } catch (error) {
      await connection.close().catch(() => {});
      throw error;
    }
  }

  async function connectRelay(peer) {
    if (links.has(peer) || relayDials.has(peer)) return;
    relayDials.add(peer);
    try {
      await dial(peer, "Relay");
    } catch (error) {
      console.debug("Spyfall could not dial peer through the relay", error);
    } finally {
      relayDials.delete(peer);
    }
  }

  async function connectDirect(peer) {
    const started = Date.now();
    if (directDials.has(peer) || started < (retryAt.get(peer) ?? 0)) return;
    directDials.set(peer, started);
    retryAt.set(peer, started + DIRECT_RETRY_MS);
    try {
      await dial(peer, "Direct");
    } catch (error) {
      directErrors.set(peer, String(error?.message ?? error));
      console.debug("Spyfall direct connection failed; using iroh relay", error);
      void connectRelay(peer);
    } finally {
      directDials.delete(peer);
    }
  }

  void accept();

  return {
    id,
    send(peer, message) {
      if (peer === id) return;
      const link = links.get(peer);
      if (link) {
        write(link, { room, message });
        if (link.path === "Relay" && id < peer) void connectDirect(peer);
      } else {
        void connectDirect(peer);
        const started = directDials.get(peer);
        if (started === undefined || Date.now() - started >= FALLBACK_WAIT_MS) void connectRelay(peer);
      }
    },
    detail(peer) {
      const error = directErrors.get(peer);
      return error ? `WebRTC attempt failed: ${error}` : "Using the iroh relay";
    },
    reset(peer) {
      const link = links.get(peer);
      if (link) close(link);
      retryAt.delete(peer);
    },
  };
}
