import { copyFile, link, lstat, mkdir, open, rename, rm, stat, statfs } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { knownModelsDirs, modelsDirFor } from "./comfy-dirs";
import { DOWNLOAD_PIECE_BYTES, MODEL_STALL_MS } from "./config";
import { isPortableName, lockId, parseLock } from "./env/schema";
import { pushEvent } from "./events";
import { hashFile } from "./hash-file";
import { describeFailure, ModelError } from "./model-failure";
import { formatBytes } from "./outputs";
import { publicReason } from "./redact";
import { loadSettings } from "./settings";
import { isPrivateHost, optionalVersion, readJson } from "./upstream";
import type { Lock } from "./env/schema";
import type { ModelFailure } from "./model-failure";
import type { UpstreamServer } from "./upstream";

/**
 * Keeps the local models/ directory in step with what upstream servers say
 * their workflow presets need.
 *
 * A server hands out a manifest of models (URL + sha256 + destination), this
 * side downloads what is missing, verifies it, and reports what it holds in
 * the heartbeat's `readyModels`. The server only assigns preset jobs to hosts
 * that hold everything the preset needs, so a missing model never turns into
 * a failed run.
 *
 * `comfy-dirs.ts` says which directory that is. Without one, sync stays off
 * and everything else works as before.
 */

/** Verified-hash ledger, so a restart does not re-hash tens of gigabytes. */
const STATE_FILE = ".preset-models.json";

export type ManifestModel = {
  filename: string;
  url: string;
  sha256: string;
  sizeBytes: number;
  /** The folder under models/, with "/" between the parts of a deeper one. */
  dest: string;
  minComfyui?: string;
  minCuda?: string;
};

/** What a preset needs besides its models. */
export type PresetNeeds = {
  environment: boolean;
  nodes: string[];
  /** Lowest versions: what the preset asks for, and each of its models. */
  comfyui: string[];
  cuda: string[];
};

/** The environment a server wants its machines to run. */
export type OfferedEnvironment = {
  /** Every job from this server needs it. */
  required: boolean;
  lockId: string | null;
  lock: Lock | null;
  /** Why the lock cannot be used. */
  error?: string;
};

export type Manifest = {
  /** What a heartbeat answers with while this is still the latest. Older servers omit it. */
  version?: string;
  presets: Array<{ id: string; name: string; models: ManifestModel[]; needs: PresetNeeds }>;
  environment?: OfferedEnvironment;
};

/** "dest/filename" — the key readiness is reported and judged by. */
function keyOf(model: ManifestModel): string {
  return `${model.dest}/${model.filename}`;
}

// The server validates too, but this side writes to the filesystem, so it
// guards itself: names with separators or dots-only could point outside models/.
// A folder path is checked folder by folder.
const refusedNames = new Set<string>();

function isSafeName(value: string): boolean {
  if (isPortableName(value)) return true;
  if (!refusedNames.has(value)) {
    refusedNames.add(value);
    console.warn(`[models] left out: ${JSON.stringify(value)} cannot be a file name everywhere`);
  }
  return false;
}

const MAX_DEST_DEPTH = 8;
const MAX_DEST_LENGTH = 200;

/** One folder under models/, or a path of them like "Some/model/unet". */
function isSafeDest(value: string): boolean {
  const folders = value.split("/");
  return (
    value.length <= MAX_DEST_LENGTH &&
    folders.length <= MAX_DEST_DEPTH &&
    folders.every((folder) => isSafeName(folder))
  );
}

/**
 * Where a model may be fetched from: `https://` anywhere, or plain `http://`
 * only on the network the upstream itself is on. Bun's `fetch` would happily
 * read `file://` and any address on the LAN, and a manifest is the server's to
 * write — this keeps it from turning the host into a proxy for either.
 */
function isAllowedModelUrl(raw: string, server: UpstreamServer): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  return isPrivateHost(url.hostname) && url.hostname === new URL(server.url).hostname;
}

/** An upper bound on what a manifest may ask for; no model file is bigger. */
const MAX_MODEL_BYTES = 200 * 1024 ** 3;

