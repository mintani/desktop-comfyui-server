# Management API

The window is a client of this API and nothing more, so anything the window can
do a script can do. It is served on `UI_HOSTNAME:UI_PORT`
(`127.0.0.1:3939` by default; the desktop app picks a free port at launch).

Every `/api/*` request passes the checks in [Who can reach the
UI](guide.md#who-can-reach-the-ui): a `403` for a disallowed `Host` or a cross-site
request, a `401` when `UI_TOKEN` is set and missing. A script sends the token
as `Authorization: Bearer <token>`. The page sends it as the `HttpOnly` cookie
that `POST /api/session` sets, so an `<img>` needs no header and no URL carries
the token.

Errors are `{ "error": "<message>" }`, status `400` unless noted. Bodies are
JSON unless noted. Anything not listed is `404`.

| Method | Path                       | Request                                              | Response                                   | Notes                                                        |
| ------ | -------------------------- | ---------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------ |
| GET    | `/`                        | —                                                    | the page                                   | not guarded; static markup                                   |
| GET    | `/api/state`               | —                                                    | `State` (below)                            | everything the page shows, polled                            |
| POST   | `/api/session`             | — (token as `Authorization: Bearer`)                 | `{ ok: true }` + `Set-Cookie`              | trades the token for an `HttpOnly; SameSite=Strict` cookie   |
| POST   | `/api/workflows/upload`    | multipart: `workflow` (file), `name` (optional)      | `{ workflow: WorkflowSummary }`            | refuses non-API-format JSON                                  |
| POST   | `/api/workflows/active`    | `{ name }`                                           | `{ activeWorkflow }`                       |                                                              |
| POST   | `/api/workflows/check`     | `{ name }`                                           | `{ ok, problems: string[], checkedNodes }` | needs ComfyUI up                                             |
| POST   | `/api/workflows/delete`    | `{ name }`                                           | `{ ok: true }`                             | removes the sidecar too                                      |
| POST   | `/api/workflows/reload`    | —                                                    | `{ ok: true }`                             | drops the parse cache                                        |
| POST   | `/api/upstreams`           | `{ upstreams: UpstreamInput[] }`                     | `{ upstreams: PublicUpstream[] }`          | whole list; order is priority; blank `secret` keeps stored   |
| POST   | `/api/upstreams/test`      | `UpstreamInput`                                      | `{ ok, ms, pendingJobs?, error? }`         | one heartbeat, now                                           |
| POST   | `/api/link`                | `{ url, code }`                                      | `{ upstreams, hostName, replaced }`        | `https://`, or `http://` on a private network                |
| POST   | `/api/settings`            | `{ comfyDir?, comfyCommand?, outputCleanupDays?, jobTimeoutMinutes?, jobStallMinutes? }` | `{ settings }` | only the fields sent change; a limit is 1–10080, or `null` for the default |
| POST   | `/api/environment`         | `{ mode?, lockSource?, modelsDir?, args? }`          | `{ environment }`                          | `mode` is `"own"` or `"managed"`; `409` to change it while ComfyUI runs |
| POST   | `/api/environment/retry`   | —                                                    | `{ ok: true }`                             | looks at the lock now, tries a failed one again; `409` while updating |
| POST   | `/api/environment/repair`  | —                                                    | `{ ok: true }`                             | rebuilds the current lock; `409` while updating              |
| POST   | `/api/environment/rollback` | —                                                   | `{ ok: true }`                             | after the running job; `409` with nothing to go back to      |
| POST   | `/api/comfy/start`         | —                                                    | `{ ok: true }`                             | error when already running or unconfigured                   |
| POST   | `/api/comfy/stop`          | —                                                    | `{ ok: true }`                             | `500` on failure                                             |
| POST   | `/api/interrupt`           | —                                                    | `{ ok: true }`                             | forwards to ComfyUI; `502` when it does not answer           |
| POST   | `/api/outputs/trim`        | `{ days }` 1–3650                                    | `{ removedFiles, removedBytes }`           | deletes now                                                  |
| POST   | `/api/mode`                | `{ mode }`                                           | `{ mode }`                                 | `409` while ComfyUI is unavailable; `paused` stops ComfyUI   |
| POST   | `/api/accept/pause`        | `{ minutes }` 0–1440, `null` or `0` clears           | `{ accepting: AcceptState }`               |                                                              |
| POST   | `/api/accept/schedule`     | `{ enabled?, from?, to? }` (`HH:MM`)                 | `{ accepting: AcceptState }`               | field by field                                               |
| POST   | `/api/desktop`             | `{ autostart?, closeAction? }`                       | `{ desktop }`                              | `closeAction` is `"tray"` or `"quit"`                        |
| POST   | `/api/jobs/delete`         | `{ id }`                                             | `{ ok: true }`                             | `404` for an unknown id                                      |
| POST   | `/api/jobs/clear`          | —                                                    | `{ removed }`                              | running jobs stay                                            |
| GET    | `/api/output`              | `?filename=&subfolder=&type=`                        | the file                                   | proxies ComfyUI `/view`; `type` is `output`, `input` or `temp`; images, video and audio inline, anything else as a download; `502` when ComfyUI does not answer |

## `GET /api/state`

```ts
{
  version: string;                           // of this app
  comfy: {
    url: string;
    comfyStatus: "available" | "busy" | "unavailable";
    queueRunning: number; queuePending: number;
    gpu: { name: string; vramTotal: number; vramFree: number } | null;
    versions: { comfyui?: string; python?: string; torch?: string };
    checkedAt: number;                       // ms epoch, like every timestamp here
  };
  comfyProcess: {
    managed: boolean; pid: number | null; startedAt: number | null;
    error: string | null; log: string[];     // last 40 lines of ComfyUI's output
    command: string; dir: string;
  };
  environment: {
    mode: "own" | "managed"; lockSource: string; modelsDir: string; args: string;
    report: EnvironmentReport;               // as in the heartbeat, without blockedPresets
    step: "python" | "packages" | "sources" | "waiting" | "checking" | "switching" | null;
    name: string | null; lockedAt: string | null; canRollBack: boolean; dir: string;
    models: { dir: string; known: string[];
              tasks: { key: string; state: "waiting" | "checking" | "downloading" | "failed";
                       bytes: number; received: number; reason?: string }[];     // not in place yet
              unread: string[] };            // here, but ComfyUI reads another folder
  };
  workflows: WorkflowSummary[];
  workflowDir: string;
  activeWorkflow: string | null;
  agent: {
    running: boolean; autoUpdate: boolean;
    upstreams: { name: string; url: string; hostId: string;
                 heartbeat: { ok: boolean; at: number; pendingJobs?: number } | null }[];
  };
  upstreams: PublicUpstream[];
  settings: { comfyDir: string; comfyCommand: string; outputCleanupDays: number;
              jobTimeoutMinutes: number | null; jobStallMinutes: number | null;
              jobLimitDefaults: { timeoutMinutes: number; stallMinutes: number } };
  outputs: { dir: string; files: number; bytes: number; scannedAt: number } | null;
  mode: "accepting" | "local" | "paused";
  accepting: AcceptState;
  progress: { promptId: string; value: number; max: number; node: string | null; at: number } | null;
  desktop: { autostart: boolean; closeAction: "tray" | "quit" };
  jobs: JobRecord[];                         // newest first, at most 200
  events: UiEvent[];                         // at most 20, oldest dropped
}
```

The shapes it refers to:

```ts
WorkflowSummary = { name: string; valid: boolean; error?: string; nodeCount?: number;
                    slots?: WorkflowSlots; overridden?: string[] };
WorkflowSlots   = { images: Slot[]; positive: Slot | null; negative: Slot | null;
                    seed: Slot[]; length: Slot | null; frameRate: Slot | null };
Slot            = { nodeId: string; input: string; label: string };

UpstreamInput   = { id?: string; name?: string; url?: string; hostId?: string;
                    secret?: string; enabled?: boolean; acceptEnvironment?: boolean };
PublicUpstream  = { id: string; name: string; url: string; hostId: string;
                    enabled: boolean; acceptEnvironment: boolean; hasSecret: boolean };   // the secret itself is never returned

AcceptState     = { accepting: boolean; blockedBy: "mode" | "paused" | "schedule" | null;
                    pausedUntil: number | null;
                    schedule: { enabled: boolean; from: string; to: string } };

JobRecord       = { id: string; source: "ui" | "upstream"; origin?: string; workflow: string;
                    state: "running" | "succeeded" | "failed";
                    startedAt: number; finishedAt?: number; promptId?: string;
                    outputs?: RunOutput[]; data?: RunData[]; error?: string;
                    attempts?: number; interrupted?: boolean };
RunOutput       = { nodeId: string; filename: string; subfolder: string; type: string;
                    kind: "image" | "video" | "audio" | "file"; url: string };
RunData         = { nodeId: string; label: string; values: Record<string, unknown> };

UiEvent         = { id: number; at: number;
                    kind: "job-failed" | "upstream-down" | "upstream-up" | "comfy-crashed"
                        | "comfy-gave-up" | "outputs-trimmed"
                        | "models-downloading" | "environment-updated" | "environment-failed";
                    params: Record<string, string> };
```

`RunOutput.url` points at ComfyUI's `/view`; fetch the same file through
`/api/output` when ComfyUI is not reachable from where you are. `RunData` is
what the run reported besides files, exactly as it went to the job server — see
[Result, complete, fail](job-server-protocol.md#result-complete-fail).

## What it talks to on ComfyUI

For completeness, the ComfyUI endpoints the server uses, all on `COMFY_URL`:
`/system_stats` and `/queue` for status, `/upload/image`, `/prompt`,
`/history/:promptId`, `/view`, `/interrupt`, `/object_info`, `/models/:folder` to
see which models it lists, `/free` to unload models, and the `/ws?clientId=`
socket for progress.
