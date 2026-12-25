import { Buffer } from "node:buffer";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { acceptState } from "./accepting";
import { RunStoppedError, unloadModels, uploadInput } from "./comfy";
import { inputDirFor } from "./comfy-dirs";
import { isComfyStarting } from "./comfy-process";
import {
  AUTO_UPDATE,
  COMFY_URL,
  EXIT_WHEN_IDLE_MS,
  HEARTBEAT_INTERVAL_MS,
  JOB_RETRIES,
  MODEL_SYNC_INTERVAL_MS,
  POLL_INTERVAL_MS,
  RETRY_DELAY_MS,
  UPDATE_CHECK_INTERVAL_MS,
} from "./config";
import { diskSpace } from "./disk-space";
import { beginWork, endWork } from "./env/gate";
import { claimBlock, environmentReport, isUpdating, offerLocks } from "./env/manager";
import { pushEvent } from "./events";
import { completeJob, failJob, markQueued, noteAttempt, startJob } from "./jobs";
import { latestStatus, refreshStatus } from "./status";
import { RESTART_EXIT_CODE, remoteHasUpdate } from "./updater";
import { loadSettings } from "./settings";
import {
  activeUpstreams,
  claimJob,
  fetchSourceVideo,
  releaseJob,
  reportComplete,
  reportFailure,
  sendHeartbeat,
  uploadNumberedResult,
  uploadResult,
} from "./upstream";
import {
  checkModelsAreRead,
  dropModels,
  fetchManifest,
  getReadyModels,
  isSyncingModels,
  modelFailures,
  modelProgress,
  reportObjectInfo,
  syncModels,
} from "./models";
import { activeWorkflowName, runServerWorkflow, runWorkflow } from "./workflow";
import type { Manifest } from "./models";
import type { UpstreamServer } from "./upstream";
import type { RunResult } from "./workflow";
import type { ClaimedJob, ServerWorkflow, SourceImage } from "./types";

type HeartbeatState = {
  ok: boolean;
  at: number;
  pendingJobs?: number;
};

let upstreams: UpstreamServer[] = [];
const heartbeats = new Map<string, HeartbeatState>();
/** What each server last published; `null` when it has nothing or did not answer. */
const manifests = new Map<string, Manifest | null>();
/** The version of what `manifests` holds, for the servers that give one. */
const manifestVersions = new Map<string, string>();
/** Servers whose manifest is on its way. */
const fetchingManifest = new Set<string>();
/** What each server was last told this machine can and cannot run. */
const reportedBlocks = new Map<string, string>();
/** Why nothing is claimed from a server, so the log says it once. */
const claimBlocks = new Map<string, string | null>();
/** The job being worked on, for handing it back when the machine goes away. */
let inFlight: { server: UpstreamServer; jobId: string } | null = null;
/** The job in flight was handed back, so what becomes of it here is not news. */
let released = false;
let running = false;
/** True while `pollLoop` is between its start and its `finally`. */
let loopActive = false;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let modelSyncTimer: ReturnType<typeof setInterval> | null = null;

/** Two rows may share a URL or a name; a host on a server is only ever one. */
function serverKey(server: UpstreamServer): string {
  return `${server.url} ${server.hostId}`;
}

/** Upstream view for the UI. Secrets are deliberately not included. */
export function agentSnapshot() {
  return {
    running,
    autoUpdate: AUTO_UPDATE,
    upstreams: upstreams.map((server) => ({
      name: server.name,
      url: server.url,
      hostId: server.hostId,
      heartbeat: heartbeats.get(server.name) ?? null,
    })),
  };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The image types ComfyUI's input folder is for, and the extension each gets.
 * The claim names a type but does not get to name the file: anything else
 * uploads as PNG, which ComfyUI either reads or rejects, and never as a page.
 */
const INPUT_IMAGE_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function inputImageType(declared: string): { contentType: string; ext: string } {
  const contentType = declared.split(";")[0]?.trim().toLowerCase() ?? "";
  const ext = INPUT_IMAGE_TYPES[contentType];
  return ext ? { contentType, ext } : { contentType: "image/png", ext: "png" };
}

/**
 * Push the claim's images into ComfyUI's input folder, in order. The names
 * repeat across attempts and the upload overwrites, so a retry cannot litter
 * the folder; ComfyUI has the last word on a name, so what it answers is what
 * the workflow is given.
 */
async function uploadInputs(jobId: string, images: SourceImage[]): Promise<string[]> {
  const filenames: string[] = [];
  for (const [index, image] of images.entries()) {
    const { contentType, ext } = inputImageType(image.contentType);
    filenames.push(
      await uploadInput(
        COMFY_URL,
        `input_${jobId}_${index + 1}.${ext}`,
        contentType,
        Buffer.from(image.base64, "base64"),
      ),
    );
  }
  if (filenames.length > 0) {
    console.log(`[worker] uploaded input image(s) → ${filenames.join(", ")}`);
  }
  return filenames;
}

/** A name nobody gives a file of their own: it is written over and removed. */
const INPUT_VIDEO_NAME = "desktop-comfyui-server_input";
const INPUT_VIDEO_EXTENSIONS: Record<string, string> = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-matroska": "mkv",
};

