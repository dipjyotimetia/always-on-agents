/**
 * Server-sent events frame parser for a stream read with fetch. Pure: feed it
 * decoded text in whatever chunks arrive and it returns the complete messages.
 */

export type SseMessage = { event: string; data: string; id?: string };

export type SseParser = {
  push(text: string): SseMessage[];
  reset(): void;
};

/** A runaway frame without a blank line is dropped rather than buffered forever. */
const MAX_BUFFER = 1_000_000;

export function parseSseFrame(frame: string): SseMessage | undefined {
  let event = "message";
  let id: string | undefined;
  const data: string[] = [];
  for (const line of frame.split("\n")) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value.trim() || "message";
    else if (field === "data") data.push(value);
    else if (field === "id") id = value;
  }
  if (data.length === 0) return undefined;
  return id === undefined ? { event, data: data.join("\n") } : { event, data: data.join("\n"), id };
}

export function createSseParser(): SseParser {
  let buffer = "";
  return {
    push(text) {
      buffer += text;
      // A CR at the end may be the first half of a CRLF split across chunks.
      const holdCr = buffer.endsWith("\r");
      const ready = (holdCr ? buffer.slice(0, -1) : buffer).replace(/\r\n?/g, "\n");
      const out: SseMessage[] = [];
      let rest = ready;
      for (let end = rest.indexOf("\n\n"); end >= 0; end = rest.indexOf("\n\n")) {
        const message = parseSseFrame(rest.slice(0, end));
        if (message) out.push(message);
        rest = rest.slice(end + 2);
      }
      buffer = holdCr ? `${rest}\r` : rest;
      if (buffer.length > MAX_BUFFER) buffer = "";
      return out;
    },
    reset() {
      buffer = "";
    },
  };
}
