import { afterEach, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const started: Bun.Subprocess[] = [];

/** The server as the desktop app starts it, once it answers. */
async function startServer(env: Record<string, string>, ready = "running standalone") {
  const server = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts")], {
    env: {
      ...process.env,
      DATA_DIR: await mkdtemp(join(tmpdir(), "shutdown-")),
      ...env,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  started.push(server);

  const decoder = new TextDecoder();
  let output = "";
  for await (const chunk of server.stdout) {
    output += decoder.decode(chunk, { stream: true });
    if (output.includes(ready)) break;
  }
  return server;
}

afterEach(() => {
  for (const server of started.splice(0)) server.kill("SIGKILL");
});

test("the server shuts down when it is told to on standard input", async () => {
  const server = await startServer({ STOP_WITH_STDIN: "true" });
  server.stdin.write("stop\n");
  server.stdin.flush();
  expect(await server.exited).toBe(0);
}, 20_000);

test("the server shuts down when the app holding its standard input is gone", async () => {
  const server = await startServer({ STOP_WITH_STDIN: "true" });
  server.stdin.end();
  expect(await server.exited).toBe(0);
}, 20_000);

test("standard input does not matter unless asked for", async () => {
  const server = await startServer({ STOP_WITH_STDIN: "false" });
  server.stdin.end();
  expect(await Promise.race([server.exited, Bun.sleep(1000).then(() => "running")])).toBe(
    "running",
  );
}, 20_000);

test("a job still running goes back to its server when the app stops this one", async () => {
  const calls: string[] = [];
  let handedOut = false;
  const comfy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/prompt") return Response.json({ prompt_id: "p" });
      if (pathname === "/queue") {
        return Response.json({ queue_running: handedOut ? [[0, "p"]] : [], queue_pending: [] });
      }
      return Response.json({});
    },
  });
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname.split("/hosts/h/")[1] ?? "";
      if (path === "manifest") return Response.json({ presets: [] });
      if (path.startsWith("jobs/job/")) calls.push(path);
      if (path !== "jobs/claim") return Response.json({});
      if (handedOut) return new Response(null, { status: 204 });
      handedOut = true;
      const workflowJson = JSON.stringify({ "9": { class_type: "SaveImage", inputs: {} } });
      return Response.json({ jobId: "job", workflow: { presetId: "u", workflowJson } });
    },
  });

  try {
    const dataDir = await mkdtemp(join(tmpdir(), "shutdown-"));
    const url = `http://127.0.0.1:${upstream.port}`;
    await writeFile(
      join(dataDir, ".state.json"),
      JSON.stringify({
        upstreams: [{ id: "1", name: "test", url, hostId: "h", secret: "secret", enabled: true }],
      }),
    );
    const server = await startServer(
      {
        STOP_WITH_STDIN: "true",
        DATA_DIR: dataDir,
        COMFY_URL: `http://127.0.0.1:${comfy.port}`,
      },
      "job job started",
    );
    server.stdin.write("stop\n");
    server.stdin.flush();
    expect(await server.exited).toBe(0);
    expect(calls).toEqual(["jobs/job/release"]);
  } finally {
    await Promise.all([comfy.stop(true), upstream.stop(true)]);
  }
}, 20_000);
