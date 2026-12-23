/**
 * The managed environment from end to end, with a real ComfyUI on the CPU and a
 * job server made up here.
 *
 *   bun run test:e2e update      install, update, fail, roll back, drift, repair
 *   bun run test:e2e own         an outdated ComfyUI of the user's own
 *   bun run test:e2e shutdown    a machine taken away in the middle of a job
 *
 * Downloads about 1 GB the first time, into E2E_DIR (a new temporary folder
 * unless set). No models are downloaded, except for one of 5 MB.
 */

import { appendFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EnvironmentReport, Lock } from "../../src/env/schema";

const TARGET = `${process.platform === "win32" ? "windows" : "linux"}-${process.arch}-cpu`;
const H3 = "MiniMaxH3ImageToVideo";
const SECRET = "e2e-secret";

const root = process.env.E2E_DIR ?? (await mkdtemp(join(tmpdir(), "comfy-e2e-")));
const dataDir = join(root, "data");
await mkdir(dataDir, { recursive: true });

// Imported late: where things go is read from the environment once.
process.env.DATA_DIR = dataDir;
const { createLock } = await import("../../src/env/lock");
const { lockId, parseDefinition } = await import("../../src/env/schema");
const { readEnvState } = await import("../../src/env/store");

// ---------------------------------------------------------------------------
// The job server
// ---------------------------------------------------------------------------

type Heartbeat = {
  comfyStatus: string;
  readyModels: string[];
  currentJob: string | null;
  environment: EnvironmentReport;
};

const manifest: { presets: object[]; environment?: { required: boolean; lock: Lock } } = {
  presets: [
    { id: "h3", name: "H3", models: [], requires: { nodes: [H3] } },
    {
      id: "new",
      name: "A model for newer versions",
      models: [],
      requires: { comfyui: "0.38.0" },
    },
    { id: "cuda", name: "A model for CUDA 13", models: [], requires: { cuda: "13.0" } },
    { id: "env", name: "Needs the environment", models: [], requires: { environment: true } },
  ],
};
let queue: { jobId: string; workflow: object }[] = [];
let claims = 0;
/** The job handed out last. */
let claimed = "";
let beat: Heartbeat | null = null;
let beatAt = 0;
const finished = new Map<string, string>();

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (new URL(req.url).pathname === "/lora") return new Response("lora");
    if (req.headers.get("authorization") !== `Bearer ${SECRET}`) {
      return new Response(null, { status: 401 });
    }
    const path = new URL(req.url).pathname.replace("/api/internal/hosts/e2e", "");
    if (path === "/heartbeat") {
      beat = (await req.json()) as Heartbeat;
      beatAt = Date.now();
      return Response.json({ pendingJobs: queue.length });
    }
    if (path === "/manifest") return Response.json(manifest);
    if (path === "/jobs/claim") {
      claims += 1;
      const job = queue.shift();
      if (job) claimed = job.jobId;
      return job
        ? Response.json({ ...job, userId: "e2e", sourceImageBase64: "" })
        : new Response(null, { status: 204 });
    }
    const [, jobId, action] = /^\/jobs\/([^/]+)\/(\w+)$/.exec(path) ?? [];
    if (jobId && action) {
      // Read even when unused: what is left unread holds up the next request.
      const body = await req.arrayBuffer();
      finished.set(jobId, `${action} ${action === "result" ? "" : Buffer.from(body).toString()}`);
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 404 });
  },
});

// ---------------------------------------------------------------------------
// The app
// ---------------------------------------------------------------------------

const uiPort = 20_000 + Math.floor(Math.random() * 20_000);
const comfyPort = uiPort + 1;
let app: Bun.Subprocess | null = null;

function startApp(env: Record<string, string>): void {
  app = Bun.spawn(["bun", "src/index.ts"], {
    cwd: join(import.meta.dir, "..", ".."),
    stdout: Bun.file(join(root, "app.log")),
    stderr: "inherit",
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      COMFY_URL: `http://127.0.0.1:${comfyPort}`,
      UI_PORT: String(uiPort),
      COMFY_ACCELERATOR: "cpu",
      COMFY_AUTOSTART: "true",
      SERVER_1_URL: `http://127.0.0.1:${server.port}`,
      SERVER_1_HOST_ID: "e2e",
      SERVER_1_HOST_SECRET: SECRET,
      POLL_INTERVAL_MS: "500",
      HEARTBEAT_INTERVAL_MS: "1000",
      MODEL_SYNC_INTERVAL_MS: "3000",
      ...env,
    },
  });
}

