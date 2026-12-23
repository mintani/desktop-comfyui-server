/** Runs `waitForPrompt` against a stand-in for ComfyUI, with short limits. */

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";

type Item = [number, string];

let running: Item[] = [];
let pending: Item[] = [];
let history: Record<string, unknown> = {};
let calls: string[] = [];
const sockets = new Set<ServerWebSocket<unknown>>();

function serve(port: number): Server<unknown> {
  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(req, server) {
      const { pathname } = new URL(req.url);
      if (pathname === "/ws")
        return server.upgrade(req, { data: null }) ? undefined : new Response();
      if (pathname.startsWith("/history/")) {
        const id = pathname.slice("/history/".length);
        return Response.json(id in history ? { [id]: history[id] } : {});
      }
      if (pathname === "/queue" && req.method === "GET") {
        return Response.json({ queue_running: running, queue_pending: pending });
      }
      const body = (await req.json()) as { delete?: string[]; prompt_id?: string };
      calls.push(`${pathname} ${JSON.stringify(body)}`);
      if (pathname === "/queue") pending = pending.filter(([, id]) => !body.delete?.includes(id));
      return new Response();
    },
    websocket: {
      open: (socket) => void sockets.add(socket),
      close: (socket) => void sockets.delete(socket),
      message() {},
    },
  });
}

let comfy = serve(0);
const port = comfy.port!;
const url = `http://127.0.0.1:${port}`;

// `config.ts` reads the address once, when it is first imported.
process.env.COMFY_URL = url;
const { RunStoppedError, waitForPrompt } = await import("./comfy");
const { startProgressWatch, stopProgressWatch } = await import("./progress");

const WORKFLOW = {
  "3": { class_type: "KSampler", inputs: {} },
  "8": { class_type: "VAEDecode", inputs: {}, _meta: { title: "Decode" } },
};

function say(type: string, data: Record<string, unknown>): void {
  for (const socket of sockets) socket.send(JSON.stringify({ type, data }));
}

function wait(id: string, totalMs: number, stallMs: number) {
  return waitForPrompt(url, id, WORKFLOW, async () => ({ totalMs, stallMs }), {
    pollMs: 20,
    goneMs: 200,
  });
}

/** The error a wait ends in; fails the test when it does not end in one. */
async function failure(run: Promise<unknown>): Promise<Error> {
  try {
    await run;
  } catch (err) {
    return err as Error;
  }
  throw new Error("the run succeeded");
}

const SUCCESS = { outputs: {}, status: { completed: true, status_str: "success", messages: [] } };

beforeAll(async () => {
  startProgressWatch();
  while (sockets.size === 0) await Bun.sleep(5);
  // The client learns the socket is open a moment after the server does.
  await Bun.sleep(20);
});
beforeEach(() => {
  running = [];
  pending = [];
  history = {};
  calls = [];
});
afterAll(() => {
  stopProgressWatch();
  void comfy.stop(true);
});

test("a run that keeps moving outlives the stall limit", async () => {
  running = [[0, "moving"]];
  const run = wait("moving", 5000, 150);
  for (let step = 1; step <= 10; step++) {
    say("progress", { prompt_id: "moving", node: "3", value: step, max: 10 });
    await Bun.sleep(50);
  }
  history["moving"] = SUCCESS;
  expect(await run).toEqual(SUCCESS as never);
  expect(calls).toEqual([]);
});

test("a run that stops moving is stopped, and says where", async () => {
  running = [[0, "stuck"]];
  const run = failure(wait("stuck", 5000, 200));
  await Bun.sleep(40);
  say("progress", { prompt_id: "stuck", node: "3", value: 3, max: 20 });
  const err = await run;
  expect(err).toBeInstanceOf(RunStoppedError);
  expect(err.message).toContain("at node 3 (KSampler), step 3/20: no progress for");
  expect(calls).toEqual(['/queue {"delete":["stuck"]}', '/interrupt {"prompt_id":"stuck"}']);
});

test("the total limit applies to a run that is still moving", async () => {
  running = [[0, "long"]];
  const run = failure(wait("long", 300, 200));
  const timer = setInterval(() => say("executing", { prompt_id: "long", node: "8" }), 30);
  const err = await run;
  clearInterval(timer);
  expect(err).toBeInstanceOf(RunStoppedError);
  expect(err.message).toMatch(/^run timed out after .* at node 8 \(Decode\) \(limit /);
});

test("time in the queue is not running time", async () => {
  running = [[0, "someone-else"]];
  pending = [[1, "queued"]];
  const run = wait("queued", 400, 200);
  await Bun.sleep(300);
  running = [[1, "queued"]];
  pending = [];
  await Bun.sleep(150);
  history["queued"] = SUCCESS;
  expect(await run).toEqual(SUCCESS as never);
});

test("giving up on a queued run leaves the running one alone", async () => {
  running = [[0, "someone-else"]];
  pending = [[1, "queued"]];
  const err = await failure(wait("queued", 200, 100));
  expect(err).toBeInstanceOf(RunStoppedError);
  expect(err.message).toContain("run did not start");
  expect(calls).toEqual(['/queue {"delete":["queued"]}']);
  expect(running).toEqual([[0, "someone-else"]]);
});

test("a failed run reports ComfyUI's reason at once", async () => {
  running = [[0, "broken"]];
  const details = { node_id: "8", exception_type: "OutOfMemoryError", exception_message: "no\n" };
  history["broken"] = {
    outputs: {},
    status: { completed: false, status_str: "error", messages: [["execution_error", details]] },
  };
  const err = await failure(wait("broken", 5000, 5000));
  expect(err).not.toBeInstanceOf(RunStoppedError);
  expect(err.message).toMatch(/^run failed after .* at node 8 \(Decode\): OutOfMemoryError: no$/);
});

test("an interrupted run is not one to retry", async () => {
  history["halted"] = {
    outputs: {},
    status: {
      completed: false,
      status_str: "error",
      messages: [["execution_interrupted", { node_id: "3" }]],
    },
  };
  expect(await failure(wait("halted", 5000, 5000))).toBeInstanceOf(RunStoppedError);
});

test("a run ComfyUI no longer knows about is lost", async () => {
  running = [[0, "lost"]];
  const run = failure(wait("lost", 5000, 5000));
  await Bun.sleep(60);
  running = [];
  expect((await run).message).toContain("ComfyUI lost the run");
});

test("a ComfyUI that is gone does not take the whole limit", async () => {
  running = [[0, "crashed"]];
  const run = failure(wait("crashed", 5000, 5000));
  await Bun.sleep(60);
  await comfy.stop(true);
  const err = await run;
  comfy = serve(port);
  expect(err.message).toContain("ComfyUI went away");
});

test("silence is not a stall while the socket is down", async () => {
  stopProgressWatch();
  running = [[0, "deaf"]];
  setTimeout(() => (history["deaf"] = SUCCESS), 400);
  expect(await wait("deaf", 5000, 100)).toEqual(SUCCESS as never);
});
