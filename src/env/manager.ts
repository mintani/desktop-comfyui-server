/**
 * Keeps this machine on the environment it was told to run.
 *
 * Everything that changes the installed ComfyUI goes through here, one thing at
 * a time: build the new one beside the old, wait for the run in flight, check
 * it, switch, and go back when it does not come up. `docs/managed-environment.md`
 * describes the steps and the reasons.
 */

import { readFile } from "node:fs/promises";
import { freemem, totalmem } from "node:os";
import { knownModelsDirs, modelsDirFor } from "../comfy-dirs";
import { comfyGaveUp, isComfyOurs, startComfy, stopComfy } from "../comfy-process";
import { COMFY_ACCELERATOR, COMFY_AUTOSTART, COMFY_URL, MODEL_SYNC_INTERVAL_MS } from "../config";
import { pushEvent } from "../events";
import { dropModels, getUnreadModels, modelTasks, syncModels } from "../models";
import { forgetObjectInfo, missingNodes } from "../object-info";
import { publicReason, shortAddress } from "../redact";
import { loadSettings } from "../settings";
import { latestStatus, refreshStatus } from "../status";
import { isPrivateHost, readJson } from "../upstream";
import { buildEnv, checkModelsDir, findDrift, installedLock, readUsableState } from "./build";
import { splitCommand } from "../command";
import { closeGate, openGate } from "./gate";
import { managedPort } from "./launch";
import { SCHEMA_VERSION, lockId, parseLock } from "./schema";
import {
  PATHS,
  pruneEnvs,
  readEnvState,
  readWantedLock,
  removeEnv,
  takeOwnership,
  writeEnvState,
  writeWantedLock,
} from "./store";
import { chooseTarget, driverProblem, hostPlatform, readDriver } from "./target";
import { CheckFailed, verifyEnv, waitUntilReady } from "./verify";
import { compareVersions, cudaOf } from "./versions";
import type { Manifest } from "../models";
import type { Settings } from "../settings";
import type { BlockedPreset, EnvironmentReport, Lock } from "./schema";
import type { EnvState, InstalledEnv, LockSource, WantedLock } from "./store";

/** What an update is doing right now. */
export type EnvStep = "python" | "packages" | "sources" | "waiting" | "checking" | "switching";

const MAX_ATTEMPTS = 3;
const LOCK_LIMIT = 8 * 1024 * 1024;
const REASON_LIMIT = 500;
const BUSY = "the environment is being updated already";

type Offer = {
  server: string;
  url: string;
  hostId: string;
  lock?: Lock | null;
  error?: string;
};

let offers: Offer[] = [];
let state: EnvState = { current: null, previous: null, rejected: null };
let currentLock: Lock | null = null;
let wantedId: string | null = null;
let step: EnvStep | null = null;
let drift: string | null = null;
/** Why there is no telling what to run: an unreadable lock, a wrong setting. */
let problem: string | null = null;

let lane = Promise.resolve();
let syncQueued = false;
/** The installed NVIDIA driver, as of the last look. */
let driver: string | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let stopping = false;

function message(err: unknown): string {
  return publicReason(err).slice(0, REASON_LIMIT);
}

async function setState(next: EnvState): Promise<void> {
  await writeEnvState(next);
  state = next;
  currentLock = next.current ? await installedLock(next.current) : null;
}

// ---------------------------------------------------------------------------
// Which lock
// ---------------------------------------------------------------------------

const isAddress = (source: string) => /^[a-z]+:\/\//i.test(source);

/** The address in a lock source, or `null` for a path. Throws when it will not do. */
export function lockAddress(source: string): URL | null {
  if (!isAddress(source)) return null;
  const url = URL.parse(source);
  if (!url) throw new Error("the lock's address is not a URL");
  if (url.username || url.password) {
    throw new Error("the lock's address must not carry a username or password");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isPrivateHost(url.hostname))) {
    throw new Error("a lock is fetched over https:// (or http:// on a private network)");
  }
  return url;
}

/** Read a lock from a path or a URL a person gave. */
export async function loadLock(source: string): Promise<Lock> {
  const url = lockAddress(source);
  if (!url) {
    const text = await readFile(source, "utf8").catch((err: NodeJS.ErrnoException) => {
      throw new Error(`the file cannot be read (${err.code})`, { cause: err });
    });
    return parseLock(JSON.parse(text));
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`fetching the lock failed: HTTP ${res.status}`);
  return parseLock(await readJson(res, LOCK_LIMIT));
}

