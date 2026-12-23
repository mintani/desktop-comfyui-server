/** Which of a lock's targets this machine installs. */

import { compareVersions } from "./versions";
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

/** The version of the installed NVIDIA driver, or `null` without one. */
export async function readDriver(): Promise<string | null> {
  try {
    const proc = Bun.spawn(["nvidia-smi", "--query-gpu=driver_version", "--format=csv,noheader"], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 15_000,
    });
    const text = await new Response(proc.stdout).text();
    const driver = /^\d+\.\d+(\.\d+)?/.exec(text.trim())?.[0];
    return (await proc.exited) === 0 && driver ? driver : null;
  } catch {
    return null;
  }
}

type Targets = Pick<Lock, "targets">;

/** Why the driver cannot run a target, or `null`. No driver is not known here. */
export function driverProblem(lock: Targets, target: string, driver: string | null): string | null {
  const minDriver = lock.targets[target]?.minDriver ?? null;
  if (minDriver === null || driver === null || Number.parseInt(driver) >= minDriver) return null;
  return `the NVIDIA driver is ${driver}, ${target} needs ${minDriver} or newer`;
}

/**
 * Pick a target: the one asked for, or the newest CUDA build the driver can
 * run. The CPU build is never a silent fallback on a machine meant to have a
 * GPU — a driver that failed to load would turn a two-minute job into hours.
 */
export function chooseTarget(
  lock: Targets,
  platform: string,
  asked: string,
  driver: string | null,
): string {
  const available = Object.keys(lock.targets).filter((name) => name.startsWith(`${platform}-`));
  if (available.length === 0) {
    throw new Error(
      `the lock has nothing for ${platform}, only ${Object.keys(lock.targets).join(", ")}`,
    );
  }

  if (asked) {
    const target = `${platform}-${asked}`;
    if (!available.includes(target)) {
      throw new Error(`the lock has no ${target}, only ${available.join(", ")}`);
    }
    const problem = driverProblem(lock, target, driver);
    if (problem) throw new Error(problem);
    return target;
  }

  const builds = available
    .filter((target) => lock.targets[target]!.cuda !== null)
    .sort((a, b) => compareVersions(lock.targets[b]!.cuda!, lock.targets[a]!.cuda!));

  if (driver !== null) {
    const fits = builds.find((target) => driverProblem(lock, target, driver) === null);
    if (fits) return fits;
    if (builds.length > 0) throw new Error(driverProblem(lock, builds.at(-1)!, driver)!);
  }

  if (available.length === 1 && acceleratorOf(available[0]!) === "cpu") return available[0]!;
  throw new Error(
    `no NVIDIA driver found; set COMFY_ACCELERATOR to one of ${available.map(acceleratorOf).join(", ")}`,
  );
}
