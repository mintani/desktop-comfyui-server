/**
 * Management UI. Plain DOM on purpose — this ships with zero runtime
 * dependencies so the server stays a single `bun run` away from working.
 *
 * One page is shown at a time, chosen from the sidebar and remembered in the
 * hash. Polled state repaints the read-only parts; anything the user is typing
 * into is left alone until they save or revert.
 */

import { LANGS, isKey, lang, locale, onLangChange, setLang, t } from "./i18n";
import type { Key, Lang } from "./i18n";

type RunMode = "accepting" | "local" | "paused";

type Slot = { nodeId: string; input: string; label: string };

type WorkflowSlots = {
  images: Slot[];
  positive: Slot | null;
  negative: Slot | null;
  seed: Slot[];
  length: Slot | null;
  frameRate: Slot | null;
};

type WorkflowSummary = {
  name: string;
  valid: boolean;
  error?: string;
  nodeCount?: number;
  slots?: WorkflowSlots;
  overridden?: string[];
};

type RunOutput = {
  nodeId: string;
  filename: string;
  subfolder: string;
  type: string;
  kind: "image" | "video" | "audio" | "file";
};

/** A value a node reported besides files, as ComfyUI recorded it. */
type RunData = {
  nodeId: string;
  label: string;
  values: Record<string, unknown>;
};

type JobRecord = {
  id: string;
  origin?: string;
  workflow: string;
  state: "running" | "succeeded" | "failed";
  startedAt: number;
  finishedAt?: number;
  promptId?: string;
  outputs?: RunOutput[];
  data?: RunData[];
  error?: string;
  /** Tries this job has had on this machine; absent means the first. */
  attempts?: number;
  interrupted?: boolean;
};

type UpstreamView = {
  id: string;
  name: string;
  url: string;
  hostId: string;
  enabled: boolean;
  acceptEnvironment: boolean;
  hasSecret: boolean;
};

type EnvironmentView = {
  mode: "own" | "managed";
  lockSource: string;
  modelsDir: string;
  args: string;
  report: {
    state: "unmanaged" | "waiting" | "updating" | "match" | "drift" | "failed";
    current: string | null;
    reason?: string;
    target?: string;
    comfyui?: string;
    python?: string;
    torch?: string;
    driver?: string;
    memory?: { total: number; free: number };
    comfyArgs?: string[];
    customNodes: { name: string; commit: string }[];
  };
  step: "python" | "packages" | "sources" | "waiting" | "checking" | "switching" | null;
  name: string | null;
  canRollBack: boolean;
  models: {
    dir: string;
    known: string[];
    tasks: {
      key: string;
      state: "waiting" | "checking" | "downloading" | "failed";
      bytes: number;
      received: number;
      reason?: string;
    }[];
    unread: string[];
  };
};

type State = {
  comfy: {
    url: string;
    comfyStatus: "available" | "busy" | "unavailable";
    queueRunning: number;
    queuePending: number;
    /** VRAM in bytes, as ComfyUI reports its GPU; null without one. */
    gpu: { name: string; vramTotal: number; vramFree: number } | null;
    checkedAt: number;
  };
  comfyProcess: {
    managed: boolean;
    pid: number | null;
    startedAt: number | null;
    error: string | null;
    log: string[];
    command: string;
    dir: string;
  };
  environment: EnvironmentView;
  workflows: WorkflowSummary[];
  workflowDir: string;
  activeWorkflow: string | null;
  agent: {
    running: boolean;
    autoUpdate: boolean;
    upstreams: {
      name: string;
      url: string;
      hostId: string;
      heartbeat: { ok: boolean; at: number; pendingJobs?: number } | null;
    }[];
  };
  upstreams: UpstreamView[];
  settings: {
    comfyDir: string;
    comfyCommand: string;
    outputCleanupDays: number;
    /** Null follows the default beside it. */
    jobTimeoutMinutes: number | null;
    jobStallMinutes: number | null;
    jobLimitDefaults: { timeoutMinutes: number; stallMinutes: number };
  };
  /** ComfyUI's output folder as last scanned; null when there is none. */
  outputs: { dir: string; files: number; bytes: number; scannedAt: number } | null;
  mode: RunMode;
  accepting: {
    accepting: boolean;
    blockedBy: "mode" | "paused" | "schedule" | null;
    pausedUntil: number | null;
    schedule: { enabled: boolean; from: string; to: string };
  };
  /** How far the run in flight has got, or null when nothing is reporting. */
  progress: {
    promptId: string;
    value: number;
    max: number;
    node: string | null;
    at: number;
  } | null;
  desktop: { autostart: boolean; closeAction: "tray" | "quit" };
  jobs: JobRecord[];
  /** Ring of recent server-side events, oldest first; ids only ever grow. */
  events: { id: number; at: number; kind: string; params: Record<string, string> }[];
};

const POLL_MS = 2000;
const PAGES = ["workflows", "comfyui", "servers", "accepting", "runs"] as const;
type Page = (typeof PAGES)[number];

function el<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing element #${id}`);
  return found as T;
}

const nodes = {
  comfyUrl: el("comfy-url"),
  comfyPower: el<HTMLButtonElement>("comfy-power"),
  comfyPower2: el<HTMLButtonElement>("comfy-power-2"),
  comfyProcess: el("comfy-process"),
  vitals: el("vitals"),
  workflows: el("workflows"),
  workflowDir: el("workflow-dir"),
  servers: el("servers"),
  serversNote: el("servers-note"),
  linkUrl: el<HTMLInputElement>("link-url"),
  linkCode: el<HTMLInputElement>("link-code"),
  linkNote: el("link-note"),
  jobs: el("jobs"),
  jobsNote: el("jobs-note"),
  reload: el<HTMLButtonElement>("reload"),
  interrupt: el<HTMLButtonElement>("interrupt"),
  uploadForm: el<HTMLFormElement>("upload-form"),
  uploadFile: el<HTMLInputElement>("upload-file"),
  uploadName: el<HTMLInputElement>("upload-name"),
  uploadNote: el("upload-note"),
  settingsForm: el<HTMLFormElement>("settings-form"),
  comfyDir: el<HTMLInputElement>("comfy-dir"),
  comfyCommand: el<HTMLInputElement>("comfy-command"),
  settingsNote: el("settings-note"),
  envMode: el("env-mode"),
  envHelp: el("env-help"),
  envStatus: el("env-status"),
  envActions: el("env-actions"),
  envRetry: el<HTMLButtonElement>("env-retry"),
  envRepair: el<HTMLButtonElement>("env-repair"),
  envRollback: el<HTMLButtonElement>("env-rollback"),
  envNote: el("env-note"),
  envSettings: el("env-settings"),
  envForm: el<HTMLFormElement>("env-form"),
  envLock: el<HTMLInputElement>("env-lock"),
  envModels: el<HTMLInputElement>("env-models"),
  envModelsKnown: el("env-models-known"),
  envArgs: el<HTMLInputElement>("env-args"),
  envFormNote: el("env-form-note"),
  ownSettings: el("own-settings"),
  desktopOpen: el<HTMLButtonElement>("desktop-open"),
  desktopPanel: el("desktop-panel"),
  modeOpen: el<HTMLButtonElement>("mode-open"),
  modePanel: el("mode-panel"),
  modeDot: el("mode-dot"),
  modeLabel: el("mode-label"),
  modeGate: el("mode-gate"),
  modeNote: el("mode-note"),
  acceptPause: el("accept-pause"),
  acceptPauseState: el("accept-pause-state"),
  acceptEnabled: el<HTMLInputElement>("accept-enabled"),
  acceptFrom: el<HTMLInputElement>("accept-from"),
  acceptTo: el<HTMLInputElement>("accept-to"),
  acceptNote: el("accept-note"),
  limitsTimeout: el<HTMLInputElement>("limits-timeout"),
  limitsStall: el<HTMLInputElement>("limits-stall"),
  limitsNote: el("limits-note"),
  desktopAutostart: el<HTMLInputElement>("desktop-autostart"),
  desktopNote: el("desktop-note"),
  notifyEnabled: el<HTMLInputElement>("notify-enabled"),
  notifyNote: el("notify-note"),
  outputsDir: el("outputs-dir"),
  outputsInfo: el("outputs-info"),
  outputsDays: el<HTMLInputElement>("outputs-days"),
  outputsAuto: el<HTMLInputElement>("outputs-auto"),
  outputsTrim: el<HTMLButtonElement>("outputs-trim"),
  outputsNote: el("outputs-note"),
};

