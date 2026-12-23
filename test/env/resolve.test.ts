import { describe, expect, test } from "bun:test";
import { packageDrift, toRequirements } from "../../src/env/build";
import { findRef, parseRefs } from "../../src/env/github";
import { comfyEnvironment, managedPort } from "../../src/env/launch";
import { checkModelNeeds, readPylock, readRequirements } from "../../src/env/lock";
import { chooseTarget } from "../../src/env/target";
import { failedImports } from "../../src/env/verify";
import { compareVersions, cudaOf } from "../../src/env/versions";
import { missingFrom } from "../../src/object-info";
import { makeLock } from "./fixtures";

const commit = (digit: string) => digit.repeat(40);

test("an annotated tag is the commit it points at", () => {
  const refs = parseRefs(
    `001e# service=git-upload-pack\n00000155${commit("1")} HEAD\0multi_ack agent=git\n` +
      `003f${commit("1")} refs/heads/main\n` +
      `003e${commit("2")} refs/tags/v1.0.0\n0041${commit("3")} refs/tags/v1.0.0^{}\n0000`,
  );
  expect(refs.get("HEAD")).toBe(commit("1"));
  expect(findRef(refs, "main")).toBe(commit("1"));
  expect(findRef(refs, "v1.0.0")).toBe(commit("3"));
  expect(findRef(refs, "v2")).toBeNull();
});

describe("readRequirements", () => {
  test("keeps names and versions", () => {
    const text = "# comment\r\ntorch\nnumpy>=1.25.0  # why\n\ntomli; python_version < '3.11'\n";
    expect(readRequirements(text, "x")).toEqual([
      "torch",
      "numpy>=1.25.0",
      "tomli; python_version < '3.11'",
    ]);
  });

  test.each([
    "git+https://github.com/owner/repo",
    "--extra-index-url https://example.com",
    "-r other.txt",
    "./local",
    "pkg @ https://example.com/a.whl",
  ])("refuses %s", (line) => {
    expect(() => readRequirements(line, "owner/node")).toThrow("cannot be locked");
  });
});

test("the wheel built for this Python and platform wins", () => {
  const wheel = (tags: string) =>
    `{ url = "https://files.pythonhosted.org/p-1-${tags}.whl", upload-time = 2026-10-11T01:01:18Z, size = 1, hashes = { sha256 = "${tags}" } }`;
  const pylock = (...tags: string[]) =>
    `[[packages]]\nname = "p"\nversion = "1"\nwheels = [${tags.map(wheel).join(", ")}]\n`;

  const best = (...tags: string[]) => readPylock(pylock(...tags))[0]?.sha256;
  expect(best("py3-none-any", "cp313-cp313-win_amd64")).toBe("cp313-cp313-win_amd64");
  expect(best("cp37-abi3-win_amd64", "cp313-cp313-win_amd64")).toBe("cp313-cp313-win_amd64");
  expect(best("cp313-cp313-manylinux_2_17_x86_64", "cp313-cp313-manylinux_2_28_x86_64")).toBe(
    "cp313-cp313-manylinux_2_28_x86_64",
  );
  expect(() => readPylock('[[packages]]\nname = "p"\nversion = "1"\n')).toThrow("no wheel");
});

test("requirements name one file each", () => {
  const [torch] = makeLock().targets["linux-x64-cu130"]!.packages;
  expect(toRequirements([torch!])).toBe(`torch @ ${torch!.url} --hash=sha256:${torch!.sha256}\n`);
});

