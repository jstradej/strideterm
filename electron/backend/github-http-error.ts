function retryAt(value: string | null, now: number): number {
  if (!value) return 0;
  const candidate = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(candidate) && candidate <= 8.64e15 ? candidate : 0;
}

export class GitHubHttpError extends Error {
  readonly status: number;
  readonly requestId: string | null;
  readonly retryAfter: string | null;
  readonly rateLimitRemaining: string | null;
  readonly rateLimitReset: string | null;
  readonly rateLimitResource: string | null;
  readonly requiresSso: boolean;
  readonly retryAt: number;
  readonly cooldown: "primary" | "secondary" | null;

  /** `rateLimited` marks a limit GitHub reported in a successful body (GraphQL `RATE_LIMITED` on HTTP 200). */
  constructor(response: Response, providerMessage: string, now = Date.now(), rateLimited = false) {
    const headers = response.headers;
    const status = response.status;
    const retryAfter = headers.get("retry-after") ?? null;
    const remaining = headers.get("x-ratelimit-remaining") ?? null;
    const reset = headers.get("x-ratelimit-reset") ?? null;
    const requiresSso = headers.get("x-github-sso")?.startsWith("required") ?? false;
    const cooldown =
      rateLimited ||
      status === 429 ||
      (status === 403 && !requiresSso && (remaining === "0" || retryAfter || /rate limit/i.test(providerMessage)))
        ? remaining === "0"
          ? "primary"
          : "secondary"
        : null;
    const blockedUntil = cooldown
      ? Math.max(retryAt(retryAfter, now), remaining === "0" ? Number(reset) * 1000 || 0 : 0, now + 1000)
      : 0;
    const allowedAt = cooldown && !retryAfter && blockedUntil === now + 1000 ? now + 60_000 : blockedUntil;
    const message = cooldown
      ? `Rate limited (${cooldown} limit). Retry after ${new Date(allowedAt).toISOString()}.`
      : requiresSso
        ? "Authorize this token for the organization’s single sign-on."
        : status === 401
          ? "The token could not be authenticated."
          : status === 403
            ? "GitHub refused access for this token."
            : status === 404
              ? "This resource is unavailable to the connection."
              : status === 410
                ? "This GitHub resource is no longer available."
                : status === 422
                  ? "GitHub rejected the request. Check the target and its current state."
                  : "GitHub could not complete the request.";
    super(`GitHub request failed (${status}): ${message}`);
    this.name = "GitHubHttpError";
    this.status = status;
    this.requestId = headers.get("x-github-request-id") ?? null;
    this.retryAfter = retryAfter;
    this.rateLimitRemaining = remaining;
    this.rateLimitReset = reset;
    this.rateLimitResource = headers.get("x-ratelimit-resource") ?? null;
    this.requiresSso = requiresSso;
    this.retryAt = allowedAt;
    this.cooldown = cooldown;
  }
}

export function isGitHubAuthenticationFailure(cause: unknown): cause is GitHubHttpError {
  return cause instanceof GitHubHttpError && cause.status === 401;
}

export function isGitHubAccessDenied(cause: unknown): boolean {
  return (
    cause instanceof GitHubHttpError &&
    (cause.status === 401 || (cause.status === 403 && !cause.cooldown) || cause.status === 404 || cause.status === 410)
  );
}

export class GitHubGraphQLMutationError extends Error {}
