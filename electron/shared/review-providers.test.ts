import { describe, expect, it } from "vitest";
import {
  REVIEW_PROVIDERS,
  REVIEW_PROVIDER_IDS,
  assertNever,
  isProviderInboxKind,
  providerFromCredentialSystem,
  providerFromPrKeyPrefix,
  providerFromResourceKey,
  providerFromSettingsKey,
  providerFromViewId,
  providerFromWorkspaceKind,
  requireReviewProvider,
  reviewProviderInfo,
} from "./review-providers.js";

const UNKNOWN_VALUES: unknown[] = ["", "bitbucket", "AZURE", "gitlab ", undefined, null, 0, {}, ["gitlab"]];

describe("review provider registry lookups", () => {
  it("never map an unknown value to a provider, Azure DevOps least of all", () => {
    for (const value of UNKNOWN_VALUES) {
      expect(providerFromWorkspaceKind(value)).toBeNull();
      expect(providerFromSettingsKey(value)).toBeNull();
      expect(providerFromCredentialSystem(value)).toBeNull();
      expect(providerFromResourceKey(value)).toBeNull();
      expect(providerFromViewId(value)).toBeNull();
      expect(providerFromPrKeyPrefix(value)).toBeNull();
      expect(reviewProviderInfo(value)).toBeNull();
      expect(isProviderInboxKind(value)).toBe(false);
    }
  });

  it("do not treat other workspace kinds as inboxes", () => {
    for (const kind of ["terminal", "task", "docker", "jira", "group", "automation"]) {
      expect(providerFromWorkspaceKind(kind)).toBeNull();
      expect(isProviderInboxKind(kind)).toBe(false);
    }
  });

  it("round-trip every registered provider through every vocabulary", () => {
    for (const id of REVIEW_PROVIDER_IDS) {
      const info = REVIEW_PROVIDERS[id];
      expect(providerFromWorkspaceKind(info.workspaceKind)).toBe(id);
      expect(providerFromSettingsKey(info.settingsKey)).toBe(id);
      expect(providerFromCredentialSystem(info.credentialSystem)).toBe(id);
      expect(providerFromResourceKey(info.inboxResourceKey)).toBe(id);
      expect(providerFromResourceKey(`${info.prResourcePrefix}conn:1:2`)).toBe(id);
      expect(providerFromViewId(`${info.viewPrefix}ws-1`)).toBe(id);
      expect(providerFromPrKeyPrefix(info.prResourcePrefix)).toBe(id);
      expect(isProviderInboxKind(info.workspaceKind)).toBe(true);
    }
    expect(providerFromWorkspaceKind("gitlab")).toBe("gitlab");
    expect(providerFromWorkspaceKind("azure")).toBe("azure-devops");
  });

  it("requireReviewProvider throws for an unknown provider instead of defaulting", () => {
    for (const value of UNKNOWN_VALUES) {
      expect(() => requireReviewProvider(value)).toThrow(/Unknown review provider/);
    }
    expect(requireReviewProvider("gitlab").id).toBe("gitlab");
  });

  it("assertNever throws", () => {
    expect(() => assertNever("x" as never)).toThrow(/Unhandled review provider/);
  });

  // Gitea readiness: a new provider must fill in every field, and must not collide with an existing one.
  it("every entry defines the same, complete set of fields", () => {
    const keys = (value: object) => Object.keys(value).sort();
    const reference = REVIEW_PROVIDERS[REVIEW_PROVIDER_IDS[0]];
    for (const id of REVIEW_PROVIDER_IDS) {
      const info = REVIEW_PROVIDERS[id];
      expect(info.id).toBe(id);
      expect(keys(info)).toEqual(keys(reference));
      expect(keys(info.capabilities)).toEqual(keys(reference.capabilities));
      for (const [key, value] of Object.entries(info)) {
        expect(value, `${id}.${key}`).not.toBeUndefined();
        expect(value, `${id}.${key}`).not.toBeNull();
        if (typeof value === "string") expect(value.length, `${id}.${key}`).toBeGreaterThan(0);
      }
      for (const [key, value] of Object.entries(info.capabilities))
        expect(typeof value, `${id}.${key}`).toBe("boolean");
      expect(Object.keys(info.terminalStates).length).toBeGreaterThan(0);
    }
  });

  it("keeps identifiers unique and prefix-free so a lookup by prefix cannot hit the wrong provider", () => {
    const infos = REVIEW_PROVIDER_IDS.map((id) => REVIEW_PROVIDERS[id]);
    for (const field of [
      "workspaceKind",
      "settingsKey",
      "credentialSystem",
      "label",
      "inboxResourceKey",
      "routePrefix",
    ] as const) {
      expect(new Set(infos.map((info) => info[field])).size, field).toBe(infos.length);
    }
    for (const field of ["viewPrefix", "prResourcePrefix"] as const) {
      for (const a of infos) {
        for (const b of infos) {
          if (a !== b) expect(b[field].startsWith(a[field]), `${a.id} / ${b.id} ${field}`).toBe(false);
        }
      }
    }
    expect(REVIEW_PROVIDER_IDS).toHaveLength(infos.length);
  });
});
