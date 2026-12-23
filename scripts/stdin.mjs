import { text } from 'node:stream/consumers';

// Synchronous reads can stall on large macOS subprocess pipes. Consume
// through EOF with one UTF-8 decoder across chunk boundaries.
export function readStdin() {
  return text(process.stdin);
}