function esc(value: unknown): string {
  return String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? t("time.minutes", { minutes, seconds }) : t("time.seconds", { seconds });
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString(locale());
}

/** Whole percent, clamped — a step past the max would otherwise overflow the bar. */
function progressPercent(progress: { value: number; max: number }): number {
  return Math.min(100, Math.max(0, Math.round((progress.value / progress.max) * 100)));
}

/** Bytes as gigabytes with one decimal, the unit VRAM is talked about in. */
function gb(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1);
}

/** "3.2 GB" or "410 MB", for sizes whose scale is not known in advance. */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${gb(bytes)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

/** Whole minutes still to go. Never zero: seconds left is still time left. */
function minutesLeft(until: number): number {
  return Math.max(1, Math.ceil((until - Date.now()) / 60_000));
}

/**
 * The shared secret, when the server was started with one. It arrives once as
 * `?token=…` on the address and is traded straight away for an `HttpOnly`
 * cookie, so nothing in this page holds it afterwards: not a variable, not
 * storage, not a URL. Older versions kept it in `localStorage`; a token found
 * there is traded in the same way and then removed.
 */
const LEGACY_TOKEN_KEY = "ui-token";

function takeToken(): string {
  const fromUrl = new URLSearchParams(location.search).get("token");
  if (fromUrl) history.replaceState(null, "", location.pathname + location.hash);

  let stored = "";
  try {
    stored = localStorage.getItem(LEGACY_TOKEN_KEY) ?? "";
    localStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    // Private mode — nothing was kept, so there is nothing to trade.
  }
  return fromUrl || stored;
}

/**
 * Hand the token to the server and let the cookie it sets carry every request
 * from here on. Without a token there is nothing to trade; the server either
 * needs none, or the first poll will say so.
 */
async function establishSession(): Promise<void> {
  const token = takeToken();
  if (!token) return;
  try {
    await fetch("/api/session", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    // The poll that follows reports the server as unreachable.
  }
}

function outputUrl(output: RunOutput): string {
  const query = new URLSearchParams({
    filename: output.filename,
    subfolder: output.subfolder,
    type: output.type,
  });
  return `/api/output?${query}`;
}

async function post<T = unknown>(
  path: string,
  body?: unknown,
): Promise<{ ok: boolean; error?: string; data?: T }> {
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const parsed = (await res.json().catch(() => ({}))) as { error?: string } & T;
    return res.ok
      ? { ok: true, data: parsed }
      : { ok: false, error: parsed.error ?? `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Replace markup only when it actually changed. Re-rendering on every poll
 * would restart any `<video>` the user is watching and make selections flicker.
 */
const lastHtml = new Map<string, string>();

function renderIfChanged(target: HTMLElement, key: string, html: string): void {
  if (lastHtml.get(key) === html) return;
  lastHtml.set(key, html);
  target.innerHTML = html;
}

function setNote(target: HTMLElement, text: string, isError = false): void {
  target.textContent = text;
  target.classList.toggle("error", isError);
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

/**
 * Workflows is the landing tab. Any hash naming no tab lands there too — the
 * old `#/settings` and `#/generate` included.
 */
function currentPage(): Page {
  const hash = location.hash.replace(/^#\/?/, "");
  return (PAGES as readonly string[]).includes(hash) ? (hash as Page) : "workflows";
}

function showPage(): void {
  const page = currentPage();
  for (const section of document.querySelectorAll<HTMLElement>("[data-page]")) {
    section.hidden = section.dataset["page"] !== page;
  }
  for (const link of document.querySelectorAll<HTMLElement>("[data-page-link]")) {
    link.classList.toggle("on", link.dataset["pageLink"] === page);
  }
}

window.addEventListener("hashchange", showPage);

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

function chip(key: string, value: string, tone?: string): string {
  const dot = tone ? `<span class="dot ${tone}"></span>` : "";
  return `<span class="chip">${dot}<span class="key">${key}</span><span class="mono">${value}</span></span>`;
}

function comfyStatusLabel(status: State["comfy"]["comfyStatus"]): string {
  if (status === "available") return t("comfy.available");
  if (status === "busy") return t("comfy.busy");
  return t("comfy.unavailable");
}

function renderVitals(state: State): void {
  const { comfy, comfyProcess, agent } = state;
  const tone =
    comfy.comfyStatus === "available" ? "ok" : comfy.comfyStatus === "busy" ? "run" : "bad";

  const total = agent.upstreams.length;
  const healthy = agent.upstreams.filter((server) => server.heartbeat?.ok).length;
  const agentTone = healthy === total ? "ok" : healthy > 0 ? "warn" : "bad";

  // What is holding jobs back beats the mode here: "accepting" with a pause
  // running is not what anyone glancing at the bar wants to be told.
  const gate = state.accepting;
  const work =
    gate.blockedBy === "paused" && gate.pausedUntil !== null
      ? { label: t("accept.paused", { minutes: minutesLeft(gate.pausedUntil) }), tone: "idle" }
      : gate.blockedBy === "schedule"
        ? { label: t("accept.outside"), tone: "idle" }
        : { label: modeLabel(state.mode), tone: MODE_TONE[state.mode] };

  const chips = [
    chip(t("vitals.comfy"), esc(comfyStatusLabel(comfy.comfyStatus)), tone),
    chip(t("vitals.running"), pad(comfy.queueRunning)),
    chip(t("vitals.pending"), pad(comfy.queuePending)),
  ];

  // The GPU is what this machine lends out, so its headroom belongs up here.
  // The dot only appears when the free VRAM is running out.
  if (comfy.gpu) {
    const low = comfy.gpu.vramFree / comfy.gpu.vramTotal < 0.1;
    chips.push(
      chip(
        t("vitals.vram"),
        `${gb(comfy.gpu.vramTotal - comfy.gpu.vramFree)}/${gb(comfy.gpu.vramTotal)} GB`,
        low ? "warn" : undefined,
      ),
    );
  }

  const { memory } = state.environment.report;
  if (memory) {
    chips.push(
      chip(
        t("vitals.memory"),
        `${gb(memory.free)} GB`,
        memory.free < LOW_MEMORY ? "warn" : undefined,
      ),
    );
  }

  chips.push(
    total === 0
      ? chip(t("vitals.agent"), t("vitals.standalone"))
      : chip(t("vitals.agent"), `${pad(healthy)}/${pad(total)}`, agentTone),
    chip(t("vitals.work"), work.label, work.tone),
  );

  if (state.progress && state.progress.max > 0) {
    chips.push(chip(t("vitals.progress"), `${progressPercent(state.progress)}%`, "run"));
  }

  if (comfyProcess.managed) {
    chips.push(chip(t("vitals.process"), `pid ${comfyProcess.pid ?? "?"}`, "run"));
  }

  renderIfChanged(nodes.vitals, "vitals", chips.join(""));
}

/**
 * Free memory below which the page speaks up. Video models are moved through main
 * memory, and with too little of it a run crawls instead of failing.
 */
const LOW_MEMORY = 8 * 1024 ** 3;

const ENV_TONE: Record<EnvironmentView["report"]["state"], string> = {
  unmanaged: "idle",
  waiting: "idle",
  updating: "run",
  match: "ok",
  drift: "warn",
  failed: "bad",
};

let envDirty = false;

const MODEL_TONE = { waiting: "idle", checking: "run", downloading: "run", failed: "bad" };

/** The models that are not in place yet, each with how it is going. */
function modelList(tasks: EnvironmentView["models"]["tasks"]): string {
  const left = tasks.reduce((sum, task) => sum + task.bytes - task.received, 0);
  const rows = tasks.map((task) => {
    const percent = Math.floor((task.received / task.bytes) * 100);
    const label = t(`models.${task.state}`, { percent });
    return `<div class="entry">
      <div class="entry-head"><span class="state"><span class="dot ${MODEL_TONE[task.state]}"></span>${label}</span><span class="mono">${esc(task.key)}</span><span class="spacer"></span><span class="mono muted">${formatBytes(task.bytes)}</span></div>
      ${task.reason ? `<p class="error">${esc(task.reason)}</p>` : ""}
    </div>`;
  });
  const summary = t("models.left", { files: tasks.length, size: formatBytes(left) });
  return `<p class="muted">${summary}</p><div class="ledger">${rows.join("")}</div>`;
}

function renderEnvironment(state: State): void {
  const { mode, report, step, name, canRollBack, models } = state.environment;
  const managed = mode === "managed";

  for (const button of nodes.envMode.querySelectorAll<HTMLElement>("[data-env-mode]")) {
    button.setAttribute("aria-pressed", String(button.dataset["envMode"] === mode));
  }
  nodes.envHelp.textContent = t(managed ? "env.managedHelp" : "env.ownHelp");
  nodes.envSettings.hidden = !managed;
  nodes.ownSettings.hidden = managed;
  nodes.envActions.hidden = !managed;
  nodes.envRetry.textContent = t(report.state === "failed" ? "env.retry" : "env.check");
  nodes.envRetry.disabled = step !== null;
  nodes.envRepair.disabled = step !== null || report.current === null;
  nodes.envRollback.disabled = !canRollBack;

  const versions: [string, string | undefined][] = [
    ["ComfyUI", report.comfyui],
    ["Python", report.python],
    ["PyTorch", report.torch],
    ["NVIDIA", report.driver],
  ];
  const tags = versions.flatMap(([label, version]) =>
    version ? [`<span class="tag">${label} ${esc(version)}</span>`] : [],
  );
  for (const value of [report.target, ...(report.comfyArgs ?? [])]) {
    if (value) tags.push(`<span class="tag">${esc(value)}</span>`);
  }
  if (report.customNodes.length > 0) {
    const list = report.customNodes.map((node) => `${node.name} ${node.commit.slice(0, 7)}`);
    tags.push(
      `<span class="tag" title="${esc(list.join("\n"))}">${t("env.nodes", { count: list.length })}</span>`,
    );
  }

  const lines: string[] = [];
  if (managed) {
    lines.push(
      `<div class="entry-head"><span class="state"><span class="dot ${ENV_TONE[report.state]}"></span>${t(
        `env.state.${report.state}`,
      )}</span>${name ? `<span class="name">${esc(name)}</span>` : ""}${
        report.current ? `<span class="mono muted">${esc(report.current.slice(0, 12))}</span>` : ""
      }</div>`,
    );
    if (step) lines.push(`<p class="muted">${t(`env.step.${step}`)}</p>`);
    if (report.state === "waiting") lines.push(`<p class="muted">${t("env.waitingHelp")}</p>`);
    if (report.reason) lines.push(`<p class="error">${esc(report.reason)}</p>`);
    if (report.state === "failed" && report.current) {
      lines.push(`<p class="muted">${t("env.keepsRunning")}</p>`);
    }
  }
  if (tags.length > 0) lines.push(`<div class="slots">${tags.join("")}</div>`);
  if (report.memory && report.memory.free < LOW_MEMORY) {
    lines.push(
      `<p class="error">${t("env.lowMemory", { free: formatBytes(report.memory.free) })}</p>`,
    );
  }
  if (models.dir) {
    lines.push(`<p class="meta">${t("env.modelsIn", { dir: esc(models.dir) })}</p>`);
  }
  if (models.unread.length > 0) {
    const names = models.unread.join(", ");
    lines.push(`<p class="error">${t("models.unread", { names: esc(names) })}</p>`);
  }
  if (models.tasks.length > 0) lines.push(modelList(models.tasks));
  renderIfChanged(nodes.envStatus, "environment", lines.join(""));
  renderIfChanged(
    nodes.envModelsKnown,
    "models-known",
    models.known.map((dir) => `<option value="${esc(dir)}"></option>`).join(""),
  );

  if (envDirty) return;
  nodes.envLock.value = state.environment.lockSource;
  nodes.envModels.value = state.environment.modelsDir;
  nodes.envArgs.value = state.environment.args;
}

async function environmentAction(action: "retry" | "repair" | "rollback"): Promise<void> {
  const result = await post(`/api/environment/${action}`);
  setNote(nodes.envNote, result.ok ? "" : (result.error ?? t("env.failed")), !result.ok);
  void poll();
}

function renderComfyProcess(state: State): void {
  const { comfyProcess } = state;
  const missing = state.environment.mode === "managed" ? "process.notInstalled" : "process.noDir";

  nodes.comfyPower.textContent = comfyProcess.managed ? t("comfy.stop") : t("comfy.start");
  nodes.comfyPower2.textContent = comfyProcess.managed ? t("process.stop") : t("process.start");
  nodes.comfyPower.disabled = !comfyProcess.dir;
  nodes.comfyPower2.disabled = !comfyProcess.dir;
  nodes.comfyPower.title = comfyProcess.dir
    ? comfyProcess.command
    : t(missing === "process.noDir" ? "comfy.needsDir" : missing);

  const lines: string[] = [];
  if (!comfyProcess.dir) {
    lines.push(`<p class="empty">${t(missing)}</p>`);
  } else {
    lines.push(
      `<p class="meta">${esc(comfyProcess.command)}</p>`,
      `<p class="meta">${
        comfyProcess.managed
          ? t("process.startedAt", {
              time: formatTime(comfyProcess.startedAt ?? Date.now()),
              pid: comfyProcess.pid ?? "?",
            })
          : t("process.foreign")
      }</p>`,
    );
  }
  if (comfyProcess.error) lines.push(`<p class="error">${esc(comfyProcess.error)}</p>`);
  if (comfyProcess.log.length > 0) {
    lines.push(`<pre class="log">${esc(comfyProcess.log.join("\n"))}</pre>`);
  }

  renderIfChanged(nodes.comfyProcess, "comfy-process", lines.join(""));
}

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

function slotTags(summary: WorkflowSummary): string {
  const slots = summary.slots;
  if (!slots) return "";
  const overridden = new Set(summary.overridden ?? []);

  const entries: [string, boolean][] = [
    ["images", slots.images.length > 0],
    ["positive", Boolean(slots.positive)],
    ["negative", Boolean(slots.negative)],
    ["seed", slots.seed.length > 0],
    ["length", Boolean(slots.length)],
    ["frameRate", Boolean(slots.frameRate)],
  ];
  // The slots that come in numbers, said with the number: how many pictures a
  // job may send, how many seeds a run pins.
  const counts: Record<string, number> = { images: slots.images.length, seed: slots.seed.length };

  const tags = entries.map(([key, present]) => {
    const cls = overridden.has(key) ? "tag over" : present ? "tag on" : "tag";
    const suffix = present && counts[key] ? ` ×${counts[key]}` : "";
    const title = overridden.has(key)
      ? t("slot.override")
      : present
        ? t("slot.detected")
        : t("slot.missing");
    return `<span class="${cls}" title="${title}">${esc(key)}${suffix}</span>`;
  });

  return `<div class="slots">${tags.join("")}</div>`;
}

/**
 * The last check of each workflow against the running ComfyUI, held here the
 * way server test results are held on their rows. Nothing until one is run.
 */
type WorkflowCheck = { checking?: boolean; ok?: boolean; problems?: string[]; error?: string };
const workflowChecks = new Map<string, WorkflowCheck>();

function checkResultFor(name: string): string {
  const check = workflowChecks.get(name);
  if (!check) return "";
  if (check.checking) return `<p class="meta">${t("workflows.checking")}</p>`;
  if (check.error) return `<p class="error">${esc(check.error)}</p>`;
  if (check.ok) return `<p class="meta">${t("workflows.checkOk")}</p>`;
  return (check.problems ?? []).map((problem) => `<p class="error">${esc(problem)}</p>`).join("");
}

async function runWorkflowCheck(name: string): Promise<void> {
  workflowChecks.set(name, { checking: true });
  if (latestState) renderWorkflows(latestState);

  const result = await post<{ ok: boolean; problems: string[] }>("/api/workflows/check", { name });
  workflowChecks.set(
    name,
    result.ok
      ? { ok: result.data?.ok ?? false, problems: result.data?.problems ?? [] }
      : { error: result.error ?? t("workflows.checkFailed") },
  );
  if (latestState) renderWorkflows(latestState);
}

function renderWorkflows(state: State): void {
  nodes.workflowDir.textContent = t("workflows.dir", { dir: state.workflowDir });

  if (state.workflows.length === 0) {
    renderIfChanged(nodes.workflows, "workflows", `<p class="empty">${t("workflows.empty")}</p>`);
    return;
  }

  const html = state.workflows
    .map((summary) => {
      const active = summary.name === state.activeWorkflow;
      const head = `
        <div class="entry-head">
          <span class="name">${esc(summary.name)}</span>
          ${active ? `<span class="state"><span class="dot run"></span>${t("workflows.active")}</span>` : ""}
          <span class="spacer"></span>
          ${
            summary.valid
              ? `<button type="button" class="ghost" data-check-workflow="${esc(summary.name)}">${t("workflows.check")}</button>`
              : ""
          }
          ${
            active || !summary.valid
              ? ""
              : `<button type="button" class="ghost" data-activate="${esc(summary.name)}">${t("workflows.makeActive")}</button>`
          }
          <button type="button" class="ghost danger" data-remove-workflow="${esc(summary.name)}">${t("workflows.delete")}</button>
        </div>`;

      if (!summary.valid) {
        return `<div class="entry">${head}<p class="error">${esc(summary.error)}</p></div>`;
      }

      return `<div class="entry">
        ${head}
        <p class="meta">${t("workflows.nodes", { count: summary.nodeCount ?? 0 })}</p>
        ${slotTags(summary)}
        ${checkResultFor(summary.name)}
      </div>`;
    })
    .join("");

  renderIfChanged(nodes.workflows, "workflows", `<div class="ledger">${html}</div>`);
}

// ---------------------------------------------------------------------------
// Upstream servers — an editor, so polling must not overwrite what is typed
// ---------------------------------------------------------------------------

type UpstreamTest = { ok: boolean; ms: number; pendingJobs?: number; error?: string };

/**
 * A row as it stands on screen: the stored server, the secret box (blank means
 * "keep the stored one"), and the last test of it. `testing` is held on the row
 * rather than globally so testing one server leaves the others alone.
 */
type ServerRow = UpstreamView & { secret: string; testing?: boolean; test?: UpstreamTest };

let serverRows: ServerRow[] | null = null;
let serversDirty = false;

function heartbeatFor(state: State, row: ServerRow): string {
  const live = state.agent.upstreams.find((server) => server.url === row.url);
  if (!live) return `<span class="state">${t("servers.notStarted")}</span>`;
  const beat = live.heartbeat;
  if (!beat) return `<span class="state"><span class="dot"></span>${t("servers.waiting")}</span>`;
  const waiting =
    typeof beat.pendingJobs === "number"
      ? ` · ${t("servers.queued", { count: esc(beat.pendingJobs) })}`
      : "";
  return `<span class="state"><span class="dot ${beat.ok ? "ok" : "bad"}"></span>${
    beat.ok ? t("servers.up") : t("servers.down")
  }${waiting}</span>`;
}

/** The last test of this row, in its own words. Nothing until one is run. */
function testResultFor(row: ServerRow): string {
  if (row.testing) return `<p class="meta">${t("servers.testing")}</p>`;
  if (!row.test) return "";

  if (!row.test.ok) {
    return `<p class="error">${t("servers.testFailed", {
      error: esc(row.test.error ?? ""),
    })}</p>`;
  }
  const queued =
    typeof row.test.pendingJobs === "number"
      ? ` · ${t("servers.queued", { count: esc(row.test.pendingJobs) })}`
      : "";
  return `<p class="meta">${t("servers.testOk", { ms: esc(row.test.ms) })}${queued}</p>`;
}

function renderServers(state: State): void {
  const rows = serverRows ?? [];

  if (rows.length === 0) {
    nodes.servers.innerHTML = `<p class="empty">${t("servers.empty")}</p>`;
    return;
  }

  nodes.servers.innerHTML = `<div class="ledger">${rows
    .map(
      (row, index) => `
      <div class="entry" data-server="${index}">
        <div class="entry-head">
          <span class="mono muted">${pad(index + 1)}</span>
          ${heartbeatFor(state, row)}
          <span class="spacer"></span>
          <button type="button" class="ghost" data-test-server="${index}">${t(
            "servers.test",
          )}</button>
          <button type="button" class="ghost" data-move="${index}" data-dir="-1" ${
            index === 0 ? "disabled" : ""
          } title="${t("servers.higher")}">↑</button>
          <button type="button" class="ghost" data-move="${index}" data-dir="1" ${
            index === rows.length - 1 ? "disabled" : ""
          } title="${t("servers.lower")}">↓</button>
          <button type="button" class="ghost danger" data-remove-server="${index}">${t(
            "servers.remove",
          )}</button>
        </div>
        <div class="row">
          <label class="field">
            <span>${t("servers.name")}</span>
            <input type="text" data-field="name" value="${esc(row.name)}" placeholder="staging" />
          </label>
          <label class="field">
            <span>${t("servers.url")}</span>
            <input type="text" data-field="url" value="${esc(
              row.url,
            )}" placeholder="https://queue.example.com" />
          </label>
        </div>
        <div class="row">
          <label class="field">
            <span>${t("servers.hostId")}</span>
            <input type="text" data-field="hostId" value="${esc(row.hostId)}" />
          </label>
          <label class="field">
            <span>${t("servers.secret")}</span>
            <input type="password" data-field="secret" value="${esc(row.secret)}" placeholder="${
              row.hasSecret ? t("servers.secretUnchanged") : t("servers.secretRequired")
            }" />
          </label>
        </div>
        <label class="check">
          <input type="checkbox" data-field="enabled" ${row.enabled ? "checked" : ""} />
          <span>${t("servers.enabled")}</span>
        </label>
        <label class="check">
          <input type="checkbox" data-field="acceptEnvironment" ${
            row.acceptEnvironment ? "checked" : ""
          } />
          <span>${t("servers.acceptEnvironment")}</span>
        </label>
        ${testResultFor(row)}
      </div>`,
    )
    .join("")}</div>`;
}

/**
 * Ask one server for a heartbeat now and keep the answer on its row. What is on
 * screen is sent, so a secret typed a moment ago is what gets tried.
 */
async function testServer(index: number): Promise<void> {
  const row = serverRows?.[index];
  if (!row || !latestState) return;

  row.testing = true;
  row.test = undefined;
  renderServers(latestState);

  const result = await post<UpstreamTest>("/api/upstreams/test", {
    id: row.id || undefined,
    url: row.url,
    hostId: row.hostId,
    // Blank means the stored one, exactly as saving reads it.
    secret: row.secret,
  });

  row.testing = false;
  // A request the server refused outright — a row with no URL yet — is the same
  // kind of answer as one it sent: it belongs on the row, not in the console.
  row.test = result.ok
    ? (result.data ?? { ok: true, ms: 0 })
    : { ok: false, ms: 0, error: result.error ?? "" };
  if (latestState) renderServers(latestState);
}

/** Copy what is on screen back into the model before any structural change. */
function readServerInputs(): void {
  if (!serverRows) return;

  for (const entry of nodes.servers.querySelectorAll<HTMLElement>("[data-server]")) {
    const row = serverRows[Number(entry.dataset["server"])];
    if (!row) continue;
    for (const input of entry.querySelectorAll<HTMLInputElement>("[data-field]")) {
      const field = input.dataset["field"];
      if (field === "enabled") row.enabled = input.checked;
      else if (field === "acceptEnvironment") row.acceptEnvironment = input.checked;
      else if (field === "name") row.name = input.value;
      else if (field === "url") row.url = input.value;
      else if (field === "hostId") row.hostId = input.value;
      else if (field === "secret") row.secret = input.value;
    }
  }
}

function syncServers(state: State): void {
  if (serversDirty && serverRows) return;
  serverRows = state.upstreams.map((server) => ({ ...server, secret: "" }));
  renderServers(state);
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

function renderOutputs(outputs: RunOutput[]): string {
  const media = outputs
    .map((output) => {
      const url = outputUrl(output);
      const name = esc(output.filename);
      if (output.kind === "video") {
        return `<video src="${url}" controls preload="metadata" title="${name}"></video>`;
      }
      if (output.kind === "image") {
        return `<a href="${url}" target="_blank" rel="noreferrer"><img src="${url}" alt="${name}" /></a>`;
      }
      if (output.kind === "audio") return `<audio src="${url}" controls title="${name}"></audio>`;
      return `<a href="${url}" target="_blank" rel="noreferrer">${name}</a>`;
    })
    .join("");
  return `<div class="outputs">${media}</div>`;
}

/**
 * What the run reported besides files, one row per node: its title, then the
 * values as the JSON a job server receives them in, so what a server will see
 * can be read off here without one.
 */
function renderData(data: RunData[]): string {
  const rows = data
    .map(
      (entry) =>
        `<dt>${esc(entry.label)}</dt><dd><code>${esc(JSON.stringify(entry.values))}</code></dd>`,
    )
    .join("");
  return `<dl class="data">${rows}</dl>`;
}

function jobStateLabel(state: JobRecord["state"]): string {
  if (state === "running") return t("jobs.running");
  if (state === "succeeded") return t("jobs.succeeded");
  return t("jobs.failed");
}

/**
 * Failures worded by ComfyUI or an upstream server are shown as they came;
 * the one this tool writes itself is said in the reader's language.
 */
function jobError(job: JobRecord): string {
  if (job.interrupted) return `<p class="error">${t("jobs.interrupted")}</p>`;
  return job.error ? `<p class="error">${esc(job.error)}</p>` : "";
}

/**
 * The bar under a running row, and nothing at all otherwise. Matched by prompt
 * id: ComfyUI reports on the prompt it is executing, which is only this job when
 * the two ids agree — anything else on that queue is not ours to draw.
 */
function progressBar(job: JobRecord, progress: State["progress"]): string {
  if (job.state !== "running" || !progress || progress.max <= 0) return "";
  if (!progress.promptId || progress.promptId !== job.promptId) return "";

  const percent = progressPercent(progress);
  return `<div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
      <span style="width: ${percent}%"></span>
    </div>
    <p class="meta">${t("jobs.progress", { percent, value: esc(progress.value), max: esc(progress.max) })}${
      progress.node ? ` · ${t("jobs.node", { node: esc(progress.node) })}` : ""
    }</p>`;
}

function jobEntry(job: JobRecord, withDelete: boolean, progress: State["progress"]): string {
  const tone = job.state === "running" ? "run" : job.state === "succeeded" ? "ok" : "bad";
  // Which job server the job was claimed from. Rows written by old versions'
  // in-app run form have no origin, so they simply say nothing.
  const origin = job.origin ? ` · ${esc(job.origin)}` : "";
  const timing =
    job.state === "running"
      ? `<span data-started="${job.startedAt}">${formatDuration(Date.now() - job.startedAt)}</span>`
      : formatDuration((job.finishedAt ?? job.startedAt) - job.startedAt);

  return `<div class="entry">
    <div class="entry-head">
      <span class="name">${esc(job.workflow)}</span>
      <span class="state"><span class="dot ${tone}"></span>${esc(jobStateLabel(job.state))}</span>
      <span class="spacer"></span>
      ${
        withDelete && job.state !== "running"
          ? `<button type="button" class="ghost danger" data-remove-job="${esc(job.id)}">${t("jobs.delete")}</button>`
          : ""
      }
    </div>
    <p class="meta">${formatTime(job.startedAt)} · ${timing}${origin}${
      job.promptId ? ` · ${t("jobs.prompt", { id: esc(job.promptId.slice(0, 8)) })}` : ""
    }${
      job.attempts && job.attempts > 1 ? ` · ${t("jobs.attempt", { count: job.attempts })}` : ""
    }</p>
    ${progressBar(job, progress)}
    ${jobError(job)}
    ${job.outputs?.length ? renderOutputs(job.outputs) : ""}
    ${job.data?.length ? renderData(job.data) : ""}
  </div>`;
}

// Page-local: the history itself is what it is, only its reading is chosen.
type JobStateFilter = "all" | JobRecord["state"];
type JobsView = "list" | "gallery";

let jobStateFilter: JobStateFilter = "all";
let jobsView: JobsView = "list";

/**
 * Every image and video the filtered runs produced, newest first, each cell
 * opening (or playing) the file itself. Failures and files that are neither
 * are the list view's business.
 */
function galleryHtml(jobs: JobRecord[]): string {
  const cells: string[] = [];
  for (const job of jobs) {
    for (const output of job.outputs ?? []) {
      const url = outputUrl(output);
      const name = esc(output.filename);
      const caption = `${esc(job.workflow)} · ${formatTime(job.startedAt)}`;
      if (output.kind === "image") {
        cells.push(
          `<a class="cell" href="${url}" target="_blank" rel="noreferrer" title="${caption}">` +
            `<img src="${url}" alt="${name}" loading="lazy" /></a>`,
        );
      } else if (output.kind === "video") {
        cells.push(
          `<div class="cell" title="${caption}">` +
            `<video src="${url}" controls preload="metadata" title="${name}"></video></div>`,
        );
      }
    }
  }
  if (cells.length === 0) return `<p class="empty">${t("jobs.noMedia")}</p>`;
  return `<div class="gallery">${cells.join("")}</div>`;
}

function renderJobs(state: State): void {
  const jobs = state.jobs.filter((job) => jobStateFilter === "all" || job.state === jobStateFilter);

  if (jobsView === "gallery") {
    renderIfChanged(nodes.jobs, "jobs", galleryHtml(jobs));
    return;
  }
  if (jobs.length === 0) {
    // An empty history and a filter that matched nothing read differently.
    const text = state.jobs.length === 0 ? t("jobs.empty") : t("jobs.noMatch");
    renderIfChanged(nodes.jobs, "jobs", `<p class="empty">${text}</p>`);
    return;
  }
  const html = jobs.map((job) => jobEntry(job, true, state.progress)).join("");
  renderIfChanged(nodes.jobs, "jobs", `<div class="ledger">${html}</div>`);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

let settingsDirty = false;

function syncSettings(state: State): void {
  if (settingsDirty) return;
  nodes.comfyDir.value = state.settings.comfyDir;
  nodes.comfyCommand.value = state.settings.comfyCommand;
}

// ---------------------------------------------------------------------------
// Outputs — ComfyUI's output folder
// ---------------------------------------------------------------------------

function syncOutputs(state: State): void {
  if (!state.outputs) {
    nodes.outputsDir.textContent = "";
    nodes.outputsInfo.textContent = t("outputs.none");
    nodes.outputsTrim.disabled = true;
  } else {
    nodes.outputsDir.textContent = state.outputs.dir;
    nodes.outputsInfo.textContent = t("outputs.count", {
      files: state.outputs.files,
      size: formatBytes(state.outputs.bytes),
    });
    nodes.outputsTrim.disabled = false;
  }

  // Like the schedule times: only the field being typed into is left alone.
  if (document.activeElement !== nodes.outputsAuto) {
    nodes.outputsAuto.value = String(state.settings.outputCleanupDays);
  }
}

async function trimOutputsNow(): Promise<void> {
  const days = Number(nodes.outputsDays.value);
  if (!Number.isFinite(days) || days < 1) {
    setNote(nodes.outputsNote, t("outputs.needDays"), true);
    return;
  }
  if (!confirm(t("outputs.confirm", { days }))) return;

  nodes.outputsTrim.disabled = true;
  setNote(nodes.outputsNote, t("outputs.trimming"));
  const result = await post<{ removedFiles: number; removedBytes: number }>("/api/outputs/trim", {
    days,
  });
  nodes.outputsTrim.disabled = false;

  if (!result.ok) {
    setNote(nodes.outputsNote, result.error ?? t("outputs.trimFailed"), true);
    return;
  }
  setNote(
    nodes.outputsNote,
    t("outputs.trimmed", {
      files: result.data?.removedFiles ?? 0,
      size: formatBytes(result.data?.removedBytes ?? 0),
    }),
  );
  void poll();
}

// ---------------------------------------------------------------------------
// Header menus
// ---------------------------------------------------------------------------

type Popover = { button: HTMLElement; panel: HTMLElement };

const MODE_POPOVER: Popover = { button: nodes.modeOpen, panel: nodes.modePanel };
const DESKTOP_POPOVER: Popover = { button: nodes.desktopOpen, panel: nodes.desktopPanel };
const POPOVERS = [MODE_POPOVER, DESKTOP_POPOVER];

/** One at a time, and `null` closes them all. */
function openPopover(target: Popover | null): void {
  for (const popover of POPOVERS) {
    const open = popover === target;
    popover.panel.hidden = !open;
    popover.button.setAttribute("aria-expanded", String(open));
  }
  if (target !== DESKTOP_POPOVER) {
    setNote(nodes.desktopNote, "");
    setNote(nodes.notifyNote, "");
  }
  if (target !== MODE_POPOVER) setNote(nodes.modeNote, "");
}

function toggle(popover: Popover): void {
  openPopover(popover.panel.hidden ? popover : null);
}

// ---------------------------------------------------------------------------
// Run mode — what this machine will start
// ---------------------------------------------------------------------------

const MODE_TONE: Record<RunMode, string> = {
  accepting: "ok",
  local: "idle",
  paused: "bad",
};

function modeLabel(mode: RunMode): string {
  return t(`mode.${mode}` as Key);
}

function syncMode(state: State): void {
  nodes.modeDot.className = `dot ${MODE_TONE[state.mode]}`;
  nodes.modeLabel.textContent = modeLabel(state.mode);

  // All three states say what ComfyUI is to do, so with no ComfyUI answering
  // there is nothing to choose between. The stored one still shows, greyed:
  // hiding it would lose the only place that says what this machine is set to.
  const up = state.comfy.comfyStatus !== "unavailable";
  nodes.modeOpen.disabled = !up;
  nodes.modeOpen.title = up ? t("mode.label") : t("mode.needsComfy");
  if (!up && !nodes.modePanel.hidden) openPopover(null);

  for (const option of document.querySelectorAll<HTMLElement>("[data-mode]")) {
    option.setAttribute("aria-pressed", String(option.dataset["mode"] === state.mode));
  }

  const gate = state.accepting;
  nodes.modeGate.textContent =
    gate.blockedBy === "paused" && gate.pausedUntil !== null
      ? t("accept.gatePaused", { minutes: minutesLeft(gate.pausedUntil) })
      : gate.blockedBy === "schedule"
        ? t("accept.gateSchedule", { from: gate.schedule.from, to: gate.schedule.to })
        : "";
}

// ---------------------------------------------------------------------------
// Accepting — when the mode is allowed to claim
// ---------------------------------------------------------------------------

/** Held while a control is in flight, so a poll cannot flip it back. */
let acceptBusy = false;

function syncAccepting(state: State): void {
  const { pausedUntil, schedule } = state.accepting;

  nodes.acceptPauseState.textContent =
    pausedUntil === null
      ? t("accept.notPaused")
      : t("accept.pausedUntil", {
          time: formatTime(pausedUntil),
          minutes: minutesLeft(pausedUntil),
        });

  // Nothing to resume from when nothing is on hold.
  for (const button of nodes.acceptPause.querySelectorAll<HTMLButtonElement>('[data-pause="0"]')) {
    button.disabled = pausedUntil === null;
  }

  if (acceptBusy) return;
  nodes.acceptEnabled.checked = schedule.enabled;
  // A time is saved as soon as it changes, so the only field worth leaving
  // alone is the one being typed into.
  if (document.activeElement !== nodes.acceptFrom) nodes.acceptFrom.value = schedule.from;
  if (document.activeElement !== nodes.acceptTo) nodes.acceptTo.value = schedule.to;
}

/** An unset limit shows its default as the placeholder rather than as a value. */
function syncLimits({ settings }: State): void {
  const { jobTimeoutMinutes, jobStallMinutes, jobLimitDefaults } = settings;
  nodes.limitsTimeout.placeholder = String(jobLimitDefaults.timeoutMinutes);
  nodes.limitsStall.placeholder = String(jobLimitDefaults.stallMinutes);

  if (document.activeElement !== nodes.limitsTimeout) {
    nodes.limitsTimeout.value = String(jobTimeoutMinutes ?? "");
  }
  if (document.activeElement !== nodes.limitsStall) {
    nodes.limitsStall.value = String(jobStallMinutes ?? "");
  }
}

/** Send one change, then let the next poll confirm it. */
async function saveAccepting(path: string, body: unknown): Promise<void> {
  acceptBusy = true;
  const result = await post(path, body);
  acceptBusy = false;

  setNote(
    nodes.acceptNote,
    result.ok ? t("accept.saved") : (result.error ?? t("accept.saveFailed")),
    !result.ok,
  );
  void poll();
}

// ---------------------------------------------------------------------------
// Desktop menu — the same switches the tray menu carries
// ---------------------------------------------------------------------------

/** Held while a switch is in flight, so a poll cannot flip it back. */
let desktopBusy = false;

function syncDesktop(state: State): void {
  if (desktopBusy) return;
  nodes.desktopAutostart.checked = state.desktop.autostart;
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-close-action]")) {
    button.setAttribute(
      "aria-pressed",
      String(button.dataset["closeAction"] === state.desktop.closeAction),
    );
  }
}

/** Send one switch, then let the next poll confirm it. */
async function saveDesktop(path: string, body: unknown): Promise<void> {
  desktopBusy = true;
  const result = await post(path, body);
  desktopBusy = false;

  setNote(
    nodes.desktopNote,
    result.ok ? t("desktop.saved") : (result.error ?? t("desktop.saveFailed")),
    !result.ok,
  );
  void poll();
}

// ---------------------------------------------------------------------------
// Notifications — server-side events turned into OS notifications
// ---------------------------------------------------------------------------

const NOTIFY_KEY = "notify";
const NOTIFY_SEEN_KEY = "notify-seen";

function notifyOn(): boolean {
  try {
    return localStorage.getItem(NOTIFY_KEY) === "on";
  } catch {
    return false;
  }
}

function storeNotify(on: boolean): void {
  try {
    localStorage.setItem(NOTIFY_KEY, on ? "on" : "off");
  } catch {
    // Private mode — the choice lasts for this tab only.
  }
}

let notifySeen = (() => {
  try {
    return Number(localStorage.getItem(NOTIFY_SEEN_KEY) ?? "0") || 0;
  } catch {
    return 0;
  }
})();

/** False until the first poll: its backlog predates this page, so it is noise. */
let notifyPrimed = false;

function rememberSeen(id: number): void {
  notifySeen = id;
  try {
    localStorage.setItem(NOTIFY_SEEN_KEY, String(id));
  } catch {
    // Private mode — an old event may notify again after a reload.
  }
}

function notifyGranted(): boolean {
  return "Notification" in window && Notification.permission === "granted";
}

function syncNotify(state: State): void {
  const newest = state.events.at(-1)?.id ?? 0;

  if (!notifyPrimed) {
    notifyPrimed = true;
    if (newest > notifySeen) rememberSeen(newest);
    return;
  }
  if (newest <= notifySeen) return;

  const fresh = state.events.filter((event) => event.id > notifySeen);
  // Advanced even while notifications are off, so turning them on later does
  // not replay history.
  rememberSeen(newest);
  if (!notifyOn() || !notifyGranted()) return;

  for (const event of fresh) {
    const key = `notify.${event.kind}`;
    // A kind this page has no words for is skipped rather than crashed on —
    // the server can be newer than a cached page.
    if (!isKey(key)) continue;
    try {
      new Notification(t(key, event.params), {
        body: event.params["error"] ?? "",
        tag: `dcs-${event.id}`,
      });
    } catch {
      // The permission can be revoked between polls; nothing to be done.
    }
  }
}

/**
 * Turning it on asks the browser there and then, so the permission prompt is
 * the answer to a click rather than appearing out of nowhere.
 */
async function setNotify(on: boolean): Promise<void> {
  if (!on) {
    storeNotify(false);
    setNote(nodes.notifyNote, "");
    return;
  }
  if (!("Notification" in window)) {
    nodes.notifyEnabled.checked = false;
    setNote(nodes.notifyNote, t("notify.unsupported"), true);
    return;
  }
  const permission =
    Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
  if (permission !== "granted") {
    nodes.notifyEnabled.checked = false;
    setNote(nodes.notifyNote, t("notify.blocked"), true);
    return;
  }
  storeNotify(true);
  setNote(nodes.notifyNote, "");
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

let latestState: State | null = null;

function render(state: State): void {
  latestState = state;
  nodes.comfyUrl.textContent = state.comfy.url;
  renderVitals(state);
  renderEnvironment(state);
  renderComfyProcess(state);
  renderWorkflows(state);
  syncServers(state);
  renderJobs(state);
  syncSettings(state);
  syncOutputs(state);
  syncMode(state);
  syncAccepting(state);
  syncLimits(state);
  syncDesktop(state);
  syncNotify(state);
}

async function poll(): Promise<void> {
  try {
    const res = await fetch("/api/state");
    if (res.status === 401) {
      renderIfChanged(
        nodes.vitals,
        "vitals",
        chip(t("vitals.access"), esc(t("vitals.tokenNeeded")), "bad"),
      );
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    render((await res.json()) as State);
  } catch {
    renderIfChanged(
      nodes.vitals,
      "vitals",
      chip(t("vitals.comfy"), t("vitals.unreachable"), "bad"),
    );
  }
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

type ThemeMode = "light" | "dark" | "system";

const prefersDark = window.matchMedia("(prefers-color-scheme: dark)");
const themeButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-theme-choice]")];

function currentTheme(): ThemeMode {
  const mode = document.documentElement.dataset["theme"];
  return mode === "dark" || mode === "system" ? mode : "light";
}

function applyTheme(mode: ThemeMode): void {
  document.documentElement.classList.toggle(
    "dark",
    mode === "dark" || (mode === "system" && prefersDark.matches),
  );
  document.documentElement.dataset["theme"] = mode;

  try {
    localStorage.setItem("theme", mode);
  } catch {
    // Private mode — the choice simply will not survive a reload.
  }

  for (const button of themeButtons) {
    button.setAttribute("aria-pressed", String(button.dataset["themeChoice"] === mode));
  }
}

for (const button of themeButtons) {
  button.addEventListener("click", () => {
    applyTheme((button.dataset["themeChoice"] ?? "light") as ThemeMode);
  });
}

// Only follow the OS while the user has actually asked for "system".
prefersDark.addEventListener("change", () => {
  if (currentTheme() === "system") applyTheme("system");
});

// ---------------------------------------------------------------------------
// Language
// ---------------------------------------------------------------------------

// Built from the list rather than written into the markup, so a new language
// is one entry in `i18n.ts` and nothing else.
el("lang-toggle").innerHTML = LANGS.map(
  (entry) =>
    `<button type="button" data-lang-choice="${entry.code}" title="${entry.name}" aria-pressed="false">${entry.label}</button>`,
).join("");

const langButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-lang-choice]")];

for (const button of langButtons) {
  button.addEventListener("click", () => setLang(button.dataset["langChoice"] as Lang));
}

/**
 * Everything drawn from state has to be built again in the new language. The
 * cached markup is dropped first, or `renderIfChanged` would see no change and
 * leave the old words in place.
 */
onLangChange(() => {
  for (const button of langButtons) {
    button.setAttribute("aria-pressed", String(button.dataset["langChoice"] === lang()));
  }

  // Notes report something that has already happened, so they are cleared
  // rather than translated after the fact.
  for (const note of [
    nodes.jobsNote,
    nodes.uploadNote,
    nodes.settingsNote,
    nodes.serversNote,
    nodes.acceptNote,
  ]) {
    setNote(note, "");
  }

  lastHtml.clear();
  if (!latestState) return;
  readServerInputs();
  render(latestState);
  renderServers(latestState);
});

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

nodes.reload.addEventListener("click", async () => {
  await post("/api/workflows/reload");
  lastHtml.clear();
  setNote(nodes.uploadNote, t("upload.reloaded"));
  void poll();
});

nodes.interrupt.addEventListener("click", async () => {
  const result = await post("/api/interrupt");
  setNote(
    nodes.jobsNote,
    result.ok ? t("jobs.interruptSent") : (result.error ?? t("jobs.interruptFailed")),
    !result.ok,
  );
  void poll();
});

nodes.uploadForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = nodes.uploadFile.files?.[0];
  if (!file) {
    setNote(nodes.uploadNote, t("upload.pickFile"), true);
    return;
  }

  const form = new FormData();
  form.append("workflow", file);
  if (nodes.uploadName.value.trim()) form.append("name", nodes.uploadName.value.trim());

  setNote(nodes.uploadNote, t("upload.uploading"));
  try {
    const res = await fetch("/api/workflows/upload", { method: "POST", body: form });
    const body = (await res.json()) as { workflow?: WorkflowSummary; error?: string };
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    setNote(nodes.uploadNote, t("upload.saved", { name: body.workflow?.name ?? "" }));
    nodes.uploadForm.reset();
    lastHtml.delete("workflows");
  } catch (err) {
    setNote(nodes.uploadNote, err instanceof Error ? err.message : String(err), true);
  }
  void poll();
});

nodes.workflows.addEventListener("click", async (event) => {
  const target = event.target as HTMLElement;

  const check = target.closest<HTMLElement>("[data-check-workflow]")?.dataset["checkWorkflow"];
  if (check) {
    void runWorkflowCheck(check);
    return;
  }

  const activate = target.closest<HTMLElement>("[data-activate]")?.dataset["activate"];
  if (activate) {
    await post("/api/workflows/active", { name: activate });
    void poll();
    return;
  }

  const remove = target.closest<HTMLElement>("[data-remove-workflow]")?.dataset["removeWorkflow"];
  if (remove && confirm(t("workflows.deleteConfirm", { name: remove }))) {
    const result = await post("/api/workflows/delete", { name: remove });
    if (!result.ok) setNote(nodes.uploadNote, result.error ?? t("workflows.deleteFailed"), true);
    lastHtml.delete("workflows");
    void poll();
  }
});

el("server-add").addEventListener("click", () => {
  readServerInputs();
  serverRows = [
    ...(serverRows ?? []),
    {
      id: "",
      name: "",
      url: "",
      hostId: "",
      enabled: true,
      acceptEnvironment: false,
      hasSecret: false,
      secret: "",
    },
  ];
  serversDirty = true;
  if (latestState) renderServers(latestState);
});

/**
 * The row is written on the server side, so what comes back is the truth and
 * the editor is resynced onto it — including anything typed but not saved.
 */
el("server-link").addEventListener("click", async () => {
  const url = nodes.linkUrl.value.trim();
  const code = nodes.linkCode.value.trim();
  if (!url || !code) {
    setNote(nodes.linkNote, t("servers.linkNeeds"), true);
    return;
  }

  setNote(nodes.linkNote, t("servers.linking"));
  const result = await post<{ hostName: string | null }>("/api/link", { url, code });
  if (!result.ok) {
    setNote(nodes.linkNote, result.error ?? t("servers.linkFailed"), true);
    return;
  }

  // Spent on use, so leaving it in the box would only invite a second try.
  nodes.linkCode.value = "";
  serversDirty = false;
  const name = result.data?.hostName;
  setNote(nodes.linkNote, name ? t("servers.linkedAs", { name }) : t("servers.linked"));
  void poll();
});

nodes.servers.addEventListener("input", () => {
  serversDirty = true;
});

nodes.servers.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;

  const move = target.closest<HTMLElement>("[data-move]");
  if (move && serverRows) {
    readServerInputs();
    const from = Number(move.dataset["move"]);
    const to = from + Number(move.dataset["dir"]);
    if (to >= 0 && to < serverRows.length) {
      const [row] = serverRows.splice(from, 1);
      serverRows.splice(to, 0, row!);
      serversDirty = true;
      if (latestState) renderServers(latestState);
    }
    return;
  }

  const test = target.closest<HTMLElement>("[data-test-server]");
  if (test && serverRows) {
    readServerInputs();
    void testServer(Number(test.dataset["testServer"]));
    return;
  }

  const remove = target.closest<HTMLElement>("[data-remove-server]");
  if (remove && serverRows) {
    readServerInputs();
    serverRows.splice(Number(remove.dataset["removeServer"]), 1);
    serversDirty = true;
    if (latestState) renderServers(latestState);
  }
});

