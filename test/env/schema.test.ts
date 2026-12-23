import { describe, expect, test } from "bun:test";
import { lockId, parseDefinition, parseLock } from "../../src/env/schema";
import { makeLock } from "./fixtures";

const definition = {
  schemaVersion: 1,
  name: "video",
  comfyui: "latest",
  python: "3.13",
  targets: ["linux-x64-cu130"],
};

describe("definition", () => {
  test("fills in what is left out", () => {
    const parsed = parseDefinition({ ...definition, customNodes: [{ repo: "owner/Node" }] });
    expect(parsed.customNodes).toEqual([{ repo: "owner/Node", ref: "latest" }]);
    expect(parsed.models).toEqual([]);
  });

  test.each([
    ["a misspelt key", { customnodes: [] }],
    ["a repository URL", { customNodes: [{ repo: "https://github.com/owner/node" }] }],
    ["a repository that climbs", { customNodes: [{ repo: "owner/.." }] }],
    ["an option as a ref", { customNodes: [{ repo: "owner/node", ref: "--upload-pack=x" }] }],
    ["an unknown target", { targets: ["macos-arm64-cpu"] }],
    ["a package from a URL", { packages: ["evil @ https://example.com/evil.whl"] }],
    ["a pip option", { packages: ["--index-url=https://example.com"] }],
    ["a second line", { packages: ["numpy\n--index-url https://example.com"] }],
    ["a git package", { constraints: ["git+https://github.com/owner/repo"] }],
    [
      "a model path that climbs",
      { models: [{ dest: "../..", filename: "x", url: "https://example.com/x" }] },
    ],
  ])("refuses %s", (_name, change) => {
    expect(() => parseDefinition({ ...definition, ...change })).toThrow("not valid");
  });
});

describe("lock", () => {
  test("accepts what it should", () => {
    expect(parseLock(makeLock()).comfyui.ref).toBe("v0.49.0");
  });

  test("says to update the app for a newer schema", () => {
    expect(() => parseLock({ ...makeLock(), schemaVersion: 2 })).toThrow("update the app");
  });

  test.each([
    ["a branch in place of a commit", { commit: "main" }],
    ["another repository for ComfyUI", { repo: "someone/ComfyUI" }],
  ])("refuses %s", (_name, change) => {
    const lock = makeLock();
    expect(() => parseLock({ ...lock, comfyui: { ...lock.comfyui, ...change } })).toThrow();
  });

  test.each([
    "https://example.com/torch-1-py3-none-any.whl",
    "http://files.pythonhosted.org/torch-1-py3-none-any.whl",
    "https://files.pythonhosted.org.example.com/torch-1-py3-none-any.whl",
    "https://user:pass@files.pythonhosted.org/torch-1-py3-none-any.whl",
    "https://files.pythonhosted.org/torch-1.tar.gz",
    "https://files.pythonhosted.org/a.whl --index-url=https://example.com/b.whl",
    "https://files.pythonhosted.org/a\n.whl",
  ])("refuses the package URL %s", (url) => {
    const target = makeLock().targets["linux-x64-cu130"]!;
    const packages = [{ ...target.packages[0]!, url }];
    const lock = makeLock({ targets: { "linux-x64-cu130": { ...target, packages } } });
    expect(() => parseLock(lock)).toThrow("must be a wheel");
  });

  test.each(["..", "a/b", "a\\b", "C:", "nul", "NUL.txt", "node.", ".hidden", ""])(
    "refuses a custom node folder called %p",
    (name) => {
      const [node] = makeLock().customNodes;
      expect(() => parseLock(makeLock({ customNodes: [{ ...node!, name }] }))).toThrow();
    },
  );

  test("refuses two nodes that are one folder on Windows", () => {
    const [node] = makeLock().customNodes;
    const customNodes = [node!, { ...node!, name: node!.name.toUpperCase() }];
    expect(() => parseLock(makeLock({ customNodes }))).toThrow("share a folder");
  });
});

describe("comfyArgs", () => {
  test("takes options about speed and memory", () => {
    const comfyArgs = ["--disable-pinned-memory", "--reserve-vram=1.5"];
    expect(parseDefinition({ ...definition, comfyArgs }).comfyArgs).toEqual(comfyArgs);
  });

  test.each([
    "--listen=0.0.0.0",
    "--enable-cors-header",
    "--enable-manager",
    "--extra-model-paths-config=x",
    "--front-end-root=x",
    "--lowvram --listen",
    "--reserve-vram=../x",
    "main.py",
  ])("refuses %s", (arg) => {
    expect(() => parseLock(makeLock({ comfyArgs: [arg] }))).toThrow("speed or memory");
  });
});

describe("lockId", () => {
  test("ignores the label, the date, the models and the order of keys", () => {
    const lock = makeLock();
    const same = Object.fromEntries(Object.entries(lock).reverse()) as typeof lock;
    expect(lockId({ ...same, name: "other", createdAt: "later", models: [] })).toBe(lockId(lock));
  });

  test("changes with what gets installed", () => {
    const lock = makeLock();
    expect(lockId({ ...lock, python: "3.13.17" })).not.toBe(lockId(lock));
    expect(lockId({ ...lock, customNodes: [] })).not.toBe(lockId(lock));
    expect(lockId({ ...lock, requiredNodes: ["Other"] })).not.toBe(lockId(lock));
    expect(lockId({ ...lock, comfyArgs: [] })).not.toBe(lockId(lock));
  });
});
