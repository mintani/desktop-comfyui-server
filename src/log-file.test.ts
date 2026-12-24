import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { forLog, hideFromLog, startLogFile } from "./log-file";
import { EMPTY_SETTINGS, loadSettings, saveSettings } from "./settings";

let dir: string;
let stop: () => void;
const print = console.log;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "logs-"));
  // Kept off the test output, which some of these would fill.
  console.log = () => {};
  stop = startLogFile(dir);
});
afterEach(async () => {
  stop();
  console.log = print;
  setSystemTime();
  await rm(dir, { recursive: true, force: true });
});

const written = async () =>
  (await Promise.all((await readdir(dir)).map((name) => readFile(join(dir, name), "utf8")))).join(
    "",
  );

test("what is printed is kept, with the time and an error with its cause", async () => {
  setSystemTime(new Date("2026-05-01T10:00:00Z"));
  console.log("[models]", { ready: 2 });
  expect(await readFile(join(dir, "app-2026-05-01.log"), "utf8")).toBe(
    "2026-05-01T10:00:00.000Z log [models] { ready: 2 }\n",
  );
  console.log(new Error("it broke"));
  expect(await written()).toContain("it broke");
});

test("files older than two weeks go, and nothing else in the folder does", async () => {
  const others = ["app-2026-05-06.log", "app-2026-05-07.log", "app-2026-05-06.1.log", "mine.log"];
  for (const name of others) await writeFile(join(dir, name), "x");
  setSystemTime(new Date("2026-05-20T00:00:00Z"));
  console.log("today");
  expect((await readdir(dir)).sort()).toEqual([
    "app-2026-05-07.log",
    "app-2026-05-20.log",
    "mine.log",
  ]);
});

test("a day takes no more than two files of 2 MB, and the newest lines are kept", async () => {
  setSystemTime(new Date("2026-05-01T10:00:00Z"));
  for (let line = 0; line < 1000; line += 1) console.log(`${line} ${"x".repeat(7000)}`);
  console.log("the last one", "y".repeat(100_000));
  const names = (await readdir(dir)).sort();
  expect(names).toEqual(["app-2026-05-01.1.log", "app-2026-05-01.log"]);
  for (const name of names) {
    expect((await stat(join(dir, name))).size).toBeLessThanOrEqual(2 * 1024 * 1024);
  }
  expect(await readFile(join(dir, "app-2026-05-01.log"), "utf8")).toContain("the last one");
});

test("the secret of a job server is never written, saved or changed", async () => {
  const before = await loadSettings();
  const server = {
    id: "1",
    name: "s",
    url: "https://jobs.example",
    hostId: "h",
    secret: "s3cret/of+host",
    enabled: true,
    acceptEnvironment: false,
  };
  await saveSettings({ upstreams: [server] });
  console.log("sent", { secret: server.secret }, `x${encodeURIComponent(server.secret)}x`);
  await saveSettings({ upstreams: before.upstreams ?? EMPTY_SETTINGS.upstreams });
  console.log("again", server.secret);
  const text = await written();
  expect(text).toContain("again ***");
  expect(text).not.toContain("s3cret");
});

test("codes, tokens and signed links are left out", () => {
  hideFromLog("ABCD-1234");
  expect(forLog("the code ABCD-1234 was refused")).toBe("the code *** was refused");
  expect(forLog("Authorization: Bearer abc.def-123")).toBe("Authorization: Bearer ***");
  expect(forLog('{"hostSecret":"zzzz","token": "yyyy"}')).toBe(
    '{"hostSecret":"***","token": "***"}',
  );
  expect(forLog("GET https://u:p@cdn.example/a/b/m.safetensors?signature=zzzz&x=1 failed")).toBe(
    "GET cdn.example/…/m.safetensors failed",
  );
  expect(forLog(`in ${join(homedir(), "models")}`)).toBe(`in ${join("~", "models")}`);
});

test("a value too short to be a secret hides nothing", () => {
  hideFromLog("a");
  hideFromLog("");
  hideFromLog(undefined);
  expect(forLog("a line as it was")).toBe("a line as it was");
});
