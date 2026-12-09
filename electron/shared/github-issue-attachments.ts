/**
 * GitHub issue attachments.
 *
 * Uploads go through the user's own `gh` CLI login (`gh issue edit --attach`), never through strIDEterm's stored
 * token. This module holds the parts the runtime and the renderer share: limits, the file-type policy (extension
 * and magic bytes), the typed results, the step string an upload operation reports, the reader of attachment
 * references in issue text, and the OS-specific help for a missing or unsuitable `gh`.
 */

export const GH_CLI_MIN_VERSION = "2.99.0";
export const GITHUB_ATTACHMENT_MAX_FILES = 10;
export const GITHUB_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** GitHub allows 100 MB on paid plans and 10 MB on Free; the plan is not known here, so GitHub has the last word. */
export const GITHUB_VIDEO_MAX_BYTES = 100 * 1024 * 1024;
/** One request carries every file, so this bounds the memory one upload can take. */
export const GITHUB_ATTACHMENT_MAX_TOTAL_BYTES = 120 * 1024 * 1024;
/** Inline display only fetches images up to this size. */
export const GITHUB_ATTACHMENT_FETCH_MAX_BYTES = GITHUB_IMAGE_MAX_BYTES;

export type GitHubAttachmentType = "png" | "jpeg" | "gif" | "webp" | "svg" | "mp4" | "mov" | "webm";
export type GitHubAttachmentKind = "image" | "video";

const typeByExtension: Record<string, GitHubAttachmentType> = {
  png: "png",
  jpg: "jpeg",
  jpeg: "jpeg",
  gif: "gif",
  webp: "webp",
  svg: "svg",
  mp4: "mp4",
  mov: "mov",
  webm: "webm",
};

export const githubAttachmentTypeInfo: Record<
  GitHubAttachmentType,
  { kind: GitHubAttachmentKind; mime: string; extension: string }
> = {
  png: { kind: "image", mime: "image/png", extension: "png" },
  jpeg: { kind: "image", mime: "image/jpeg", extension: "jpg" },
  gif: { kind: "image", mime: "image/gif", extension: "gif" },
  webp: { kind: "image", mime: "image/webp", extension: "webp" },
  svg: { kind: "image", mime: "image/svg+xml", extension: "svg" },
  mp4: { kind: "video", mime: "video/mp4", extension: "mp4" },
  mov: { kind: "video", mime: "video/quicktime", extension: "mov" },
  webm: { kind: "video", mime: "video/webm", extension: "webm" },
};

export const GITHUB_ATTACHMENT_TYPES_LABEL = "PNG, JPEG, GIF, WebP, SVG, MP4, MOV, WebM";

export function githubAttachmentTypeOfName(name: string): GitHubAttachmentType | undefined {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return undefined;
  const extension = name.slice(dot + 1).toLowerCase();
  return Object.hasOwn(typeByExtension, extension) ? typeByExtension[extension] : undefined;
}

/**
 * Files `gh` will not attach (it takes images and videos only, and GitHub's API has no other upload). A text file
 * can go into the issue text instead; anything else has to be added on GitHub's web page.
 */
const textExtensions = new Set([
  "md",
  "markdown",
  "txt",
  "text",
  "log",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "xml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "properties",
  "sql",
  "diff",
  "patch",
  "sh",
  "ps1",
  "bat",
  "py",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "java",
  "kt",
  "cs",
  "go",
  "rs",
  "rb",
  "php",
  "c",
  "h",
  "cpp",
  "hpp",
  "css",
  "scss",
  "html",
  "vue",
  "dockerfile",
  "gradle",
]);

/** The code-fence language for a text file's extension, where GitHub knows a better name than the extension. */
const fenceLanguage: Record<string, string> = {
  md: "markdown",
  txt: "text",
  text: "text",
  log: "text",
  yml: "yaml",
  sh: "shell",
  ps1: "powershell",
  py: "python",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  kt: "kotlin",
  cs: "csharp",
  rs: "rust",
  rb: "ruby",
  h: "c",
  hpp: "cpp",
};

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** `text`: offer to put the content into the issue text. `other`: only GitHub's web page can attach it. */
export function githubUnattachableKind(name: string): "text" | "other" | undefined {
  if (githubAttachmentTypeOfName(name)) return undefined;
  return textExtensions.has(extensionOf(name)) ? "text" : "other";
}

