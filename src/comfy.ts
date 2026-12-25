import { CLIENT_ID, isListening, runActivity } from "./progress";
import type { RunActivity } from "./progress";
import type { ApiWorkflow } from "./slots";
import type {
  ComfyStatusResult,
  ComfyVersions,
  GpuStatus,
  OutputKind,
  RunData,
  RunOutput,
} from "./types";

type ComfyQueueResponse = {
  queue_running?: unknown[];
  queue_pending?: unknown[];
};

type SystemStats = {
  system?: { comfyui_version?: string; python_version?: string; pytorch_version?: string };
  devices?: {
    name?: string;
    type?: string;
    vram_total?: number;
    vram_free?: number;
  }[];
};

/** The first device that is not the CPU — the one the models actually load on. */
function firstGpu(stats: SystemStats): GpuStatus | null {
  const device = stats.devices?.find((entry) => entry.type !== "cpu");
  if (
    !device ||
    typeof device.vram_total !== "number" ||
    typeof device.vram_free !== "number" ||
    device.vram_total <= 0
  ) {
    return null;
  }
  return { name: device.name ?? "GPU", vramTotal: device.vram_total, vramFree: device.vram_free };
}

const DOWN: ComfyStatusResult = {
  comfyStatus: "unavailable",
  queueRunning: 0,
  queuePending: 0,
  gpu: null,
  versions: {},
};

function versionsOf({ system }: SystemStats): ComfyVersions {
  return {
    comfyui: system?.comfyui_version,
    // `sys.version` goes on with the compiler and the build date.
    python: system?.python_version?.split(" ")[0],
    torch: system?.pytorch_version,
  };
}

/** Reachability, queue depth and VRAM, used for heartbeats and the UI header. */
export async function checkComfy(baseUrl: string): Promise<ComfyStatusResult> {
  try {
    const signal = AbortSignal.timeout(5000);
    const [statsRes, queueRes] = await Promise.all([
      fetch(`${baseUrl}/system_stats`, { signal }),
      fetch(`${baseUrl}/queue`, { signal }),
    ]);

    if (!statsRes.ok || !queueRes.ok) {
      return DOWN;
    }

    const stats = (await statsRes.json()) as SystemStats;
    const queue = (await queueRes.json()) as ComfyQueueResponse;
    const queueRunning = queue.queue_running?.length ?? 0;
    const queuePending = queue.queue_pending?.length ?? 0;

    return {
      comfyStatus: queueRunning > 0 ? "busy" : "available",
      queueRunning,
      queuePending,
      gpu: firstGpu(stats),
      versions: versionsOf(stats),
    };
  } catch {
    return DOWN;
  }
}

type UploadImageResponse = { name?: string; subfolder?: string; type?: string };

/**
 * Push an image or a video into ComfyUI's input folder and return the name to reference it
 * by. ComfyUI may rename on collision, so the returned name is authoritative
 * and must be what gets written into the workflow.
 */
export async function uploadInput(
  baseUrl: string,
  filename: string,
  contentType: string,
  bytes: Uint8Array,
): Promise<string> {
  const form = new FormData();
  form.append("image", new Blob([bytes as BlobPart], { type: contentType }), filename);
  form.append("overwrite", "true");

  const res = await fetch(`${baseUrl}/upload/image`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(60_000),
  });

  if (!res.ok) {
    throw new Error(`ComfyUI /upload/image failed: HTTP ${res.status} ${await res.text()}`);
  }

  const json = (await res.json()) as UploadImageResponse;
  if (!json.name)
    throw new Error(`ComfyUI /upload/image returned no name: ${JSON.stringify(json)}`);
  return json.subfolder ? `${json.subfolder}/${json.name}` : json.name;
}

type PromptResponse = {
  prompt_id?: string;
  error?: unknown;
  node_errors?: unknown;
};

