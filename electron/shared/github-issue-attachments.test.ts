import { describe, expect, test } from "vitest";
import {
  GH_CLI_INSTALL_URL,
  checkGitHubAttachmentFile,
  compareSemver,
  decodeGitHubTextFile,
  extractGitHubAttachmentReferences,
  formatGitHubTextFileBlock,
  githubUnattachableKind,
  formatAttachmentStep,
  githubCliHelp,
  parseAttachmentStep,
  parseGitHubAssetUrl,
  sniffGitHubAttachmentType,
} from "./github-issue-attachments.js";

const uuid = "0a1b2c3d-1111-4222-8333-444455556666";
const other = "9f8e7d6c-1111-4222-8333-444455556666";
const asset = (id: string, host = "github.com") => `https://${host}/user-attachments/assets/${id}`;

describe("file policy", () => {
  test("names, sizes and magic bytes", () => {
    expect(checkGitHubAttachmentFile("shot.PNG", 10)).toBeUndefined();
    expect(checkGitHubAttachmentFile("notes.txt", 10)?.code).toBe("type");
    expect(checkGitHubAttachmentFile("shot.png", 0)?.code).toBe("empty");
    expect(checkGitHubAttachmentFile("shot.png", 10 * 1024 * 1024 + 1)?.code).toBe("size");
    expect(checkGitHubAttachmentFile("clip.mp4", 50 * 1024 * 1024)).toBeUndefined();
    expect(checkGitHubAttachmentFile("clip.mp4", 101 * 1024 * 1024)?.code).toBe("size");
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
    expect(sniffGitHubAttachmentType(png)).toBe("png");
    expect(sniffGitHubAttachmentType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(sniffGitHubAttachmentType(new TextEncoder().encode("GIF89a...."))).toBe("gif");
    expect(sniffGitHubAttachmentType(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("webp");
    expect(sniffGitHubAttachmentType(new TextEncoder().encode("\0\0\0\x18ftypmp42"))).toBe("mp4");
    expect(sniffGitHubAttachmentType(new TextEncoder().encode("\0\0\0\x14ftypqt  "))).toBe("mov");
    expect(sniffGitHubAttachmentType(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe("webm");
    expect(sniffGitHubAttachmentType(new TextEncoder().encode('<?xml version="1.0"?>\n<svg xmlns="x"/>'))).toBe("svg");
    expect(sniffGitHubAttachmentType(new TextEncoder().encode("<html><svg></svg></html>"))).toBeUndefined();
    expect(sniffGitHubAttachmentType(new TextEncoder().encode("MZ executable"))).toBeUndefined();
  });
});

describe("files gh does not attach", () => {
  test("text files can go into the issue text, other files only on GitHub", () => {
    expect(githubUnattachableKind("shot.PNG")).toBeUndefined();
    expect(githubUnattachableKind("SETUP.md")).toBe("text");
    expect(githubUnattachableKind("build.log")).toBe("text");
    expect(githubUnattachableKind("data.csv")).toBe("text");
    expect(githubUnattachableKind("report.pdf")).toBe("other");
    expect(githubUnattachableKind("plan.docx")).toBe("other");
    expect(githubUnattachableKind("sheet.xlsx")).toBe("other");
    expect(githubUnattachableKind("Makefile")).toBe("other");
  });

  test("only UTF-8 text without NUL bytes is read as text", () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    expect(decodeGitHubTextFile(encode("\uFEFF# Title\nčeština"))).toBe("# Title\nčeština");
    expect(decodeGitHubTextFile(new Uint8Array([0x41, 0x00, 0x42]))).toBeUndefined();
    expect(decodeGitHubTextFile(new Uint8Array([0xff, 0xfe, 0x41]))).toBeUndefined();
  });

  test("a text file becomes a collapsed block that its own content can not close", () => {
    expect(formatGitHubTextFileBlock("SETUP.md", "# Setup\r\n\n```sh\nnpm ci\n```\n\n")).toBe(
      "<details>\n<summary>SETUP.md</summary>\n\n````markdown\n# Setup\n\n```sh\nnpm ci\n```\n````\n\n</details>",
    );
    expect(formatGitHubTextFileBlock("<a&b>.csv", "a,b")).toBe(
      "<details>\n<summary>&lt;a&amp;b&gt;.csv</summary>\n\n```csv\na,b\n```\n\n</details>",
    );
  });
});

describe("attachment references", () => {
  test("reads markdown images, bare links and img tags once each, on the issue's own host only", () => {
    const text = [
      `Look: ![login error](${asset(uuid)})`,
      `again ${asset(uuid)}`,
      `<img width="10" alt="second" src="${asset(other)}" />`,
      `![foreign](${asset("11111111-1111-4222-8333-444455556666", "evil.example")})`,
      `http://github.com/user-attachments/assets/${uuid}`,
      `${asset(uuid)}?jwt=abc`,
    ].join("\n");
    expect(extractGitHubAttachmentReferences(text, "github.com")).toEqual([
      { uuid, url: asset(uuid), alt: "login error", image: true },
      { uuid: other, url: asset(other), alt: "second", image: true },
    ]);
  });

  test("a bare link stays a link, and an image reference to the same asset wins", () => {
    expect(extractGitHubAttachmentReferences(`video\n${asset(uuid)}\n`, "github.com")).toEqual([
      { uuid, url: asset(uuid), alt: "", image: false },
    ]);
    expect(extractGitHubAttachmentReferences(`${asset(uuid)} ![x](${asset(uuid)})`, "github.com")[0]).toMatchObject({
      image: true,
      alt: "x",
    });
  });

  test("asset URLs are matched exactly", () => {
    expect(parseGitHubAssetUrl(asset(uuid.toUpperCase()), "github.com")?.uuid).toBe(uuid);
    for (const bad of [
      `${asset(uuid)}/x`,
      `${asset(uuid)}?a=1`,
      `${asset(uuid)}#frag`,
      `http://github.com/user-attachments/assets/${uuid}`,
      `https://user@github.com/user-attachments/assets/${uuid}`,
      `https://github.com.evil.example/user-attachments/assets/${uuid}`,
      "https://github.com/user-attachments/files/1/a.txt",
      "not a url",
    ])
      expect(parseGitHubAssetUrl(bad, "github.com")).toBeUndefined();
  });
});

describe("operation step", () => {
  test("round-trips progress with per-file letters", () => {
    expect(formatAttachmentStep(3, 4, ["uploaded", "failed"])).toBe("3/4 uf");
    expect(parseAttachmentStep("3/4 ufx")).toEqual({ current: 3, total: 4, done: ["uploaded", "failed", "uncertain"] });
    expect(parseAttachmentStep("1/2")).toEqual({ current: 1, total: 2, done: [] });
    expect(parseAttachmentStep("ready")).toBeUndefined();
  });
});

describe("help is written for the desktop's platform", () => {
  const base = { host: "github.com", minVersion: "2.99.0" };
  const commands = (platform: string, reason: Parameters<typeof githubCliHelp>[0]["reason"], extra = {}) =>
    githubCliHelp({ ...base, platform, reason, ...extra }).steps.map((step) => step.command ?? step.url);

  test("install", () => {
    expect(commands("darwin", "missing")).toEqual(["brew install gh", "gh auth login --hostname github.com"]);
    expect(commands("win32", "missing")).toEqual([
      "winget install --id GitHub.cli",
      "gh auth login --hostname github.com",
    ]);
    expect(commands("linux", "missing")).toEqual([GH_CLI_INSTALL_URL, "gh auth login --hostname github.com"]);
    for (const platform of ["win32", "linux"]) expect(commands(platform, "missing").join(" ")).not.toContain("brew");
    for (const platform of ["darwin", "linux"]) expect(commands(platform, "missing").join(" ")).not.toContain("winget");
  });

  test("too old, wrong account, not signed in, unsupported host", () => {
    expect(commands("darwin", "too-old", { version: "2.50.0" })).toEqual([undefined, "brew upgrade gh"]);
    expect(commands("win32", "too-old")).toContain("winget upgrade --id GitHub.cli");
    expect(commands("linux", "wrong-account", { ghLogin: "a", connectionLogin: "b" })).toEqual([
      "gh auth switch --hostname github.com --user b",
      "gh auth login --hostname github.com",
    ]);
    expect(
      githubCliHelp({ ...base, platform: "linux", reason: "wrong-account", ghLogin: "a", connectionLogin: "b" }).title,
    ).toBe("The GitHub CLI is signed in as a, but this connection uses b");
    expect(commands("linux", "not-logged-in")).toEqual(["gh auth login --hostname github.com"]);
    expect(githubCliHelp({ ...base, platform: "linux", reason: "unsupported-host" }).title).toContain("not available");
  });

  test("semver", () => {
    expect(compareSemver("2.103.3", "2.99.0")).toBe(1);
    expect(compareSemver("2.99.0", "2.99.0")).toBe(0);
    expect(compareSemver("2.98.9", "2.99.0")).toBe(-1);
  });
});
