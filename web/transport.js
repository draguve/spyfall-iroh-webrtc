const MAX_FRAME = 32_768;
const encoder = new TextEncoder();

export async function openIroh(seed, room, onMessage) {
  const { default: init, start_node } = await import("./pkg/spyfall_net.js");
  await init();
  const node = await start_node(Uint8Array.from(seed));
  const links = new Map();
  const dialing = new Set();
  const preferRelay = new Set();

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
    if (existing && existing.outbound === (node.id() < link.peer)) return false;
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

  async function connect(peer) {
    if (links.has(peer) || dialing.has(peer) || peer === node.id()) return;
    dialing.add(peer);
    let connection;
    try {
      let path = "Direct";
      if (!preferRelay.has(peer)) {
        try {
          connection = await node.connect(peer, false);
        } catch {
          preferRelay.add(peer);
        }
      }
      if (!connection) {
        path = "Relay";
        connection = await node.connect(peer, true);
      }
      const stream = await connection.open();
      const link = { connection, stream, peer, path, outbound: true, pending: Promise.resolve() };
      if (!install(link)) {
        close(link);
        return;
      }
      write(link, { room, path });
      void read(link);
    } catch (error) {
      if (connection) await connection.close().catch(() => {});
      console.debug("Spyfall could not dial peer", error);
    } finally {
      dialing.delete(peer);
    }
  }

  void accept();

  return {
    id: node.id(),
    send(peer, message) {
      const link = links.get(peer);
      if (link) write(link, { room, message });
      else void connect(peer);
    },
    reset(peer) {
      const link = links.get(peer);
      if (link) close(link);
      preferRelay.delete(peer);
    },
  };
}
