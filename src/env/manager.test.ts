/** The decisions around an update, with stand-ins for ComfyUI and for installing. */

import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { serveComfy, writeFakeEnv } from "../../test/fake-comfy";
import { makeLock } from "../../test/fixtures";
import { modelTasks, syncModels } from "../models";
import { EMPTY_SETTINGS, loadSettings, saveSettings } from "../settings";
import * as build from "./build";
import { lockId } from "./schema";
import { PATHS, envPath, readEnvState } from "./store";
import { hostPlatform } from "./target";
import type { EnvironmentSettings, UpstreamConfig } from "../settings";
import type { Lock } from "./schema";
import type { InstalledEnv } from "./store";

let built = 0;
/** Called while an environment is being built, to change something meanwhile. */
let during: () => unknown = () => undefined;
const real = { ...build };

await mock.module("./build", () => ({
  ...real,
  async buildEnv(lock: Lock, target: string): Promise<InstalledEnv> {
    const env = {
      dir: `${lockId(lock).slice(0, 12)}-t${(built += 1)}`,
      lockId: lockId(lock),
      target,
    };
    await writeFakeEnv(env, lock, serveComfy({ MiniMaxH3ImageToVideo: {} }));
    await during();
    return env;
  },
  findDrift: async () => null,
}));
const manager = await import("./manager");
const comfy = await import("../comfy-process");

const target = `${hostPlatform()}-cpu`;
const packages = makeLock().targets["linux-x64-cu130"]!.packages;
const lockFor = (python: string) =>
  makeLock({
    models: [],
    python,
    targets: { [target]: { cuda: null, minDriver: null, packages } },
  });
const [first, second] = [lockFor("3.13.1"), lockFor("3.13.2")];

const server: UpstreamConfig = {
  id: "one",
  name: "one",
  url: "https://one.example.com",
  hostId: "h",
  secret: "s",
  enabled: true,
  acceptEnvironment: true,
};
const from = (lock: Lock) => [{ server: "one", url: server.url, hostId: server.hostId, lock }];

const managed = (change: Partial<EnvironmentSettings> = {}) =>
  saveSettings({
    environment: { ...EMPTY_SETTINGS.environment, mode: "managed", ...change },
  });
const install = async (lock: Lock) => manager.installLock(lock, target, await loadSettings());
const report = () => manager.environmentReport();
const pid = async () => (await comfy.comfyProcessState()).pid;

beforeEach(async () => {
  await comfy.stopComfy();
  manager.offerLocks([]);
  await manager.syncEnvironment();
  await rm(PATHS.root, { recursive: true, force: true });
  built = 0;
  during = () => undefined;
  await saveSettings({ ...EMPTY_SETTINGS, upstreams: [server] });
  await managed();
  await manager.syncEnvironment();
});
afterAll(async () => {
  await comfy.stopComfy();
  manager.offerLocks([]);
  await saveSettings(EMPTY_SETTINGS);
  mock.restore();
});

const onUnix = test.skipIf(process.platform === "win32");

onUnix("a lock is not used any more once its server may not send one", async () => {
  // Fails to install, so there would be reason to try again.
  during = () => Promise.reject(new Error("no network"));
  manager.offerLocks(from(first));
  await manager.syncEnvironment();
  expect((await report()).wanted).toBe(lockId(first));
  const tried = built;

  // Kept while the server is only out of reach.
  manager.offerLocks([]);
  await manager.syncEnvironment();
  expect(built).toBe(tried + 1);

  await saveSettings({ upstreams: [{ ...server, acceptEnvironment: false }] });
  await manager.syncEnvironment();
  expect(built).toBe(tried + 1);
  expect((await report()).wanted).toBeNull();

  // The offer itself may still be in memory, too.
  await saveSettings({ upstreams: [] });
  manager.offerLocks(from(second));
  await manager.syncEnvironment();
  expect(built).toBe(tried + 1);
});

const withModel = (lock: Lock): Lock => ({
  ...lock,
  models: [
    {
      dest: "loras",
      filename: "from-lock",
      // Nothing listens there, so it stays on the list as failed.
      url: "https://127.0.0.1:1/from-lock",
      sha256: "a".repeat(64),
      sizeBytes: 5,
    },
  ],
});

onUnix.each([
  ["permission is withdrawn", () => saveSettings({ upstreams: [] })],
  [
    "the user's own ComfyUI is chosen",
    async () => {
      const comfyDir = await mkdtemp(join(tmpdir(), "own-"));
      await saveSettings({ comfyDir });
      await managed({ mode: "own" });
    },
  ],
  ["the next lock has none", async () => manager.offerLocks(from(second))],
])("the models of a lock are left alone once %s", async (_name, change) => {
  manager.offerLocks(from(withModel(first)));
  await manager.syncEnvironment();
  await syncModels("servers", []);
  expect(modelTasks()).toMatchObject([{ key: "loras/from-lock", state: "failed" }]);

  await change();
  await manager.syncEnvironment();
  await syncModels("servers", []);
  expect(modelTasks()).toEqual([]);
});

