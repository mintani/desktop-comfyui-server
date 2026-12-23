import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pythonPath } from "../src/env/build";
import { envPath } from "../src/env/store";
import type { Lock } from "../src/env/schema";
import type { InstalledEnv } from "../src/env/store";

/** An environment whose "Python" is a script standing in for ComfyUI. Not for Windows. */
export async function writeFakeEnv(env: InstalledEnv, lock: Lock, script: string): Promise<void> {
  await mkdir(envPath(env, "ComfyUI", "comfy"), { recursive: true });
  await mkdir(envPath(env, "models-template"), { recursive: true });
  await mkdir(dirname(pythonPath(env)), { recursive: true });
  await writeFile(envPath(env, "ComfyUI", "comfy", "cli_args.py"), "");
  await writeFile(envPath(env, "lock.json"), JSON.stringify(lock));
  await writeFile(pythonPath(env), `#!${process.execPath}\n${script}`);
  await chmod(pythonPath(env), 0o755);
}

/**
 * Answers what the app asks a ComfyUI for. `/generate` and `/finish` begin and
 * end a run, as someone using ComfyUI's own page would.
 */
export const serveComfy = (nodes: object) => `
  const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
  let running = [];
  Bun.serve({ port, hostname: "127.0.0.1", fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/generate") running = [[0, "x"]];
    if (pathname === "/finish") running = [];
    if (pathname === "/queue") return Response.json({ queue_running: running, queue_pending: [] });
    return Response.json(pathname === "/object_info" ? ${JSON.stringify(nodes)} : { system: {} });
  } });`;