/** Text that came out of a file is only put into an issue when it is really text: no NUL, no undecodable bytes. */
export function decodeGitHubTextFile(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    return undefined;
  }
}

/**
 * A text file as a collapsed block in issue Markdown: the file name as the summary and the content in a code fence
 * longer than any run of backticks inside it, so nothing in the file can close the block early.
 */
export function formatGitHubTextFileBlock(name: string, text: string): string {
  const longestRun = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const extension = extensionOf(name);
  const language = fenceLanguage[extension] ?? (textExtensions.has(extension) ? extension : "");
  const summary = name.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const body = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  return `<details>\n<summary>${summary}</summary>\n\n${fence}${language}\n${body}\n${fence}\n\n</details>`;
}

export function githubAttachmentMaxBytes(type: GitHubAttachmentType): number {
  return githubAttachmentTypeInfo[type].kind === "video" ? GITHUB_VIDEO_MAX_BYTES : GITHUB_IMAGE_MAX_BYTES;
}

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  let text = "";
  for (let index = start; index < Math.min(end, bytes.length); index += 1) text += String.fromCharCode(bytes[index]!);
  return text;
}

/** What the first bytes say a file is. SVG is text, so it is recognised by its root element. */
export function sniffGitHubAttachmentType(bytes: Uint8Array): GitHubAttachmentType | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "jpeg";
  const head = ascii(bytes, 0, 6);
  if (head === "GIF87a" || head === "GIF89a") return "gif";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "webp";
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return "webm";
  if (ascii(bytes, 4, 8) === "ftyp") return ascii(bytes, 8, 12) === "qt  " ? "mov" : "mp4";
  const text = ascii(bytes, 0, 4096).replace(/^\uFEFF/, "");
  // eslint-disable-next-line security/detect-unsafe-regex -- the text is capped at 4096 characters
  if (/^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(text)) return "svg";
  return undefined;
}

export type GitHubAttachmentFileProblem =
  | { code: "type"; message: string }
  | { code: "size"; message: string }
  | { code: "empty"; message: string }
  | { code: "content"; message: string };

