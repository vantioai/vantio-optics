/**
 * Observe taps. A tap reads a copy of bytes the stream already delivers and
 * never changes, holds or drops a byte (VAN-583: Optics observes only).
 * Nothing here listens on a socket or spawns a process.
 */

export function tapReadable(readable, onChunk, onEnd) {
  if (readable && typeof readable.getReader === "function" && typeof readable.on !== "function") {
    return { ok: false, reason: "web_stream" };
  }
  if (!readable || typeof readable.on !== "function" || typeof readable.listenerCount !== "function") {
    return { ok: false, reason: "not_flowing" };
  }
  if (readable.readableFlowing !== true || readable.listenerCount("data") < 1) {
    return { ok: false, reason: "not_flowing" };
  }
  const handler = (chunk) => {
    try {
      onChunk(chunk);
    } catch {
      onChunk(null);
    }
  };
  const ended = () => {
    try {
      if (onEnd) onEnd();
    } catch {
      /* a tap never throws into the stream */
    }
  };
  readable.on("data", handler);
  readable.on("end", ended);
  return {
    ok: true,
    close() {
      readable.off("data", handler);
      readable.off("end", ended);
    },
  };
}
