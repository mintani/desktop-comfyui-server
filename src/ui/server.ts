import { existsSync } from "node:fs";
import { MAX_PAUSE_MINUTES, acceptState, isTimeOfDay, pauseUntil } from "../accepting";
import { agentSnapshot, applyUpstreamChange } from "../agent";
import { interrupt, viewUrl } from "../comfy";
import { comfyProcessState, isComfyOurs, startComfy, stopComfy } from "../comfy-process";
import {
  APP_VERSION,
  COMFY_URL,
  JOB_STALL_MS,
  JOB_TIMEOUT_MS,
  UI_HOSTNAME,
  UI_PORT,
  UI_TOKEN,
  WORKFLOW_DIR,
} from "../config";
import {
  environmentSnapshot,
  lockAddress,
  repairEnvironment,
  requestRollBack,
  retryEnvironment,
  syncEnvironment,
} from "../env/manager";
import { listEvents } from "../events";
import { clearFinishedJobs, listJobs, removeJob } from "../jobs";
import { hideFromLog } from "../log-file";
import { outputsSnapshot, rescanOutputs, trimOutputs } from "../outputs";
import { latestProgress } from "../progress";
import {
  RUN_MODES,
  hostFromUrl,
  loadSettings,
  newUpstreamId,
  normaliseCleanupDays,
  parseLimitMinutes,
  publicUpstreams,
  saveSettings,
} from "../settings";
import { latestStatus, refreshStatus } from "../status";
import {
  activeWorkflowName,
  clearWorkflowCache,
  deleteWorkflowFile,
  listWorkflows,
  saveWorkflowFile,
  setActiveWorkflow,
} from "../workflow";
import { claimLinkCode, normaliseUpstreamUrl, testUpstream } from "../upstream";
import { checkWorkflow } from "../validate";
import { authorise, sessionCookie } from "./guard";
import index from "./index.html";
import type {
  AcceptSchedule,
  EnvironmentSettings,
  RunMode,
  Settings,
  UpstreamConfig,
} from "../settings";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function fail(err: unknown, status = 400): Response {
  return Response.json({ error: message(err) }, { status });
}

function publicSettings(settings: Settings) {
  return {
    comfyDir: settings.comfyDir,
    comfyCommand: settings.comfyCommand,
    outputCleanupDays: settings.outputCleanupDays,
    jobTimeoutMinutes: settings.jobTimeoutMinutes,
    jobStallMinutes: settings.jobStallMinutes,
    /** What a limit left at `null` comes to. */
    jobLimitDefaults: {
      timeoutMinutes: Math.round(JOB_TIMEOUT_MS / 60_000),
      stallMinutes: Math.round(JOB_STALL_MS / 60_000),
    },
  };
}

async function handleState(): Promise<Response> {
  const settings = await loadSettings();

  return Response.json({
    version: APP_VERSION,
    comfy: { url: COMFY_URL, ...latestStatus() },
    comfyProcess: await comfyProcessState(),
    environment: await environmentSnapshot(),
    workflows: await listWorkflows(),
    workflowDir: WORKFLOW_DIR,
    activeWorkflow: await activeWorkflowName(),
    agent: agentSnapshot(),
    upstreams: publicUpstreams(settings),
    settings: publicSettings(settings),
    outputs: outputsSnapshot(),
    mode: settings.mode,
    accepting: acceptState(settings),
    progress: latestProgress(),
    desktop: settings.desktop,
    jobs: listJobs(),
    events: listEvents(),
  });
}

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

async function handleSetActive(req: Request): Promise<Response> {
  try {
    const { name } = (await req.json()) as { name?: string };
    if (!name) return fail("name is required");
    await setActiveWorkflow(name);
    return Response.json({ activeWorkflow: name });
  } catch (err) {
    return fail(err);
  }
}

function handleReload(): Response {
  clearWorkflowCache();
  return Response.json({ ok: true });
}

