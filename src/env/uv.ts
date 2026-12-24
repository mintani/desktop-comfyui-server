/**
 * uv, which installs Python and the packages. The app fetches its own copy, so
 * nothing has to be installed first and an old one on the machine is not used.
 */

import { existsSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PATHS } from "./store";

const UV_VERSION = "0.14.0";

/** From the `.sha256` files of the release on GitHub. */
const BUILDS: Record<string, { file: string; sha256: string }> = {
  "linux-x64": {
    file: "uv-x86_64-unknown-linux-gnu.tar.gz",
    sha256: "5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9",
  },
  "linux-arm64": {
    file: "uv-aarch64-unknown-linux-gnu.tar.gz",
    sha256: "8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef",
  },
  "win32-x64": {
    file: "uv-x86_64-pc-windows-msvc.zip",
    sha256: "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f",
  },
  "win32-arm64": {
    file: "uv-aarch64-pc-windows-msvc.zip",
    sha256: "8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404",
  },
};

const running = new Set<Bun.Subprocess>();

/** Make sure a helper process does not outlive this one. */
export function trackHelper(proc: Bun.Subprocess): void {
  running.add(proc);
  void proc.exited.then(() => running.delete(proc));
}

/** Stop whatever is being installed or checked. For shutting down. */
export function killHelpers(): void {
  for (const proc of running) proc.kill();
}

async function run(command: string[], env: Record<string, string | undefined>): Promise<string> {
  const proc = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", env });
  trackHelper(proc);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    const reason = stderr.trim().split("\n").slice(-12).join("\n");
    throw new Error(`uv ${command[1] ?? ""} failed: ${reason || `exit ${code}`}`);
  }
  return stdout;
}

async function ensureUv(): Promise<string> {
  const windows = process.platform === "win32";
  const dir = join(PATHS.uv, UV_VERSION);
  const binary = join(dir, windows ? "uv.exe" : "uv");
  if (existsSync(binary)) return binary;

  const build = BUILDS[`${process.platform}-${process.arch}`];
  if (!build) throw new Error(`no managed ComfyUI on ${process.platform}-${process.arch}`);

  const res = await fetch(
    `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${build.file}`,
    { signal: AbortSignal.timeout(5 * 60_000) },
  );
  if (!res.ok) throw new Error(`downloading uv failed: HTTP ${res.status}`);
  const archive = await res.bytes();
  const digest = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  if (digest !== build.sha256) throw new Error("downloading uv failed: wrong checksum");

  const partial = `${dir}.part`;
  await rm(partial, { recursive: true, force: true });
  await mkdir(partial, { recursive: true });
  await writeFile(join(partial, build.file), archive);
  // Windows ships a tar that reads zip files. Named in full, because the one
  // Git puts on the PATH does not.
  const tar = windows
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "tar";
  await run([tar, "-xf", join(partial, build.file), "-C", partial], process.env);
  // The Linux archive has a folder around the binary, the Windows one does not.
  const unpacked = windows
    ? join(partial, "uv.exe")
    : join(partial, build.file.replace(".tar.gz", ""), "uv");
  await mkdir(dir, { recursive: true });
  await chmod(unpacked, 0o755);
  await rename(unpacked, binary);
  await rm(partial, { recursive: true, force: true });
  return binary;
}

/**
 * Run uv against this app's own Python and cache. Settings the user keeps for
 * uv or pip are left out: an extra index there would change what a lock means.
 */
export async function uv(...args: string[]): Promise<string> {
  const binary = await ensureUv();
  const inherited = Object.entries(process.env).filter(
    ([name]) => !/^(UV_|PIP_|PYTHON|VIRTUAL_ENV|CONDA_)/i.test(name),
  );
  return run([binary, ...args], {
    ...Object.fromEntries(inherited),
    UV_NO_CONFIG: "1",
    UV_CACHE_DIR: PATHS.cache,
    UV_PYTHON_INSTALL_DIR: PATHS.python,
    UV_MANAGED_PYTHON: "1",
    UV_NO_PROGRESS: "1",
  });
}