export async function queuePrompt(baseUrl: string, workflow: ApiWorkflow): Promise<string> {
  const res = await fetch(`${baseUrl}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // The client id is what makes ComfyUI address its progress messages at the
    // socket in `progress.ts` rather than at nobody.
    body: JSON.stringify({ prompt: workflow, client_id: CLIENT_ID }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) throw new Error(`ComfyUI /prompt failed: HTTP ${res.status} ${await res.text()}`);

  const json = (await res.json()) as PromptResponse;
  if (!json.prompt_id) {
    // Validation errors come back with HTTP 200, so this is the normal path for
    // a workflow whose models or nodes are missing on this machine.
    throw new Error(
      `ComfyUI rejected the workflow: ${JSON.stringify({
        error: json.error,
        node_errors: json.node_errors,
      })}`,
    );
  }
  return json.prompt_id;
}

type OutputFile = { filename: string; subfolder: string; type: string };

type NodeOutput = Record<string, unknown> & {
  images?: OutputFile[];
  videos?: OutputFile[];
  gifs?: OutputFile[];
  audio?: OutputFile[];
};

type HistoryEntry = {
  outputs: Record<string, NodeOutput>;
  status: { completed: boolean; status_str?: string; messages?: unknown[] } | null;
};

/**
 * A run ended on purpose: over a limit, or interrupted by someone. Running it
 * again would take as long or undo that choice, so it is not retried.
 */
export class RunStoppedError extends Error {}

export type RunLimits = {
  /** Longest a run may take once ComfyUI starts it, and longest it may queue. */
  totalMs: number;
  /** Longest a run may go without reporting progress. */
  stallMs: number;
};

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`${url} failed: HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** Queue items are arrays with the prompt id second. */
function holds(items: unknown[] | undefined, promptId: string): boolean {
  return items?.some((item) => Array.isArray(item) && item[1] === promptId) ?? false;
}

type Whereabouts =
  | { state: "finished"; entry: HistoryEntry }
  /** `slow` is ComfyUI too busy to answer; `unreachable` is nothing there. */
  | { state: "running" | "pending" | "missing" | "slow" | "unreachable" };

async function locatePrompt(baseUrl: string, promptId: string): Promise<Whereabouts> {
  try {
    const history = await getJson<Record<string, HistoryEntry>>(`${baseUrl}/history/${promptId}`);
    // ComfyUI writes the entry when the run is over, whichever way it went.
    const entry = history[promptId];
    if (entry) return { state: "finished", entry };

    const queue = await getJson<ComfyQueueResponse>(`${baseUrl}/queue`);
    if (holds(queue.queue_running, promptId)) return { state: "running" };
    if (holds(queue.queue_pending, promptId)) return { state: "pending" };
    return { state: "missing" };
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return { state: timedOut ? "slow" : "unreachable" };
  }
}

function duration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  return minutes > 0 ? `${minutes}m ${total % 60}s` : `${total}s`;
}

function nodeLabel(nodeId: string, workflow: ApiWorkflow): string {
  const node = workflow[nodeId];
  const name = node?._meta?.title ?? node?.class_type;
  return name ? `node ${nodeId} (${name})` : `node ${nodeId}`;
}

/** " at node 12 (KSampler), step 3/20", or nothing when no node was named. */
function lastPlace(activity: RunActivity | null, workflow: ApiWorkflow): string {
  if (!activity?.node) return "";
  const { node, steps } = activity;
  return ` at ${nodeLabel(node, workflow)}${steps ? `, step ${steps.value}/${steps.max}` : ""}`;
}

/** Polls in a row that find a run nowhere before it counts as lost. */
const MAX_MISSES = 3;

/**
 * Wait for a run to end and return what ComfyUI recorded, or throw the reason
 * there is nothing to return. A run given up on is stopped in ComfyUI too.
 *
 * Time queued behind other work is not running time. `limits` is asked on every
 * poll, so a limit raised in the UI applies to the run in flight.
 */
export async function waitForPrompt(
  baseUrl: string,
  promptId: string,
  workflow: ApiWorkflow,
  limits: () => Promise<RunLimits>,
  { pollMs = 2000, goneMs = 120_000 } = {},
): Promise<HistoryEntry> {
  const queuedAt = Date.now();
  let startedAt: number | null = null;
  let progressAt = queuedAt;
  let answeredAt = queuedAt;
  let activity: RunActivity | null = null;
  let misses = 0;

  const giveUp = async (error: Error): Promise<never> => {
    await cancelPrompt(baseUrl, promptId).catch((err: unknown) => {
      console.error(
        `[comfy] could not stop run ${promptId}:`,
        err instanceof Error ? err.message : err,
      );
    });
    throw error;
  };

  for (;;) {
    await Bun.sleep(pollMs);
    const found = await locatePrompt(baseUrl, promptId);
    const now = Date.now();
    activity = runActivity(promptId) ?? activity;

    if (startedAt === null && (activity || found.state === "running")) {
      startedAt = activity?.since ?? now;
      progressAt = startedAt;
    }
    if (activity) progressAt = Math.max(progressAt, activity.at);
    // With the socket down progress cannot be heard, so silence is not a stall.
    if (found.state === "running" && !isListening()) progressAt = now;

    const ran = duration(now - (startedAt ?? queuedAt));
    const place = lastPlace(activity, workflow);

    if (found.state === "finished") {
      const failure = runFailure(found.entry, workflow, ran);
      if (failure) throw failure;
      return found.entry;
    }

    if (found.state !== "unreachable") answeredAt = now;
    else if (now - answeredAt >= goneMs) {
      return giveUp(new Error(`ComfyUI went away ${ran} into the run${place}`));
    }

    // One miss can be the run ending between the two requests.
    misses = found.state === "missing" ? misses + 1 : 0;
    if (misses >= MAX_MISSES) {
      throw new Error(
        `ComfyUI lost the run after ${ran}${place} — it restarted, or the run was removed`,
      );
    }

    const { totalMs, stallMs } = await limits();
    if (startedAt === null) {
      if (now - queuedAt >= totalMs) {
        return giveUp(new RunStoppedError(`run did not start: ${ran} in ComfyUI's queue`));
      }
    } else if (now - startedAt >= totalMs) {
      return giveUp(
        new RunStoppedError(`run timed out after ${ran}${place} (limit ${duration(totalMs)})`),
      );
    } else if (now - progressAt >= stallMs) {
      return giveUp(
        new RunStoppedError(
          `run stopped after ${ran}${place}: no progress for ${duration(now - progressAt)}`,
        ),
      );
    }
  }
}

const VIDEO_EXT = /\.(mp4|webm|mov|mkv|avi)$/i;
const AUDIO_EXT = /\.(mp3|wav|flac|ogg|m4a)$/i;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i;

function classify(filename: string, bucket: string): OutputKind {
  if (VIDEO_EXT.test(filename)) return "video";
  if (AUDIO_EXT.test(filename)) return "audio";
  if (IMAGE_EXT.test(filename)) return "image";
  if (bucket === "videos" || bucket === "gifs") return "video";
  if (bucket === "images") return "image";
  if (bucket === "audio") return "audio";
  return "file";
}

function isOutputFile(value: unknown): value is OutputFile {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as OutputFile).filename === "string"
  );
}

