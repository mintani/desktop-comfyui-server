import { expect, test } from "bun:test";
import { join } from "node:path";
import { schemas } from "../../scripts/build-schemas";

test.each(Object.entries(schemas))("%s is up to date (bun run schemas)", async (file, content) => {
  const committed = await Bun.file(join(import.meta.dir, "../../schemas", file)).text();
  expect(committed.replaceAll("\r\n", "\n")).toBe(content);
});
