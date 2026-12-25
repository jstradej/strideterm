import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REVIEW_PROVIDERS } from "../../electron/shared/review-providers.js";
import { readStyleFamily } from "../../test/helpers/source-family.js";

const css = readStyleFamily(dirname(fileURLToPath(import.meta.url)), "notifications", 1);

describe("notifications.css GitLab accent", () => {
  it("defines --review-gitlab as the registry colour and uses the variable, not the literal", () => {
    const declared = /--review-gitlab:\s*(#[0-9a-fA-F]{6})/.exec(css)?.[1] ?? "";
    expect(declared.toLowerCase()).toBe(REVIEW_PROVIDERS.gitlab.color.toLowerCase());
    expect(css.match(/#fc6d26/gi)).toHaveLength(1);
    expect(css).toContain("border-left-color: var(--review-gitlab)");
    expect(css).not.toContain("provider-badge--gitlab");
  });
});

describe("notifications.css inbox hierarchy", () => {
  it("keeps Activity quiet and styles reachable section disclosure controls", () => {
    expect(css).toContain(".notification-inbox__section--activity");
    expect(css).toContain(".notification-inbox__section--review");
    expect(css).toContain(".notification-inbox__queue-controls");
    expect(css).toContain(".notification-inbox__disclosure:focus-visible");
    expect(css).toContain(".notification-inbox__more:focus-visible");
    expect(css).toContain(".notification-item--activity.notification-item--review");
    expect(css).toContain(".notification-item__failure");
    expect(css).toContain(".quick-action:focus-visible");
    expect(css).toContain("border-left-color: transparent");
  });

  it("keeps collapsed Snoozed reminders compact and usable at narrow dock widths", () => {
    expect(css).toContain(".notification-snoozed-item");
    expect(css).toContain(".notification-snoozed-item__reminder");
    expect(css).toContain(".notification-snoozed-item__restore");
    expect(css).toContain("@container notif-dock (max-width: 260px)");
  });
});
