import { describe, expect, test } from "bun:test";
import { packageDrift, toRequirements } from "../../src/env/build";
import { findRef, parseRefs } from "../../src/env/github";
import { comfyEnvironment, managedPort } from "../../src/env/launch";
import { readPylock, readRequirements } from "../../src/env/lock";
import { chooseTarget } from "../../src/env/target";
import { failedImports } from "../../src/env/verify";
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
    `{ url = "https://files.pythonhosted.org/p-1-${tags}.whl", hashes = { sha256 = "${tags}" } }`;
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
  const [torch] = makeLock().targets["linux-x64-cpu"]!;
  expect(toRequirements([torch!])).toBe(`torch @ ${torch!.url} --hash=sha256:${torch!.sha256}\n`);
});

describe("chooseTarget", () => {
  const lock = {
    targets: Object.fromEntries(
      ["linux-x64-cpu", "linux-x64-cu126", "linux-x64-cu130", "windows-x64-cpu"].map((name) => [
        name,
        [],
      ]),
    ),
  };

  test("takes the newest CUDA build the driver runs", () => {
    expect(chooseTarget(lock, "linux-x64", "", 13.2)).toBe("linux-x64-cu130");
    expect(chooseTarget(lock, "linux-x64", "", 12.8)).toBe("linux-x64-cu126");
    expect(chooseTarget(lock, "linux-x64", "", 12.4)).toBe("linux-x64-cu126");
  });

  test("does not fall back to the CPU by itself", () => {
    expect(() => chooseTarget(lock, "linux-x64", "", null)).toThrow("no NVIDIA driver");
    expect(() => chooseTarget(lock, "linux-x64", "", 11.8)).toThrow("too old");
    expect(chooseTarget(lock, "linux-x64", "cpu", null)).toBe("linux-x64-cpu");
    expect(chooseTarget(lock, "windows-x64", "", null)).toBe("windows-x64-cpu");
  });

  test("says what the lock has instead", () => {
    expect(() => chooseTarget(lock, "linux-x64", "cu132", null)).toThrow("cu130");
    expect(() => chooseTarget(lock, "linux-arm64", "", null)).toThrow("nothing for linux-arm64");
  });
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