async function stopApp(): Promise<void> {
  app?.kill();
  await app?.exited;
  app = null;
}

async function api(path: string, body?: object): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${uiPort}/api/${path}`, {
    method: body ? "POST" : "GET",
    // The app closes a connection left idle, and one closed just as it is used
    // again never answers.
    keepalive: false,
    signal: AbortSignal.timeout(30_000),
    ...(body
      ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${path}: ${JSON.stringify(json)}`);
  return json;
}

type State = {
  comfyProcess: { pid: number | null };
  environment: {
    step: string | null;
    report: EnvironmentReport;
    models: { unread: string[] };
  };
};
const appState = async () => (await api("state")) as unknown as State;

const started = Date.now();
function log(text: string): void {
  console.log(`${String(Math.round((Date.now() - started) / 1000)).padStart(4)} s  ${text}`);
}

function check(what: string, ok: boolean, seen?: unknown): void {
  if (!ok) throw new Error(`NOT OK: ${what} ${seen === undefined ? "" : JSON.stringify(seen)}`);
  log(`ok  ${what}`);
}

async function until<T>(what: string, look: () => T | Promise<T>, seconds = 600): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (app?.exitCode != null) throw new Error(`the app exited while waiting: ${what}`);
    const found = await Promise.resolve(look()).catch(() => null);
    if (found) {
      log(`ok  ${what}`);
      return found;
    }
    await Bun.sleep(200);
  }
  throw new Error(`NOT OK: ${what}; last heartbeat ${JSON.stringify(beat)}`);
}

const on = (lock: Lock, state: EnvironmentReport["state"]) => () =>
  beat?.environment.current === lockId(lock) &&
  beat.environment.state === state &&
  beat.comfyStatus !== "unavailable";

// ---------------------------------------------------------------------------
// Work
// ---------------------------------------------------------------------------

function send(jobId: string, nodes: object): void {
  queue.push({
    jobId,
    workflow: { presetId: "p", workflowJson: JSON.stringify(nodes), triggerWords: null },
  });
}

const picture = (size: number, blurs: number, color = 255) => {
  const nodes: Record<string, object> = {
    "0": {
      class_type: "EmptyImage",
      inputs: { width: size, height: size, batch_size: 1, color },
    },
  };
  for (let at = 1; at <= blurs; at += 1) {
    nodes[at] = {
      class_type: "ImageBlur",
      inputs: { image: [String(at - 1), 0], blur_radius: 31, sigma: 5 + at / 100 },
    };
  }
  nodes["save"] = {
    class_type: "SaveImage",
    inputs: { images: [String(blurs), 0], filename_prefix: "e2e" },
  };
  return nodes;
};
/** A new colour each time, or ComfyUI answers from its cache at once. */
let colour = 0;
const slowPicture = () => picture(2048, 20, (colour += 1));
const videoFromNothing = { "1": { class_type: H3, inputs: {} } };

async function makeLocks(): Promise<{ old: Lock; next: Lock; broken: Lock }> {
  const define = (change: object) =>
    createLock(
      parseDefinition({
        schemaVersion: 1,
        name: "e2e",
        comfyui: "v0.49.0",
        python: "3.13",
        targets: [TARGET],
        ...change,
      }),
    );
  const next = await define({
    customNodes: [{ repo: "Kosinkadink/ComfyUI-VideoHelperSuite", ref: "main" }],
    requiredNodes: [H3, "VHS_VideoCombine"],
    comfyArgs: ["--disable-pinned-memory"],
    models: [
      {
        dest: "vae_approx",
        filename: "taesd_decoder.safetensors",
        url: "https://huggingface.co/madebyollin/taesd/resolve/main/taesd_decoder.safetensors",
      },
    ],
  });
  // From before MiniMax H3 came to ComfyUI.
  const old = await define({ comfyui: "v0.28.0" });
  return { old, next, broken: { ...next, requiredNodes: ["NoSuchNode"] } };
}

