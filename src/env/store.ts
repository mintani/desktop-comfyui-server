/** Where a managed ComfyUI lives, and which environment is in use. */

import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { COMFY_ENV_DIR } from "../config";
import { parseLock } from "./schema";
import type { Lock } from "./schema";

export const PATHS = {
  root: COMFY_ENV_DIR,
  uv: join(COMFY_ENV_DIR, "uv"),
  python: join(COMFY_ENV_DIR, "python"),
  cache: join(COMFY_ENV_DIR, "cache"),
  envs: join(COMFY_ENV_DIR, "envs"),
  shared: join(COMFY_ENV_DIR, "shared"),
  state: join(COMFY_ENV_DIR, "state.json"),
  wanted: join(COMFY_ENV_DIR, "wanted.lock.json"),
  owner: join(COMFY_ENV_DIR, "owner.json"),
};

/** An environment on disk that passed its checks once. */
export type InstalledEnv = {
  /** Folder name under `envs/`. */
  dir: string;
  lockId: string;
  target: string;
};

export type EnvState = {
  current: InstalledEnv | null;
  previous: InstalledEnv | null;
  /** The lock not to try again by itself, and why. */
  rejected: { lockId: string; reason: string; attempts: number; final: boolean } | null;
};

const EMPTY: EnvState = { current: null, previous: null, rejected: null };

/** Written beside the target and renamed, so a crash leaves the old file or the new one. */
async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(PATHS.root, { recursive: true });
  const partial = `${path}.part`;
  await writeFile(partial, `${JSON.stringify(value, null, 2)}\n`);
  // Windows refuses while a virus scanner has either file open, for a moment.
  for (let tries = 1; ; tries += 1) {
    try {
      await rename(partial, path);
      return;
    } catch (err) {
      if (tries === 5) throw err;
      await Bun.sleep(100 * tries);
    }
  }
}

export async function readEnvState(): Promise<EnvState> {
  try {
    return { ...EMPTY, ...(JSON.parse(await readFile(PATHS.state, "utf8")) as EnvState) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return EMPTY;
    throw new Error(`cannot read ${PATHS.state}`, { cause: err });
  }
}

export async function writeEnvState(state: EnvState): Promise<void> {
  await writeJson(PATHS.state, state);
}

/** Who a lock came from: a job server, or the person at this machine. */
export type LockSource = { url: string; hostId: string } | "person";

/** The last lock received, kept for when its source is out of reach. */
export type WantedLock = { source: LockSource; lock: Lock };

export async function readWantedLock(): Promise<WantedLock | null> {
  if (!existsSync(PATHS.wanted)) return null;
  try {
    const { source, lock } = JSON.parse(await readFile(PATHS.wanted, "utf8")) as WantedLock;
    return { source, lock: parseLock(lock) };
  } catch (err) {
    // Only a copy: its source sends it again.
    console.warn(`[environment] ${PATHS.wanted} cannot be read:`, err);
    return null;
  }
}

export async function writeWantedLock(wanted: WantedLock): Promise<void> {
  await writeJson(PATHS.wanted, wanted);
}

export function envPath(env: Pick<InstalledEnv, "dir">, ...rest: string[]): string {
  return join(PATHS.envs, env.dir, ...rest);
}

/**
 * Delete one environment. Its `models` is a link to a folder that may be the
 * user's own, so the link goes first, and nothing else goes until it is gone: a
 * recursive delete that followed it would take the models along.
 */
export async function removeEnv(env: Pick<InstalledEnv, "dir">): Promise<void> {
  const link = envPath(env, "ComfyUI", "models");
  const found = await lstat(link).catch(() => null);
  if (found) {
    if (!found.isSymbolicLink()) throw new Error(`${link} is not a link, not deleting it`);
    await unlink(link);
  }
  await rm(envPath(env), { recursive: true, force: true });
}

/** The names {@link pruneEnvs} may clear away: a lock's id, then when it was built. */
const ENV_NAME = /^[0-9a-f]{12}-[0-9a-z]+$/;

/**
 * Delete every environment that is neither in use nor the one to go back to.
 * Anything else in the folder belongs to somebody else.
 */
export async function pruneEnvs(state: EnvState): Promise<void> {
  const keep = new Set([state.current?.dir, state.previous?.dir]);
  for (const dir of await readdir(PATHS.envs).catch(() => [])) {
    if (keep.has(dir) || !ENV_NAME.test(dir)) continue;
    await removeEnv({ dir }).catch((err: unknown) => {
      console.error(
        `[environment] could not delete ${dir}:`,
        err instanceof Error ? err.message : err,
      );
    });
  }
}

// ---------------------------------------------------------------------------
// One process at a time
// ---------------------------------------------------------------------------

const BEAT_MS = 10_000;
const STALE_MS = 45_000;

const me = { host: hostname(), pid: process.pid };
let beat: ReturnType<typeof setInterval> | null = null;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Become the one process that changes this directory. The file's age decides
 * rather than the process id alone: on a volume moved between containers, the
 * same small id belongs to somebody else.
 */
export async function takeOwnership(): Promise<boolean> {
  if (beat) return true;
  await mkdir(PATHS.root, { recursive: true });

  const held = await stat(PATHS.owner).catch(() => null);
  if (held && Date.now() - held.mtimeMs < STALE_MS) {
    const owner = (await Bun.file(PATHS.owner)
      .json()
      .catch(() => null)) as typeof me | null;
    const gone =
      owner !== null && owner.host === me.host && (owner.pid === me.pid || !isAlive(owner.pid));
    if (!gone) return false;
  }
  if (held) await rm(PATHS.owner, { force: true });

  try {
    await writeFile(PATHS.owner, JSON.stringify(me), { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  beat = setInterval(() => {
    const now = new Date();
    void utimes(PATHS.owner, now, now).catch(() => undefined);
  }, BEAT_MS);
  beat.unref();
  return true;
}

export async function releaseOwnership(): Promise<void> {
  if (!beat) return;
  clearInterval(beat);
  beat = null;
  await rm(PATHS.owner, { force: true });
}