/**
 * Accepts the file the browser picked. The name comes from the upload rather
 * than a path, and `saveWorkflowFile` rejects anything that would escape the
 * workflow directory or fail to parse as an API-format workflow.
 */
async function handleWorkflowUpload(req: Request): Promise<Response> {
  try {
    const form = await req.formData();
    const file = form.get("workflow");
    if (!(file instanceof File) || file.size === 0) return fail("choose a .json file");

    const given = form.get("name");
    const name = typeof given === "string" && given.trim() ? given : file.name;

    const summary = await saveWorkflowFile(name, await file.text());
    return Response.json({ workflow: summary });
  } catch (err) {
    return fail(err);
  }
}

/** Compare one workflow against the running ComfyUI — see `validate.ts`. */
async function handleWorkflowCheck(req: Request): Promise<Response> {
  try {
    const { name } = (await req.json()) as { name?: string };
    if (!name) return fail("name is required");
    return Response.json(await checkWorkflow(name));
  } catch (err) {
    return fail(err);
  }
}

async function handleWorkflowDelete(req: Request): Promise<Response> {
  try {
    const { name } = (await req.json()) as { name?: string };
    if (!name) return fail("name is required");
    await deleteWorkflowFile(name);
    return Response.json({ ok: true });
  } catch (err) {
    return fail(err);
  }
}

// ---------------------------------------------------------------------------
// Upstream servers
// ---------------------------------------------------------------------------

type UpstreamInput = Partial<UpstreamConfig> & { id?: string };

/**
 * The whole list is sent on every save, so reordering is just a different
 * order. A blank secret on an existing row keeps the stored one — the UI never
 * receives secrets, so it cannot send them back.
 */
async function handleUpstreamsSave(req: Request): Promise<Response> {
  try {
    const body = (await req.json()) as { upstreams?: UpstreamInput[] };
    if (!Array.isArray(body.upstreams)) return fail("upstreams must be an array");

    const settings = await loadSettings();
    const existing = new Map(settings.upstreams.map((server) => [server.id, server]));

    const upstreams = body.upstreams.map((input, position): UpstreamConfig => {
      const previous = input.id ? existing.get(input.id) : undefined;
      const given = (input.url ?? previous?.url ?? "").trim();
      if (!given) throw new Error(`server ${position + 1} needs a URL`);
      const url = normaliseUpstreamUrl(given);

      const hostId = (input.hostId ?? previous?.hostId ?? "").trim();
      if (!hostId) throw new Error(`${url} needs a host id`);

      const secret = (input.secret ?? "").trim() || previous?.secret || "";
      if (!secret) throw new Error(`${url} needs a secret`);

      return {
        id: input.id && existing.has(input.id) ? input.id : newUpstreamId(),
        name: (input.name ?? previous?.name ?? "").trim() || url,
        url,
        hostId,
        secret,
        enabled: input.enabled ?? previous?.enabled ?? true,
        // Permission was given to the server at the old address, not to this one,
        // and the page sends the box along as it was ticked for that one.
        acceptEnvironment:
          (!previous || previous.url === url) &&
          (input.acceptEnvironment ?? previous?.acceptEnvironment ?? false),
      };
    });

    const saved = await saveSettings({ upstreams });
    await applyUpstreamChange();
    return Response.json({ upstreams: publicUpstreams(saved) });
  } catch (err) {
    return fail(err);
  }
}

/**
 * One heartbeat to a single server, sent now, so a wrong secret says so instead
 * of looking like an unreachable host until the next scheduled beat.
 *
 * The row is taken as it stands on screen: a secret typed but not yet saved is
 * what gets tested, and a blank one falls back to the stored value — the same
 * rule the save path uses, so testing and saving cannot disagree about which
 * secret they mean.
 */
