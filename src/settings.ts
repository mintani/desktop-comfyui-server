/**
 * Settings the management UI can change, kept in one JSON file beside the
 * source. Everything here used to live in `.env` and needed a restart; the
 * environment is still read, but only as the starting value. Once a setting has
 * been saved from the UI, the stored value wins.
 *
 * Upstream secrets sit in this file in plain text. That is the same exposure
 * `.env` already had — the file is local to the machine running ComfyUI and is
 * gitignored — but it means the file deserves the same care as `.env`, so it
 * is written readable by its owner alone.
 */

import { chmod, readFile, writeFile } from "node:fs/promises";
import { isTimeOfDay } from "./accepting";
import { JOB_STALL_MS, JOB_TIMEOUT_MS, STATE_FILE } from "./config";
import { hideFromLog } from "./log-file";
import { normaliseUpstreamUrl } from "./upstream";
import type { RunLimits } from "./comfy";

export type UpstreamConfig = {
  /** Stable across renames, so the UI can reorder without losing identity. */
  id: string;
  name: string;
  url: string;
  hostId: string;
  secret: string;
  enabled: boolean;
  /**
   * Install the ComfyUI environment this server hands out. That runs code of the
   * server's choosing on this machine, so it is off until someone says so.
   */
  acceptEnvironment: boolean;
};

/** Which ComfyUI this app runs, and what it needs to know to run its own. */
export type EnvironmentSettings = {
  /** `own` is the ComfyUI in `comfyDir`, `managed` one installed from a lock. */
  mode: "own" | "managed";
  /** A lock file's path or URL. Empty means: take it from a job server. */
  lockSource: string;
  /** Models folder to use. Empty means `comfyDir`'s, or a new one without it. */
  modelsDir: string;
  /** Extra ComfyUI options for this machine, like `--lowvram`. */
  args: string;
};

/**
 * How the desktop shell behaves. Kept here rather than on the Rust side so the
 * settings page can edit it like anything else; the shell reads it back and
 * applies it.
 */
export type DesktopSettings = {
  /** Start the app when the machine starts. */
  autostart: boolean;
  /** What the window's close button does. */
  closeAction: "tray" | "quit";
};

/**
 * How much work this machine takes on.
 *
 * The middle one is the reason there are three rather than a switch: wanting
 * the GPU for yourself is not the same as wanting the tool to stop.
 */
export type RunMode =
  /** Jobs from upstream servers, and runs started here. */
  | "accepting"
  /** No upstream jobs; runs started here still go. */
  | "local"
  /** Nothing starts, and ComfyUI itself is shut down. */
  | "paused";

export const RUN_MODES: RunMode[] = ["accepting", "local", "paused"];

/**
 * The daily window in which job servers get work out of this machine. Off on a
 * fresh install: a machine that is running accepts, which is the behaviour
 * everyone had before there was a window at all.
 */
export type AcceptSchedule = {
  enabled: boolean;
  /** Local `HH:MM`. An end before the start crosses midnight. */
  from: string;
  to: string;
};

const EMPTY_SCHEDULE: AcceptSchedule = { enabled: false, from: "02:00", to: "08:00" };

export type Settings = {
  activeWorkflow: string | null;
  /** Where ComfyUI is checked out. Empty until someone fills it in. */
  comfyDir: string;
  /** What to run inside that directory. Empty means "work it out". */
  comfyCommand: string;
  environment: EnvironmentSettings;
  /** Priority order: the first enabled entry is asked for work first. */
  upstreams: UpstreamConfig[];
  /**
   * What this machine will start. Never stops what is already running.
   *
   * Stored rather than reset on start, because it is a decision — coming back
   * up quietly claiming jobs again is the surprising behaviour.
   */
  mode: RunMode;
  /** When the mode above is allowed to claim. */
  schedule: AcceptSchedule;
  /**
   * Claiming is off until this timestamp, `null` when it is not. A stored
   * deadline rather than a countdown, so a restart inside the pause does not
   * quietly start claiming again.
   */
  pauseUntil: number | null;
  /**
   * Outputs older than this many days are deleted by the sweep in
   * `outputs.ts`. `0` — the default — means never delete anything.
   */
  outputCleanupDays: number;
  /**
   * Limits on one run, in minutes. `null` follows the environment: every save
   * writes the whole file, so a number here would pin it.
   */
  jobTimeoutMinutes: number | null;
  jobStallMinutes: number | null;
  desktop: DesktopSettings;
};

