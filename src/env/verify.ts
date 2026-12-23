/** Starting a new environment once, off to the side, before anything relies on it. */

import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { basename } from "node:path";
import { COMFY_READY_TIMEOUT_MS } from "../config";
import { missingFrom } from "../object-info";
import { installedLock } from "./build";
import { launchSpec } from "./launch";
import { envPath } from "./store";
import { trackHelper } from "./uv";
import type { Settings } from "../settings";
import type { InstalledEnv } from "./store";

const LOG_LINES = 200;

function freePort(): Promise<number> {
  return new Promise((done, failed) => {
    const server = createServer();
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

/** Wait for ComfyUI to answer, or for `gaveUp` to say why it never will. */
export async function waitUntilReady(url: string, gaveUp: () => string | null): Promise<void> {
  const deadline = Date.now() + COMFY_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const reason = gaveUp();
    if (reason) throw new Error(reason);
    const res = await fetch(`${url}/system_stats`, { signal: AbortSignal.timeout(5000) }).catch(
      () => null,
    );
    if (res?.ok) return;
    await Bun.sleep(500);
  }
  throw new Error(`ComfyUI did not answer within ${Math.round(COMFY_READY_TIMEOUT_MS / 1000)} s`);
}

/** The custom nodes ComfyUI could not load, by folder, from what it printed. */
export function failedImports(log: string): string[] {
  return [...log.matchAll(/seconds \(IMPORT FAILED\): (.+)$/gm)].map((match) =>
    basename(match[1]!.trim().replaceAll("\\", "/")),
  );
}

/**
 * Start the environment on a spare port with a throwaway user folder, and check
 * that it answers, that every custom node loaded and that the nodes the lock
 * promises are there. Throws with the reason when any of that is not so.
 */
export async function verifyEnv(env: InstalledEnv, settings: Settings): Promise<void> {
  const scratch = envPath(env, "check");
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const spec = await launchSpec(env, settings, port, scratch);

  const lines: string[] = [];
  const proc = Bun.spawn(spec.command, {
    cwd: spec.cwd,
    env: spec.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  trackHelper(proc);

  const read = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of stream) {
      const parts = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
      rest = parts.pop()!;
      lines.push(...parts.map((part) => Bun.stripANSI(part)));
    }
    if (rest) lines.push(rest);
  };
  const reading = Promise.all([read(proc.stdout), read(proc.stderr)]);

  try {
    await waitUntilReady(url, () =>
      proc.exitCode === null && proc.signalCode === null
        ? null
        : `ComfyUI stopped while starting: ${lines.slice(-8).join("\n")}`,
    );

    const failed = failedImports(lines.join("\n"));
    if (failed.length > 0) throw new Error(`custom nodes failed to load: ${failed.join(", ")}`);

    const res = await fetch(`${url}/object_info`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`ComfyUI /object_info failed: HTTP ${res.status}`);
    const { requiredNodes } = await installedLock(env);
    const missing = missingFrom((await res.json()) as object, requiredNodes);
    if (missing.length > 0) throw new Error(`nodes are missing: ${missing.join(", ")}`);
  } catch (err) {
    for (const line of lines.slice(-LOG_LINES)) console.error(`[environment] ${line}`);
    throw err;
  } finally {
    proc.kill();
    const killer = setTimeout(() => proc.kill("SIGKILL"), 8000);
    await proc.exited;
    clearTimeout(killer);
    await reading;
    await rm(scratch, { recursive: true, force: true });
  }
}