/**
 * Put the claim's video into ComfyUI's input folder. Every job uses the same
 * name, so where the folder is out of reach the next video takes the place of
 * the last instead of piling up.
 */
async function uploadVideo(server: UpstreamServer, claimed: ClaimedJob): Promise<string> {
  const declared = claimed.sourceVideo?.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!declared.startsWith("video/")) throw new Error(`the input is not a video: ${declared}`);
  const ext = INPUT_VIDEO_EXTENSIONS[declared];
  const bytes = await fetchSourceVideo(server, claimed.jobId);
  const filename = await uploadInput(
    COMFY_URL,
    `${INPUT_VIDEO_NAME}.${ext ?? "mp4"}`,
    ext ? declared : "video/mp4",
    bytes,
  );
  console.log(`[worker] uploaded input video → ${filename}`);
  return filename;
}

/**
 * Remove the input video, under whichever extension it was left. ComfyUI has no
 * request for it. For after a job, and for what a job that was cut off left.
 */
export async function removeInputVideo(): Promise<void> {
  const dir = inputDirFor(await loadSettings());
  if (!dir) return;
  for (const ext of Object.values(INPUT_VIDEO_EXTENSIONS)) {
    const filename = `${INPUT_VIDEO_NAME}.${ext}`;
    await rm(join(dir, filename), { force: true }).catch((err: unknown) => {
      console.error(`[worker] could not remove ${filename}:`, message(err));
    });
  }
}

async function sendHeartbeats() {
  const { versions: _versions, ...status } = await refreshStatus();
  await checkModelsAreRead(COMFY_URL);
  const readyModels = getReadyModels();
  const settings = await loadSettings();
  const { accepting } = acceptState(settings);
  const disks = await diskSpace(settings);

  await Promise.all(
    upstreams.map(async (server) => {
      // What the last beat said, so only a change of state is announced.
      const was = heartbeats.get(server.name)?.ok;

      const manifest = manifests.get(serverKey(server));
      const environment = await environmentReport(manifest);
      const wanted = [
        ...(manifest?.presets.flatMap(({ models }) => models) ?? []),
        ...(server.acceptEnvironment ? (manifest?.environment?.lock?.models ?? []) : []),
      ];
      const ack = await sendHeartbeat(server, {
        ...status,
        // Which preset models this host holds, verified. The server assigns
        // preset jobs only to hosts whose set covers the preset.
        readyModels,
        environment,
        accepting,
        disks,
        modelFailures: modelFailures(wanted),
        modelTasks: modelProgress(wanted),
        currentJob:
          inFlight && serverKey(inFlight.server) === serverKey(server) ? inFlight.jobId : null,
      });
      if (!ack) {
        heartbeats.set(server.name, { ok: false, at: Date.now() });
        if (was !== false) pushEvent("upstream-down", { server: server.name });
        return;
      }
      reportedBlocks.set(
        serverKey(server),
        JSON.stringify([environment.blockedPresets, readyModels]),
      );
      heartbeats.set(server.name, { ok: true, at: Date.now(), pendingJobs: ack.pendingJobs });
      if (was === false) pushEvent("upstream-up", { server: server.name });
      const backlog =
        ack.pendingJobs === undefined ? "" : ` | upstream queue: ${ack.pendingJobs} waiting`;
      console.log(
        `[heartbeat] ${server.name} OK — comfy: ${status.comfyStatus}` +
          ` | running: ${status.queueRunning} | pending: ${status.queuePending}${backlog}`,
      );
      if (ack.manifestVersion) void followManifest(server, ack.manifestVersion);
    }),
  );
}

/**
 * Ask upstreams in the order they were configured. The list *is* the priority,
 * so the first server is asked on every cycle and only a server with nothing
 * queued lets the next one through. A busy first server therefore starves the
 * rest — which is what asking for priority means.
 *
 * A server is skipped until its manifest was asked for once, and while it needs
 * an environment this machine is not on.
 */