el("servers-save").addEventListener("click", async () => {
  readServerInputs();
  setNote(nodes.serversNote, t("servers.saving"));

  const result = await post("/api/upstreams", {
    upstreams: (serverRows ?? []).map((row) => ({
      id: row.id || undefined,
      name: row.name,
      url: row.url,
      hostId: row.hostId,
      // Blank means "keep the stored one"; the UI never receives secrets.
      secret: row.secret,
      enabled: row.enabled,
    })),
  });

  if (!result.ok) {
    setNote(nodes.serversNote, result.error ?? t("servers.saveFailed"), true);
    return;
  }
  serversDirty = false;
  setNote(nodes.serversNote, t("servers.saved"));
  void poll();
});

el("servers-revert").addEventListener("click", () => {
  serversDirty = false;
  setNote(nodes.serversNote, "");
  if (latestState) syncServers(latestState);
});

el("jobs-clear").addEventListener("click", async () => {
  if (!confirm(t("jobs.clearConfirm"))) return;
  await post("/api/jobs/clear");
  lastHtml.delete("jobs");
  void poll();
});

nodes.jobs.addEventListener("click", async (event) => {
  const id = (event.target as HTMLElement).closest<HTMLElement>("[data-remove-job]")?.dataset[
    "removeJob"
  ];
  if (!id) return;
  await post("/api/jobs/delete", { id });
  lastHtml.delete("jobs");
  void poll();
});

