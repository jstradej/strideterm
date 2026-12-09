export function parseGitHubRepositoryRemote(rawUrl: string, hostUrl: string) {
  try {
    const expected = new URL(hostUrl);
    const colon = rawUrl.indexOf(":");
    const isScp = colon > 0 && !rawUrl.includes("://");
    const address = rawUrl.slice(0, colon);
    const scpHost = address.slice(address.lastIndexOf("@") + 1);
    const scpPath = rawUrl.slice(colon + 1);
    const remote = new URL(
      isScp && /^[a-z\d.-]+$/i.test(scpHost) && !scpPath.startsWith("/") ? `ssh://${scpHost}/${scpPath}` : rawUrl,
    );
    if (remote.hostname !== expected.hostname) return null;
    if (remote.protocol === "https:" || remote.protocol === "http:") {
      if (remote.origin !== expected.origin) return null;
    } else if (remote.protocol !== "ssh:") {
      return null;
    }
    const match = remote.pathname.match(/^\/([a-z\d-]+)\/([a-z\d_.-]+)\/?$/i);
    if (!match || remote.search || remote.hash) return null;
    const [, owner, rawRepo] = match;
    const repo = rawRepo.replace(/\.git$/i, "");
    return repo && repo !== "." && repo !== ".." ? { owner, repo } : null;
  } catch {
    return null;
  }
}
export function resolveGitHubTrackingSource(
  snapshot: { remotes?: Record<string, string>; upstream?: string },
  host: string,
) {
  const upstream = snapshot.upstream || "";
  const tracking = Object.entries(snapshot.remotes || {})
    .filter(([name]) => !name.includes(":") && upstream.startsWith(`${name}/`))
    .sort(([a], [b]) => b.length - a.length)[0];
  if (!tracking) return null;
  const [remoteName, remoteUrl] = tracking;
  const source = parseGitHubRepositoryRemote(remoteUrl, host);
  const branch = upstream.slice(remoteName.length + 1);
  return source && branch ? { source, branch, remoteUrl } : null;
}

export interface GitHubForkTarget {
  repository: string;
  sourceRepository: string;
  sourceBranch: string;
}
