import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("the release verifier reads the update YAML and checks the artifact checksum", () => {
  const script = fileURLToPath(new URL("./verify-release-updates.mjs", import.meta.url));
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const cwd = mkdtempSync(path.join(os.tmpdir(), "release-check-"));
  const release = path.join(cwd, "release");
  try {
    mkdirSync(release);
    const manifest =
      process.platform === "win32"
        ? "latest.yml"
        : process.platform === "darwin"
          ? "latest-mac.yml"
          : "latest-linux.yml";
    const assets =
      process.platform === "win32"
        ? [`strIDEterm-Setup-${version}.exe`]
        : process.platform === "darwin"
          ? ["arm64", "x64"].map((arch) => `strIDEterm-${version}-mac-${arch}.zip`)
          : [`strIDEterm-${version}.AppImage`];
    if (process.platform === "win32") {
      const resources = path.join(release, "win-unpacked", "resources");
      mkdirSync(resources, { recursive: true });
      writeFileSync(path.join(resources, "app-update.yml"), "publisherName: Test Publisher\n");
    }
    const files = assets.map((url) => {
      writeFileSync(path.join(release, url), url);
      return `  - url: ${url}\n    sha512: ${createHash("sha512").update(url).digest("base64")}\n`;
    });
    writeFileSync(path.join(release, manifest), `version: ${version}\nfiles:\n${files.join("")}`);
    const verify = () =>
      execFileSync(process.execPath, [script], {
        cwd,
        encoding: "utf8",
        stdio: "pipe",
        env: {
          ...process.env,
          GITHUB_REF_NAME: `v${version}`,
          CSC_LINK: "test",
          CSC_KEY_PASSWORD: "test",
          APPLE_ID: "test",
          APPLE_APP_SPECIFIC_PASSWORD: "test",
          APPLE_TEAM_ID: "test",
        },
      });
    expect(verify()).toContain(`Verified ${manifest}`);
    writeFileSync(path.join(release, assets[0]!), "changed");
    expect(verify).toThrow(/Update checksum mismatch/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
