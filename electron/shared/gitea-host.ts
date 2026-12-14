const REPOSITORY_PART = /^(?!\.{1,2}$)[a-z0-9_.-]+$/iu;

export interface GiteaHost {
  hostUrl: string;
  origin: string;
  pathPrefix: string;
  apiBaseUrl: string;
}

/** Gitea can run below a reverse proxy path, for example https://example.com/git. */
export function parseGiteaHost(value: unknown): GiteaHost | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!/^https?:\/\/[^/]/iu.test(raw) || /[?#\\\s\u0000-\u001f]/u.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password || !url.hostname) return null;
    const pathPrefix = url.pathname.replace(/\/+$/u, "");
    if (/%(?:2f|5c)/iu.test(pathPrefix)) return null;
    const hostUrl = `${url.origin}${pathPrefix}`;
    return { hostUrl, origin: url.origin, pathPrefix, apiBaseUrl: `${hostUrl}/api/v1` };
  } catch {
    return null;
  }
}

export function giteaTokenPage(hostUrl: unknown): string | undefined {
  const host = parseGiteaHost(hostUrl);
  return host ? `${host.hostUrl}/user/settings/applications` : undefined;
}

export function normalizeGiteaRepositoryFilters(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.flatMap((item) => {
        if (typeof item !== "string") return [];
        const filter = item.trim().toLowerCase();
        const owner = filter.replace(/\/\*$/u, "");
        return parseGiteaRepository(filter) || REPOSITORY_PART.test(owner) ? [filter] : [];
      }),
    ),
  ];
}

export function parseGiteaRepository(value: unknown): { owner: string; repo: string; fullName: string } | null {
  if (typeof value !== "string") return null;
  const [owner = "", repo = "", extra] = value.trim().split("/");
  if (extra !== undefined || !REPOSITORY_PART.test(owner) || !REPOSITORY_PART.test(repo)) return null;
  return { owner, repo, fullName: `${owner}/${repo}` };
}

export function giteaRepositoryInScope(repository: string, filters: readonly string[] = []): boolean {
  const target = parseGiteaRepository(repository);
  if (!target) return false;
  const fullName = target.fullName.toLowerCase();
  const owner = target.owner.toLowerCase();
  return (
    !filters.length ||
    filters.some((entry) => {
      const filter = entry.toLowerCase();
      return filter === fullName || filter === owner || filter === `${owner}/*`;
    })
  );
}

/** A web URL belongs to an instance only when both the origin and reverse proxy path match. */
export function giteaWebPath(host: GiteaHost, value: string): string | null {
  try {
    const url = new URL(value);
    const prefix = `${host.pathPrefix}/`;
    if (url.origin !== host.origin || url.username || url.password || !url.pathname.startsWith(prefix)) return null;
    return url.pathname.slice(prefix.length).replace(/\/+$/u, "");
  } catch {
    return null;
  }
}

export function giteaRepositoryFromRemote(host: GiteaHost, value: string) {
  const webPath = giteaWebPath(host, value);
  if (webPath !== null) return parseGiteaRepository(webPath.replace(/\.git$/iu, ""));
  // An SSH URL carries the repository path without the web instance prefix.
  try {
    const scp = /^[^@/:\s]+@([^:/\s]+):([^\s]+)$/u.exec(value);
    const ssh = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : value);
    if (ssh.protocol !== "ssh:" || ssh.hostname !== new URL(host.origin).hostname) return null;
    return parseGiteaRepository(ssh.pathname.slice(1).replace(/\.git$/iu, ""));
  } catch {
    return null;
  }
}

const GITEA_ATTACHMENT_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

export function giteaAttachmentUrl(host: GiteaHost, uuid: unknown): string | undefined {
  if (typeof uuid !== "string" || !GITEA_ATTACHMENT_UUID.test(uuid)) return undefined;
  return `${host.hostUrl}/attachments/${uuid.toLowerCase()}`;
}

export function giteaPullRequestKey(connectionId: string, repository: string, number: number): string {
  return `${connectionId}:${repository.toLowerCase()}:${number}`;
}

export function parseGiteaPullRequestKey(value: unknown) {
  if (typeof value !== "string") return null;
  const match = /^(?<connectionId>[^:]+):(?<repository>[^:]+):(?<number>[1-9]\d*)$/u.exec(value);
  if (!match?.groups) return null;
  const { connectionId, repository, number } = match.groups;
  const index = Number(number);
  if (!parseGiteaRepository(repository) || !Number.isSafeInteger(index)) return null;
  return { connectionId, repository, number: index };
}
