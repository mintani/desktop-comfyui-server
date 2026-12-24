import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reloadAgent, removeInputVideo } from "./agent";
import { COMFY_URL } from "./config";
import { EMPTY_SETTINGS, saveSettings } from "./settings";
import { toClaimedJob, transferTimeout } from "./upstream";

const VIDEO = new Uint8Array(300_000).fill(7);
const RESULT = new Uint8Array(200_000).fill(9);
const WORKFLOW = {
  "1": { class_type: "LoadVideo", inputs: { file: "__INPUT_VIDEO__" } },
  "2": { class_type: "SaveVideo", inputs: { video: ["1", 0], filename_prefix: "x" } },
};

let comfyDir: string;
let comfy: ReturnType<typeof Bun.serve>;
let server: ReturnType<typeof Bun.serve>;
/** What the job server was asked, in order, without heartbeats and idle claims. */
let calls: string[];
let features: unknown;
let received: Uint8Array | null;
let queued: typeof WORKFLOW | null;
/** What was in ComfyUI's input folder while the run was on. */
let duringRun: string[];
let sourceStatus: number;
let sourceType: string;
/** ComfyUI keeps the file and then answers with an error. */
let uploadBreaks: boolean;

async function until(look: () => boolean): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!look()) {
    if (Date.now() > deadline) throw new Error("waited too long");
    await Bun.sleep(10);
  }
}

beforeEach(async () => {
  comfyDir = await mkdtemp(join(tmpdir(), "comfy-"));
  await mkdir(join(comfyDir, "input"));
  await saveSettings({ comfyDir });
  calls = [];
  received = null;
  queued = null;
  duringRun = [];
  sourceStatus = 200;
  sourceType = "video/webm";
  uploadBreaks = false;
  let handedOut = false;

  comfy = Bun.serve({
    port: Number(new URL(COMFY_URL).port),
    hostname: "127.0.0.1",
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/upload/image") {
        const file = (await req.formData()).get("image") as File;
        await writeFile(join(comfyDir, "input", file.name), await file.bytes());
        if (uploadBreaks) return new Response(null, { status: 500 });
        return Response.json({ name: file.name, subfolder: "", type: "input" });
      }
      if (pathname === "/prompt") {
        queued = ((await req.json()) as { prompt: typeof WORKFLOW }).prompt;
        duringRun = await readdir(join(comfyDir, "input"));
        return Response.json({ prompt_id: "p" });
      }
      if (pathname === "/history/p") {
        const images = [{ filename: "x.mp4", subfolder: "", type: "output" }];
        const status = { completed: true, status_str: "success" };
        return Response.json({ p: { outputs: { "2": { images } }, status } });
      }
      if (pathname === "/view") {
        return new Response(RESULT, { headers: { "Content-Type": "video/mp4" } });
      }
      if (pathname === "/queue") return Response.json({ queue_running: [], queue_pending: [] });
      if (pathname === "/object_info") return Response.json({ LoadVideo: {}, SaveVideo: {} });
      return Response.json({ system: {} });
    },
  });
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname.split("/hosts/h/")[1] ?? "";
      if (path === "heartbeat") {
        ({ features } = (await req.json()) as { features: unknown });
        return Response.json({});
      }
      if (path === "manifest") return Response.json({ presets: [] });
      if (path === "jobs/claim") {
        if (handedOut) return new Response(null, { status: 204 });
        handedOut = true;
        return Response.json({
          jobId: "job",
          sourceImageBase64: "",
          sourceVideo: { contentType: sourceType },
          workflow: { presetId: "u", workflowJson: JSON.stringify(WORKFLOW), triggerWords: null },
        });
      }
      if (path.startsWith("jobs/")) calls.push(path);
      if (path === "jobs/job/source") {
        if (req.headers.get("authorization") !== "Bearer secret") {
          return new Response(null, { status: 401 });
        }
        return new Response(VIDEO, { status: sourceStatus });
      }
      if (path === "jobs/job/result") received = await req.bytes();
      return Response.json({});
    },
  });
});

afterEach(async () => {
  await reloadAgent([]);
  await saveSettings({ comfyDir: EMPTY_SETTINGS.comfyDir });
  await Promise.all([comfy.stop(true), server.stop(true)]);
});

const start = () =>
  reloadAgent([
    { name: "test", url: `http://127.0.0.1:${server.port}`, hostId: "h", secret: "secret" },
  ]);

test("an input video goes through ComfyUI and is removed when the run is over", async () => {
  await start();
  await until(() => calls.includes("jobs/job/complete"));

  expect(features).toContain("source-video");
  expect(calls).toEqual(["jobs/job/source", "jobs/job/result", "jobs/job/complete"]);
  expect(queued?.["1"].inputs.file).toBe("desktop-comfyui-server_input.webm");
  expect(duringRun).toEqual(["desktop-comfyui-server_input.webm"]);
  expect(received).toEqual(RESULT);
  await until(() => !existsSync(join(comfyDir, "input", "desktop-comfyui-server_input.webm")));
}, 10_000);

test("a job whose video cannot be fetched fails before anything runs", async () => {
  sourceStatus = 404;
  await start();
  await until(() => calls.includes("jobs/job/fail"));
  expect(queued).toBeNull();
});

test("something that is not a video is not fetched", async () => {
  sourceType = "text/html";
  await start();
  await until(() => calls.includes("jobs/job/fail"));
  expect(calls).not.toContain("jobs/job/source");
  expect(queued).toBeNull();
});

test("a video whose upload broke off is removed too", async () => {
  uploadBreaks = true;
  await start();
  await until(() => calls.includes("jobs/job/fail"));
  expect(queued).toBeNull();
  await until(() => !existsSync(join(comfyDir, "input", "desktop-comfyui-server_input.webm")));
});

test("only this app's own leftovers are removed", async () => {
  const input = join(comfyDir, "input");
  const theirs = ["input_video.mp4", "mine.webm"];
  for (const name of [...theirs, "desktop-comfyui-server_input.mkv"]) {
    await writeFile(join(input, name), "x");
  }
  await removeInputVideo();
  expect((await readdir(input)).sort()).toEqual(theirs);
});

test("a claim without a video is read as before", () => {
  const claim = { jobId: "j", sourceImageBase64: "AQID", sourceImageContentType: "image/png" };
  expect(toClaimedJob(claim).sourceVideo).toBeUndefined();
  expect(toClaimedJob({ ...claim, sourceVideo: null }).sourceVideo).toBeUndefined();
  expect(() => toClaimedJob({ ...claim, sourceVideo: "x" })).toThrow();
});

test("a large file gets more time than a small one", () => {
  expect(transferTimeout(0)).toBe(120_000);
  expect(transferTimeout(60_000_000)).toBeGreaterThan(15 * 60_000);
});
