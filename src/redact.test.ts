import { expect, test } from "bun:test";
import { publicReason } from "./redact";

test("the home folder is left out, unless it is the root of everything", () => {
  expect(publicReason("no /home/me/x", "/home/me")).toBe("no ~/x");
  expect(publicReason("no C:/Users/me/x", "C:\\Users\\me")).toBe("no ~/x");
  expect(publicReason("no /data/x", "/")).toBe("no /data/x");
  expect(publicReason("no C:\\x", "C:\\")).toBe("no C:\\x");
});
