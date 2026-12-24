/** How a managed ComfyUI is started, for use and for checking. */

import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { splitCommand } from "../command";
import { modelsDirFor } from "../comfy-dirs";
import { COMFY_URL } from "../config";
import { installedLock, linkModels, pythonPath, readUsableState } from "./build";
import { PATHS, envPath, readEnvState } from "./store";
import { acceleratorOf } from "./target";
import type { Settings } from "../settings";
import type { InstalledEnv } from "./store";

export type LaunchSpec = {
  command: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
};

/**
 * The port to run on. A managed ComfyUI only ever listens on this machine: it
 * has no login of its own.
 */
export function managedPort(comfyUrl = COMFY_URL): number {
  const url = new URL(comfyUrl);
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.protocol !== "http:") {
    throw new Error(`a managed ComfyUI runs on this machine, but COMFY_URL is ${comfyUrl}`);
  }
  return Number(url.port || 80);
}

/** What custom nodes get to see: everything but this app's own secrets. */
export function comfyEnvironment(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return {
    ...Object.fromEntries(
      Object.entries(env).filter(
        ([name]) => !/^(SERVER_\d+_|UI_TOKEN$|PYTHON|VIRTUAL_ENV$)/i.test(name),
      ),
    ),
    PYTHONNOUSERSITE: "1",
    PYTHONUNBUFFERED: "1",
  };
}

/** `userDir` holds everything the run may write outside the environment. */
export async function launchSpec(
  env: InstalledEnv,
  settings: Settings,
  port: number,
  userDir = PATHS.shared,
): Promise<LaunchSpec> {
  await linkModels(env, modelsDirFor(settings));

  const folders = ["output", "input", "user"].map((name) => join(userDir, name));
  for (const folder of folders) await mkdir(folder, { recursive: true });
  const [output, input, user] = folders as [string, string, string];

  // A newer ComfyUI upgrades its database in place and an older one cannot read
  // it afterwards, so each environment keeps its own or rolling back would fail.
  const options = await readFile(envPath(env, "ComfyUI", "comfy", "cli_args.py"), "utf8");
  const database = join(userDir === PATHS.shared ? envPath(env) : userDir, "comfyui.db");

  return {
    command: [
      pythonPath(env),
      "-s",
      "main.py",
      "--listen",
      "127.0.0.1",
      "--port",
      String(port),
      "--disable-auto-launch",
      "--output-directory",
      output,
      "--input-directory",
      input,
      "--user-directory",
      user,
      ...(options.includes('"--database-url"')
        ? ["--database-url", `sqlite:///${database.replaceAll("\\", "/")}`]
        : []),
      ...(acceleratorOf(env.target) === "cpu" ? ["--cpu"] : []),
      ...(await installedLock(env)).comfyArgs,
      ...splitCommand(settings.environment.args),
    ],
    cwd: envPath(env, "ComfyUI"),
    env: comfyEnvironment(process.env),
  };
}

/** The environment in use, for showing. Empty when there is none. */
export async function installedComfy(): Promise<{ command: string; dir: string }> {
  const { current } = await readEnvState();
  if (!current) return { command: "", dir: "" };
  return { command: `${pythonPath(current)} main.py`, dir: envPath(current, "ComfyUI") };
}

/** How to start the environment in use. */
export async function currentLaunchSpec(settings: Settings): Promise<LaunchSpec> {
  const { current } = await readUsableState();
  if (!current) throw new Error("the managed ComfyUI is not installed yet");
  return launchSpec(current, settings, managedPort());
}
