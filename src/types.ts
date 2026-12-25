export type ComfyStatus = "available" | "busy" | "unavailable";

/**
 * The GPU as ComfyUI reports it, in bytes. Read through ComfyUI rather than
 * from this machine, so a remote `COMFY_URL` shows the GPU actually doing the
 * work.
 */
export type GpuStatus = {
  name: string;
  vramTotal: number;
  vramFree: number;
};

/** What ComfyUI says it is made of. */
export type ComfyVersions = { comfyui?: string; python?: string; torch?: string };

export type ComfyStatusResult = {
  comfyStatus: ComfyStatus;
  queueRunning: number;
  queuePending: number;
  /** `null` when ComfyUI is unreachable or reported no GPU device. */
  gpu: GpuStatus | null;
  versions: ComfyVersions;
};

/** The part of the status a heartbeat has always carried. */
export type HostStatus = Omit<ComfyStatusResult, "versions">;

export type OutputKind = "image" | "video" | "audio" | "file";

/** One file produced by a run, resolved to a URL that ComfyUI will serve. */
export type RunOutput = {
  nodeId: string;
  filename: string;
  subfolder: string;
  type: string;
  kind: OutputKind;
  url: string;
  /** The list of the node's output it was in; absent in older histories. */
  key?: string;
};

/**
 * What a node reported for the run besides files: a *Preview as Text* node's
 * `text`, a tagger's `tags`, a scorer's number. Kept exactly as ComfyUI
 * recorded it — the workflow's author knows what each node means, and the
 * node's title is how they tell one from another.
 */
export type RunData = {
  nodeId: string;
  /** The node's title in the workflow, or its class when it has none. */
  label: string;
  /** Every key the node reported that is not a list of files. */
  values: Record<string, unknown>;
};

/**
 * Parameters a caller may override on a run. Every field is optional: a field
 * left out keeps whatever the workflow file already had, and a field whose slot
 * was not detected in that workflow is silently ignored.
 */
export type RunParams = {
  /**
   * Input images as ComfyUI's `/upload/image` named them, not local paths, in
   * the order the workflow's image loaders take them.
   */
  imageFilenames?: string[];
  positivePrompt?: string;
  negativePrompt?: string;
  /** Applied to every detected seed input. Randomised when omitted. */
  seed?: number;
  /** Converted to a frame count using `fps`, for video workflows. */
  seconds?: number;
  fps?: number;
};

/** "ui" no longer occurs in new jobs; it survives in histories written by older versions. */
export type JobSource = "ui" | "upstream";

export type JobState = "running" | "succeeded" | "failed";

export type JobRecord = {
  id: string;
  source: JobSource;
  /** Upstream server the job was claimed from; absent in older histories. */
  origin?: string;
  workflow: string;
  state: JobState;
  startedAt: number;
  finishedAt?: number;
  promptId?: string;
  outputs?: RunOutput[];
  /** Values the run reported besides files; absent when there were none. */
  data?: RunData[];
  error?: string;
  /** Tries this job has had on this machine; absent means the first. */
  attempts?: number;
  /**
   * The process died while this job was running. Flagged rather than left to
   * `error` alone so the UI can say it in the reader's own language.
   */
  interrupted?: boolean;
};

/**
 * A workflow shipped inside the claim itself by the upstream server. The JSON is
 * API format; placeholders (`__INPUT_IMAGE__` and `__INPUT_IMAGE_2__` …,
 * `__INPUT_VIDEO__`, `__TRIGGER_WORDS__`, `__SEED__`) are substituted here before queueing.
 */
export type ServerWorkflow = {
  presetId: string;
  workflowJson: string;
  triggerWords: string | null;
  /** Send every file of this list, numbered, instead of the one main result. */
  results?: { nodeId: string; key: string };
  /** Have ComfyUI let go of its models once the run is over. */
  unload?: boolean;
};

/** One input image as a claim carries it. */
export type SourceImage = {
  base64: string;
  contentType: string;
};

/** Job payload handed out by an upstream server's claim endpoint. */
export type ClaimedJob = {
  jobId: string;
  userId: string;
  /** In the order the workflow's image loaders take them; empty for none. */
  sourceImages: SourceImage[];
  /** Set when there is an input video, which is fetched on its own. */
  sourceVideo?: { contentType: string };
  /** Optional per-job overrides; upstreams that don't send these get defaults. */
  params?: RunParams;
  /**
   * What to run. A string names a local workflow file; an object carries the
   * workflow itself. Absent (or null) falls back to the active local workflow.
   */
  workflow?: string | ServerWorkflow | null;
};
