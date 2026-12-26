import { afterAll, beforeAll, expect, test } from "bun:test";
import { applyUpstreamChange } from "../agent";
import { EMPTY_SETTINGS, loadSettings, saveSettings } from "../settings";
import { startUi } from "./server";
import { upstreamsToSave } from "./upstreams";
import type { UpstreamRow } from "./upstreams";

let ui: ReturnType<typeof startUi>;
beforeAll(async () => {
  await saveSettings(EMPTY_SETTINGS);
  ui = startUi();
});
afterAll(async () => {
  await saveSettings(EMPTY_SETTINGS);
  await applyUpstreamChange();
  await ui.stop(true);
});

/** Save the rows as the page does, and return them as the page gets them back. */
async function save(rows: UpstreamRow[]): Promise<UpstreamRow[]> {
  const res = await fetch(`http://127.0.0.1:${ui.port}/api/upstreams`, {
    method: "POST",
    body: JSON.stringify({ upstreams: upstreamsToSave(rows) }),
  });
  const body = (await res.json()) as { upstreams: UpstreamRow[] };
  return body.upstreams.map((row) => ({ ...row, secret: "" }));
}

test("the page is told the version in package.json", async () => {
  const res = await fetch(`http://127.0.0.1:${ui.port}/api/state`);
  const { version } = (await res.json()) as { version: string };
  expect(version).toBe((await Bun.file("package.json").json()).version);
});

test("permission to send an environment is saved, withdrawn, and tied to the address", async () => {
  const row = {
    id: "",
    name: "one",
    url: "http://127.0.0.1:1",
    hostId: "h",
    secret: "s",
    enabled: false,
    acceptEnvironment: false,
  };
  const [added] = await save([row]);
  expect(added!.acceptEnvironment).toBe(false);

  const [allowed] = await save([{ ...added!, acceptEnvironment: true }]);
  expect(allowed!.acceptEnvironment).toBe(true);
  expect((await loadSettings()).upstreams[0]?.acceptEnvironment).toBe(true);

  const [withdrawn] = await save([{ ...allowed!, acceptEnvironment: false }]);
  expect(withdrawn!.acceptEnvironment).toBe(false);

  const [again] = await save([{ ...withdrawn!, acceptEnvironment: true }]);
  // The box is still ticked on the page, but for the server at the old address.
  const [moved] = await save([{ ...again!, url: "http://127.0.0.1:2" }]);
  expect(moved!.acceptEnvironment).toBe(false);
});