/** Whether a lock from `source` may be installed, by the settings as they are now. */
function isAllowed(settings: Settings, source: LockSource): boolean {
  if (source === "person") return true;
  return settings.upstreams.some(
    (server) =>
      server.enabled &&
      server.acceptEnvironment &&
      server.url.replace(/\/$/, "") === source.url &&
      server.hostId === source.hostId,
  );
}

/** The lock to run, or the last one received when its server is out of reach. */
async function findWantedLock(settings: Settings): Promise<WantedLock | null> {
  const { lockSource } = settings.environment;
  if (lockSource) {
    const lock = await loadLock(lockSource).catch((err: unknown) => {
      const where = isAddress(lockSource)
        ? shortAddress(lockSource)
        : lockSource.split(/[\\/]/).at(-1);
      throw new Error(`cannot use the lock at ${where}: ${message(err)}`, { cause: err });
    });
    return { source: "person", lock };
  }

  const offer = offers.find((one) => isAllowed(settings, one));
  if (offer?.error) throw new Error(`cannot use the lock from ${offer.server}: ${offer.error}`);
  if (offer?.lock) {
    return { source: { url: offer.url, hostId: offer.hostId }, lock: offer.lock };
  }
  const kept = await readWantedLock();
  return kept && isAllowed(settings, kept.source) ? kept : null;
}

// ---------------------------------------------------------------------------
// Installing and switching
// ---------------------------------------------------------------------------

/** Nobody wants the change any more: another mode was chosen, or permission is gone. */
class Withdrawn extends Error {
  constructor() {
    super("the update is not wanted any more");
  }
}

type StillWanted = () => Promise<boolean>;

const isManaged: StillWanted = async () => (await loadSettings()).environment.mode === "managed";

/** Wait until ComfyUI has nothing to do, as long as there is still a reason to. */
async function waitForIdleComfy(stillWanted: StillWanted): Promise<void> {
  step = "waiting";
  for (;;) {
    const { comfyStatus, queuePending } = await refreshStatus();
    if (!(await stillWanted())) throw new Withdrawn();
    if (comfyStatus !== "busy" && queuePending === 0) return;
    await Bun.sleep(2000);
  }
}

/** Start ComfyUI and wait until it answers. */
async function startAndWait(): Promise<void> {
  await startComfy();
  await waitUntilReady(COMFY_URL, comfyGaveUp);
  await refreshStatus();
}

/**
 * Make `next` the environment in use. When ComfyUI was running it has to come
 * up again, and if it does not, everything is put back.
 */
async function switchTo(next: EnvState): Promise<void> {
  const before = state;
  const wasRunning = isComfyOurs();
  await stopComfy();
  try {
    await setState(next);
    forgetObjectInfo();
    if (!wasRunning) return;
    await startAndWait().catch((err: unknown) => {
      throw new CheckFailed(`ComfyUI did not start after the switch: ${message(err)}`, {
        cause: err,
      });
    });
  } catch (err) {
    await stopComfy();
    // What kept the change from being saved may keep this from being saved too.
    // The old environment is started all the same.
    await writeEnvState(before).catch((failure: unknown) => {
      console.error(`[environment] could not save going back: ${message(failure)}`);
    });
    state = before;
    currentLock = before.current ? await installedLock(before.current) : null;
    if (wasRunning && before.current) await startAndWait();
    throw err;
  }
}

/** Run `change` while no job is running and none can start. */
async function betweenJobs<T>(stillWanted: StillWanted, change: () => Promise<T>): Promise<T> {
  step = "waiting";
  await closeGate();
  try {
    await waitForIdleComfy(stillWanted);
    return await change();
  } finally {
    openGate();
  }
}

/**
 * Build, check and switch to a lock. The environment in use survives a failure.
 * Installing takes minutes, so `stillWanted` is asked again before anything of
 * the new environment runs, and before it takes over.
 */
export async function installLock(
  lock: Lock,
  target: string,
  settings: Settings,
  stillWanted: StillWanted = async () => true,
): Promise<void> {
  const started = Date.now();
  let env: InstalledEnv | null = null;
  try {
    const built = await buildEnv(lock, target, (name) => {
      step = name;
      console.log(`[environment] ${lockId(lock).slice(0, 12)}: ${name}`);
    });
    env = built;
    await betweenJobs(stillWanted, async () => {
      step = "checking";
      console.log(`[environment] checking ${built.dir}`);
      await verifyEnv(built, settings);
      // The gate holds back jobs, not someone using ComfyUI's own page.
      await waitForIdleComfy(stillWanted);
      step = "switching";
      await switchTo({ current: built, previous: state.current, rejected: null });
    });
  } catch (err) {
    if (env && state.current?.dir !== env.dir) await removeEnv(env);
    throw err;
  } finally {
    step = null;
  }
  drift = null;
  await pruneEnvs(state);
  console.log(
    `[environment] now on ${env.dir} after ${Math.round((Date.now() - started) / 1000)} s`,
  );
}