function syncJobFilterButtons(): void {
  const groups: [attribute: string, current: string][] = [
    ["data-job-state", jobStateFilter],
    ["data-job-view", jobsView],
  ];
  for (const [attribute, current] of groups) {
    for (const button of document.querySelectorAll<HTMLElement>(`[${attribute}]`)) {
      button.setAttribute("aria-pressed", String(button.getAttribute(attribute) === current));
    }
  }
}

/** The two groups differ only in which variable a click sets. */
function wireJobFilter(id: string, attribute: string, apply: (value: string) => void): void {
  el(id).addEventListener("click", (event) => {
    const value = (event.target as HTMLElement)
      .closest<HTMLElement>(`[${attribute}]`)
      ?.getAttribute(attribute);
    if (!value) return;
    apply(value);
    syncJobFilterButtons();
    if (latestState) renderJobs(latestState);
  });
}

wireJobFilter("jobs-state", "data-job-state", (value) => {
  jobStateFilter = value as JobStateFilter;
});
wireJobFilter("jobs-view", "data-job-view", (value) => {
  jobsView = value as JobsView;
});

syncJobFilterButtons();

nodes.settingsForm.addEventListener("input", () => {
  settingsDirty = true;
});

nodes.settingsForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  setNote(nodes.settingsNote, t("comfy.saving"));

  const result = await post("/api/settings", {
    comfyDir: nodes.comfyDir.value,
    comfyCommand: nodes.comfyCommand.value,
  });

  if (!result.ok) {
    setNote(nodes.settingsNote, result.error ?? t("comfy.saveFailed"), true);
    return;
  }
  settingsDirty = false;
  setNote(nodes.settingsNote, t("comfy.saved"));
  void poll();
});

