import { dirname, join, resolve } from "node:path";
import { version } from "../package.json";

/** The version of this app. A single-file build carries the one it was built from. */
export const APP_VERSION = version;

/** Repository root — `src/` sits directly under it. */
export const ROOT_DIR = dirname(import.meta.dir);

/**
 * Where everything this process writes goes. Run from source that is the
 * repository, which is what you want while developing.
 *
 * A single-file build has no such directory: `import.meta.dir` points inside
 * the executable (`/$bunfs/…`), which is read-only, so anything that saved
 * there would fail. The desktop app passes a real one in.
 */
export const DATA_DIR = process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : ROOT_DIR;

/** Where user-supplied API-format workflows live. */
export const WORKFLOW_DIR = process.env.WORKFLOW_DIR
  ? resolve(process.env.WORKFLOW_DIR)
  : join(DATA_DIR, "workflows");

/** Settings the UI can change: active workflow, ComfyUI directory, upstreams. */
export const STATE_FILE = join(DATA_DIR, ".state.json");

/** Local job history, kept so it survives a restart. */
export const JOBS_FILE = join(DATA_DIR, ".jobs.json");

export const COMFY_URL = (process.env.COMFY_URL ?? "http://localhost:8188").replace(/\/$/, "");

/**
 * Where a ComfyUI installed by this app lives. Separate from {@link DATA_DIR}
 * so a container can keep the environment in its image and the state on a volume.
 */
export const COMFY_ENV_DIR = process.env.COMFY_ENV_DIR
  ? resolve(process.env.COMFY_ENV_DIR)
  : join(DATA_DIR, "comfy");

/** The PyTorch build to install (`cpu`, `cu130`). Empty means: ask the GPU driver. */
export const COMFY_ACCELERATOR = process.env.COMFY_ACCELERATOR ?? "";

/** Start ComfyUI with this server, for machines nobody sits at. */
export const COMFY_AUTOSTART = (process.env.COMFY_AUTOSTART ?? "false") !== "false";

/** How long a ComfyUI may take to answer after it is started. */
export const COMFY_READY_TIMEOUT_MS = Number(process.env.COMFY_READY_TIMEOUT_MS ?? "600000");

/**
 * Exit once no job has come for this long. For machines billed by the second,
 * where something else starts the process again when there is work. 0 is never.
 */
export const EXIT_WHEN_IDLE_MS = Number(process.env.EXIT_WHEN_IDLE_MS ?? "0");

/**
 * Shut down when standard input says anything or closes. The desktop app holds
 * the other end, so the server ends with it even when the app crashes.
 */
export const STOP_WITH_STDIN = (process.env.STOP_WITH_STDIN ?? "false") !== "false";

export const UI_ENABLED = (process.env.UI_ENABLED ?? "true") !== "false";

/**
 * Shared secret for the management UI. Empty means no check, which is fine on
 * loopback and is not fine anywhere else — the UI can start a process here.
 */
export const UI_TOKEN = process.env.UI_TOKEN ?? "";
export const UI_PORT = Number(process.env.UI_PORT ?? "3939");
export const UI_HOSTNAME = process.env.UI_HOSTNAME ?? "127.0.0.1";

export const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS ?? "5000");
export const HEARTBEAT_INTERVAL_MS = Number(process.env.HEARTBEAT_INTERVAL_MS ?? "30000");

/** How long a model download may go without a byte arriving. */
export const MODEL_STALL_MS = Number(process.env.MODEL_STALL_MS ?? "60000");

/** How much of a model is asked for at a time, which is about what is held in memory of it. */
export const DOWNLOAD_PIECE_BYTES = Number(process.env.DOWNLOAD_PIECE_BYTES) || 64 * 1024 * 1024;

/** How often preset models and node definitions are synced with upstreams. */
export const MODEL_SYNC_INTERVAL_MS = Number(process.env.MODEL_SYNC_INTERVAL_MS ?? "600000");

/**
 * How long a single ComfyUI run may take, counted from when ComfyUI starts it.
 * Long enough for a video: a run that has hung is caught by `JOB_STALL_MS`.
 */
export const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS) || 4 * 60 * 60_000;

/**
 * How long a run may go without reporting progress. Loading a model or decoding
 * a video reports nothing until it is over, hence the length. Never shorter than
 * a `JOB_TIMEOUT_MS` someone set: that is how long they said a run may take.
 */
export const JOB_STALL_MS =
  Number(process.env.JOB_STALL_MS) ||
  Math.max(30 * 60_000, Number(process.env.JOB_TIMEOUT_MS) || 0);

/**
 * Extra tries an upstream job gets on this machine before its failure is
 * reported. A transient failure — a network blip, ComfyUI mid-restart — is
 * cheaper to retry here than to bounce back through the job server.
 */
export const JOB_RETRIES = Number(process.env.JOB_RETRIES ?? "2");
export const RETRY_DELAY_MS = Number(process.env.RETRY_DELAY_MS ?? "10000");
/** The first wait before one of several results is sent again; it doubles each time. */
export const UPLOAD_RETRY_MS = Number(process.env.UPLOAD_RETRY_MS ?? "2000");

export const AUTO_UPDATE = (process.env.AUTO_UPDATE ?? "false") !== "false";
export const UPDATE_CHECK_INTERVAL_MS = Number(process.env.UPDATE_CHECK_INTERVAL_MS ?? "60000");

/** Workflow selected at boot when no choice has been saved from the UI yet. */
export const DEFAULT_WORKFLOW = process.env.WORKFLOW ?? null;
