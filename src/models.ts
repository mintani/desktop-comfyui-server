import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { knownModelsDirs, modelsDirFor } from "./comfy-dirs";
import { lockId, parseLock } from "./env/schema";
import { pushEvent } from "./events";
import { formatBytes } from "./outputs";
import { loadSettings } from "./settings";
import { isPrivateHost, readJson } from "./upstream";
import type { Lock } from "./env/schema";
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
  presets: Array<{ id: string; name: string; models: ManifestModel[]; needs: PresetNeeds }>;
  environment?: OfferedEnvironment;
};

/** "dest/filename" — the key readiness is reported and judged by. */
function keyOf(model: ManifestModel): string {
  return `${model.dest}/${model.filename}`;
}

// The server validates too, but this side writes to the filesystem, so it
// guards itself: names with separators or dots-only could point outside models/.
function isSafeName(value: string): boolean {
  return value.length > 0 && !/[/\\]/.test(value) && value !== ".." && value !== ".";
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
    isSafeName(m.dest)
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
    return { presets, environment: toOffer(body.environment) };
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
type VerifiedEntry = { sha256: string; mtimeMs: number };
type VerifiedState = Record<string, VerifiedEntry>;

function isVerifiedEntry(value: unknown): value is VerifiedEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.sha256 === "string" && typeof entry.mtimeMs === "number";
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

async function hashFile(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  const stream = Bun.file(path).stream();
  for await (const chunk of stream) hasher.update(chunk);
  return hasher.digest("hex");
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

/** Models held and verified, by key, with their hash. The heartbeat sends the keys. */
const ready = new Map<string, string>();
/** The directory `ready` is about. */
let readyDir = "";

export function getReadyModels(): string[] {
  return [...ready.keys()].sort();
}

const wantedBy: Record<"environment" | "servers", ManifestModel[]> = {
  environment: [],
  servers: [],
};
let syncing = Promise.resolve();
let waiting = 0;
let warnedNoDir = false;

/**
 * The manifest says how big the file is, and the download is held to that: a
 * server that keeps sending past it is not sending the model, and would fill
 * the disk before the hash check ever ran.
 */
async function downloadModel(model: ManifestModel, target: string): Promise<void> {
  const tmp = `${target}.part`;
  const res = await fetch(model.url, {
    signal: AbortSignal.timeout(30 * 60_000),
    redirect: "follow",
  });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);

  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > 0 && declared !== model.sizeBytes) {
    throw new Error(`size mismatch: server says ${declared} bytes, manifest ${model.sizeBytes}`);
  }

  // Hash while downloading; writing tens of gigabytes and then reading them
  // back to hash would double the disk traffic.
  const hasher = new Bun.CryptoHasher("sha256");
  const writer = Bun.file(tmp).writer();
  let written = 0;
  try {
    for await (const chunk of res.body) {
      written += chunk.byteLength;
      if (written > model.sizeBytes) {
        throw new Error(`more than the ${model.sizeBytes} bytes the manifest promised`);
      }
      hasher.update(chunk);
      writer.write(chunk);
    }
    await writer.end();
  } catch (err) {
    try {
      await writer.end();
    } catch {
      // Already failing; the partial file is what matters, and it goes next.
    }
    await rm(tmp, { force: true });
    throw err;
  }
  if (written !== model.sizeBytes) {
    await rm(tmp, { force: true });
    throw new Error(`download ended at ${written} of ${model.sizeBytes} bytes`);
  }

  const digest = hasher.digest("hex");
  if (digest !== model.sha256) {
    await rm(tmp, { force: true });
    throw new Error(`sha256 mismatch (got ${digest.slice(0, 12)}…, ${written} bytes)`);
  }
  await rename(tmp, target);
}

/** True while models are being checked or downloaded. */
export function isSyncingModels(): boolean {
  return waiting > 0;
}