async function claimNext(): Promise<{ server: UpstreamServer; job: ClaimedJob } | null> {
  await checkModelsAreRead(COMFY_URL);
  for (const server of upstreams) {
    const key = serverKey(server);
    const manifest = manifests.get(key);
    if (manifest === undefined) continue;

    const block = await claimBlock(manifest);
    if (block !== (claimBlocks.get(key) ?? null)) {
      console.log(`[claim] ${server.name}: ${block ?? "claiming again"}`);
      claimBlocks.set(key, block);
    }
    if (block) continue;

    // The server decides by what it was told last, so tell it first.
    const { blockedPresets } = await environmentReport(manifest);
    if (JSON.stringify([blockedPresets, getReadyModels()]) !== reportedBlocks.get(key)) {
      await sendHeartbeats();
    }

    const job = await claimJob(server);
    if (job) return { server, job };
  }
  return null;
}

/**
 * Hand a finished run to the server it was claimed from. Upstreams take a
 * single artefact: video workflows also emit preview images, so a playable
 * file wins over whatever happens to come first. A run that reported values
 * and no file — a scoring workflow — has nothing to upload and goes straight
 * to `complete`, which carries the values either way.
 */
async function deliver(server: UpstreamServer, jobId: string, result: RunResult): Promise<void> {
  if (released) throw new Error("the job was handed back");
  const primary = result.outputs.find((output) => output.kind === "video") ?? result.outputs[0];
  if (primary) await uploadResult(server, jobId, primary.url);
  await reportComplete(server, jobId, result.data);
}

/** More files than any workflow means to hand over one by one. */
const MAX_RESULTS = 200;

/**
 * Hand over every file of one list, in its order, for a server that asked for
 * them by number. One that breaks off is sent again; those before it stay sent.
 */
async function deliverAll(
  server: UpstreamServer,
  jobId: string,
  result: RunResult,
  { nodeId, key }: NonNullable<ServerWorkflow["results"]>,
): Promise<void> {
  const files = result.outputs.filter((output) => output.nodeId === nodeId && output.key === key);
  if (files.length === 0) throw new Error(`the run made no files in ${key} of node ${nodeId}`);
  if (files.length > MAX_RESULTS) throw new Error(`the run made ${files.length} files to send`);
  for (const [index, file] of files.entries()) {
    if (released) throw new Error("the job was handed back");
    await uploadNumberedResult(server, jobId, index, file.url);
  }
  if (released) throw new Error("the job was handed back");
  await reportComplete(server, jobId, result.data, files.length);
}

async function processJob(server: UpstreamServer, claimed: ClaimedJob) {
  // A workflow object rides inside the claim: run that,
  // not a local file. Strings and absence keep the existing local-file path.
  if (claimed.workflow && typeof claimed.workflow === "object") {
    await processServerWorkflowJob(server, claimed, claimed.workflow);
    return;
  }
  const workflowName = claimed.workflow ?? (await activeWorkflowName());
  if (!workflowName) {
    const reason = "no workflow installed — drop an API-format workflow into workflows/";
    console.error(`[worker] job ${claimed.jobId} rejected: ${reason}`);
    await reportFailure(server, claimed.jobId, reason);
    return;
  }

  console.log(`[worker] job ${claimed.jobId} started (${server.name}, workflow "${workflowName}")`);
  const job = startJob({
    id: claimed.jobId,
    source: "upstream",
    origin: server.name,
    workflow: workflowName,
  });

  // A transient failure — a network blip, ComfyUI mid-restart — gets retried
  // on this machine before the job server hears anything: the job is claimed
  // and would not be handed out again anyway.
  const tries = 1 + JOB_RETRIES;

  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) noteAttempt(job, attempt);

    try {
      const imageFilenames = await uploadInputs(claimed.jobId, claimed.sourceImages);
      const result = await runWorkflow(
        workflowName,
        { ...claimed.params, imageFilenames },
        (promptId) => markQueued(job, promptId),
      );
      await deliver(server, claimed.jobId, result);

      completeJob(job, result.outputs, result.data);
      console.log(`[worker] job ${claimed.jobId} completed`);
      return;
    } catch (err) {
      if (released) return;
      const reason = message(err);

      if (attempt < tries && running && !(err instanceof RunStoppedError)) {
        console.error(
          `[worker] job ${claimed.jobId} attempt ${attempt}/${tries} failed: ${reason}` +
            ` — retrying in ${Math.round(RETRY_DELAY_MS / 1000)} s`,
        );
        await idle(RETRY_DELAY_MS);
        // The agent was stopped mid-wait; report rather than run on regardless.
        if (running) continue;
      }

      console.error(`[worker] job ${claimed.jobId} failed: ${reason}`);
      failJob(job, reason);
      await reportFailure(server, claimed.jobId, reason);
      return;
    }
  }
}