nodes.envMode.addEventListener("click", async (event) => {
  const mode = (event.target as HTMLElement).closest<HTMLElement>("[data-env-mode]")?.dataset[
    "envMode"
  ];
  if (!mode) return;
  const result = await post("/api/environment", { mode });
  setNote(nodes.envNote, result.ok ? "" : (result.error ?? t("comfy.saveFailed")), !result.ok);
  void poll();
});

nodes.envRetry.addEventListener("click", () => void environmentAction("retry"));
nodes.envRepair.addEventListener("click", () => void environmentAction("repair"));
nodes.envRollback.addEventListener("click", () => {
  if (confirm(t("env.rollbackConfirm"))) void environmentAction("rollback");
});

nodes.envForm.addEventListener("input", () => {
  envDirty = true;
});

nodes.envForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  setNote(nodes.envFormNote, t("comfy.saving"));
  const result = await post("/api/environment", {
    lockSource: nodes.envLock.value,
    modelsDir: nodes.envModels.value,
    args: nodes.envArgs.value,
  });
  if (result.ok) envDirty = false;
  setNote(
    nodes.envFormNote,
    result.ok ? t("comfy.saved") : (result.error ?? t("comfy.saveFailed")),
    !result.ok,
  );
  void poll();
});

async function toggleComfy(): Promise<void> {
  const managed = latestState?.comfyProcess.managed ?? false;
  nodes.comfyPower.disabled = true;
  nodes.comfyPower2.disabled = true;

  const result = await post(managed ? "/api/comfy/stop" : "/api/comfy/start");
  if (!result.ok) setNote(nodes.settingsNote, result.error ?? t("process.failed"), true);
  await poll();
}

