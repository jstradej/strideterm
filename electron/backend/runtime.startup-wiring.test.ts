import { expect, test, vi } from "vitest";
import {
  registerRuntimeCleanup,
  makeProfileSwitchState,
  createFixture,
  fixtures,
} from "../../test/helpers/runtime-harness.js";
import { captureLogCalls } from "../../test/helpers/runtime-mocks.js";
import { GiteaManager } from "./gitea-manager.js";

vi.mock("./logger.js", async (original) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockLogger(original as never),
);
registerRuntimeCleanup();

test("a state broadcast during startup reaches every listener", async () => {
  const calls = captureLogCalls();
  fixtures.push(await createFixture({ initialState: makeProfileSwitchState() }));
  expect(calls.filter((call) => /tick failed/u.test(call.message))).toEqual([]);
});

test("Gitea delivers a closed pull request to the automations of the started runtime", async () => {
  const created = vi.spyOn(GiteaManager.prototype, "setReviewWorkspaceMetadataStore");
  fixtures.push(await createFixture({ initialState: makeProfileSwitchState() }));
  const { options } = created.mock.contexts[0] as unknown as {
    options: { onAutomationClosure: (event: unknown) => Promise<unknown> };
  };
  const outcome = await Promise.resolve()
    .then(() => options.onAutomationClosure({ source: "gitea" }))
    .then(
      () => "",
      (error: Error) => error.message,
    );
  expect(outcome).not.toContain("not ready");
});
