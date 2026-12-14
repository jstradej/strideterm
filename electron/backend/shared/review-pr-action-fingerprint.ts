import type { ReviewPrActionSnapshot } from "../../shared/review-pr-actions.js";

export function reviewPrActionSnapshotFingerprint(snapshot: ReviewPrActionSnapshot): string {
  const checks = [...snapshot.checks.items].sort((left, right) => {
    const order = `${left.kind || ""}\0${left.name}\0${left.state}\0${left.url || ""}`.localeCompare(
      `${right.kind || ""}\0${right.name}\0${right.state}\0${right.url || ""}`,
    );
    if (order) return order;
    const leftValue = JSON.stringify(left);
    const rightValue = JSON.stringify(right);
    return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
  });
  return JSON.stringify({
    provider: snapshot.provider,
    prKey: snapshot.prKey,
    connectionId: snapshot.connectionId,
    repository: snapshot.repository,
    number: snapshot.number,
    githubNodeId: snapshot.githubNodeId,
    githubRestId: snapshot.githubRestId,
    providerResourceId: snapshot.providerResourceId,
    url: snapshot.url,
    title: snapshot.title,
    state: snapshot.state,
    isDraft: snapshot.isDraft,
    autoMerge: snapshot.autoMerge,
    autoMergeMethod: snapshot.autoMergeMethod,
    mergeReadiness: snapshot.mergeReadiness,
    mergeMethods: snapshot.mergeMethods,
    teamReviewers: snapshot.teamReviewers,
    source: snapshot.source,
    target: snapshot.target,
    checks: { ...snapshot.checks, items: checks },
    review: snapshot.review,
    supportedActions: [...snapshot.supportedActions].sort(),
  });
}