function isManifestModel(value: unknown, server: UpstreamServer): value is ManifestModel {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  return (
    typeof m.filename === "string" &&
    isSafeName(m.filename) &&
    typeof m.url === "string" &&
    isAllowedModelUrl(m.url, server) &&
    typeof m.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(m.sha256) &&
    typeof m.sizeBytes === "number" &&
    Number.isSafeInteger(m.sizeBytes) &&
    m.sizeBytes > 0 &&
    m.sizeBytes <= MAX_MODEL_BYTES &&
    typeof m.dest === "string" &&
    isSafeDest(m.dest)
  );
}

/** A list of files and one lock; anything past this is neither. */
const MANIFEST_LIMIT = 4 * 1024 * 1024;

function toNeeds(value: unknown, models: ManifestModel[]): PresetNeeds {
  const { environment, nodes, comfyui, cuda } = (value ?? {}) as Record<string, unknown>;
  const versions = (...given: unknown[]) =>
    given.filter((one): one is string => typeof one === "string" && /^\d+(\.\d+)*$/.test(one));
  return {
    environment: environment === true,
    nodes: Array.isArray(nodes)
      ? nodes.filter((node): node is string => typeof node === "string")
      : [],
    comfyui: versions(comfyui, ...models.map((model) => model.minComfyui)),
    cuda: versions(cuda, ...models.map((model) => model.minCuda)),
  };
}

function toOffer(value: unknown): OfferedEnvironment | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { required, lock: raw } = value as Record<string, unknown>;
  try {
    const lock = parseLock(raw);
    return { required: required === true, lockId: lockId(lock), lock };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { required: required === true, lockId: null, lock: null, error };
  }
}