nodes.comfyPower.addEventListener("click", () => void toggleComfy());
nodes.comfyPower2.addEventListener("click", () => void toggleComfy());

nodes.outputsTrim.addEventListener("click", () => void trimOutputsNow());

// Saved on change like the schedule: one number is not worth a Save button.
nodes.outputsAuto.addEventListener("change", async () => {
  const days = Number(nodes.outputsAuto.value);
  const result = await post("/api/settings", {
    outputCleanupDays: Number.isFinite(days) ? days : 0,
  });
  setNote(
    nodes.outputsNote,
    result.ok ? t("outputs.saved") : (result.error ?? t("comfy.saveFailed")),
    !result.ok,
  );
  void poll();
});

function wireLimit(input: HTMLInputElement, key: "jobTimeoutMinutes" | "jobStallMinutes"): void {
  input.addEventListener("change", async () => {
    // A number box reads as empty when what was typed is not a number.
    if (!input.validity.valid) {
      setNote(nodes.limitsNote, t("limits.invalid"), true);
      return;
    }
    const result = await post("/api/settings", {
      [key]: input.value === "" ? null : Number(input.value),
    });
    setNote(
      nodes.limitsNote,
      result.ok ? t("limits.saved") : (result.error ?? t("comfy.saveFailed")),
      !result.ok,
    );
    void poll();
  });
}