async function processServerWorkflowJob(
  server: UpstreamServer,
  claimed: ClaimedJob,
  spec: ServerWorkflow,
) {
  const label = `preset:${spec.presetId}`;
  console.log(`[worker] job ${claimed.jobId} started (${server.name}, ${label})`);
  const job = startJob({
    id: claimed.jobId,
    source: "upstream",
    origin: server.name,
    workflow: label,
  });

  try {
    const imageFilenames = await uploadInputs(claimed.jobId, claimed.sourceImages);
    const videoFilename = claimed.sourceVideo ? await uploadVideo(server, claimed) : undefined;
    const result = await runServerWorkflow(spec, { imageFilenames, videoFilename }, (promptId) =>
      markQueued(job, promptId),
    ).finally(async () => {
      if (!spec.unload) return;
      await unloadModels(COMFY_URL).catch((err: unknown) => {
        console.error("[worker] could not unload the models:", message(err));
      });
    });
    if (spec.results) await deliverAll(server, claimed.jobId, result, spec.results);
    else await deliver(server, claimed.jobId, result);

    completeJob(job, result.outputs, result.data);
    console.log(`[worker] job ${claimed.jobId} completed`);
  } catch (err) {
    if (released) return;
    const reason = message(err);
    console.error(`[worker] job ${claimed.jobId} failed: ${reason}`);
    failJob(job, reason);
    await reportFailure(server, claimed.jobId, reason);
  } finally {
    // Also when it failed: ComfyUI may have kept a video whose upload was given up on.
    if (claimed.sourceVideo) await removeInputVideo();
  }
}

/**
 * Exit so the launcher can pull the new commit and relaunch. Only ever called
 * between jobs, so nothing in flight is cut off.
 */
function requestRestart(): never {
  running = false;
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  console.log("[update] new commit detected — restarting to apply");
  process.exit(RESTART_EXIT_CODE);
}

async function pollLoop() {
  loopActive = true;
  try {
    await runPoll();
  } finally {
    loopActive = false;
  }
}

async function runPoll() {
  let lastUpdateCheck = Date.now();
  let lastBusy = Date.now();

  while (running) {
    // The update check sits between jobs, never during one, so the exit in
    // requestRestart() cannot interrupt work in flight.
    if (AUTO_UPDATE && Date.now() - lastUpdateCheck >= UPDATE_CHECK_INTERVAL_MS) {
      lastUpdateCheck = Date.now();
      try {
        if (await remoteHasUpdate()) requestRestart();
      } catch (err) {
        console.error("[update] check failed:", message(err));
      }
    }

    const starting = latestStatus().comfyStatus === "unavailable" && isComfyStarting();
    if (starting || isUpdating() || isSyncingModels()) lastBusy = Date.now();
    if (EXIT_WHEN_IDLE_MS > 0 && Date.now() - lastBusy >= EXIT_WHEN_IDLE_MS) {
      console.log(`[worker] no job for ${Math.round(EXIT_WHEN_IDLE_MS / 1000)} s — exiting`);
      process.kill(process.pid, "SIGTERM");
      return;
    }

    // Only the first mode claims, and a pause or a daily window can withhold
    // it further. Heartbeats carry on through all of it, so the upstream still
    // sees this host as alive — its queue simply is not drained from here.
    if (!acceptState(await loadSettings()).accepting) {
      await idle(POLL_INTERVAL_MS);
      continue;
    }

    // Nothing to run the job on. The heartbeat has already told the upstream
    // that ComfyUI here is unavailable, so claiming would contradict what this
    // machine just said about itself — and the job would only fail.
    if (latestStatus().comfyStatus === "unavailable") {
      await idle(POLL_INTERVAL_MS);
      continue;
    }

    // Closed while the environment is being switched.
    if (beginWork()) {
      try {
        const claimed = await claimNext();
        if (claimed) {
          inFlight = { server: claimed.server, jobId: claimed.job.jobId };
          await processJob(claimed.server, claimed.job);
          lastBusy = Date.now();
          // Go straight round again to drain the queue.
          continue;
        }
      } finally {
        inFlight = null;
        endWork();
      }
    }
    await idle(POLL_INTERVAL_MS);
  }
}

/** Sleep in slices so stopping the agent is felt at once, not a poll later. */
async function idle(ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (running && Date.now() < until) {
    await Bun.sleep(Math.min(200, until - Date.now()));
  }
}

