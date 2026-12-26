import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = dirname(dirname(fileURLToPath(import.meta.url)));

/** These hide the browser's triangle and draw a chevron (or a menu button) of their own. */
const OWN_MARKER = [
  "account-disclosure",
  "git-view__repo-details",
  "github-inbox__saved-views",
  "jira-action-details",
  "jira-attachments",
  "jira-board-filter-details",
  "jira-board-options",
  "jira-board-status-details",
  "jira-detail-sidebar",
  "jira-extra-actions",
  "jira-header-search__more-menu",
  "jira-project-scope-picker",
  "mobile-tab__advanced",
  "mobile-tab__privacy",
  "review-tree-dir",
];

describe("expand/collapse markers", () => {
  it("use the shared chevron instead of the browser's triangle", () => {
    const offenders: string[] = [];
    for (const entry of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      // FileContextMenu's "Open Agent Here…" is a menu item, which shows no marker.
      if (!entry.endsWith(".vue") || entry.endsWith("FileContextMenu.vue")) continue;
      const source = readFileSync(join(src, entry), "utf8");
      const template = source
        .slice(source.indexOf("<template"), source.lastIndexOf("</template>"))
        .replace(/<!--[\s\S]*?-->/g, "");
      for (const [tag] of template.matchAll(/<details[\s>][\s\S]*?<summary/g)) {
        const classes = (/\sclass="([^"]*)"/.exec(tag)?.[1] ?? "").split(/\s+/);
        if (classes.includes("disclosure") || classes.some((name) => OWN_MARKER.includes(name))) continue;
        offenders.push(`${entry}: ${classes.join(" ") || "no class"}`);
      }
      if (/[▸▾▴]/.test(template)) offenders.push(`${entry}: a text triangle`);
    }
    expect(offenders).toEqual([]);
  });
});