async function handleUpstreamTest(req: Request): Promise<Response> {
  try {
    const input = (await req.json()) as UpstreamInput;
    const settings = await loadSettings();
    const stored = input.id
      ? settings.upstreams.find((server) => server.id === input.id)
      : undefined;

    const url = normaliseUpstreamUrl(input.url ?? stored?.url ?? "");
    const hostId = (input.hostId ?? stored?.hostId ?? "").trim();
    if (!hostId) return fail("a host id is needed");
    const secret = (input.secret ?? "").trim() || stored?.secret || "";
    if (!secret) return fail("a secret is needed");
    hideFromLog(secret);

    const { comfyStatus, queueRunning, queuePending, gpu } = latestStatus();
    const result = await testUpstream(
      { name: url, url, hostId, secret },
      { comfyStatus, queueRunning, queuePending, gpu },
    );
    return Response.json(result);
  } catch (err) {
    return fail(err);
  }
}

/**
 * Link this machine to a job server with a one-time code issued by that
 * server's own UI.
 *
 * The exchange happens here and not in the page for two reasons: the browser
 * has no CORS grant from a job server it has never spoken to, and the secret
 * that comes back has no business passing through the UI at all.
 */
async function handleLink(req: Request): Promise<Response> {
  try {
    const body = (await req.json()) as { url?: string; code?: string };
    const url = normaliseUpstreamUrl(body.url ?? "");
    const code = (body.code ?? "").trim();
    if (!code) return fail("a link code is required");
    hideFromLog(code);

    const linked = await claimLinkCode(url, code);

    // One row per server URL. Linking the same server again replaces the
    // credentials rather than leaving a second row claiming beside the first.
    const settings = await loadSettings();
    const known = settings.upstreams.some((server) => server.url === url);
    const upstreams = known
      ? settings.upstreams.map((server) =>
          server.url === url
            ? { ...server, hostId: linked.hostId, secret: linked.hostSecret }
            : server,
        )
      : [
          ...settings.upstreams,
          {
            id: newUpstreamId(),
            name: hostFromUrl(url),
            url,
            hostId: linked.hostId,
            secret: linked.hostSecret,
            enabled: true,
            acceptEnvironment: false,
          },
        ];

    const saved = await saveSettings({ upstreams });
    await applyUpstreamChange();

    return Response.json({
      upstreams: publicUpstreams(saved),
      hostName: linked.hostName ?? null,
      replaced: known,
    });
  } catch (err) {
    return fail(err);
  }
}

// ---------------------------------------------------------------------------
// ComfyUI itself
// ---------------------------------------------------------------------------

async function handleSettingsSave(req: Request): Promise<Response> {
  try {
    const body = (await req.json()) as {
      comfyDir?: string;
      comfyCommand?: string;
      outputCleanupDays?: unknown;
      jobTimeoutMinutes?: unknown;
      jobStallMinutes?: unknown;
    };
    const saved = await saveSettings({
      ...(body.comfyDir === undefined ? {} : { comfyDir: body.comfyDir.trim() }),
      ...(body.comfyCommand === undefined ? {} : { comfyCommand: body.comfyCommand.trim() }),
      ...(body.outputCleanupDays === undefined
        ? {}
        : { outputCleanupDays: normaliseCleanupDays(body.outputCleanupDays) }),
      ...(body.jobTimeoutMinutes === undefined
        ? {}
        : { jobTimeoutMinutes: parseLimitMinutes(body.jobTimeoutMinutes) }),
      ...(body.jobStallMinutes === undefined
        ? {}
        : { jobStallMinutes: parseLimitMinutes(body.jobStallMinutes) }),
    });
    // A different directory means a different output folder to count.
    if (body.comfyDir !== undefined) void rescanOutputs();
    return Response.json({ settings: publicSettings(saved) });
  } catch (err) {
    return fail(err);
  }
}

