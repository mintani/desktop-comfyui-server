/** Comparing versions, and what a PyTorch build says about CUDA. */

/** Below, equal or above zero, like a sort function. Missing parts count as 0. */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [a.split("."), b.split(".")];
  for (let at = 0; at < Math.max(left.length, right.length); at += 1) {
    const difference = Number(left[at] ?? 0) - Number(right[at] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** `cu130` or `2.14.1+cu130` → `13.0`; `null` for a build without CUDA. */
export function cudaOf(build: string): string | null {
  const match = /(?:^|\+)cu(\d{2})(\d)$/.exec(build);
  return match ? `${match[1]}.${match[2]}` : null;
}

/**
 * The oldest driver each CUDA generation runs on. Every minor version runs on
 * the drivers of its generation, see
 * https://docs.nvidia.com/deploy/cuda-compatibility/minor-version-compatibility.html
 */
const MIN_DRIVER: Record<string, number> = { "11": 450, "12": 525, "13": 580 };

export function minDriverFor(cuda: string): number {
  const driver = MIN_DRIVER[cuda.split(".")[0]!];
  if (!driver) throw new Error(`which driver CUDA ${cuda} needs is not known, update the app`);
  return driver;
}