const scenarios: Record<string, () => Promise<void>> = {
  async update() {
    const { old, next, broken } = await makeLocks();
    manifest.environment = { required: true, lock: old };

    startApp({ COMFY_MANAGED: "true" });
    await until("the app reports in", () => beat);
    await Bun.sleep(4000);
    check("nothing is installed without permission", beat!.environment.state === "waiting", beat);
    check("nothing is claimed without the environment", claims === 0, claims);
    await stopApp();

    startApp({ COMFY_MANAGED: "true", SERVER_1_ACCEPT_ENVIRONMENT: "true" });
    await until("the first environment is installed and running", on(old, "match"));
    await until("jobs are claimed", () => claims > 0);
    await until(`the old ComfyUI is known to lack ${H3}`, () =>
      beat!.environment.blockedPresets.some(({ id, nodes }) => id === "h3" && nodes?.includes(H3)),
    );

    send("during-1", slowPicture());
    await until("a job is running", () => beat!.currentJob === "during-1");
    const { pid } = (await appState()).comfyProcess;
    manifest.environment = { required: true, lock: next };
    // Installing may outlast any one job, and may end between two of them: with
    // the next one always waiting there is no such moment.
    let sent = 1;
    let held = "";
    await until("the update waits for the job", async () => {
      while (queue.length < 2) send(`during-${(sent += 1)}`, slowPicture());
      const { environment, comfyProcess } = await appState();
      held = claimed;
      return environment.step === "waiting" && comfyProcess.pid === pid && !finished.has(held);
    });
    await until("the job ends well", () => finished.get(held)?.startsWith("complete"));
    await until("the update is running", on(next, "match"));
    check(
      "only the preset for CUDA is blocked, on a CPU",
      beat!.environment.blockedPresets.map(({ id }) => id).join() === "cuda",
      beat,
    );
    const running = (await appState()).comfyProcess.pid;
    check(
      "ComfyUI runs with the options of the lock",
      beat!.environment.comfyArgs!.includes("--disable-pinned-memory") &&
        (process.platform !== "linux" ||
          (await Bun.file(`/proc/${running}/cmdline`).text()).includes("--disable-pinned-memory")),
      beat,
    );
    await until("the model of the lock is there", () =>
      beat!.readyModels.includes("vae_approx/taesd_decoder.safetensors"),
    );

    manifest.environment = { required: false, lock: broken };
    await until("a lock that fails its check is given up on", on(next, "failed"));
    check("the reason is given", beat!.environment.reason!.includes("NoSuchNode"), beat);
    send("after-failure", picture(64, 1));
    await until("the previous environment keeps working", () =>
      finished.get("after-failure")?.startsWith("complete"),
    );

    manifest.environment = { required: true, lock: next };
    await until("the good lock is wanted again", on(next, "match"));
    await api("environment/rollback", {});
    await until("rolling back brings the old one", on(old, "failed"));
    await Bun.sleep(7000);
    check("and it stays", on(old, "failed")(), beat);
    await api("environment/retry", {});

    await until(
      "the next one is being checked",
      async () => (await appState()).environment.step === "checking",
    );
    // The checked process has read the file already; the next start has not.
    await Bun.sleep(3000);
    const envs = join(dataDir, "comfy", "envs");
    const { current, previous } = await readEnvState();
    const building = (await readdir(envs)).find(
      (dir) => dir !== current?.dir && dir !== previous?.dir,
    );
    const main = join(envs, building!, "ComfyUI", "main.py");
    await Bun.write(main, `raise SystemExit(3)\n${await Bun.file(main).text()}`);
    await until("a switch that does not start is undone", on(old, "failed"));
    check("the reason is given", beat!.environment.reason!.includes("after the switch"), beat);

    await api("environment/retry", {});
    await until("trying again works", on(next, "match"));

    const { current: now } = await readEnvState();
    await appendFile(join(envs, now!.dir, "ComfyUI", "nodes.py"), "\n# edited\n");
    await until("an edited file is seen", on(next, "drift"));
    check("the file is named", beat!.environment.reason!.includes("nodes.py"), beat);
    const before = claims;
    await Bun.sleep(2000);
    check("nothing is claimed on a changed environment", claims - before <= 1, claims - before);
    await api("environment/repair", {});
    await until("repairing brings it back", on(next, "match"));
    await until("only two environments are kept", async () => (await readdir(envs)).length === 2);
  },

  async own() {
    const { old } = await makeLocks();
    const lock = join(root, "old.lock.json");
    await Bun.write(lock, JSON.stringify(old));
    const install = Bun.spawn(["bun", "src/index.ts", "env", "install", lock], {
      env: { ...process.env, DATA_DIR: dataDir, COMFY_ACCELERATOR: "cpu" },
      stdout: "ignore",
      stderr: "inherit",
    });
    check("an old ComfyUI is installed", (await install.exited) === 0);
    const { current } = await readEnvState();
    const dir = join(dataDir, "comfy", "envs", current!.dir);
    const python = join(dir, ".venv", process.platform === "win32" ? "Scripts" : "bin", "python");

    const wrong = join(root, "wrong-models");
    await mkdir(wrong, { recursive: true });
    const lora = {
      dest: "loras",
      filename: "e2e.safetensors",
      url: `http://127.0.0.1:${server.port}/lora`,
      sha256: new Bun.CryptoHasher("sha256").update("lora").digest("hex"),
      sizeBytes: 4,
    };
    manifest.presets.push({ id: "loras", name: "LoRA", models: [lora] });

    startApp({
      COMFY_MODELS_DIR: wrong,
      COMFY_DIR: join(dir, "ComfyUI"),
      COMFY_COMMAND: `"${python}" main.py --cpu --port ${comfyPort}`,
    });
    await until("the user's own ComfyUI runs", () => beat?.comfyStatus === "available");
    check("its version is reported", beat!.environment.comfyui === "0.28.0", beat);
    check("nothing is enforced", beat!.environment.state === "unmanaged", beat);
    await until(`the server is told ${H3} is missing, and what else is too old`, () => {
      const why = beat!.environment.blockedPresets.map(({ id, reason }) => `${id}:${reason}`);
      return (
        why.join() === "h3:missing-nodes,new:comfyui-version,cuda:cuda-version,env:environment"
      );
    });
    await until("a LoRA in a folder ComfyUI does not read is held back", async () => {
      const { models } = (await appState()).environment;
      return models.unread.includes("loras/e2e.safetensors") && beat!.readyModels.length === 0;
    });
    send("needs-h3", videoFromNothing);
    await until("a job sent anyway fails with the reason", () =>
      finished.get("needs-h3")?.includes(`does not have the nodes ${H3}`),
    );
  },

  async shutdown() {
    const { old } = await makeLocks();
    const lock = join(root, "old.lock.json");
    await Bun.write(lock, JSON.stringify(old));
    const env = { COMFY_MANAGED: "true", COMFY_ENV_LOCK: lock };

    startApp(env);
    await until(
      "the lock is being checked",
      async () => (await appState()).environment.step === "checking",
    );
    await Bun.sleep(1000);
    await stopApp();
    const { rejected } = await readEnvState();
    check("stopping during an install is not held against the lock", rejected === null, rejected);

    startApp(env);
    await until("a lock from a file is installed", on(old, "match"));
    send("cut-short", slowPicture());
    await until("a job is running", () => beat!.currentJob === "cut-short");
    await stopApp();
    check(
      "the job is handed back, and not failed after that",
      finished.get("cut-short")?.startsWith("release") === true,
      finished.get("cut-short"),
    );

    startApp({ ...env, EXIT_WHEN_IDLE_MS: "8000" });
    send("last", picture(64, 1));
    await until("the job runs after a restart", () => finished.get("last")?.startsWith("complete"));
    const code = await Promise.race([app!.exited, Bun.sleep(30_000)]);
    check("the app exits when there is nothing to do", code === 0, code);
    app = null;
  },
};

const name = process.argv[2] ?? "";
const scenario = scenarios[name];
if (!scenario) throw new Error(`choose one of ${Object.keys(scenarios).join(", ")}`);
try {
  await scenario();
  log(`${name}: all good`);
} catch (err) {
  console.error(`last heartbeat ${Math.round((Date.now() - beatAt) / 1000)} s ago`);
  const lines = (await Bun.file(join(root, "app.log")).text()).split("\n");
  console.error(
    lines
      .filter((line) => !line.startsWith("[heartbeat]"))
      .slice(-60)
      .join("\n"),
  );
  throw err;
} finally {
  await stopApp();
  await server.stop(true);
  if (!process.env.E2E_DIR) await rm(root, { recursive: true, force: true });
}
process.exit(0);