/** Which ComfyUI to run and where a managed one comes from. Field by field. */
async function handleEnvironmentSave(req: Request): Promise<Response> {
  try {
    const body = (await req.json()) as Partial<EnvironmentSettings>;
    const { environment: current } = await loadSettings();

    const mode = body.mode ?? current.mode;
    if (mode !== "own" && mode !== "managed") return fail('mode must be "own" or "managed"');
    if (mode !== current.mode && isComfyOurs()) {
      return fail("stop ComfyUI before changing which one is used", 409);
    }
    for (const field of ["lockSource", "modelsDir", "args"] as const) {
      if (body[field] !== undefined && typeof body[field] !== "string") {
        return fail(`${field} must be text`);
      }
    }

    if (body.lockSource) lockAddress(body.lockSource.trim());
    const modelsDir = (body.modelsDir ?? current.modelsDir).trim();
    if (body.modelsDir !== undefined && modelsDir && !existsSync(modelsDir)) {
      return fail(`no such folder: ${modelsDir}`);
    }

    const saved = await saveSettings({
      environment: {
        mode,
        lockSource: (body.lockSource ?? current.lockSource).trim(),
        modelsDir,
        args: (body.args ?? current.args).trim(),
      },
    });
    void syncEnvironment();
    void rescanOutputs();
    return Response.json({ environment: saved.environment });
  } catch (err) {
    return fail(err);
  }
}

/** Installing takes minutes, so these start the work and the state shows it. */
async function handleEnvironmentAction(action: () => void | Promise<void>): Promise<Response> {
  try {
    if ((await loadSettings()).environment.mode !== "managed") {
      return fail("ComfyUI is not managed by this app", 409);
    }
    await action();
    return Response.json({ ok: true });
  } catch (err) {
    return fail(err, 409);
  }
}

/**
 * Delete outputs older than the given days, right now. The stored rule is the
 * quiet version of this; the button wants its result in the response.
 */
async function handleOutputsTrim(req: Request): Promise<Response> {
  try {
    const { days } = (await req.json()) as { days?: unknown };
    if (typeof days !== "number" || !Number.isFinite(days) || days < 1 || days > 3650) {
      return fail("days must be a number between 1 and 3650");
    }
    return Response.json(await trimOutputs(Math.floor(days)));
  } catch (err) {
    return fail(err);
  }
}

/**
 * The run mode, reachable from the page and from the tray menu. Two of the
 * three only decide what is allowed to start; `paused` also shuts ComfyUI down,
 * because the reason for choosing it is wanting the machine back, and a ComfyUI
 * left sitting there still holds the GPU. Both callers ask before sending it.
 *
 * All three describe what ComfyUI will do, so none of them can be set without
 * one: the page and the tray grey the choice out, and this refuses it.
 */
async function handleMode(req: Request): Promise<Response> {
  try {
    const { mode } = (await req.json()) as { mode?: unknown };
    if (!RUN_MODES.includes(mode as RunMode)) {
      return fail(`mode must be one of ${RUN_MODES.join(", ")}`);
    }
    if (latestStatus().comfyStatus === "unavailable") {
      return fail("ComfyUI is not running", 409);
    }

    const saved = await saveSettings({ mode: mode as RunMode });
    // Saved first: a ComfyUI that refuses to die must not leave the machine
    // marked as still accepting work.
    if (saved.mode === "paused") {
      await stopComfy();
      // The status is polled on a timer, and this just made it wrong. Asking
      // now is what greys the choice out in the same breath as stopping it.
      await refreshStatus();
    }
    return Response.json({ mode: saved.mode });
  } catch (err) {
    return fail(err);
  }
}

/**
 * Hold off claiming for a while, then let it resume on its own. `0` minutes
 * (or `null`) clears a pause that is still running.
 *
 * Deliberately not folded into `/api/mode`: the mode is what someone decided
 * this machine is for, and a pause is a detour from it that ends by itself.
 */
async function handlePause(req: Request): Promise<Response> {
  try {
    const { minutes } = (await req.json()) as { minutes?: unknown };
    const value = minutes === null || minutes === undefined ? 0 : minutes;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return fail("minutes must be a number");
    }
    if (value < 0 || value > MAX_PAUSE_MINUTES) {
      return fail(`minutes must be between 0 and ${MAX_PAUSE_MINUTES}`);
    }

    const saved = await saveSettings({ pauseUntil: pauseUntil(value) });
    return Response.json({ accepting: acceptState(saved) });
  } catch (err) {
    return fail(err);
  }
}