export type PendingModels = {
  /** Where they are going. */
  dir: string;
  files: number;
  bytes: number;
  /** Another models folder here that has some of them already. */
  elsewhere: string | null;
};

let pending: PendingModels | null = null;
let announced = "";

/** What is still to be downloaded, for the page. */
export function pendingModels(): PendingModels | null {
  return pending;
}

/**
 * Work out how much a sync is about to download, and say so before it starts:
 * with the wrong folder set, tens of gigabytes arrive a second time.
 */
async function announceDownloads(dir: string, wanted: Map<string, ManifestModel>): Promise<void> {
  const others = knownModelsDirs(await loadSettings()).filter((place) => place !== dir);
  const missing: string[] = [];
  let bytes = 0;
  let elsewhere: string | null = null;

  for (const [key, model] of wanted) {
    const holds = async (place: string) =>
      (await stat(join(place, model.dest, model.filename)).catch(() => null))?.size ===
      model.sizeBytes;
    if (await holds(dir)) continue;
    missing.push(key);
    bytes += model.sizeBytes;
    for (const place of others) {
      if (!elsewhere && (await holds(place))) elsewhere = place;
    }
  }

  pending = missing.length > 0 ? { dir, files: missing.length, bytes, elsewhere } : null;
  const what = `${dir}\n${missing.join("\n")}`;
  // Failed downloads are tried again every few minutes; once is enough.
  if (!pending || what === announced) return;
  announced = what;

  const size = formatBytes(bytes);
  console.log(`[models] ${missing.length} file(s), ${size}, to download into ${dir}`);
  if (elsewhere) console.warn(`[models] some of them are already in ${elsewhere}`);
  pushEvent("models-downloading", { files: String(missing.length), size, dir });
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
  waiting += 1;
  syncing = syncing
    .then(syncNow)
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
  await announceDownloads(dir, wanted);

  const state = await loadState(dir);

  for (const [key, model] of wanted) {
    if (ready.get(key) === model.sha256) continue;
    // A new file under a known name: not there until it has been fetched.
    ready.delete(key);
    const destDir = join(dir, model.dest);
    const target = join(destDir, model.filename);
    try {
      await mkdir(destDir, { recursive: true });

      const existing = await stat(target).catch(() => null);
      if (existing) {
        const noted = state[key];
        // Size, noted hash and mtime all line up: nothing to re-read.
        if (
          existing.size === model.sizeBytes &&
          noted?.sha256 === model.sha256 &&
          noted.mtimeMs === existing.mtimeMs
        ) {
          ready.set(key, model.sha256);
          continue;
        }
        // Right size but no (or stale) note: hash it once and record it.
        if (existing.size === model.sizeBytes) {
          console.log(`[models] verifying ${key} (${existing.size} bytes)`);
          const digest = await hashFile(target);
          if (digest === model.sha256) {
            state[key] = { sha256: digest, mtimeMs: existing.mtimeMs };
            await saveState(dir, state);
            ready.set(key, model.sha256);
            continue;
          }
          console.error(`[models] ${key} hash mismatch — re-downloading`);
        } else {
          console.error(
            `[models] ${key} size mismatch (${existing.size} != ${model.sizeBytes}) — re-downloading`,
          );
        }
        await rm(target, { force: true });
        delete state[key];
      }

      console.log(`[models] downloading ${key} (${model.sizeBytes} bytes)`);
      await downloadModel(model, target);
      const downloaded = await stat(target);
      state[key] = { sha256: model.sha256, mtimeMs: downloaded.mtimeMs };
      await saveState(dir, state);
      ready.set(key, model.sha256);
      console.log(`[models] ${key} ready`);
      if (pending) {
        const { files, bytes } = pending;
        pending =
          files > 1 ? { ...pending, files: files - 1, bytes: bytes - model.sizeBytes } : null;
      }
    } catch (err) {
      console.error(`[models] ${key} failed:`, err instanceof Error ? err.message : err);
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
