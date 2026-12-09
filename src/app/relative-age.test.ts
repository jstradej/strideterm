import { describe, expect, test } from "vitest";
import { formatExactTime, formatRelativeAgeLong } from "./relative-age.js";

describe("formatRelativeAgeLong", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  test.each([
    ["2026-12-10T11:59:40Z", "just now"],
    ["2026-12-10T11:55:00Z", "5 minutes ago"],
    ["2026-12-10T09:00:00Z", "3 hours ago"],
    ["2026-12-09T12:00:00Z", "yesterday"],
    ["2026-12-06T12:00:00Z", "4 days ago"],
    ["2026-11-19T12:00:00Z", "3 weeks ago"],
  ])("reads %s as %s", (iso, expected) => {
    expect(formatRelativeAgeLong(iso, now)).toBe(expected);
  });

  test("gives a date with the year after about two months, and nothing for a bad timestamp", () => {
    expect(formatRelativeAgeLong("2026-03-01T09:00:00Z", now)).toContain("2026");
    expect(formatRelativeAgeLong("not a date", now)).toBe("");
    expect(formatRelativeAgeLong(undefined, now)).toBe("");
    expect(formatExactTime("not a date")).toBe("");
  });
});