/**
 * The daily window. Saved field by field like the desktop switches, so turning
 * the window on does not need the times sent again, and fixing a time does not
 * need the switch sent again.
 */
async function handleScheduleSave(req: Request): Promise<Response> {
  try {
    const body = (await req.json()) as Partial<AcceptSchedule>;
    const current = (await loadSettings()).schedule;

    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return fail("enabled must be true or false");
    }
    const from = body.from ?? current.from;
    const to = body.to ?? current.to;
    if (!isTimeOfDay(from) || !isTimeOfDay(to)) return fail("from and to must be HH:MM");

    const saved = await saveSettings({
      schedule: { enabled: body.enabled ?? current.enabled, from, to },
    });
    return Response.json({ accepting: acceptState(saved) });
  } catch (err) {
    return fail(err);
  }
}

/** How the desktop shell behaves. The shell reads these back and applies them. */
async function handleDesktopSave(req: Request): Promise<Response> {
  try {
    const body = (await req.json()) as { autostart?: unknown; closeAction?: unknown };
    const current = (await loadSettings()).desktop;

    const closeAction =
      body.closeAction === undefined
        ? current.closeAction
        : body.closeAction === "tray" || body.closeAction === "quit"
          ? body.closeAction
          : null;
    if (closeAction === null) return fail('closeAction must be "tray" or "quit"');

    if (body.autostart !== undefined && typeof body.autostart !== "boolean") {
      return fail("autostart must be true or false");
    }

    const saved = await saveSettings({
      desktop: {
        autostart: body.autostart === undefined ? current.autostart : body.autostart,
        closeAction,
      },
    });
    return Response.json({ desktop: saved.desktop });
  } catch (err) {
    return fail(err);
  }
}

async function handleComfyStart(): Promise<Response> {
  try {
    await startComfy();
    return Response.json({ ok: true });
  } catch (err) {
    return fail(err);
  }
}

async function handleComfyStop(): Promise<Response> {
  try {
    await stopComfy();
    // Rather than let the timer find out: what is now down decides what the
    // agent claims and whether the run mode can be changed at all.
    await refreshStatus();
    return Response.json({ ok: true });
  } catch (err) {
    return fail(err, 500);
  }
}

async function handleInterrupt(): Promise<Response> {
  try {
    await interrupt(COMFY_URL);
    return Response.json({ ok: true });
  } catch (err) {
    return fail(err, 502);
  }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

async function handleJobDelete(req: Request): Promise<Response> {
  try {
    const { id } = (await req.json()) as { id?: string };
    if (!id) return fail("id is required");
    if (!removeJob(id)) return fail("no such job", 404);
    return Response.json({ ok: true });
  } catch (err) {
    return fail(err);
  }
}

function handleJobsClear(): Response {
  return Response.json({ removed: clearFinishedJobs() });
}

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

/**
 * Hand the page its token as a cookie. The token arrives on this request as a
 * bearer header — the page got it from the address it was opened with — and
 * leaves as `HttpOnly`, so from here on nothing running in the page can read
 * it, and no URL has to carry it.
 */
function handleSession(): Response {
  return Response.json(
    { ok: true },
    { headers: UI_TOKEN ? { "Set-Cookie": sessionCookie() } : {} },
  );
}

/** ComfyUI's three folders. Anything else is not a place outputs come from. */
const VIEW_TYPES = new Set(["output", "input", "temp"]);

/**
 * Types the browser may render inline. Anything else ComfyUI hands back — a
 * file a workflow wrote, whatever it was — is offered as a download, so it can
 * never run as a page on this origin. SVG is the one image that can carry a
 * script when opened on its own, so it is a download too.
 */
const INLINE_TYPES = /^(image|video|audio)\/[\w.+-]+$/i;

function servesInline(contentType: string): boolean {
  return INLINE_TYPES.test(contentType) && contentType.toLowerCase() !== "image/svg+xml";
}

/**
 * Serve ComfyUI outputs through this process so the UI works when ComfyUI is
 * only reachable from the host. The target is rebuilt from `COMFY_URL` and the
 * three `/view` parameters rather than taken as a URL, which keeps it from
 * being usable as an open proxy.
 */
async function handleOutput(req: Request): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const filename = params.get("filename");
  if (!filename) return fail("filename is required");

  const type = params.get("type") ?? "output";
  if (!VIEW_TYPES.has(type)) return fail("type must be output, input or temp");

  const target = viewUrl(COMFY_URL, {
    filename,
    subfolder: params.get("subfolder") ?? "",
    type,
  });

  try {
    const upstream = await fetch(target, { signal: AbortSignal.timeout(60_000) });
    const served = upstream.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    const inline = servesInline(served);
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "Content-Type": inline ? served : "application/octet-stream",
        ...(inline ? {} : { "Content-Disposition": "attachment" }),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return fail(err, 502);
  }
}