export function viewUrl(baseUrl: string, file: OutputFile): string {
  const query = new URLSearchParams({
    filename: file.filename,
    subfolder: file.subfolder ?? "",
    type: file.type ?? "output",
  });
  return `${baseUrl}/view?${query}`;
}

/**
 * Flatten every file ComfyUI recorded for the run.
 *
 * Output nodes are not detected ahead of time: whatever shows up in the history
 * is collected, so save nodes of any kind work without configuration.
 */
export function collectOutputs(baseUrl: string, entry: HistoryEntry): RunOutput[] {
  const outputs: RunOutput[] = [];
  for (const [nodeId, nodeOutput] of Object.entries(entry.outputs ?? {})) {
    for (const [bucket, value] of Object.entries(nodeOutput)) {
      if (!Array.isArray(value)) continue;
      for (const file of value) {
        if (!isOutputFile(file)) continue;
        outputs.push({
          nodeId,
          filename: file.filename,
          subfolder: file.subfolder ?? "",
          type: file.type ?? "output",
          kind: classify(file.filename, bucket),
          url: viewUrl(baseUrl, file),
          key: bucket,
        });
      }
    }
  }
  return outputs;
}

/** A bucket of files, as `images`, `gifs` and the like are — or nothing at all. */
function isFileList(value: unknown): boolean {
  return Array.isArray(value) && value.every(isOutputFile);
}