describe("chooseTarget", () => {
  const build = (cuda: string | null, minDriver: number | null) => ({
    cuda,
    minDriver,
    packages: [],
  });
  const lock = {
    targets: {
      "linux-x64-cpu": build(null, null),
      "linux-x64-cu126": build("12.6", 525),
      "linux-x64-cu130": build("13.0", 580),
      "windows-x64-cpu": build(null, null),
    },
  };

  test("takes the newest CUDA build the driver runs", () => {
    expect(chooseTarget(lock, "linux-x64", "", "610.43.02")).toBe("linux-x64-cu130");
    expect(chooseTarget(lock, "linux-x64", "", "580.65.06")).toBe("linux-x64-cu130");
    expect(chooseTarget(lock, "linux-x64", "", "576.02")).toBe("linux-x64-cu126");
  });

  test("does not fall back to the CPU by itself", () => {
    expect(() => chooseTarget(lock, "linux-x64", "", null)).toThrow("no NVIDIA driver");
    expect(() => chooseTarget(lock, "linux-x64", "", "470.1")).toThrow("needs 525 or newer");
    expect(chooseTarget(lock, "linux-x64", "cpu", null)).toBe("linux-x64-cpu");
    expect(chooseTarget(lock, "windows-x64", "", null)).toBe("windows-x64-cpu");
  });

  test("refuses a build the driver cannot run, even when asked for", () => {
    expect(() => chooseTarget(lock, "linux-x64", "cu130", "560.35")).toThrow("needs 580");
    // Building an image, where there is no driver to look at.
    expect(chooseTarget(lock, "linux-x64", "cu130", null)).toBe("linux-x64-cu130");
  });

  test("says what the lock has instead", () => {
    expect(() => chooseTarget(lock, "linux-x64", "cu132", null)).toThrow("cu130");
    expect(() => chooseTarget(lock, "linux-arm64", "", null)).toThrow("nothing for linux-arm64");
  });
});

test("versions are compared by number", () => {
  expect(compareVersions("0.38.0", "0.9.1")).toBeGreaterThan(0);
  expect(compareVersions("0.38", "0.38.0")).toBe(0);
  expect(cudaOf("2.14.1+cu130")).toBe("13.0");
  expect(cudaOf("cu126")).toBe("12.6");
  expect(cudaOf("2.16.0+cpu")).toBeNull();
});

test("a lock too old for one of its models is refused", () => {
  const lock = makeLock();
  const [model] = lock.models;
  const needing = (needs: object) => ({ ...lock, models: [{ ...model!, ...needs }] });
  expect(() => checkModelNeeds(needing({ minComfyui: "0.49.0", minCuda: "13.0" }))).not.toThrow();
  expect(() => checkModelNeeds(needing({ minComfyui: "0.50.0" }))).toThrow("needs ComfyUI 0.50.0");
  expect(() => checkModelNeeds(needing({ minCuda: "13.2" }))).toThrow("needs CUDA 13.2");
});

describe("packageDrift", () => {
  const locked = [
    { name: "hf-xet", version: "1.0" },
    { name: "torch", version: "2.0+cpu" },
  ];
  test.each([
    [[{ name: "hf_xet", version: "1.0" }, locked[1]!], null],
    [[locked[0]!], "package torch is missing"],
    [[locked[0]!, { name: "torch", version: "2.1" }], "package torch is 2.1, not 2.0+cpu"],
    [[...locked, { name: "extra", version: "1" }], "package extra is not in the lock"],
  ])("%j", (installed, expected) => {
    expect(packageDrift(locked, installed)).toBe(expected);
  });
});

test("this app's secrets do not reach ComfyUI", () => {
  const env = comfyEnvironment({
    PATH: "/bin",
    UI_TOKEN: "x",
    SERVER_1_HOST_SECRET: "x",
    PYTHONPATH: "/evil",
    CUDA_VISIBLE_DEVICES: "0",
  });
  expect(Object.keys(env).sort()).toEqual([
    "CUDA_VISIBLE_DEVICES",
    "PATH",
    "PYTHONNOUSERSITE",
    "PYTHONUNBUFFERED",
  ]);
});

test("a managed ComfyUI stays on this machine", () => {
  expect(managedPort("http://localhost:8188")).toBe(8188);
  expect(() => managedPort("http://192.168.0.5:8188")).toThrow("this machine");
});

test("custom nodes that did not load are read from the log", () => {
  const log = [
    "   0.1 seconds: /x/custom_nodes/Good",
    "   0.0 seconds (IMPORT FAILED): /x/custom_nodes/Bad-Node",
    "   0.0 seconds (IMPORT FAILED): C:\\x\\custom_nodes\\Worse",
  ].join("\n");
  expect(failedImports(log)).toEqual(["Bad-Node", "Worse"]);
});

test("missing nodes are named once", () => {
  expect(missingFrom({ A: {} }, ["A", "B", "B", "toString"])).toEqual(["B", "toString"]);
});