/** Read what is on disk. Called before anything else here. */
export async function openEnvironment(): Promise<boolean> {
  if (!(await takeOwnership())) return false;
  const saved = await readEnvState();
  state = await readUsableState();
  currentLock = state.current ? await installedLock(state.current) : null;
  if (saved.current && saved.current.dir !== state.current?.dir) {
    console.warn(`[environment] ${saved.current.dir} is gone or cannot be read`);
  }
  // What an install cut short by a power loss or a stop has left behind. An
  // environment that cannot be read stays until there is another.
  await pruneEnvs(saved);
  return true;
}

export async function targetFor(lock: Lock): Promise<string> {
  return chooseTarget(lock, hostPlatform(), COMFY_ACCELERATOR, await readDriver());
}

async function bringUpToDate(settings: Settings, repair: boolean): Promise<void> {
  managedPort();
  if (!(await openEnvironment())) {
    throw new Error(`another process is using ${PATHS.root}`);
  }

  const autostart = async () => {
    if (!COMFY_AUTOSTART || settings.mode === "paused" || isComfyOurs() || !state.current) return;
    if ((await refreshStatus()).comfyStatus === "unavailable") await startComfy();
  };

  let wanted: WantedLock | null;
  try {
    wanted = await findWantedLock(settings);
  } catch (err) {
    // Not knowing what is wanted is no reason to leave the machine idle.
    await autostart();
    throw err;
  }
  if (!wanted) {
    wantedId = null;
    dropModels("environment");
    await autostart();
    drift = state.current ? await findDrift(state.current) : null;
    return;
  }
  const { lock, source } = wanted;
  await writeWantedLock(wanted);
  const id = lockId(lock);
  wantedId = id;
  if (lock.models.length > 0) void syncModels("environment", lock.models);
  else dropModels("environment");

  await autostart();
  if (state.current?.lockId === id && !repair) {
    drift = await findDrift(state.current);
    if (drift) console.warn(`[environment] not what the lock says: ${drift}`);
    return;
  }

  const { rejected } = state;
  if (rejected?.lockId === id && (rejected.final || rejected.attempts >= MAX_ATTEMPTS)) return;

  // A drive that is not plugged in says nothing about the lock.
  await checkModelsDir(modelsDirFor(settings));

  const stillWanted = async () => {
    const now = await loadSettings();
    return (
      now.environment.mode === "managed" &&
      now.environment.lockSource === settings.environment.lockSource &&
      isAllowed(now, source)
    );
  };
  try {
    await installLock(lock, await targetFor(lock), settings, stillWanted);
    pushEvent("environment-updated", { name: lock.name });
    await autostart();
  } catch (err) {
    // Cut short by this process ending, which says nothing about the lock.
    if (stopping) return;
    if (err instanceof Withdrawn) {
      console.log(`[environment] ${id.slice(0, 12)}: ${err.message}`);
      return;
    }
    const attempts = rejected?.lockId === id ? rejected.attempts + 1 : 1;
    const final = err instanceof CheckFailed;
    const reason = message(err);
    console.error(`[environment] ${id.slice(0, 12)} failed (attempt ${attempts}): ${reason}`);
    await setState({ ...state, rejected: { lockId: id, reason, attempts, final } });
    if (final || attempts >= MAX_ATTEMPTS) {
      pushEvent("environment-failed", { name: lock.name, error: reason.slice(0, 200) });
    }
  }
}

/** Everything that changes the environment runs one after another. */
function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const run = lane.then(work);
  lane = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Look at what is wanted and act on it. */
export function syncEnvironment({ repair = false } = {}): Promise<void> {
  // One that has not begun yet will see whatever has changed by then.
  if (syncQueued && !repair) return lane;
  if (!repair) syncQueued = true;

  return exclusive(async () => {
    if (!repair) syncQueued = false;
    driver = await readDriver();
    const settings = await loadSettings();
    if (settings.environment.mode !== "managed") {
      // They would go to the user's own ComfyUI from here on.
      dropModels("environment");
      return;
    }
    try {
      await bringUpToDate(settings, repair);
      problem = null;
    } catch (err) {
      if (problem !== message(err)) console.error(`[environment] ${message(err)}`);
      problem = message(err);
    }
  });
}

