import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { releaseInFlight, removeInputVideo, startAgent, stopAgent } from "./agent";
import { startComfy, startComfyWatch, stopComfy } from "./comfy-process";
import {
  COMFY_AUTOSTART,
  COMFY_URL,
  DATA_DIR,
  STOP_WITH_STDIN,
  UI_ENABLED,
  UI_TOKEN,
  WORKFLOW_DIR,
} from "./config";
import { runEnvCommand } from "./env/cli";
import { startEnvironment, stopEnvironment } from "./env/manager";
import { releaseOwnership } from "./env/store";
import { killHelpers } from "./env/uv";
import { loadJobs } from "./jobs";
import { hideFromLog, startLogFile } from "./log-file";
import { startOutputWatch } from "./outputs";
import { startProgressWatch, stopProgressWatch } from "./progress";
import { loadSettings } from "./settings";
import { refreshStatus, startStatusPolling } from "./status";
import { startUi } from "./ui/server";
import { activeUpstreams, isPrivateHost } from "./upstream";
import { activeWorkflowName, listWorkflowNames } from "./workflow";

const STATUS_POLL_MS = 5000;

if (process.argv[2] === "env") process.exit(await runEnvCommand(process.argv.slice(3)));

// The desktop app hands over a directory that has never been used before, so
// nothing here can assume the places it writes to already exist.
await mkdir(DATA_DIR, { recursive: true });
await mkdir(WORKFLOW_DIR, { recursive: true });
hideFromLog(UI_TOKEN);
startLogFile(join(DATA_DIR, "logs"));

const settings = await loadSettings();
await loadJobs();

console.log(`[boot] ComfyUI:   ${COMFY_URL}`);
{
  const comfy = new URL(COMFY_URL);
  if (comfy.protocol === "http:" && !isPrivateHost(comfy.hostname)) {
    console.warn(
      `[boot] ${COMFY_URL} is plain http on a public address — prompts, input images` +
        " and outputs cross the network in the clear",
    );
  }
}
console.log(`[boot] Workflows: ${WORKFLOW_DIR}`);
if (settings.comfyDir) console.log(`[boot] ComfyUI dir: ${settings.comfyDir}`);

const names = await listWorkflowNames();
const active = await activeWorkflowName();
if (names.length === 0) {
  console.warn(
    "[boot] no workflows found — export one from ComfyUI with Workflow → Export (API)" +
      ` and drop it into ${WORKFLOW_DIR}, or upload one from the Workflows page`,
  );
} else {
  console.log(`[boot] Found ${names.length} workflow(s), active: ${active}`);
}

const statusTimer = startStatusPolling(STATUS_POLL_MS);
const comfyWatch = startComfyWatch();
const outputWatch = startOutputWatch();
startProgressWatch();

if (UI_ENABLED) {
  const server = startUi();
  // The desktop shell starts this process with `UI_PORT=0` and reads the port
  // it was given back from this line, so the wording is part of the contract.
  console.log(`[boot] Management UI on http://${server.hostname}:${server.port}`);
}

if (settings.environment.mode === "managed") {
  console.log("[boot] ComfyUI is managed by this app");
} else if (COMFY_AUTOSTART && settings.mode !== "paused") {
  if ((await refreshStatus()).comfyStatus === "unavailable") {
    await startComfy().catch((err: unknown) => {
      console.error("[boot] cannot start ComfyUI:", err instanceof Error ? err.message : err);
    });
  }
}

startEnvironment();

// What a job left behind when the app was killed in the middle of it.
await removeInputVideo();

const upstreams = activeUpstreams(settings);
if (upstreams.length > 0) {
  for (const server of upstreams) console.log(`[boot] Upstream:  ${server.name} (${server.url})`);
  startAgent(upstreams);
} else {
  console.log("[boot] No upstream servers configured — running standalone (UI only)");
}

let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopAgent();
  stopEnvironment();
  clearInterval(statusTimer);
  clearInterval(comfyWatch);
  clearInterval(outputWatch);
  stopProgressWatch();
  killHelpers();
  // First, because a cloud machine being taken away may leave only seconds.
  await releaseInFlight();
  await stopComfy();
  // Not before: Windows keeps a file that ComfyUI has open.
  await removeInputVideo();
  await releaseOwnership();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

// Windows has no signal that asks a process to end, so the desktop app does it this way.
if (STOP_WITH_STDIN) {
  await Bun.stdin.stream().getReader().read();
  await shutdown();
}
