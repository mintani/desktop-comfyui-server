/** Which of a lock's targets this machine installs. */

import type { Lock } from "./schema";

const OS: Partial<Record<NodeJS.Platform, string>> = { linux: "linux", win32: "windows" };

/** `linux-x64`, the part of a target that is not a choice. */
export function hostPlatform(): string {
  return `${OS[process.platform] ?? process.platform}-${process.arch}`;
}

/** The accelerator part: `linux-x64-cu130` → `cu130`. */
export function acceleratorOf(target: string): string {
  return target.split("-").slice(2).join("-");
}

/** `cu130` → 13.0 */
function cudaVersion(accelerator: string): number | null {
  const match = /^cu(\d{2})(\d)$/.exec(accelerator);
  return match ? Number(`${match[1]}.${match[2]}`) : null;
}

/** The newest CUDA the installed NVIDIA driver can run, or `null` without one. */
export async function driverCuda(): Promise<number | null> {
  try {
    const proc = Bun.spawn(["nvidia-smi"], { stdout: "pipe", stderr: "ignore", timeout: 15_000 });
    const text = await new Response(proc.stdout).text();
    const version = /CUDA[^:|]*Version:\s*(\d+\.\d+)/.exec(text)?.[1];
    return (await proc.exited) === 0 && version ? Number(version) : null;
  } catch {
    return null;
  }
}

/**
 * Pick a target: the one asked for, or the newest CUDA build the driver can
 * run. The CPU build is never a silent fallback on a machine meant to have a
 * GPU — a driver that failed to load would turn a two-minute job into hours.
 */
export function chooseTarget(
  lock: Pick<Lock, "targets">,
  platform: string,
  asked: string,
  cuda: number | null,
): string {
  const available = Object.keys(lock.targets).filter((name) => name.startsWith(`${platform}-`));
  if (available.length === 0) {
    throw new Error(
      `the lock has nothing for ${platform}, only ${Object.keys(lock.targets).join(", ")}`,
    );
  }

  if (asked) {
    const target = `${platform}-${asked}`;
    if (available.includes(target)) return target;
    throw new Error(`the lock has no ${target}, only ${available.join(", ")}`);
  }

  const builds = available
    .flatMap((target) => {
      const version = cudaVersion(acceleratorOf(target));
      return version === null ? [] : [{ target, version }];
    })
    .sort((a, b) => b.version - a.version);

  if (cuda !== null) {
    // A driver runs every build of its own CUDA generation, newer minors too.
    const fits =
      builds.find(({ version }) => version <= cuda) ??
      builds.findLast(({ version }) => Math.floor(version) === Math.floor(cuda));
    if (fits) return fits.target;
  }

  if (available.length === 1 && acceleratorOf(available[0]!) === "cpu") return available[0]!;
  throw new Error(
    cuda === null
      ? `no NVIDIA driver found; set COMFY_ACCELERATOR to one of ${available.map(acceleratorOf).join(", ")}`
      : `the NVIDIA driver supports CUDA ${cuda}, too old for ${available.join(", ")}`,
  );
}