const EMPTY: Settings = {
  activeWorkflow: null,
  comfyDir: "",
  comfyCommand: "",
  environment: { mode: "own", lockSource: "", modelsDir: "", args: "" },
  upstreams: [],
  mode: "accepting",
  schedule: EMPTY_SCHEDULE,
  pauseUntil: null,
  outputCleanupDays: 0,
  jobTimeoutMinutes: null,
  jobStallMinutes: null,
  desktop: { autostart: false, closeAction: "tray" },
};

/**
 * Numbered `SERVER_n_*` blocks, read until the first gap. This is the value a
 * fresh install starts from; saving from the UI replaces it wholesale.
 *
 * A block with a URL but no credentials is skipped with a warning rather than
 * thrown, because the process now boots far enough to show the problem in the
 * UI, which is more useful than exiting.
 */
function upstreamsFromEnv(): UpstreamConfig[] {
  const servers: UpstreamConfig[] = [];

  for (let i = 1; ; i++) {
    const url = process.env[`SERVER_${i}_URL`];
    if (!url) break;

    const hostId = process.env[`SERVER_${i}_HOST_ID`];
    const secret = process.env[`SERVER_${i}_HOST_SECRET`];
    if (!hostId || !secret) {
      console.warn(
        `[config] SERVER_${i}_URL is set but SERVER_${i}_HOST_ID / SERVER_${i}_HOST_SECRET is missing — skipped`,
      );
      continue;
    }

    let trimmed: string;
    try {
      trimmed = normaliseUpstreamUrl(url);
    } catch (err) {
      console.warn(
        `[config] SERVER_${i}_URL skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    servers.push({
      id: `env-${i}`,
      name: process.env[`SERVER_${i}_NAME`] ?? hostFromUrl(trimmed),
      url: trimmed,
      hostId,
      secret,
      enabled: true,
      acceptEnvironment: process.env[`SERVER_${i}_ACCEPT_ENVIRONMENT`] === "true",
    });
  }

  return servers;
}

/** The label a server gets when nobody named it: what its URL calls itself. */
export function hostFromUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

let cached: Settings | null = null;

/** Files written before there were three modes stored a boolean instead. */
function normaliseMode(value: Partial<Settings> & { accepting?: unknown }): RunMode {
  if (value.mode && RUN_MODES.includes(value.mode)) return value.mode;
  if (value.accepting === false) return "paused";
  return "accepting";
}

function normaliseSchedule(raw: unknown): AcceptSchedule {
  const value = (raw ?? {}) as Partial<AcceptSchedule>;
  return {
    enabled: value.enabled === true,
    // A time the file cannot describe falls back to the default rather than
    // failing the load: the window is off by default, so nothing is lent out
    // on a value nobody typed.
    from: isTimeOfDay(value.from) ? value.from : EMPTY_SCHEDULE.from,
    to: isTimeOfDay(value.to) ? value.to : EMPTY_SCHEDULE.to,
  };
}

/** Anything a day count cannot be — negative, NaN, absent — means "off". */
export function normaliseCleanupDays(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 1
    ? Math.min(3650, Math.floor(raw))
    : 0;
}

const MAX_LIMIT_MINUTES = 7 * 24 * 60;

function isLimitMinutes(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_LIMIT_MINUTES
  );
}

/** A limit as sent by the UI; `null` goes back to the default. */
export function parseLimitMinutes(raw: unknown): number | null {
  if (raw === null || isLimitMinutes(raw)) return raw;
  throw new Error(`a time limit must be 1 to ${MAX_LIMIT_MINUTES} whole minutes`);
}

/** The limits in force: what the UI saved, else the environment or default. */
export function runLimits(settings: Settings): RunLimits {
  const { jobTimeoutMinutes, jobStallMinutes } = settings;
  return {
    totalMs: jobTimeoutMinutes === null ? JOB_TIMEOUT_MS : jobTimeoutMinutes * 60_000,
    stallMs: jobStallMinutes === null ? JOB_STALL_MS : jobStallMinutes * 60_000,
  };
}

function normaliseEnvironment(raw: unknown): EnvironmentSettings {
  const value = (raw ?? {}) as Partial<EnvironmentSettings>;
  const mode = value.mode ?? (process.env["COMFY_MANAGED"] === "true" ? "managed" : "own");
  return {
    mode: mode === "managed" ? "managed" : "own",
    lockSource: value.lockSource ?? process.env["COMFY_ENV_LOCK"] ?? "",
    modelsDir: value.modelsDir ?? "",
    args: value.args ?? process.env["COMFY_ARGS"] ?? "",
  };
}

function normaliseDesktop(raw: unknown): DesktopSettings {
  const value = (raw ?? {}) as Partial<DesktopSettings>;
  return {
    autostart: value.autostart === true,
    closeAction: value.closeAction === "quit" ? "quit" : "tray",
  };
}

function normalise(raw: unknown): Settings {
  const value = (raw ?? {}) as Partial<Settings>;
  const upstreams = Array.isArray(value.upstreams) ? value.upstreams : null;

  return {
    activeWorkflow: value.activeWorkflow ?? process.env["WORKFLOW"] ?? null,
    comfyDir: value.comfyDir ?? process.env["COMFY_DIR"] ?? "",
    comfyCommand: value.comfyCommand ?? process.env["COMFY_COMMAND"] ?? "",
    environment: normaliseEnvironment(value.environment),
    // An empty stored array is a real choice ("I removed them all"), so only a
    // missing key falls back to the environment.
    upstreams:
      upstreams?.map((server) => ({
        ...server,
        acceptEnvironment: server.acceptEnvironment === true,
      })) ?? upstreamsFromEnv(),
    mode: normaliseMode(value),
    schedule: normaliseSchedule(value.schedule),
    pauseUntil: typeof value.pauseUntil === "number" ? value.pauseUntil : null,
    outputCleanupDays: normaliseCleanupDays(value.outputCleanupDays),
    jobTimeoutMinutes: isLimitMinutes(value.jobTimeoutMinutes) ? value.jobTimeoutMinutes : null,
    jobStallMinutes: isLimitMinutes(value.jobStallMinutes) ? value.jobStallMinutes : null,
    desktop: normaliseDesktop(value.desktop),
  };
}

/** Owner only. A no-op on Windows, where the per-user data folder does the job. */
const STATE_MODE = 0o600;

export async function loadSettings(): Promise<Settings> {
  if (cached) return cached;

  try {
    cached = normalise(JSON.parse(await readFile(STATE_FILE, "utf8")));
    // Files written before the mode was set stay as they were until touched.
    await chmod(STATE_FILE, STATE_MODE).catch(() => undefined);
  } catch {
    cached = normalise(null);
  }
  for (const { secret } of cached.upstreams) hideFromLog(secret);
  return cached;
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await loadSettings()), ...patch };
  cached = next;
  for (const { secret } of next.upstreams) hideFromLog(secret);
  // `mode` applies only when the file is created; an existing one keeps its
  // bits, so they are set again after the write.
  await writeFile(STATE_FILE, `${JSON.stringify(next, null, 2)}\n`, { mode: STATE_MODE });
  await chmod(STATE_FILE, STATE_MODE).catch(() => undefined);
  return next;
}

/** Only what the UI is allowed to see — secrets stay on this side. */
export function publicUpstreams(settings: Settings) {
  return settings.upstreams.map(({ secret, ...rest }) => ({
    ...rest,
    hasSecret: secret.length > 0,
  }));
}

export function newUpstreamId(): string {
  return crypto.randomUUID();
}

export { EMPTY as EMPTY_SETTINGS };
