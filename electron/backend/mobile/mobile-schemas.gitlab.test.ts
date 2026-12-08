import { describe, expect, test } from "vitest";
import {
  MOBILE_NOTIFICATION_FEATURES,
  NotificationFeaturesPayloadSchema,
  NotificationPayloadSchema,
  ReviewStartPayloadSchema,
} from "./mobile-schemas.js";
import { REVIEW_PROVIDER_IDS } from "../../shared/review-providers.js";

const notification = { kind: "general", title: "t", body: "b", actions: [], isTest: false };

describe("mobile schemas know GitLab", () => {
  test("review.start accepts every registry provider and nothing else", () => {
    for (const provider of REVIEW_PROVIDER_IDS)
      expect(ReviewStartPayloadSchema.safeParse({ provider, prKey: "c:1:2" }).success).toBe(true);
    expect(ReviewStartPayloadSchema.safeParse({ provider: "bitbucket", prKey: "c:1:2" }).success).toBe(false);
  });

  test("a notification may name the gitlab provider and carry a discussion note target", () => {
    expect(NotificationPayloadSchema.safeParse({ ...notification, provider: "gitlab" }).success).toBe(true);
    expect(
      NotificationPayloadSchema.safeParse({
        ...notification,
        provider: "gitlab",
        commentTarget: { kind: "gitlab-discussion-note", discussionId: "d", noteId: "1" },
      }).success,
    ).toBe(true);
    expect(
      NotificationPayloadSchema.safeParse({
        ...notification,
        commentTarget: { kind: "gitlab-discussion-note", discussionId: "d" },
      }).success,
    ).toBe(false);
  });

  test("the GitLab feature can be announced", () => {
    expect(MOBILE_NOTIFICATION_FEATURES).toContain("review-provider-gitlab-v1");
    expect(
      NotificationFeaturesPayloadSchema.safeParse({ supportedFeatures: ["review-provider-gitlab-v1"] }).success,
    ).toBe(true);
  });
});