wireLimit(nodes.limitsTimeout, "jobTimeoutMinutes");
wireLimit(nodes.limitsStall, "jobStallMinutes");

nodes.desktopOpen.addEventListener("click", () => toggle(DESKTOP_POPOVER));
nodes.modeOpen.addEventListener("click", () => toggle(MODE_POPOVER));

// Anywhere outside closes them, which is what a menu is expected to do.
document.addEventListener("click", (event) => {
  const target = event.target as Node;
  const inside = POPOVERS.some(
    (popover) => popover.panel.contains(target) || popover.button.contains(target),
  );
  if (!inside) openPopover(null);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") openPopover(null);
});

nodes.modePanel.addEventListener("click", async (event) => {
  const mode = (event.target as HTMLElement).closest<HTMLElement>("[data-mode]")?.dataset["mode"];
  if (!mode) return;

  // The only one that destroys work: it shuts ComfyUI down, so a generation in
  // flight dies with it. The other two are free to undo, and are not asked
  // about. The panel stays open on a refusal, so nothing looks like it happened.
  if (mode === "paused") {
    if (!confirm(t("mode.stopConfirm"))) return;
    // The request waits for ComfyUI to actually be gone, which is not instant.
    setNote(nodes.modeNote, t("mode.stopping"));
  }

  const result = await post("/api/mode", { mode });
  if (!result.ok) {
    setNote(nodes.modeNote, result.error ?? t("mode.saveFailed"), true);
    return;
  }
  openPopover(null);
  void poll();
});