export function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round((bytes / 1024) * 10) / 10} KB`;
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/** The checks that need no bytes: a name's type and a size. The runtime repeats them and adds the magic bytes. */
export function checkGitHubAttachmentFile(name: string, size: number): GitHubAttachmentFileProblem | undefined {
  const type = githubAttachmentTypeOfName(name);
  if (!type) return { code: "type", message: `Not a supported type. Use ${GITHUB_ATTACHMENT_TYPES_LABEL}.` };
  if (size < 1) return { code: "empty", message: "The file is empty." };
  const max = githubAttachmentMaxBytes(type);
  if (size > max)
    return {
      code: "size",
      message: `Too large (${formatAttachmentBytes(size)}). ${githubAttachmentTypeInfo[type].kind === "video" ? "Videos" : "Images"} can be up to ${formatAttachmentBytes(max)}.`,
    };
  return undefined;
}

export type GitHubCliReason =
  "ok" | "missing" | "too-old" | "not-logged-in" | "wrong-account" | "unsupported-host" | "check-failed";

export interface GitHubCliStatus {
  ok: boolean;
  reason: GitHubCliReason;
  /** The DESKTOP's platform: the help must match the machine that runs `gh`, not the phone showing it. */
  platform: string;
  host: string;
  minVersion: string;
  version?: string;
  /** The account `gh` is signed in as for this host. */
  ghLogin?: string;
  /** The account of the strIDEterm connection. */
  connectionLogin?: string;
  /** A short, redacted note for `check-failed`. */
  detail?: string;
}

export type GitHubAttachmentFileState = "uploaded" | "failed" | "uncertain";

export interface GitHubAttachmentFileResult {
  name: string;
  state: GitHubAttachmentFileState;
  message?: string;
}

/** The result of an upload operation. Per-file failures are data, so the operation itself still succeeds. */
export interface GitHubAttachmentsOperationResult {
  repository: string;
  issueNumber: number;
  files: GitHubAttachmentFileResult[];
}

export const OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS = "github-issue-attachments";

const stepCodes: Record<GitHubAttachmentFileState, string> = { uploaded: "u", failed: "f", uncertain: "x" };

/**
 * The operation's `step` while it runs: `<current>/<total>` and one letter per finished file
 * (`u` uploaded, `f` failed, `x` uncertain), so the form can show exact per-file progress from the state payload.
 */
export function formatAttachmentStep(current: number, total: number, done: GitHubAttachmentFileState[]): string {
  return `${current}/${total} ${done.map((state) => stepCodes[state]).join("")}`.trim();
}

export function parseAttachmentStep(
  step: string,
): { current: number; total: number; done: GitHubAttachmentFileState[] } | undefined {
  // eslint-disable-next-line security/detect-unsafe-regex -- one optional group, step strings are short
  const match = /^(\d+)\/(\d+)(?: ([ufx]*))?$/.exec(step);
  if (!match) return undefined;
  const states = Object.fromEntries(Object.entries(stepCodes).map(([state, code]) => [code, state])) as Record<
    string,
    GitHubAttachmentFileState
  >;
  return {
    current: Number(match[1]),
    total: Number(match[2]),
    done: [...(match[3] ?? "")].map((code) => states[code]!),
  };
}

export type GitHubIssueAttachmentError =
  "not-referenced" | "not-image" | "too-large" | "not-found" | "forbidden" | "unavailable";

export type GitHubIssueAttachmentResult =
  | { state: "ok"; contentType: string; size: number; data: string }
  | { state: "error"; code: GitHubIssueAttachmentError; message: string };

export const githubAttachmentAssetPath =
  /^\/user-attachments\/assets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** The uuid of `https://<host>/user-attachments/assets/<uuid>`, or undefined for any other URL. */
export function parseGitHubAssetUrl(value: string, webHost: string): { uuid: string; url: string } | undefined {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.host.toLowerCase() !== webHost.toLowerCase() ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return undefined;
  const match = githubAttachmentAssetPath.exec(url.pathname);
  return match
    ? { uuid: match[1]!.toLowerCase(), url: `https://${url.host}/user-attachments/assets/${match[1]!.toLowerCase()}` }
    : undefined;
}

export interface GitHubAttachmentReference {
  uuid: string;
  /** The asset URL on the issue's own host. */
  url: string;
  alt: string;
  /** An image reference (`![](…)` or `<img>`) may be shown as a thumbnail; a bare link may be a video or any file. */
  image: boolean;
}

/**
 * Every `…/user-attachments/assets/<uuid>` an issue body or comment points at, once each, in order. Only the
 * issue's own host counts. Markdown images and `<img>` tags are image references, a bare link is not.
 */