onUnix("a kept lock that cannot be read counts as none", async () => {
  await mkdir(PATHS.root, { recursive: true });
  await writeFile(PATHS.wanted, JSON.stringify({ schemaVersion: 1 }));
  await manager.syncEnvironment();
  expect((await report()).state).toBe("waiting");
});

onUnix("repairing without a lock to install says why it cannot", async () => {
  manager.offerLocks(from(first));
  await manager.syncEnvironment();
  await saveSettings({ upstreams: [] });
  await manager.syncEnvironment();
  expect(() => manager.repairEnvironment()).toThrow("no lock");
});

onUnix("permission withdrawn during an install stops it before it runs", async () => {
  during = () => saveSettings({ upstreams: [{ ...server, acceptEnvironment: false }] });
  manager.offerLocks(from(first));
  await manager.syncEnvironment();
  const state = await readEnvState();
  expect(state.current).toBeNull();
  expect(state.rejected).toBeNull();
});

onUnix(
  "a generation started during the check is waited for",
  async () => {
    await install(first);
    await comfy.startComfy();
    const url = process.env.COMFY_URL!;
    while (!(await fetch(url).catch(() => null))) await Bun.sleep(50);

    const before = await pid();
    const updating = install(second);
    while ((await manager.environmentSnapshot()).step !== "checking") await Bun.sleep(5);
    await fetch(`${url}/generate`);
    await Bun.sleep(3000);
    expect(await pid()).toBe(before);
    expect((await manager.environmentSnapshot()).step).toBe("waiting");

    await fetch(`${url}/finish`);
    await updating;
    expect(await pid()).not.toBe(before);
  },
  20_000,
);

onUnix(
  "the previous ComfyUI is started again when the switch cannot be saved",
  async () => {
    await install(first);
    await comfy.startComfy();
    await mkdir(`${PATHS.state}.part`);
    await expect(install(second)).rejects.toThrow();
    expect(comfy.isComfyOurs()).toBe(true);
    expect((await comfy.comfyProcessState()).dir).toContain(lockId(first).slice(0, 12));
  },
  20_000,
);

onUnix("a models folder that is away is not held against the lock", async () => {
  await managed({ modelsDir: join(tmpdir(), "drive-not-plugged-in") });
  manager.offerLocks(from(first));
  for (let at = 0; at < 4; at += 1) await manager.syncEnvironment();
  expect(built).toBe(0);
  expect((await readEnvState()).rejected).toBeNull();
  expect((await report()).reason).toContain("no such models folder");

  await managed();
  await manager.syncEnvironment();
  expect((await report()).state).toBe("match");
});

onUnix("an environment deleted by hand is installed again", async () => {
  manager.offerLocks(from(first));
  await manager.syncEnvironment();
  const { current } = await readEnvState();
  await rm(envPath(current!), { recursive: true });

  await manager.syncEnvironment();
  expect((await report()).state).toBe("match");
  expect((await readEnvState()).current?.dir).not.toBe(current!.dir);
});

onUnix("an unreadable environment is not deleted before there is another", async () => {
  await install(first);
  const { current } = await readEnvState();
  await writeFile(envPath(current!, "lock.json"), "{}");
  await manager.openEnvironment();
  expect(existsSync(envPath(current!))).toBe(true);
});

onUnix("switching to the user's ComfyUI during an install leaves it running", async () => {
  const dir = await mkdtemp(join(tmpdir(), "own-"));
  const own = { dir: "own", lockId: "", target };
  await writeFakeEnv(own, first, serveComfy({}));
  await install(first);

  during = async () => {
    await saveSettings({
      comfyDir: dir,
      comfyCommand: `"${build.pythonPath(own)}" main.py --port ${new URL(process.env.COMFY_URL!).port}`,
      environment: { ...EMPTY_SETTINGS.environment, mode: "own" },
    });
    await comfy.startComfy();
  };
  manager.offerLocks(from(second));
  await manager.syncEnvironment();
  expect((await comfy.comfyProcessState()).dir).toBe(dir);
  expect(comfy.isComfyOurs()).toBe(true);
  expect((await readEnvState()).current?.lockId).toBe(lockId(first));
  expect((await readEnvState()).rejected).toBeNull();
});

test("a lock's address keeps its secrets", async () => {
  const errors: string[] = [];
  const log = console.error;
  console.error = (...parts: unknown[]) => void errors.push(parts.join(" "));
  try {
    for (const lockSource of [
      "http://127.0.0.1:1/private/lock.json?token=SECRET123",
      "http://127.0.0.1:1/SECRET123",
      "https://me:SECRET123@example.com/lock.json",
      join(homedir(), "SECRET123", "lock.json"),
    ]) {
      await managed({ lockSource });
      await manager.syncEnvironment();
      const { reason } = await report();
      expect(reason).toContain("cannot use the lock");
      expect(reason).not.toContain("SECRET123");
      expect(reason).not.toContain(homedir());
    }
  } finally {
    console.error = log;
  }
  expect(errors.join("\n")).not.toContain("SECRET123");
  await expect(manager.loadLock("https://me:pass@example.com/lock.json")).rejects.toThrow(
    "username or password",
  );
});