/** Forget why a lock was given up on, and try it again. */
export function retryEnvironment(): void {
  if (step) throw new Error(BUSY);
  void exclusive(async () => {
    if (state.rejected) await setState({ ...state, rejected: null });
  }).then(() => syncEnvironment());
}

export function repairEnvironment(): void {
  if (step) throw new Error(BUSY);
  if (!state.current) throw new Error("nothing is installed yet");
  if (!wantedId) {
    throw new Error("there is no lock to install from: name one, or allow a job server to send it");
  }
  void syncEnvironment({ repair: true });
}

/** Go back to the environment before this one, and stay there. */
export function rollBack(stillWanted: StillWanted = async () => true): Promise<void> {
  if (step) throw new Error(BUSY);
  if (!state.previous) throw new Error("there is no environment to go back to");

  return exclusive(async () => {
    const { current, previous } = state;
    if (!current || !previous) return;
    try {
      await betweenJobs(stillWanted, async () => {
        step = "switching";
        await switchTo({
          current: previous,
          previous: current,
          // Without this the next look at the lock would undo it. A repaired
          // environment has the same lock on both sides, so there is nothing to refuse.
          rejected:
            previous.lockId === current.lockId
              ? null
              : { lockId: current.lockId, reason: "rolled back by hand", attempts: 1, final: true },
        });
      });
      drift = await findDrift(previous);
    } finally {
      step = null;
    }
  });
}

/** The same without waiting for it: a run in flight can take minutes to end. */
export function requestRollBack(): void {
  rollBack(isManaged).catch((err: unknown) => {
    console.error(`[environment] rolling back failed: ${message(err)}`);
    problem = message(err);
  });
}

/** Look now, and again on a timer: a lock behind a URL can change by itself. */
export function startEnvironment(): void {
  void syncEnvironment();
  timer = setInterval(() => void syncEnvironment(), MODEL_SYNC_INTERVAL_MS);
}

export function stopEnvironment(): void {
  stopping = true;
  if (timer) clearInterval(timer);
  timer = null;
}

/**
 * The locks from the servers allowed to send one, highest priority first. Acts
 * only when the first one changed; the timer covers the rest.
 */