type Handler = (req: Request) => Response | Promise<Response>;

/**
 * Wrap a handler in the checks from `guard.ts`. Applied to every API route
 * rather than the dangerous-looking ones, because "dangerous" is not obvious:
 * reading the state exposes the upstream list, and uploading writes a file.
 */
function guarded(handler: Handler): Handler {
  return (req) => authorise(req) ?? handler(req);
}

export function startUi() {
  if (UI_HOSTNAME !== "127.0.0.1" && UI_HOSTNAME !== "localhost" && !UI_TOKEN) {
    console.warn(
      `[ui] listening on ${UI_HOSTNAME} with no UI_TOKEN — anyone who can reach` +
        " this port can start ComfyUI on this machine. Set UI_TOKEN in .env.",
    );
  }

  return Bun.serve({
    port: UI_PORT,
    hostname: UI_HOSTNAME,
    routes: {
      "/": index,
      "/api/state": { GET: guarded(handleState) },
      "/api/session": { POST: guarded(handleSession) },

      "/api/workflows/active": { POST: guarded(handleSetActive) },
      "/api/workflows/reload": { POST: guarded(handleReload) },
      "/api/workflows/upload": { POST: guarded(handleWorkflowUpload) },
      "/api/workflows/check": { POST: guarded(handleWorkflowCheck) },
      "/api/workflows/delete": { POST: guarded(handleWorkflowDelete) },

      "/api/upstreams": { POST: guarded(handleUpstreamsSave) },
      "/api/upstreams/test": { POST: guarded(handleUpstreamTest) },
      "/api/link": { POST: guarded(handleLink) },

      "/api/settings": { POST: guarded(handleSettingsSave) },
      "/api/environment": { POST: guarded(handleEnvironmentSave) },
      "/api/environment/retry": {
        POST: guarded(() => handleEnvironmentAction(retryEnvironment)),
      },
      "/api/environment/repair": {
        POST: guarded(() => handleEnvironmentAction(repairEnvironment)),
      },
      "/api/environment/rollback": {
        POST: guarded(() => handleEnvironmentAction(requestRollBack)),
      },
      "/api/outputs/trim": { POST: guarded(handleOutputsTrim) },
      "/api/mode": { POST: guarded(handleMode) },
      "/api/accept/pause": { POST: guarded(handlePause) },
      "/api/accept/schedule": { POST: guarded(handleScheduleSave) },
      "/api/desktop": { POST: guarded(handleDesktopSave) },
      "/api/comfy/start": { POST: guarded(handleComfyStart) },
      "/api/comfy/stop": { POST: guarded(handleComfyStop) },

      "/api/jobs/delete": { POST: guarded(handleJobDelete) },
      "/api/jobs/clear": { POST: guarded(handleJobsClear) },

      "/api/interrupt": { POST: guarded(handleInterrupt) },
      "/api/output": { GET: guarded(handleOutput) },
    },
    fetch() {
      return new Response("Not found", { status: 404 });
    },
  });
}
