import { expect, test, vi } from "vitest";
import { canRunRepositoryActions, isLocalDesktop, lostAnswerAs } from "./repository-actions.js";

const client = vi.hoisted(() => ({ peer: false, mobile: false, capable: false }));
vi.mock("../window-backend.js", () => ({ isPeerWindow: () => client.peer }));
vi.mock("../stores/app.js", () => ({
  useAppStore: () => ({
    isMobileSession: () => client.mobile,
    payload: { meta: { capabilities: { mobileRepositoryActions: client.capable } } },
  }),
}));

test.each([
  ["the desktop", { remote: false, peer: false, mobile: false, capable: false }, true, true],
  ["a browser session", { remote: true, peer: false, mobile: false, capable: true }, false, false],
  ["a paired desktop", { remote: true, peer: true, mobile: false, capable: true }, false, false],
  ["a phone on an older desktop", { remote: true, peer: false, mobile: true, capable: false }, false, false],
  ["a paired phone", { remote: true, peer: false, mobile: true, capable: true }, true, false],
])("on %s", (_name, who, offered, desktop) => {
  Object.assign(client, who);
  const api = { isRemote: who.remote };
  expect(canRunRepositoryActions("mobileRepositoryActions", api)).toBe(offered);
  expect(isLocalDesktop(api)).toBe(desktop);
});

test("only a lost answer is reported as possibly applied", () => {
  const lost = Object.assign(new Error("gone"), { isRemoteTransport: true, kind: "network", statusCode: 0 });
  const refused = new Error("Forbidden");
  expect(() => lostAnswerAs("May have changed.")(lost)).toThrow("May have changed.");
  expect(() => lostAnswerAs("May have changed.")(refused)).toThrow(refused);
});
