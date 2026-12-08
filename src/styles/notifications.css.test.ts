import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REVIEW_PROVIDERS } from "../../electron/shared/review-providers.js";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "notifications.css"), "utf8");

describe("notifications.css GitLab accent", () => {
  it("defines --review-gitlab as the registry colour and uses the variable, not the literal", () => {
    const declared = /--review-gitlab:\s*(#[0-9a-fA-F]{6})/.exec(css)?.[1] ?? "";
    expect(declared.toLowerCase()).toBe(REVIEW_PROVIDERS.gitlab.color.toLowerCase());
    expect(css.match(/#fc6d26/gi)).toHaveLength(1);
    expect(css).toContain("border-left-color: var(--review-gitlab)");
    expect(css).not.toContain("provider-badge--gitlab");
  });
});