export function offerLocks(next: Offer[]): void {
  const key = ([first]: Offer[]) => (first?.lock ? lockId(first.lock) : first?.error);
  const changed =
    key(next) !== key(offers) ||
    JSON.stringify(next[0]?.lock?.models) !== JSON.stringify(offers[0]?.lock?.models);
  offers = next;
  if (changed) void syncEnvironment();
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

export function isUpdating(): boolean {
  return step !== null;
}

function currentCondition(managed: boolean): Pick<EnvironmentReport, "state" | "reason"> {
  if (!managed) return { state: "unmanaged" };
  if (step) return { state: "updating" };
  if (problem) return { state: "failed", reason: problem };
  if (state.rejected && state.rejected.lockId === wantedId) {
    return { state: "failed", reason: state.rejected.reason };
  }
  if (!state.current) return { state: "waiting" };
  if (!isComfyOurs() && latestStatus().comfyStatus !== "unavailable") {
    return { state: "drift", reason: `another ComfyUI is answering on ${COMFY_URL}` };
  }
  const difference = drift ?? runningDifference();
  return difference ? { state: "drift", reason: difference } : { state: "match" };
}

/**
 * How the machine and the ComfyUI running on it differ from the lock, beyond
 * the files. An old driver, or a PyTorch that found no GPU, still answers and
 * still produces videos, only many times slower.
 */
function runningDifference(): string | null {
  const locked = state.current && currentLock?.targets[state.current.target];
  if (!state.current || !currentLock || !locked) return null;

  const old = driverProblem(currentLock, state.current.target, driver);
  if (old) return old;

  const { comfyStatus, versions, gpu } = latestStatus();
  if (!isComfyOurs() || comfyStatus === "unavailable") return null;
  const torch = locked.packages.find(({ name }) => name === "torch")?.version;
  if (versions.torch && torch && versions.torch !== torch) {
    return `PyTorch is ${versions.torch}, the lock has ${torch}`;
  }
  return locked.cuda && !gpu ? "ComfyUI is running without a GPU" : null;
}

/** True when this machine runs exactly the given lock. */
function runs(managed: boolean, id: string | null): boolean {
  if (!managed || !id || state.current?.lockId !== id) return false;
  const condition = currentCondition(managed);
  if (condition.state === "match") return true;
  // A lock given up on says nothing about the one in use, and a server that is
  // not the one deciding may want just that one.
  return (
    condition.state === "failed" && !problem && !drift && !runningDifference() && isComfyOurs()
  );
}

/** A CPU build falls short of any CUDA. A build for another make of GPU is not compared. */
function runsCuda(torch: string, min: string): boolean {
  const cuda = cudaOf(torch);
  return cuda === null ? !torch.endsWith("+cpu") : compareVersions(cuda, min) >= 0;
}

/** Presets of one server that this machine cannot run, and why. */
async function blockedPresets(manifest: Manifest, managed: boolean): Promise<BlockedPreset[]> {
  const blocked: BlockedPreset[] = [];
  for (const { id, needs } of manifest.presets) {
    if (needs.environment && !runs(managed, manifest.environment?.lockId ?? null)) {
      blocked.push({ id, reason: "environment" });
      continue;
    }
    const { comfyui, torch } = latestStatus().versions;
    const newerComfy = needs.comfyui.find((min) => comfyui && compareVersions(comfyui, min) < 0);
    if (newerComfy) {
      blocked.push({ id, reason: "comfyui-version", needed: newerComfy });
      continue;
    }
    const newerCuda = needs.cuda.find((min) => torch && !runsCuda(torch, min));
    if (newerCuda) {
      blocked.push({ id, reason: "cuda-version", needed: newerCuda });
      continue;
    }
    if (needs.nodes.length === 0) continue;
    // With ComfyUI down there is no telling, and nothing is claimed either.
    const missing = await missingNodes(needs.nodes).catch(() => []);
    if (missing.length > 0) blocked.push({ id, reason: "missing-nodes", nodes: missing });
  }
  return blocked;
}

/** The report for one server, or for the page when no manifest is given. */
export async function environmentReport(manifest?: Manifest | null): Promise<EnvironmentReport> {
  const { mode, args } = (await loadSettings()).environment;
  const managed = mode === "managed";
  const running = latestStatus().versions;
  const locked = managed && state.current ? currentLock?.targets[state.current.target] : undefined;
  const torch = running.torch ?? locked?.packages.find(({ name }) => name === "torch")?.version;
  return {
    schemaVersion: SCHEMA_VERSION,
    mode: managed ? "managed" : "own",
    ...currentCondition(managed),
    wanted: managed ? wantedId : null,
    current: managed ? (state.current?.lockId ?? null) : null,
    target: managed ? state.current?.target : undefined,
    comfyui: running.comfyui ?? (managed ? currentLock?.comfyui.version : undefined),
    python: running.python ?? (managed ? currentLock?.python : undefined),
    torch,
    cuda: (torch && cudaOf(torch)) ?? undefined,
    driver: driver ?? undefined,
    memory: { total: totalmem(), free: freemem() },
    comfyArgs:
      managed && currentLock ? [...currentLock.comfyArgs, ...splitCommand(args)] : undefined,
    customNodes: managed
      ? (currentLock?.customNodes ?? []).map(({ name, commit }) => ({ name, commit }))
      : [],
    blockedPresets: manifest ? await blockedPresets(manifest, managed) : [],
  };
}

/** Why nothing may be claimed from a server right now, or `null`. */
export async function claimBlock(manifest: Manifest | null): Promise<string | null> {
  const managed = (await loadSettings()).environment.mode === "managed";
  const offer = manifest?.environment;
  if (!offer?.required || runs(managed, offer.lockId)) return null;
  const { state: condition, reason } = currentCondition(managed);
  return `needs environment ${offer.lockId?.slice(0, 12) ?? "(unreadable)"}, this machine is ${condition}${reason ? ` (${reason})` : ""}`;
}

/** What the page shows on top of the report. */
export async function environmentSnapshot() {
  const settings = await loadSettings();
  return {
    ...settings.environment,
    report: await environmentReport(),
    step,
    name: currentLock?.name ?? null,
    lockedAt: currentLock?.createdAt ?? null,
    canRollBack: state.previous !== null && step === null,
    dir: PATHS.root,
    models: {
      dir: modelsDirFor(settings),
      known: knownModelsDirs(settings),
      tasks: modelTasks(),
      unread: getUnreadModels(),
    },
  };
}