export async function fetchManifest(server: UpstreamServer): Promise<Manifest | null> {
  try {
    const res = await fetch(
      `${server.url}/api/internal/hosts/${encodeURIComponent(server.hostId)}/manifest`,
      {
        headers: { Authorization: `Bearer ${server.secret}` },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!res.ok) {
      // Older servers have no manifest endpoint; that is not an error.
      if (res.status !== 404) {
        console.error(`[models] ${server.name} manifest rejected: HTTP ${res.status}`);
      }
      return null;
    }
    const body = (await readJson(res, MANIFEST_LIMIT)) as {
      presets?: unknown;
      environment?: unknown;
      version?: unknown;
    };
    if (!Array.isArray(body.presets)) return null;
    const presets = body.presets.flatMap((preset) => {
      if (typeof preset !== "object" || preset === null) return [];
      const p = preset as Record<string, unknown>;
      if (typeof p.id !== "string" || typeof p.name !== "string") return [];
      const models = Array.isArray(p.models)
        ? p.models.filter((model): model is ManifestModel => isManifestModel(model, server))
        : [];
      return [{ id: p.id, name: p.name, models, needs: toNeeds(p.requires, models) }];
    });
    return {
      version: optionalVersion(body.version),
      presets,
      environment: toOffer(body.environment),
    };
  } catch (err) {
    console.error(
      `[models] ${server.name} manifest error:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// Verified-hash ledger
// ---------------------------------------------------------------------------

// The ledger keeps mtime as well as the hash: a file replaced in place with the
// same size still moves its mtime, so tampering or partial writes get caught
// without re-hashing everything at every boot.
type VerifiedEntry = {
  sha256: string;
  mtimeMs: number;
  /**
   * The size of a file this app downloaded. Without it the file is the user's,
   * or was noted by a version of the app that did not tell the two apart.
   */
  downloadedSize?: number;
};
type VerifiedState = Record<string, VerifiedEntry>;

function isVerifiedEntry(value: unknown): value is VerifiedEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.sha256 === "string" &&
    typeof entry.mtimeMs === "number" &&
    ["undefined", "number"].includes(typeof entry.downloadedSize)
  );
}

async function loadState(dir: string): Promise<VerifiedState> {
  try {
    const file = Bun.file(join(dir, STATE_FILE));
    if (!(await file.exists())) return {};
    const parsed = (await file.json()) as unknown;
    if (typeof parsed !== "object" || parsed === null) return {};
    const state: VerifiedState = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (isVerifiedEntry(value)) state[key] = value;
    }
    return state;
  } catch {
    return {};
  }
}

async function saveState(dir: string, state: VerifiedState): Promise<void> {
  await Bun.write(join(dir, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

/** Models held and verified, by key, with their hash. The heartbeat sends the keys. */
const ready = new Map<string, string>();
/** The directory `ready` is about. */
let readyDir = "";

export function getReadyModels(): string[] {
  return [...ready.keys()].filter((key) => !unread.has(key)).sort();
}

/** Held and verified, but in a folder the running ComfyUI does not look in. */
const unread = new Set<string>();

export function getUnreadModels(): string[] {
  return [...unread].sort();
}

/** What ComfyUI lists in every folder. A file of another kind is not judged by it. */
const LISTED = /\.(safetensors|sft|ckpt|pt|pt2|pth|bin|pkl)$/i;
/** A folder ComfyUI lists by the folders in it, so no file there is ever in the list. */
const LISTS_FOLDERS = "diffusers";
/** Folders ComfyUI lists under a newer name. */
const RENAMED: Record<string, string> = { unet: "diffusion_models", clip: "text_encoders" };

/**
 * Ask ComfyUI whether it sees the models held here. Its loaders accept only what
 * is in these lists, so a file missing from one fails every job that uses it. A
 * folder ComfyUI has no list for, or cannot answer about now, stays as it was.
 */
export async function checkModelsAreRead(comfyUrl: string): Promise<void> {
  const byFolder = Map.groupBy(
    [...ready.keys()].filter((key) => LISTED.test(key) && !key.startsWith(`${LISTS_FOLDERS}/`)),
    (key) => key.slice(0, key.indexOf("/")),
  );
  await Promise.all(
    [...byFolder].map(async ([dest, keys]) => {
      const folder = encodeURIComponent(RENAMED[dest] ?? dest);
      const listed = await fetch(`${comfyUrl}/models/${folder}`, {
        signal: AbortSignal.timeout(5000),
      })
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null);
      if (!Array.isArray(listed)) return;

      // On Windows ComfyUI lists what is in deeper folders with backslashes.
      const names = new Set(listed.map((name) => String(name).replaceAll("\\", "/")));
      for (const key of keys) {
        if (names.has(key.slice(dest.length + 1))) unread.delete(key);
        else if (!unread.has(key)) {
          unread.add(key);
          console.warn(`[models] ComfyUI does not list ${key}, it reads another models folder`);
        }
      }
    }),
  );
}

const wantedBy: Record<"environment" | "servers", ManifestModel[]> = {
  environment: [],
  servers: [],
};
/** Whether anyone still asks for this very version. */
function isWanted(model: ManifestModel): boolean {
  return [...wantedBy.environment, ...wantedBy.servers].some(
    (one) => one.sha256 === model.sha256 && keyOf(one) === keyOf(model),
  );
}

/**
 * Stop fetching what one side asked for, a download under way included. What is
 * already in place stays.
 */
export function dropModels(from: "environment" | "servers"): void {
  wantedBy[from] = [];
  for (const [key, { state }] of tasks) {
    const asked = [...wantedBy.environment, ...wantedBy.servers].some((one) => keyOf(one) === key);
    if (!asked && (state === "waiting" || state === "failed")) tasks.delete(key);
  }
}

let syncing = Promise.resolve();
/** The run that has not begun yet, if there is one. */
let queued: Promise<void> | null = null;
let waiting = 0;
let warnedNoDir = false;

/** What of a file a response carries: a piece, or all of it from a server that has no pieces. */
function checkSize(res: Response, model: ManifestModel, from: number): void {
  const [, start, total] =
    /^bytes (\d+)-\d+\/(\d+|\*)$/.exec(res.headers.get("content-range") ?? "") ?? [];
  if (res.status === 206 && Number(start) !== from) {
    throw new ModelError(
      "other",
      "the server sent another part of the file than the one asked for",
    );
  }
  const said = Number(res.status === 206 ? total : res.headers.get("content-length"));
  if (Number.isFinite(said) && said > 0 && said !== model.sizeBytes) {
    throw new ModelError(
      "size",
      `size mismatch: server says ${said} bytes, manifest ${model.sizeBytes}`,
    );
  }
}

/**
 * The bytes of a model in order, asked for piece by piece. `fetch` takes in
 * whatever the server sends, however far behind the reader is, so a whole model
 * asked for at once can end up in memory. The next piece is not asked for until
 * the reader is done with the last one.
 *
 * The pieces after the first come from where the first was redirected to. That
 * link may expire before the end, and then the way there is asked for again.
 */
async function* readPieces(model: ManifestModel, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  let url = model.url;
  for (let from = 0; from < model.sizeBytes; ) {
    const to = Math.min(from + DOWNLOAD_PIECE_BYTES, model.sizeBytes) - 1;
    const headers = { Range: `bytes=${from}-${to}`, "Accept-Encoding": "identity" };
    const res = await fetch(url, { headers, signal, redirect: "follow" });
    if (!res.ok || !res.body) {
      if (url === model.url) throw new ModelError("http", `download failed: HTTP ${res.status}`);
      url = model.url;
      continue;
    }
    if (from > 0 && res.status !== 206)
      throw new ModelError("other", "the server stopped sending in parts");
    checkSize(res, model, from);

    const start = from;
    for await (const chunk of res.body) {
      from += chunk.byteLength;
      yield chunk;
    }
    if (res.status !== 206) return;
    if (from === start)
      throw new ModelError("incomplete", `download ended at ${from} of ${model.sizeBytes} bytes`);
    url = res.url || model.url;
  }
}

/** {@link readPieces}, with what goes wrong on the line told apart from what goes wrong here. */
async function* readModel(model: ManifestModel, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  try {
    yield* readPieces(model, signal);
  } catch (err) {
    if (err instanceof ModelError) throw err;
    throw new ModelError("connection", "the connection to the source failed", { cause: err });
  }
}

/**
 * Fetch a model into `into` and check it. The manifest says how big the file is,
 * and the download is held to that: a server that keeps sending past it is not
 * sending the model, and would fill the disk before the hash check ever ran.
 *
 * There is no limit on the whole, which a large file on a slow line would hit
 * however well it is going, but on how long nothing may arrive.
 */
async function downloadModel(
  model: ManifestModel,
  into: string,
  onProgress: (received: number) => void,
): Promise<void> {
  const stop = new AbortController();
  const giveUp = () =>
    stop.abort(
      new ModelError("stalled", `nothing arrived for ${Math.round(MODEL_STALL_MS / 1000)} s`),
    );
  let timer = setTimeout(giveUp, MODEL_STALL_MS);

  // Whatever an earlier run left could be longer, or a link to another file.
  await rm(into, { force: true });
  let file: FileHandle | null = null;
  try {
    // Hash while downloading; writing tens of gigabytes and then reading them
    // back to hash would double the disk traffic.
    const hasher = new Bun.CryptoHasher("sha256");
    let written = 0;
    for await (const chunk of readModel(model, stop.signal)) {
      clearTimeout(timer);
      timer = setTimeout(giveUp, MODEL_STALL_MS);
      // Not `Bun.file().writer()`, which says nothing about a write that failed.
      file ??= await open(into, "w");
      written += chunk.byteLength;
      if (written > model.sizeBytes) {
        throw new ModelError(
          "size",
          `more than the ${model.sizeBytes} bytes the manifest promised`,
        );
      }
      hasher.update(chunk);
      for (let at = 0; at < chunk.byteLength; ) {
        at += (await file.write(chunk, at)).bytesWritten;
      }
      onProgress(written);
    }
    clearTimeout(timer);
    await file?.sync();
    await file?.close();
    file = null;

    if (written !== model.sizeBytes) {
      throw new ModelError(
        "incomplete",
        `download ended at ${written} of ${model.sizeBytes} bytes`,
      );
    }
    const digest = hasher.digest("hex");
    if (digest !== model.sha256) {
      throw new ModelError(
        "hash",
        `sha256 mismatch (got ${digest.slice(0, 12)}…, ${written} bytes)`,
      );
    }
  } catch (err) {
    const reason = stop.signal.aborted ? stop.signal.reason : err;
    // A response that is only let go of goes on arriving, all of it.
    stop.abort();
    try {
      await file?.close();
    } catch {
      // Already failing; the partial file is what matters, and it goes next.
    }
    await rm(into, { force: true });
    throw reason;
  } finally {
    clearTimeout(timer);
  }
}

/** Say so before a download that cannot fit, rather than fill the disk each time. */
async function checkFreeSpace(dir: string, bytes: number): Promise<void> {
  const { bavail, bsize } = await statfs(dir);
  const free = bavail * bsize;
  if (free < bytes) {
    throw new ModelError(
      "disk-full",
      `needs ${formatBytes(bytes)} of disk space, ${formatBytes(free)} is free`,
    );
  }
}

/** Unchanged since this app downloaded it, so nobody's work is lost with it. */
async function isOurDownload(path: string, noted: VerifiedEntry | undefined): Promise<boolean> {
  const found = await lstat(path);
  return found.isFile() && found.size === noted?.downloadedSize && found.mtimeMs === noted.mtimeMs;
}

/**
 * Put a finished, checked file where the model belongs. This is the only place
 * an existing model is touched. One this app downloaded is replaced; any other
 * is the user's, and stays beside the new one under another name.
 */
async function putInPlace(
  finished: string,
  target: string,
  noted: VerifiedEntry | undefined,
): Promise<void> {
  const taken = (await lstat(target).catch(() => null)) !== null;
  if (!taken || (await isOurDownload(target, noted))) {
    await rename(finished, target);
    return;
  }
  const aside = `${target}.replaced-${Date.now()}`;
  await rename(target, aside);
  console.warn(`[models] ${target} was not downloaded by this app, kept as ${aside}`);
  try {
    await rename(finished, target);
  } catch (err) {
    await rename(aside, target);
    throw err;
  }
}

/** True while models are being checked or downloaded. */
export function isSyncingModels(): boolean {
  return waiting > 0;
}

/** A model that is not in place yet, and how that is going. */
export type ModelTask = {
  /** "dest/filename". */
  key: string;
  state: "waiting" | "checking" | "downloading" | "failed";
  bytes: number;
  received: number;
  /** Why it failed. It is tried again with the next sync. */
  reason?: string;
};

export type ModelProgress = { model: string; state: "waiting" | "checking" | "downloading" };

const tasks = new Map<string, ModelTask>();

/** The last failure of each model that is still missing, with the version it is about. */
const failures = new Map<string, ModelFailure & { sha256: string }>();
/** Of either list, so that a heartbeat stays small. */
const MAX_REPORTED = 50;

/**
 * Why models of `wanted` are missing, for the server that wants them. A failure
 * stays while the model is tried again, until it is there.
 */
export function modelFailures(wanted: ManifestModel[]): ModelFailure[] {
  const versions = new Set(wanted.map((model) => `${keyOf(model)} ${model.sha256}`));
  return [...failures.values()]
    .filter(({ model, sha256 }) => versions.has(`${model} ${sha256}`))
    .slice(0, MAX_REPORTED)
    .map(({ sha256: _sha256, ...failure }) => failure);
}
let announced = "";

/** The models still missing, for the page. */
export function modelTasks(): ModelTask[] {
  return [...tasks.values()];
}

/** How far the missing models of `wanted` are. One that failed is in {@link modelFailures}. */
export function modelProgress(wanted: ManifestModel[]): ModelProgress[] {
  const keys = new Set(wanted.map(keyOf));
  return [...tasks.values()]
    .flatMap(({ key, state }) =>
      state !== "failed" && keys.has(key) ? [{ model: key, state }] : [],
    )
    .slice(0, MAX_REPORTED);
}

async function sizeOf(path: string): Promise<number | null> {
  const found = await stat(path).catch(() => null);
  return found?.isFile() ? found.size : null;
}

/** The same file in another models folder of this machine, judged by its size. */
async function findElsewhere(model: ManifestModel, others: string[]): Promise<string | null> {
  for (const other of others) {
    const path = join(other, model.dest, model.filename);
    if ((await sizeOf(path)) === model.sizeBytes) return path;
  }
  return null;
}

/**
 * List what is missing, and say how much is about to be downloaded before it
 * starts: with the wrong folder set, that is tens of gigabytes a second time.
 */
async function planTasks(
  dir: string,
  wanted: Map<string, ManifestModel>,
  others: string[],
): Promise<void> {
  tasks.clear();
  for (const [key, { sha256 }] of failures) {
    if (wanted.get(key)?.sha256 !== sha256) failures.delete(key);
  }
  const downloads: string[] = [];
  let total = 0;
  for (const [key, model] of wanted) {
    if (ready.get(key) === model.sha256) continue;
    if ((await sizeOf(join(dir, model.dest, model.filename))) === model.sizeBytes) continue;
    tasks.set(key, { key, state: "waiting", bytes: model.sizeBytes, received: 0 });
    if (await findElsewhere(model, others)) continue;
    downloads.push(key);
    total += model.sizeBytes;
  }

  const what = `${dir}\n${downloads.join("\n")}`;
  // Failed downloads are tried again every few minutes; once is enough.
  if (downloads.length === 0 || what === announced) return;
  announced = what;

  const size = formatBytes(total);
  console.log(`[models] ${downloads.length} file(s), ${size}, to download into ${dir}`);
  pushEvent("models-downloading", { files: String(downloads.length), size, dir });
}

/**
 * Take a file this machine already has instead of downloading it again. The
 * original stays. A hard link costs no space; on another drive it is a copy.
 */
async function reuseFile(source: string, model: ManifestModel, into: string): Promise<boolean> {
  if ((await hashFile(source)) !== model.sha256) return false;
  await rm(into, { force: true });
  await link(source, into).catch(() => copyFile(source, into));
  return true;
}

/**
 * Say which models one side wants, and fetch what is missing. Runs one after
 * another, over everything both sides want: a file they disagree about would
 * otherwise be replaced back and forth.
 */
export function syncModels(
  from: "environment" | "servers",
  models: ManifestModel[],
): Promise<void> {
  wantedBy[from] = models;
  // One that has not begun yet will see this too. A download can outlast many
  // calls, and one run for each would never catch up.
  if (queued) return queued;

  waiting += 1;
  queued = syncing = syncing
    .then(() => {
      queued = null;
      return syncNow();
    })
    .catch((err: unknown) => {
      console.error("[models] sync failed:", err instanceof Error ? err.message : err);
    })
    .finally(() => {
      waiting -= 1;
    });
  return syncing;
}

/**
 * Brings the local models into line with the manifests, one file at a time.
 * Sequential on purpose: the sources hand out multi-gigabyte files, and
 * parallel downloads only make failures harder to attribute. One failure
 * does not stop the rest.
 */
async function syncNow(): Promise<void> {
  const dir = modelsDirFor(await loadSettings());
  if (!dir) {
    if (!warnedNoDir) {
      warnedNoDir = true;
      console.log("[models] no ComfyUI directory configured — preset model sync disabled");
    }
    return;
  }
  if (dir !== readyDir) {
    ready.clear();
    unread.clear();
    readyDir = dir;
  }
  // On a key collision with a different hash the first one wins — one path can
  // only hold one file.
  const wanted = new Map<string, ManifestModel>();
  for (const model of [...wantedBy.environment, ...wantedBy.servers]) {
    const key = keyOf(model);
    const existing = wanted.get(key);
    if (existing && existing.sha256 !== model.sha256) {
      console.error(`[models] conflicting sha256 for ${key} — keeping the first one seen`);
      continue;
    }
    wanted.set(key, model);
  }
  const others = knownModelsDirs(await loadSettings()).filter((place) => place !== dir);
  await planTasks(dir, wanted, others);

  const state = await loadState(dir);

  for (const [key, model] of wanted) {
    if (ready.get(key) === model.sha256) continue;
    if (!isWanted(model)) continue;
    // A new file under a known name: not there until it has been fetched.
    ready.delete(key);
    const destDir = join(dir, model.dest);
    const target = join(destDir, model.filename);
    const finished = `${target}.part-done`;
    const task: ModelTask = { key, state: "checking", bytes: model.sizeBytes, received: 0 };
    try {
      await mkdir(destDir, { recursive: true });

      const existing = await stat(target).catch(() => null);
      let noted = state[key];
      if (existing?.size === model.sizeBytes) {
        if (noted?.mtimeMs !== existing.mtimeMs) {
          // No note, or an outdated one: hash it once and record it.
          console.log(`[models] verifying ${key} (${existing.size} bytes)`);
          tasks.set(key, task);
          noted = { sha256: await hashFile(target), mtimeMs: existing.mtimeMs };
          state[key] = noted;
          await saveState(dir, state);
        }
        if (noted.sha256 === model.sha256) {
          ready.set(key, model.sha256);
          failures.delete(key);
          tasks.delete(key);
          // Another version that was fetched but never took this one's place.
          await rm(finished, { force: true });
          continue;
        }
      }
      if (existing) console.log(`[models] ${key} is another version, fetching the one wanted`);

      // The model in use stays until the new one is complete and checked. A
      // finished file is kept when it cannot be put in place, as Windows refuses
      // while ComfyUI has the old one open.
      tasks.set(key, task);
      let downloadedSize: number | undefined;
      const source = await findElsewhere(model, others);
      if (
        (await sizeOf(finished)) === model.sizeBytes &&
        (await hashFile(finished)) === model.sha256
      ) {
        console.log(`[models] ${key} was downloaded before`);
        downloadedSize = model.sizeBytes;
      } else if (source && (await reuseFile(source, model, finished))) {
        console.log(`[models] ${key} taken from ${source}`);
      } else {
        console.log(`[models] downloading ${key} (${model.sizeBytes} bytes)`);
        task.state = "downloading";
        const partial = `${target}.part`;
        await checkFreeSpace(destDir, model.sizeBytes);
        await downloadModel(model, partial, (received) => {
          if (!isWanted(model)) throw new Error("not wanted any more");
          task.received = received;
        });
        await rename(partial, finished);
        downloadedSize = model.sizeBytes;
      }
      // What was hashed is what arrived; this is what the disk kept of it.
      const kept = await sizeOf(finished);
      if (kept !== model.sizeBytes) {
        await rm(finished, { force: true });
        throw new ModelError(
          "incomplete",
          `only ${kept ?? 0} of ${model.sizeBytes} bytes were written`,
        );
      }
      await putInPlace(finished, target, noted);
      const { mtimeMs } = await stat(target);
      state[key] = { sha256: model.sha256, mtimeMs, downloadedSize };
      await saveState(dir, state);
      ready.set(key, model.sha256);
      failures.delete(key);
      console.log(`[models] ${key} ready`);
      tasks.delete(key);
    } catch (err) {
      if (!isWanted(model)) {
        console.log(`[models] ${key} is not wanted any more`);
        tasks.delete(key);
        failures.delete(key);
        continue;
      }
      failures.set(key, {
        model: key,
        ...describeFailure(err),
        at: Date.now(),
        sha256: model.sha256,
      });
      const cause = err instanceof ModelError ? (err.cause ?? err) : err;
      const reason = publicReason(cause).slice(0, 300);
      console.error(`[models] ${key} failed: ${reason}`);
      tasks.set(key, { ...task, state: "failed", reason });
    }
  }
}

// ---------------------------------------------------------------------------
// Node definitions
// ---------------------------------------------------------------------------

// Hash of the last object_info actually accepted somewhere, so an unchanged
// node set is not re-uploaded (it runs to megabytes) every sync.
let lastObjectInfoHash = "";

/**
 * Reports ComfyUI's `/object_info` to every upstream. The web workflow editor
 * builds its node palette from this; execution never reads it. Failures stay
 * out of the job path.
 */
export async function reportObjectInfo(comfyUrl: string, servers: UpstreamServer[]): Promise<void> {
  let body: string;
  try {
    const res = await fetch(`${comfyUrl.replace(/\/$/, "")}/object_info`, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return;
    body = await res.text();
  } catch {
    // ComfyUI is simply down; the next cycle tries again.
    return;
  }

  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(body);
  const hash = hasher.digest("hex");
  if (hash === lastObjectInfoHash) return;

  let reported = false;
  await Promise.all(
    servers.map(async (server) => {
      try {
        const res = await fetch(
          `${server.url}/api/internal/hosts/${encodeURIComponent(server.hostId)}/object-info`,
          {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${server.secret}`,
              "Content-Type": "application/json",
            },
            body,
            signal: AbortSignal.timeout(60_000),
          },
        );
        if (res.ok) reported = true;
        // Older servers have no endpoint for this (404); that is not an error.
        else if (res.status !== 404) {
          console.error(`[models] ${server.name} object-info rejected: HTTP ${res.status}`);
        }
      } catch (err) {
        console.error(
          `[models] ${server.name} object-info error:`,
          err instanceof Error ? err.message : err,
        );
      }
    }),
  );
  if (reported) {
    lastObjectInfoHash = hash;
    console.log(`[models] object_info reported (${body.length} bytes)`);
  }
}