export function extractGitHubAttachmentReferences(text: string, webHost: string): GitHubAttachmentReference[] {
  const found = new Map<string, GitHubAttachmentReference>();
  const add = (raw: string, alt: string, image: boolean) => {
    const parsed = parseGitHubAssetUrl(raw.trim(), webHost);
    if (!parsed) return;
    const previous = found.get(parsed.uuid);
    if (previous) {
      if (image && !previous.image) found.set(parsed.uuid, { ...previous, image: true, alt: alt || previous.alt });
      return;
    }
    found.set(parsed.uuid, { uuid: parsed.uuid, url: parsed.url, alt, image });
  };
  const candidates: Array<{ index: number; raw: string; alt: string; image: boolean }> = [];
  // eslint-disable-next-line security/detect-unsafe-regex -- classes exclude the delimiters, so no backtracking blow-up
  for (const match of text.matchAll(/!\[([^\]\n]*)\]\(\s*<?(https:\/\/[^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/g))
    candidates.push({ index: match.index!, raw: match[2]!, alt: match[1]!, image: true });
  for (const match of text.matchAll(/<img\b[^>]*>/gi)) {
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(match[0]);
    const alt = /\balt\s*=\s*["']([^"']*)["']/i.exec(match[0]);
    if (src) candidates.push({ index: match.index!, raw: src[1]!, alt: alt?.[1] ?? "", image: true });
  }
  for (const match of text.matchAll(/https:\/\/[^\s<>"')\]]+/g))
    candidates.push({ index: match.index!, raw: match[0], alt: "", image: false });
  for (const candidate of candidates.sort((a, b) => a.index - b.index || Number(b.image) - Number(a.image)))
    add(candidate.raw, candidate.alt.trim().slice(0, 200), candidate.image);
  return [...found.values()];
}

export type GitHubCliHelpStep = { text: string; command?: string; url?: string };

export interface GitHubCliHelp {
  title: string;
  steps: GitHubCliHelpStep[];
}

export const GH_CLI_INSTALL_URL = "https://github.com/cli/cli#installation";
export const GH_CLI_HOME_URL = "https://cli.github.com/";

/** What to do about `reason`, written for the platform of the machine that runs `gh`. */
export function githubCliHelp(
  status: Pick<
    GitHubCliStatus,
    "reason" | "platform" | "host" | "minVersion" | "ghLogin" | "connectionLogin" | "version"
  >,
): GitHubCliHelp {
  const install: GitHubCliHelpStep =
    status.platform === "darwin"
      ? { text: "Install it with Homebrew:", command: "brew install gh" }
      : status.platform === "win32"
        ? { text: "Install it with winget:", command: "winget install --id GitHub.cli" }
        : { text: "Install it from the official instructions for your distribution:", url: GH_CLI_INSTALL_URL };
  const upgrade: GitHubCliHelpStep =
    status.platform === "darwin"
      ? { text: "Update it with Homebrew:", command: "brew upgrade gh" }
      : status.platform === "win32"
        ? { text: "Update it with winget:", command: "winget upgrade --id GitHub.cli" }
        : { text: "Update it with your package manager, or see the official instructions:", url: GH_CLI_INSTALL_URL };
  const login: GitHubCliHelpStep = {
    text: `Sign in to ${status.host}:`,
    command: `gh auth login --hostname ${status.host}`,
  };
  switch (status.reason) {
    case "missing":
      return { title: "The GitHub CLI (gh) is not installed", steps: [install, login] };
    case "too-old":
      return {
        title: `The GitHub CLI ${status.version ?? ""} is too old`.replace("  ", " "),
        steps: [{ text: `Attachments need gh ${status.minVersion} or newer.` }, upgrade],
      };
    case "not-logged-in":
      return { title: `The GitHub CLI is not signed in to ${status.host}`, steps: [login] };
    case "wrong-account": {
      // Only a plain login is put into a command the user copies.
      const wanted = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/.test(status.connectionLogin ?? "")
        ? status.connectionLogin
        : undefined;
      return {
        title: `The GitHub CLI is signed in as ${status.ghLogin ?? "another account"}, but this connection uses ${wanted ?? "a different account"}`,
        steps: [
          {
            text: wanted
              ? `If ${wanted} is already signed in to gh, switch to it:`
              : "If the connection's account is already signed in to gh, switch to it:",
            command: `gh auth switch --hostname ${status.host}${wanted ? ` --user ${wanted}` : ""}`,
          },
          {
            text: wanted ? `Otherwise sign in as ${wanted}:` : "Otherwise sign in with the connection's account:",
            command: `gh auth login --hostname ${status.host}`,
          },
        ],
      };
    }
    case "unsupported-host":
      return {
        title: "Attachments are not available on this GitHub host",
        steps: [{ text: "The GitHub CLI can upload attachments to github.com only, not to GitHub Enterprise Server." }],
      };
    case "check-failed":
      return {
        title: "The GitHub CLI could not be checked",
        steps: [{ text: "Check that gh runs in a terminal on this computer, then check again." }],
      };
    default:
      return { title: "", steps: [] };
  }
}

/** `2.103.3` style comparison; a version with fewer parts counts missing parts as 0. */
export function compareSemver(left: string, right: string): number {
  const parts = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference < 0 ? -1 : 1;
  }
  return 0;
}