/**
 * Everything a node reported that is not a file. A *Preview as Text* node puts
 * its `text` here and a tagger its `tags`, which is how a workflow that scores
 * two images rather than drawing one hands its verdict back. Each key holds a
 * list, because ComfyUI merges a node's `ui` output across a batch, and the
 * values go on untouched: what "0.87" means is the workflow's business.
 */
export function collectData(entry: HistoryEntry, workflow: ApiWorkflow): RunData[] {
  const data: RunData[] = [];
  for (const [nodeId, nodeOutput] of Object.entries(entry.outputs ?? {})) {
    const values: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(nodeOutput)) {
      if (!isFileList(value)) values[key] = value;
    }
    if (Object.keys(values).length === 0) continue;

    const node = workflow[nodeId];
    data.push({ nodeId, label: node?._meta?.title ?? node?.class_type ?? nodeId, values });
  }
  return data;
}

type FailureDetails = {
  node_id?: string;
  exception_type?: string;
  exception_message?: string;
};

/** What a finished run failed with, or null when it succeeded. */
function runFailure(entry: HistoryEntry, workflow: ApiWorkflow, ran: string): Error | null {
  const status = entry.status?.status_str;
  if (!status || status === "success") return null;

  const messages = entry.status?.messages ?? [];
  for (const message of messages) {
    if (!Array.isArray(message)) continue;
    const [type, details] = message as [string, FailureDetails | undefined];
    const place = details?.node_id ? ` at ${nodeLabel(details.node_id, workflow)}` : "";

    if (type === "execution_interrupted") {
      return new RunStoppedError(`run interrupted after ${ran}${place}`);
    }
    if (type === "execution_error") {
      const reason = [details?.exception_type, details?.exception_message?.trim()]
        .filter(Boolean)
        .join(": ");
      return new Error(`run failed after ${ran}${place}: ${reason || "no reason given"}`);
    }
  }
  return new Error(`ComfyUI reported "${status}" after ${ran}: ${JSON.stringify(messages)}`);
}

async function postJson(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`${url} failed: HTTP ${res.status}`);
}

/**
 * Take one run off ComfyUI, waiting or running, and leave every other alone.
 *
 * An older ComfyUI ignores the id sent to `/interrupt` and aborts whatever is
 * running, so it is only sent once the queue shows this run is the one.
 */
async function cancelPrompt(baseUrl: string, promptId: string): Promise<void> {
  await postJson(`${baseUrl}/queue`, { delete: [promptId] });
  const queue = await getJson<ComfyQueueResponse>(`${baseUrl}/queue`);
  if (holds(queue.queue_running, promptId)) {
    await postJson(`${baseUrl}/interrupt`, { prompt_id: promptId });
  }
}

/**
 * Have ComfyUI let go of every model once nothing runs. `free_memory` also
 * empties its cache of node outputs, which is where a custom node that loads
 * models by itself keeps them.
 */
export async function unloadModels(baseUrl: string): Promise<void> {
  await postJson(`${baseUrl}/free`, { unload_models: true, free_memory: true });
}

/** Ask ComfyUI to abort whatever it is running now. */
export async function interrupt(baseUrl: string): Promise<void> {
  const res = await fetch(`${baseUrl}/interrupt`, {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`ComfyUI /interrupt failed: HTTP ${res.status}`);
}
