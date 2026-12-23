import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { firstChanged, hashFiles, readTarball, treeDigest, writeFiles } from "./archive";
import { paxRecord, tarball } from "../../test/fixtures";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("readTarball", () => {
  test("drops the outer folder and keeps long names", () => {
    const long = `${"deep/".repeat(40)}file.py`;
    const files = readTarball(
      tarball([
        { path: "pax_global_header", type: "g", content: paxRecord("comment", "abc") },
        { path: "repo-abc/", type: "5" },
        { path: "repo-abc/main.py", content: "print()" },
        { path: "x", type: "x", content: paxRecord("path", `repo-abc/${long}`) },
        { path: "repo-abc/cut", content: "deep" },
        { path: "repo-abc/empty.py" },
      ]),
    );
    expect([...files.keys()]).toEqual(["main.py", long, "empty.py"]);
    expect(new TextDecoder().decode(files.get(long))).toBe("deep");
  });

  test.each(["r/../../evil", "r//etc/passwd", "r/a\\..\\b", "r/C:/evil", "r/aux.py", "r/dir./x"])(
    "refuses the path %s",
    (path) => {
      expect(() => readTarball(tarball([{ path, content: "x" }]))).toThrow("unsafe path");
    },
  );

  test("refuses links", () => {
    expect(() => readTarball(tarball([{ path: "r/link", type: "2" }]))).toThrow("link");
    expect(() => readTarball(tarball([{ path: "r/link", type: "1" }]))).toThrow("link");
  });

  test("refuses an entry longer than the archive", () => {
    const whole = Bun.gunzipSync(tarball([{ path: "r/a", content: "x".repeat(2000) }]) as never);
    expect(() => readTarball(Bun.gzipSync(whole.slice(0, 1024)))).toThrow("damaged");
  });
});

test("the digest follows content and names, not the order", () => {
  const digest = (entries: { path: string; content: string }[]) =>
    treeDigest(hashFiles(readTarball(tarball(entries))));
  const a = { path: "r/a", content: "1" };
  const b = { path: "r/b", content: "2" };
  expect(digest([a, b])).toBe(digest([b, a]));
  expect(digest([a, b])).not.toBe(digest([a, { ...b, content: "3" }]));
  expect(digest([a, b])).not.toBe(digest([a, { ...b, path: "r/c" }]));
});

test("a changed or missing file is found", async () => {
  const dir = await mkdtemp(join(tmpdir(), "archive-"));
  made.push(dir);
  const files = readTarball(
    tarball([
      { path: "r/a.py", content: "1" },
      { path: "r/sub/b.py", content: "2" },
    ]),
  );
  await writeFiles(files, dir);
  const hashes = hashFiles(files);
  expect(await firstChanged(hashes, dir)).toBeNull();

  await writeFile(join(dir, "sub", "b.py"), "3");
  expect(await firstChanged(hashes, dir)).toBe("sub/b.py");
  await rm(join(dir, "a.py"));
  expect(await firstChanged(hashes, dir)).toBe("a.py");
});