export function startAgent(servers: UpstreamServer[]): void {
  upstreams = servers;
  heartbeats.clear();
  if (upstreams.length === 0) return;

  running = true;
  void sendHeartbeats();
  heartbeatTimer = setInterval(() => void sendHeartbeats(), HEARTBEAT_INTERVAL_MS);
  // Model/node-definition sync runs on its own clock and never blocks jobs:
  // preset jobs are only assigned once the server sees the models as ready.
  void syncWithUpstreams();
  modelSyncTimer = setInterval(() => void syncWithUpstreams(), MODEL_SYNC_INTERVAL_MS);
  void pollLoop();
}

/**
 * Ask a server for its manifest and keep the answer. `announced` is the version
 * its heartbeat gave, for a manifest that does not name its own.
 */
async function refreshManifest(server: UpstreamServer, announced?: string): Promise<boolean> {
  const key = serverKey(server);
  fetchingManifest.add(key);
  try {
    const manifest = await fetchManifest(server);
    // One failed request does not undo what the server said before.
    if (manifest || !manifests.has(key)) manifests.set(key, manifest);
    const version = manifest?.version ?? announced;
    if (manifest && version) manifestVersions.set(key, version);
    return manifest !== null;
  } finally {
    fetchingManifest.delete(key);
  }
}

/**
 * Fetch a manifest as soon as a heartbeat says it changed, rather than with the
 * next sync. The version is kept only once the manifest is here, so whatever
 * goes wrong or changes on the way is made up for after the next heartbeat.
 */
async function followManifest(server: UpstreamServer, version: string): Promise<void> {
  const key = serverKey(server);
  if (version === manifestVersions.get(key) || fetchingManifest.has(key)) return;
  console.log(`[models] ${server.name} has a new manifest, fetching it`);
  if (await refreshManifest(server, version)) applyManifests();
}

async function syncWithUpstreams() {
  const servers = upstreams;
  await Promise.all(servers.map((server) => refreshManifest(server)));
  applyManifests();
  if (servers.length > 0) await reportObjectInfo(COMFY_URL, servers);
}

/** Hand what the servers ask for to the parts that install and download it. */
function applyManifests(): void {
  const servers = upstreams;
  if (servers.length === 0) {
    offerLocks([]);
    dropModels("servers");
    return;
  }
  offerLocks(
    servers.flatMap((server) => {
      const offer = manifests.get(serverKey(server))?.environment;
      return offer && server.acceptEnvironment
        ? [
            {
              server: server.name,
              url: server.url,
              hostId: server.hostId,
              lock: offer.lock,
              error: offer.error,
            },
          ]
        : [];
    }),
  );
  const known = servers.flatMap((server) => manifests.get(serverKey(server)) ?? []);
  if (known.length > 0) {
    const models = known.flatMap(({ presets }) => presets.flatMap((preset) => preset.models));
    void syncModels("servers", models);
  }
}

/** Give the job in flight back to its server. For shutting down. */
export async function releaseInFlight(): Promise<void> {
  if (!inFlight) return;
  released = true;
  await releaseJob(inFlight.server, inFlight.jobId);
}

export function stopAgent(): void {
  running = false;
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  if (modelSyncTimer) clearInterval(modelSyncTimer);
  modelSyncTimer = null;
}

/**
 * Swap the upstream list while the process keeps running. Waits for the poll
 * loop to actually exit — starting a second one alongside the first would let
 * both claim the same job.
 */
export async function reloadAgent(servers: UpstreamServer[]): Promise<void> {
  stopAgent();
  while (loopActive) await Bun.sleep(50);
  startAgent(servers);
}

/**
 * Called after the Servers page saves, so a change takes effect at once.
 *
 * A running loop is handed the new list instead of being restarted. Restarting
 * means waiting for the loop to leave the job it is in, which can be
 * hours of a page that looks hung — and nothing needs the wait:
 * only starting a second loop alongside the first would double-claim, and
 * swapping a list in place never does that. The job in flight finishes against
 * the server it was claimed from, which it holds a reference to.
 */
export async function applyUpstreamChange(): Promise<void> {
  const servers = activeUpstreams(await loadSettings());

  // Nothing is running, so there is no loop to hand it to.
  if (!running) {
    await reloadAgent(servers);
    return;
  }

  upstreams = servers;
  heartbeats.clear();
  void syncWithUpstreams();

  // Nothing left to claim from. Heartbeats stop now; the job in flight still
  // reports back, because it carries its own server.
  if (servers.length === 0) stopAgent();
}