nodes.desktopAutostart.addEventListener("change", () => {
  void saveDesktop("/api/desktop", { autostart: nodes.desktopAutostart.checked });
});

nodes.notifyEnabled.addEventListener("change", () => void setNotify(nodes.notifyEnabled.checked));

nodes.desktopPanel.addEventListener("click", (event) => {
  const choice = (event.target as HTMLElement).closest<HTMLElement>("[data-close-action]")?.dataset[
    "closeAction"
  ];
  if (choice) void saveDesktop("/api/desktop", { closeAction: choice });
});

nodes.acceptPause.addEventListener("click", (event) => {
  const minutes = (event.target as HTMLElement).closest<HTMLElement>("[data-pause]")?.dataset[
    "pause"
  ];
  if (minutes === undefined) return;
  void saveAccepting("/api/accept/pause", { minutes: Number(minutes) });
});

nodes.acceptEnabled.addEventListener("change", () => {
  void saveAccepting("/api/accept/schedule", { enabled: nodes.acceptEnabled.checked });
});

// Both go together: a window is the pair, and sending one of them alone would
// save a half-edited window on the way to the other field.
for (const input of [nodes.acceptFrom, nodes.acceptTo]) {
  input.addEventListener("change", () => {
    void saveAccepting("/api/accept/schedule", {
      from: nodes.acceptFrom.value,
      to: nodes.acceptTo.value,
    });
  });
}

// Ticking elapsed time for running jobs, kept out of the render pass so it
// never rewrites the job list.
setInterval(() => {
  for (const span of document.querySelectorAll<HTMLElement>("[data-started]")) {
    const started = Number(span.dataset["started"]);
    if (Number.isFinite(started)) span.textContent = formatDuration(Date.now() - started);
  }
}, 1000);

// A permission revoked since last time reads as "off", matching what happens.
nodes.notifyEnabled.checked = notifyOn() && notifyGranted();

applyTheme(currentTheme());
setLang(lang());
showPage();
// The cookie has to be in place before the first request that needs it.
void establishSession().then(() => {
  void poll();
  setInterval(() => void poll(), POLL_MS);
});
