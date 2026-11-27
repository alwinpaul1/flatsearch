export const MAX_JSON_DEPTH = 32;
export const MAX_BATCH = 20;

const QUOTE = 34, BACKSLASH = 92, OPEN_BRACE = 123, CLOSE_BRACE = 125, OPEN_BRACKET = 91, CLOSE_BRACKET = 93;
const WHITESPACE = new Set([9, 10, 13, 32]);

export function bodyProblem(body: Uint8Array): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let batch = false;
  let items = 0;
  let started = false;
  for (const byte of body) {
    if (inString) {
      if (escaped) escaped = false;
      else if (byte === BACKSLASH) escaped = true;
      else if (byte === QUOTE) inString = false;
      continue;
    }
    if (WHITESPACE.has(byte)) continue;
    if (!started) {
      started = true;
      batch = byte === OPEN_BRACKET;
    }
    if (byte === QUOTE) inString = true;
    else if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
      depth += 1;
      if (depth > MAX_JSON_DEPTH) return "request body is nested too deeply";
      if (batch && depth === 2) {
        items += 1;
        if (items > MAX_BATCH) return "too many messages in one request";
      }
    } else if (byte === CLOSE_BRACE || byte === CLOSE_BRACKET) depth -= 1;
  }
  return null;
}
