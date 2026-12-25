import { afterEach, beforeEach, expect, test } from "bun:test";
import { reloadAgent } from "./agent";
import { COMFY_URL } from "./config";
import { toClaimedJob } from "./upstream";

const LAYERS = ["back hair", "face", "front hair"];
const WORKFLOW = { "9": { class_type: "ImageCompositor", inputs: {} } };
const RESULTS = { nodeId: "9", key: "compositor_layers" };
const BBOXES = LAYERS.map((name, index) => ({ name, x: index, y: 0, width: 10, height: 20 }));

let comfy: ReturnType<typeof Bun.serve>;
let server: ReturnType<typeof Bun.serve>;
/** What ComfyUI and the job server were asked, in order. */
let calls: string[];
let features: string[];
let received: Map<string, string>;
let completed: unknown;
let freed: unknown;
let extra: object;
let runs: "well" | "badly";
/** Answers to give before the normal one, by call; "drop" keeps the body and cuts the line. */
let trouble: Record<string, (number | "drop")[]>;

async function until(look: () => boolean): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!look()) {
    if (Date.now() > deadline) throw new Error(`waited too long: ${calls.join(", ")}`);
    await Bun.sleep(10);
  }
}

beforeEach(() => {
  calls = [];
  features = [];
  received = new Map();
  completed = undefined;
  freed = undefined;
  extra = { results: RESULTS, unload: true };
  runs = "well";
  trouble = {};
  let handedOut = false;

  comfy = Bun.serve({
    port: Number(new URL(COMFY_URL).port),
    hostname: "127.0.0.1",
    async fetch(req) {
      const { pathname, searchParams } = new URL(req.url);
      if (pathname === "/prompt") return Response.json({ prompt_id: "p" });
      if (pathname === "/free") {
        calls.push("free");
        freed = await req.json();
        return new Response();
      }
      if (pathname === "/history/p") {
        const file = (filename: string) => ({ filename, subfolder: "", type: "temp" });
        const outputs = {
          "9": {
            images: [file("whole.png")],
            compositor_layers: LAYERS.map((name) => file(`${name}.png`)),
            compositor_bboxes: BBOXES,
            compositor_canvas: [{ w: 1280, h: 1280 }],
          },
        };
        const status_str = runs === "well" ? "success" : "error";
        return Response.json({ p: { outputs, status: { completed: true, status_str } } });
      }
      if (pathname === "/view") {
        const headers = { "Content-Type": "image/png" };
        return new Response(searchParams.get("filename"), { headers });
      }
      if (pathname === "/queue") return Response.json({ queue_running: [], queue_pending: [] });
      if (pathname === "/object_info") return Response.json({ ImageCompositor: {} });
      return Response.json({ system: {} });
    },
  });
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req, self) {
      const path = new URL(req.url).pathname.split("/hosts/h/")[1] ?? "";
      if (path === "heartbeat") {
        ({ features } = (await req.json()) as { features: string[] });
        return Response.json({});
      }
      if (path === "manifest") return Response.json({ presets: [] });
      if (path === "jobs/claim") {
        if (handedOut) return new Response(null, { status: 204 });
        handedOut = true;
        const workflowJson = JSON.stringify(WORKFLOW);
        return Response.json({ jobId: "job", workflow: { presetId: "u", workflowJson, ...extra } });
      }
      if (!path.startsWith("jobs/job/")) return Response.json({});

      const call = `${req.method} ${path.slice("jobs/job/".length)}`;
      calls.push(call);
      const body = await req.text();
      const answer = trouble[call]?.shift();
      if (typeof answer === "number") return new Response(null, { status: answer });
      if (path.includes("/result")) received.set(call, body);
      if (path.endsWith("/complete")) completed = JSON.parse(body);
      if (answer === "drop") {
        self.timeout(req, 1);
        return new Promise<Response>(() => {});
      }
      return Response.json({});
    },
  });
});

afterEach(async () => {
  await reloadAgent([]);
  await Promise.all([comfy.stop(true), server.stop(true)]);
});

const start = () =>
  reloadAgent([
    { name: "test", url: `http://127.0.0.1:${server.port}`, hostId: "h", secret: "secret" },
  ]);

test("every file of the list is sent by number, after the models are let go", async () => {
  await start();
  await until(() => completed !== undefined);

  expect(features).toEqual(["source-video", "nested-models", "multiple-results", "unload"]);
  expect(freed).toEqual({ unload_models: true, free_memory: true });
  expect(calls).toEqual([
    "free",
    "PUT results/0",
    "PUT results/1",
    "PUT results/2",
    "POST complete",
  ]);
  expect([...received.values()]).toEqual(LAYERS.map((name) => `${name}.png`));
  expect(completed).toEqual({
    results: 3,
    data: [
      {
        nodeId: "9",
        label: "ImageCompositor",
        values: { compositor_bboxes: BBOXES, compositor_canvas: [{ w: 1280, h: 1280 }] },
      },
    ],
  });
});

test("what breaks off goes on from the same number", async () => {
  trouble = { "PUT results/1": [503, "drop"], "POST complete": [502] };
  await start();
  await until(() => completed !== undefined);
  expect(calls).toEqual([
    "free",
    "PUT results/0",
    ...Array(3).fill("PUT results/1"),
    "PUT results/2",
    ...Array(2).fill("POST complete"),
  ]);
  expect(received.size).toBe(3);
}, 15_000);

test("a refusal is not repeated", async () => {
  trouble = { "PUT results/1": [409] };
  await start();
  await until(() => calls.includes("POST fail"));
  expect(calls).toEqual(["free", "PUT results/0", "PUT results/1", "POST fail"]);
});

test("it gives up after a number of tries", async () => {
  trouble = { "PUT results/0": Array(20).fill(500) };
  await start();
  await until(() => calls.includes("POST fail"));
  expect(calls).toEqual(["free", ...Array(6).fill("PUT results/0"), "POST fail"]);
});

test("a list that is not there fails the job instead of completing it empty", async () => {
  extra = { results: { nodeId: "9", key: "something_else" } };
  await start();
  await until(() => calls.includes("POST fail"));
  expect(calls).toEqual(["POST fail"]);
});

test("the models are let go when the run failed too", async () => {
  runs = "badly";
  await start();
  await until(() => calls.includes("POST fail"));
  expect(calls).toEqual(["free", "POST fail"]);
});

test("a server that asks for none of it gets the one result, sent once", async () => {
  extra = {};
  trouble = { "POST result": [503] };
  await start();
  await until(() => calls.includes("POST fail"));
  expect(calls).toEqual(["POST result", "POST fail"]);
});

test("a claim that names no usable list is refused", () => {
  const claim = (results: unknown) =>
    toClaimedJob({ jobId: "j", workflow: { presetId: "p", workflowJson: "{}", results } });
  expect(claim(RESULTS).workflow).toMatchObject({ results: RESULTS, unload: false });
  expect(claim(null).workflow).toMatchObject({ results: undefined });
  for (const wrong of ["9", {}, { nodeId: 9, key: "images" }]) {
    expect(() => claim(wrong)).toThrow();
  }
});
