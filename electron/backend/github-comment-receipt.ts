export interface GitHubCommentReceipt {
  kind: "github-comment";
  auditOperationId: string;
  commentId: number;
  targetUrl: string;
}

export function matchesGitHubCommentReservation(
  receipt: GitHubCommentReceipt | undefined,
  operationId: unknown,
  prKey: string,
): receipt is GitHubCommentReceipt {
  if (
    receipt?.kind !== "github-comment" ||
    typeof operationId !== "string" ||
    receipt.auditOperationId !== operationId ||
    !Number.isSafeInteger(receipt.commentId) ||
    receipt.commentId <= 0
  )
    return false;
  return matchesGitHubReceiptTarget(receipt.targetUrl, prKey);
}

export function matchesGitHubReceiptTarget(targetUrl: unknown, prKey: string, reviewOrigin?: string): boolean {
  const url = typeof targetUrl === "string" ? URL.parse(targetUrl) : null;
  const target = url?.pathname.match(/\/repos\/([^/]+\/[^/]+)\/(pulls|issues)\/([1-9]\d*)$/);
  const expected = prKey.match(/:([^:/]+\/[^:/]+):([1-9]\d*)$/);
  return Boolean(
    url &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    target &&
    (!reviewOrigin || (url.origin === reviewOrigin && target[2] === "pulls")) &&
    (!expected || (target[1].toLowerCase() === expected[1].toLowerCase() && target[3] === expected[2])),
  );
}
