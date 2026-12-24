import { TextDecoder } from "node:util";

/** How many bytes are looked at to tell text from binary, as git does. */
const SAMPLE = 8_000;

/** The byte order mark of UTF-16, which Windows programs write. */
function utf16Mark(bytes: Uint8Array): "utf-16le" | "utf-16be" | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  return bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : undefined;
}

function decoderFor(label: string): TextDecoder {
  try {
    return new TextDecoder(label);
  } catch {
    // A name nobody knows says nothing about the bytes.
    return new TextDecoder();
  }
}

/** Bytes as text: in the character set they are said to be in, else UTF-8. Undefined when they are not text. */
export function decodeText(bytes: Uint8Array, charset = "utf-8"): string | undefined {
  const label = utf16Mark(bytes) ?? charset;
  if (!/^utf-?16/i.test(label) && bytes.subarray(0, SAMPLE).includes(0)) return undefined;
  return decoderFor(label).decode(bytes);
}
