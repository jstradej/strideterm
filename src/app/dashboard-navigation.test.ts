import { describe, expect, test } from "vitest";
import { leavesDashboard } from "./dashboard-navigation.js";

const workspaces = [{ id: "a" }, { id: "b" }];
const at = (workspaceId: string, profileId: string | null = "default") => ({ workspaceId, profileId });

describe("leavesDashboard", () => {
  test("switching to another workspace is a visit", () => {
    expect(leavesDashboard(at("a"), at("b"), workspaces)).toBe(true);
  });

  test("startup, profile switches and replacing a deleted workspace are not", () => {
    expect(leavesDashboard(at(""), at("a"), workspaces)).toBe(false);
    expect(leavesDashboard(at("a"), at("b", "work"), workspaces)).toBe(false);
    expect(leavesDashboard(at("deleted"), at("a"), workspaces)).toBe(false);
    expect(leavesDashboard(at("a"), at(""), workspaces)).toBe(false);
  });
});
