import { expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { makeLock } from "../../test/fixtures";
import { EMPTY_SETTINGS } from "../settings";
import { pythonPath } from "./build";
import { envPath } from "./store";
import { verifyEnv } from "./verify";
import type { Settings } from "../settings";

const settings: Settings = {
  ...EMPTY_SETTINGS,
  environment: { ...EMPTY_SETTINGS.environment, mode: "managed" },
};

/** An environment whose "Python" is a script standing in for ComfyUI. */
async function fakeEnv(dir: string, script: string) {
  const env = { dir, lockId: "", target: "linux-x64-cpu" };
  await mkdir(envPath(env, "ComfyUI", "comfy"), { recursive: true });
  await mkdir(envPath(env, "models-template"), { recursive: true });
  await mkdir(dirname(pythonPath(env)), { recursive: true });
  await writeFile(envPath(env, "ComfyUI", "comfy", "cli_args.py"), "");
  await writeFile(envPath(env, "lock.json"), JSON.stringify(makeLock()));
  await writeFile(pythonPath(env), `#!${process.execPath}\n${script}`);
  await chmod(pythonPath(env), 0o755);
  return env;
}

const serve = (nodes: object) => `
  const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
  const nodes = ${JSON.stringify(nodes)};
  Bun.serve({ port, hostname: "127.0.0.1", fetch: () => Response.json(nodes) });`;

// Windows starts no scripts by their first line; the end-to-end run covers it.
const onUnix = test.skipIf(process.platform === "win32");

onUnix("a port taken in the meantime is tried again on another", async () => {
  const mark = join(process.env.DATA_DIR!, "second-start");
  const env = await fakeEnv(
    "port-taken",
    `const { existsSync, writeFileSync } = require("node:fs");
     if (!existsSync(${JSON.stringify(mark)})) {
       writeFileSync(${JSON.stringify(mark)}, "");
       console.error("[ERROR] Port 1 is already in use on address 127.0.0.1.");
       process.exit(1);
     }
     ${serve({ MiniMaxH3ImageToVideo: {} })}`,
  );
  await verifyEnv(env, settings);
});

onUnix("a missing node and a crash are both said", async () => {
  const lacking = await fakeEnv("lacking", serve({ Other: {} }));
  await expect(verifyEnv(lacking, settings)).rejects.toThrow("MiniMaxH3ImageToVideo");

  const crashing = await fakeEnv("crashing", 'console.error("no torch"); process.exit(1);');
  await expect(verifyEnv(crashing, settings)).rejects.toThrow("no torch");
});
