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

/**
 * A port nobody listens on, from below the range systems take outgoing
 * connections from: one of those could claim it before ComfyUI has started.
 */
async function freePort(): Promise<number> {
  for (let tries = 0; tries < 50; tries += 1) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const free = await new Promise<boolean>((done) => {
      const server = createServer();
      server.once("error", () => done(false));
      server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
    });
    if (free) return port;
  }
  throw new Error("no free port to check the environment on");
}

/**
 * ComfyUI ran and was found wanting. The same environment would be again, unlike
 * after a full disk or a lost connection, so it is not tried a second time.
 */
export class CheckFailed extends Error {}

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
  for (let tries = 1; ; tries += 1) {
    try {
      await tryOnce(env, settings);
      return;
    } catch (err) {
      // Says nothing about the environment, only about the port.
      const taken = err instanceof Error && /port \d+ is already in use/i.test(err.message);
      if (!taken || tries === 3) throw err;
    }
  }
}

async function tryOnce(env: InstalledEnv, settings: Settings): Promise<void> {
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
      proc.exitCode === null && proc.signalCode === null ? null : "ComfyUI stopped while starting",
    ).catch(async (err: unknown) => {
      if (proc.exitCode === null && proc.signalCode === null) throw err;
      // The reason is in the last lines, which may still be on their way.
      await reading;
      const last = lines.filter(Boolean).slice(-4).join("\n");
      throw new Error(`ComfyUI stopped while starting: ${last}`, { cause: err });
    });

    const failed = failedImports(lines.join("\n"));
    if (failed.length > 0) throw new Error(`custom nodes failed to load: ${failed.join(", ")}`);

    const res = await fetch(`${url}/object_info`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`ComfyUI /object_info failed: HTTP ${res.status}`);
    const { requiredNodes } = await installedLock(env);
    const missing = missingFrom((await res.json()) as object, requiredNodes);
    if (missing.length > 0) throw new Error(`nodes are missing: ${missing.join(", ")}`);
  } catch (err) {
    for (const line of lines.slice(-LOG_LINES)) console.error(`[environment] ${line}`);
    throw new CheckFailed(err instanceof Error ? err.message : String(err), { cause: err });
  } finally {
    proc.kill();
    const killer = setTimeout(() => proc.kill("SIGKILL"), 8000);
    await proc.exited;
    clearTimeout(killer);
    await reading;
    await rm(scratch, { recursive: true, force: true });
  }
}
