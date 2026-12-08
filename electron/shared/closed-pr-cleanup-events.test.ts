import { describe, expect, test } from "vitest";
import {
  AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL,
  CLOSED_PR_CLEANUP_FINISHED_CHANNEL,
  azureCompatCleanupEvent,
  closedPrCleanupFinishedSchema,
} from "./closed-pr-cleanup-events.js";
import { azureClosedPrCleanupFinishedSchema } from "./azure-closed-pr-cleanup-events.js";

const base = { runId: "r1", parentWorkspaceId: "w1", profileId: "default", finishedAt: "2026-12-07T10:00:00.000Z" };
const result = { deleted: 1, skipped: [], errors: [] };

describe("closed PR cleanup events", () => {
  test("the generic channel is new and the Azure channel name is unchanged", () => {
    expect(CLOSED_PR_CLEANUP_FINISHED_CHANNEL).toBe("closed-pr-cleanup:finished");
    expect(AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL).toBe("azure:closed-pr-cleanup:finished");
  });

  test("the generic event names its provider and refuses an unknown one or a missing one", () => {
    for (const provider of ["azure-devops", "github", "gitlab"]) {
      expect(closedPrCleanupFinishedSchema.parse({ ...base, provider, result })).toMatchObject({ provider });
    }
    expect(() => closedPrCleanupFinishedSchema.parse({ ...base, provider: "bitbucket", result })).toThrow();
    expect(() => closedPrCleanupFinishedSchema.parse({ ...base, result })).toThrow();
    expect(() => closedPrCleanupFinishedSchema.parse({ ...base, provider: "gitlab", result, error: "x" })).toThrow();
    expect(closedPrCleanupFinishedSchema.parse({ ...base, provider: "gitlab", error: "boom" })).toMatchObject({
      error: "boom",
    });
  });

  test("an Azure run also yields the payload older clients' strict schema accepts", () => {
    const finished = closedPrCleanupFinishedSchema.parse({ ...base, provider: "azure-devops", result });
    const legacy = azureCompatCleanupEvent(finished);
    expect(legacy).toEqual({ ...base, result });
    expect(azureClosedPrCleanupFinishedSchema.parse(legacy)).toEqual(legacy);
    // Their strict schema would refuse the generic payload.
    expect(() => azureClosedPrCleanupFinishedSchema.parse(finished)).toThrow();
  });

  test("other providers emit no Azure-channel event", () => {
    expect(
      azureCompatCleanupEvent(closedPrCleanupFinishedSchema.parse({ ...base, provider: "gitlab", result })),
    ).toBeNull();
    expect(
      azureCompatCleanupEvent(closedPrCleanupFinishedSchema.parse({ ...base, provider: "github", error: "x" })),
    ).toBeNull();
  });
});
