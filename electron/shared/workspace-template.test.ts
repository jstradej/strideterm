import { describe, expect, it } from "vitest";
import { createWorkspaceTemplate, parseWorkspaceTemplate, readWorkspaceTemplates, sanitizeTemplateCommand, workspaceTemplateStorageKey, writeWorkspaceTemplates } from "./workspace-template.js";

describe("workspace templates", () => {
  it("keeps tab labels, commands, layout, icon and color, but drops paths and integration fields", () => {
    const template = createWorkspaceTemplate({
      kind: "terminal", name: "Project", icon: "🚀", color: "#123456", cwd: "/Users/alice/private",
      connectionId: "ssh-account", githubMcpEnabled: true, profileId: "profile-a", splitLayout: "cols",
      splitViewIds: ["terminal:a"], panels: [{ id: "a", title: "Tests", command: "npm test", cwd: "/secret" }],
    });
    expect(template.panels).toEqual([{ title: "Tests", command: "npm test" }]);
    expect(template).not.toHaveProperty("cwd");
    expect(template).not.toHaveProperty("connectionId");
    expect(template).not.toHaveProperty("profileId");
    expect(template.unsupported).toContain("Starting directory (choose one when creating the workspace)");
  });

  it("redacts inline credentials and does not restore injected fields on import", () => {
    const command = "API_TOKEN=abcd npm run build && curl https://alice:pw@example.com";
    const parsed = parseWorkspaceTemplate(JSON.stringify({ version: 1, name: "X", panels: [{ title: "Run", command, cwd: "/private" }], cwd: "/private", env: { TOKEN: "secret" } }));
    expect(parsed.panels[0]?.command).not.toContain("abcd");
    expect(parsed.panels[0]?.command).not.toContain("alice:pw");
    expect(parsed.panels[0]).not.toHaveProperty("cwd");
    expect(parsed).not.toHaveProperty("env");
  });

  it("rejects unsupported versions and caps hostile data", () => {
    expect(() => parseWorkspaceTemplate({ version: 9, panels: [] })).toThrow("Unsupported");
    expect(sanitizeTemplateCommand("x".repeat(5000))).toHaveLength(4000);
    expect(() => parseWorkspaceTemplate({ version: 1, panels: Array(33).fill({}) })).toThrow("Unsupported");
  });

  it("keeps local templates scoped to both profile and host and ignores corrupt entries", () => {
    const records = new Map<string, string>();
    const storage = { getItem: (key: string) => records.get(key) ?? null, setItem: (key: string, value: string) => records.set(key, value) };
    const template = createWorkspaceTemplate({ name: "Local", panels: [] });
    writeWorkspaceTemplates(storage, "profile-a", "host-a", [template]);
    expect(readWorkspaceTemplates(storage, "profile-a", "host-a")).toHaveLength(1);
    expect(readWorkspaceTemplates(storage, "profile-b", "host-a")).toEqual([]);
    expect(readWorkspaceTemplates(storage, "profile-a", "host-b")).toEqual([]);
    expect(workspaceTemplateStorageKey("profile/a", "host/a")).toContain("host%2Fa");
    records.set(workspaceTemplateStorageKey("profile-a", "host-a"), '[{"version":99}]');
    expect(readWorkspaceTemplates(storage, "profile-a", "host-a")).toEqual([]);
  });
});
