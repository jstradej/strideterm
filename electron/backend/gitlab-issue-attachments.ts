/** A Markdown upload of the issue's own project, as opposed to a URL we can fetch directly. */
export interface GitLabIssueUpload {
  secret: string;
  fileName: string;
}

export function gitLabIssueUploads(
  text: string,
  hostUrl: string,
  projectId: number,
  projectPath: string,
): GitLabIssueUpload[] {
  const host = new URL(hostUrl);
  const base = host.pathname.replace(/\/+$/u, "");
  const prefixes = [
    `${base}/-/project/${projectId}/uploads/`,
    `${base}/${projectPath.split("/").map(encodeURIComponent).join("/")}/uploads/`,
  ];
  const uploads = new Map<string, GitLabIssueUpload>();
  for (const match of text.matchAll(/(?:^|[\s(<])((?:https?:\/\/|\/uploads\/)[^\s<>"'\x60)\]]+)/gu)) {
    const link = match[1];
    let suffix: string;
    if (link.startsWith("/uploads/")) {
      suffix = link.slice("/uploads/".length);
    } else {
      const url = URL.parse(link);
      if (!url || url.origin !== host.origin || url.username || url.password || url.search || url.hash) continue;
      const prefix = prefixes.find((candidate) => url.pathname.startsWith(candidate));
      if (!prefix) continue;
      suffix = url.pathname.slice(prefix.length);
    }
    const parts = /^([a-f0-9]{32})\/([^/?#]{1,768})$/iu.exec(suffix);
    if (!parts) continue;
    try {
      const secret = parts[1];
      const fileName = decodeURIComponent(parts[2]);
      if (!validGitLabIssueUploadName(fileName)) continue;
      uploads.set(JSON.stringify([secret, fileName]), { secret, fileName });
    } catch {
      // Invalid Markdown URL escaping.
    }
  }
  return [...uploads.values()];
}

export function validGitLabIssueUploadName(name: string): boolean {
  return !!name && name !== "." && name !== ".." && name.length <= 255 && !/[/\\\u0000-\u001f\u007f]/u.test(name);
}
