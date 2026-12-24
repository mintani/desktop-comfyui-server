/**
 * Keeps a job and a switch of environments from overlapping. The agent takes the
 * gate before it asks for a job; a switch closes it and waits for that job.
 */

let busy = false;
let closed = false;

/** True when work may start. Whoever gets `true` calls {@link endWork}. */
export function beginWork(): boolean {
  if (closed || busy) return false;
  busy = true;
  return true;
}

export function endWork(): void {
  busy = false;
}

/** Let nothing new start, and resolve once nothing is running. */
export async function closeGate(): Promise<void> {
  closed = true;
  while (busy) await Bun.sleep(200);
}

export function openGate(): void {
  closed = false;
}
