import { assertNever, type ReviewWorkspaceKind } from "../../shared/review-providers.js";
/** Workspace-kind vocabulary of the repository provider (`azure` is Azure DevOps). */
export type JiraTaskRepoProvider = ReviewWorkspaceKind;

function cleanPath(value: string): string[] {
  return value
    .split("/")
    .filter(Boolean)
    .map((part) => decodeURIComponent(part))
    .filter((part) => part !== "_git" && part !== "v3")
    .map((part) => part.replace(/\.git$/i, "").toLowerCase());
}

interface ParsedRemote {
  host: string;
  path: string[];
  user?: string;
  /** scp-like or `ssh://`; an `https://` remote may carry a relative-URL prefix an SSH one does not. */
  ssh: boolean;
  /** Path segments with their original case (GitLab paths are case-sensitive). */
  rawPath: string[];
}

function rawSegments(value: string): string[] {
  const parts = value
    .split("/")
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        // A malformed escape (`%zz`) in a remote must not throw out of parsing: keep the segment as written.
        return part;
      }
    });
  if (parts.length) parts[parts.length - 1] = parts[parts.length - 1].replace(/\.git$/i, "");
  return parts;
}

function parseRemote(value: string): ParsedRemote | null {
  const input = value.trim();
  const colon = input.indexOf(":");
  const slashSlash = input.indexOf("://");
  if (colon > 0 && slashSlash !== colon) {
    const authority = input.slice(0, colon);
    const rawPath = input.slice(colon + 1);
    const at = authority.lastIndexOf("@");
    const user = at >= 0 ? authority.slice(0, at) : undefined;
    const host = at >= 0 ? authority.slice(at + 1) : authority;
    if (host && rawPath && !host.includes("/") && !host.includes(":"))
      return { host: host.toLowerCase(), path: cleanPath(rawPath), rawPath: rawSegments(rawPath), user, ssh: true };
  }
  try {
    const url = new URL(input);
    if (!/^https?:$|^ssh:$/.test(url.protocol) || url.password) return null;
    return {
      host: url.hostname.toLowerCase(),
      path: cleanPath(url.pathname),
      rawPath: rawSegments(url.pathname),
      user: url.username || undefined,
      ssh: url.protocol === "ssh:",
    };
  } catch {
    return null;
  }
}

/** What the GitLab connection knows and a bare remote URL does not (plan §5.12). */
export interface GitLabRepoIdentityOptions {
  /** Relative-URL prefix of the instance (`/gitlab`), present in HTTPS remotes only. */
  pathPrefix?: string;
  /** SSH host of the instance when it differs from the web host. */
  sshHost?: string;
  /** Web host of the connection (`hostUrl`); an SSH remote on `sshHost` is mapped onto it. */
  host?: string;
}

/**
 * GitLab: the host (case-insensitive) and the whole path, of any depth, without `.git` (case-sensitive).
 * The numeric project id is the real identity; callers that can reach the API check it before trusting this.
 */
function sameGitLabRepository(
  left: ParsedRemote,
  right: ParsedRemote,
  options: GitLabRepoIdentityOptions | undefined,
): boolean {
  const prefix = (options?.pathPrefix ?? "").split("/").filter(Boolean);
  const normalize = (remote: ParsedRemote): { host: string; path: string[] } => {
    let host = remote.host;
    let path = remote.rawPath;
    if (remote.ssh) {
      if (options?.sshHost && options.host && host === options.sshHost.toLowerCase()) host = options.host.toLowerCase();
    } else if (prefix.length && prefix.every((segment, index) => path[index] === segment)) {
      path = path.slice(prefix.length);
    }
    return { host, path };
  };
  const a = normalize(left);
  const b = normalize(right);
  return a.path.length >= 2 && a.host === b.host && a.path.join("/") === b.path.join("/");
}

/** Compare repository identity across supported HTTPS and SSH clone URL forms. */
export function sameProviderRepository(
  provider: JiraTaskRepoProvider,
  expected: string,
  actual: string,
  gitlab?: GitLabRepoIdentityOptions,
): boolean {
  const left = parseRemote(expected);
  const right = parseRemote(actual);
  if (!left || !right) return false;
  switch (provider) {
    case "gitea":
    case "gitlab":
      return sameGitLabRepository(left, right, gitlab);
    case "github": {
      const canonicalHost = (host: string) => (host === "ssh.github.com" ? "github.com" : host);
      return (
        canonicalHost(left.host) === canonicalHost(right.host) &&
        left.path.length === 2 &&
        right.path.length === 2 &&
        left.path.join("/") === right.path.join("/")
      );
    }
    case "azure":
      return sameAzureRepository(left, right);
    default:
      return assertNever(provider);
  }
}

function sameAzureRepository(left: ParsedRemote, right: ParsedRemote): boolean {
  const azure = (remote: ParsedRemote): string | null => {
    const p = remote.path;
    if (remote.host === "ssh.dev.azure.com" && p.length === 3) return `${p[0]}/${p[1]}/${p[2]}`;
    if (remote.host === "dev.azure.com" && p.length >= 3) return `${p[0]}/${p[1]}/${p[p.length - 1]}`;
    if (remote.host.endsWith(".visualstudio.com") && p.length >= 2) {
      const org = remote.user || remote.host.slice(0, -".visualstudio.com".length);
      return `${org}/${p[0]}/${p[p.length - 1]}`;
    }
    return null;
  };
  return azure(left) !== null && azure(left) === azure(right);
}
