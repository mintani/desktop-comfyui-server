import { expect, test } from "bun:test";
import { join } from "node:path";
import { serveComfy, writeFakeEnv } from "../../test/fake-comfy";
import { makeLock } from "../../test/fixtures";
import { EMPTY_SETTINGS } from "../settings";
import { verifyEnv } from "./verify";
import type { Settings } from "../settings";

const settings: Settings = {
  ...EMPTY_SETTINGS,
  environment: { ...EMPTY_SETTINGS.environment, mode: "managed" },
};

async function fakeEnv(dir: string, script: string) {
  const env = { dir, lockId: "", target: "linux-x64-cpu" };
  await writeFakeEnv(env, makeLock(), script);
  return env;
}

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
     ${serveComfy({ MiniMaxH3ImageToVideo: {} })}`,
  );
  await verifyEnv(env, settings);
});

onUnix("a missing node and a crash are both said", async () => {
  const lacking = await fakeEnv("lacking", serveComfy({ Other: {} }));
  await expect(verifyEnv(lacking, settings)).rejects.toThrow("MiniMaxH3ImageToVideo");

  const crashing = await fakeEnv("crashing", 'console.error("no torch"); process.exit(1);');
  await expect(verifyEnv(crashing, settings)).rejects.toThrow("no torch");
});
