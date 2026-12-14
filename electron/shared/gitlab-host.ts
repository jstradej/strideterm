/**
 * The one parser of a GitLab connection's `hostUrl` (`https://gitlab.com`, `https://git.corp.example`,
 * `https://host/gitlab` for a relative-URL installation). State normalisation, git auth scopes, the token
 * page link and remote identity all read the host through this, so they agree on what the connection's
 * origin is. Pure; no I/O.
 */

export const GITLAB_DEFAULT_HOST_URL = "https://gitlab.com";

/** GitLab connection filters accept whole project or group paths. */
export function matchesGitLabProjectFilters(projectPath: string, filters: readonly string[] | undefined): boolean {
  if (!filters?.length) return true;
  if (!projectPath) return false;
  const project = projectPath.toLowerCase();
  return filters.some((filter) => {
    const path = filter
      .trim()
      .replace(/^\/+|\/+$/gu, "")
      .toLowerCase();
    return Boolean(path) && (project === path || project.startsWith(`${path}/`));
  });
}

export interface GitLabHostParts {
  /** Normalised instance root: scheme + host (+ port) + relative-URL prefix, no trailing slash. */
  hostUrl: string;
  /** `scheme://host[:port]`, the only origin a token or git auth header may be sent to. */
  origin: string;
  /** Host without port, lower-case. */
  host: string;
  /** Relative-URL prefix (`/gitlab`) or `""`. */
  pathPrefix: string;
  /** `<hostUrl>/api/v4`; always derived here, never trusted from storage or a request. */
  apiBaseUrl: string;
}

/**
 * Validate and normalise a GitLab host URL: http or https, a host, no credentials, no query, no
 * fragment; trailing slashes removed. `null` for anything else, so a caller can refuse it rather than
 * quietly fall back to another host (which would send the token there).
 */
export function parseGitLabHostUrl(value: unknown): GitLabHostParts | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw || /[?#]/u.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!url.hostname || url.username || url.password || url.search || url.hash) return null;
  const pathPrefix = url.pathname.replace(/\/+$/u, "");
  const hostUrl = `${url.origin}${pathPrefix}`;
  return {
    hostUrl,
    origin: url.origin,
    host: url.hostname.toLowerCase(),
    pathPrefix,
    apiBaseUrl: `${hostUrl}/api/v4`,
  };
}

/**
 * `<host>/-/user_settings/personal_access_tokens`: where a user creates a PAT. `undefined` for a host URL
 * that does not validate (no guessed host). The path is unverified on every GitLab version; older ones
 * use `/-/profile/personal_access_tokens` (plan §14).
 */
export function gitlabTokenPage(hostUrl: unknown): string | undefined {
  const parts = parseGitLabHostUrl(hostUrl);
  return parts ? `${parts.hostUrl}/-/user_settings/personal_access_tokens` : undefined;
}
