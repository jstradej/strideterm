/**
 * Plan §9.2 steps 4-6: a Flutter WebView opens this remote client with a one-time mobile
 * WebView session ticket in the URL *fragment* (`#mobileTicket=...&mobileSecret=...`) rather
 * than a query parameter or header — a fragment is never transmitted to the server, Cloudflare,
 * or any intermediate proxy on the request that loads this page, so it can't end up in access
 * logs. This module reads that fragment client-side, exchanges it for the same HttpOnly session
 * cookie the existing `?token=` bootstrap mints (via `POST /api/mobile/session/bootstrap`,
 * remote-server.ts), strips the fragment from the URL/history immediately, and lets the app mount in
 * this same document only after the exchange succeeds. A failed exchange is reported to the native
 * host and never mounts the unauthenticated remote app.
 *
 * A page with no `#mobileTicket=` fragment is a complete no-op — this never affects the existing
 * `?token=` browser or Telegram `/tunnel` bootstrap paths.
 */
/**
 * Returns `true` when the caller (`main.ts`) must not mount: a ticketed bootstrap that failed and is
 * being recovered by the native host. Returns `false` when mounting may proceed, either because the
 * page carries no ticket or because the exchange succeeded and the session cookie is set.
 */
export async function bootstrapMobileSessionFromFragment(): Promise<boolean> {
  const hash = window.location.hash;
  if (!hash || hash.length < 2) return false;

  const params = new URLSearchParams(hash.slice(1));
  const ticketId = params.get("mobileTicket");
  const secret = params.get("mobileSecret");
  const preferredPanelId = params.get("preferredPanelId");
  const openAttempt = parseOpenAttempt(params.get("mobileOpenAttempt"));
  if (!ticketId && !secret) return false;

  window.history.replaceState(null, "", window.location.pathname + window.location.search);

  if (!ticketId || !secret) {
    reportBootstrapFailure(0, openAttempt);
    return true;
  }

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), MOBILE_BOOTSTRAP_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (preferredPanelId && preferredPanelId.length <= 200) {
      headers["X-Strideterm-Preferred-Panel-Id"] = encodeURIComponent(preferredPanelId);
    }
    const response = await fetch("/api/mobile/session/bootstrap", {
      method: "POST",
      headers,
      credentials: "same-origin",
      body: JSON.stringify({ ticketId, secret }),
      signal: controller.signal,
    });
    if (response.ok) {
      // The response above set the cookie, and nothing has talked to the server yet: `main.ts` creates
      // the transport only after this resolves. So the app mounts here, without loading the document
      // a second time. Released phone apps key on page starts and the page's `bridge-ready`, not on
      // there being a second navigation.
      return false;
    }
    reportBootstrapFailure(response.status, openAttempt);
  } catch {
    reportBootstrapFailure(0, openAttempt);
  } finally {
    window.clearTimeout(timeout);
  }
  return true;
}

const MOBILE_BOOTSTRAP_TIMEOUT_MS = 30_000;

function parseOpenAttempt(value: string | null): number | undefined {
  if (!value || !/^[1-9]\d*$/.test(value)) return undefined;
  const attempt = Number(value);
  return Number.isSafeInteger(attempt) ? attempt : undefined;
}

function reportBootstrapFailure(status: number, attempt?: number): void {
  const host = window.StridetermHost;
  let delivered = false;
  try {
    if (typeof host?.postMessage === "function") {
      host.postMessage(
        JSON.stringify({ type: "bootstrap-result", ok: false, status, ...(attempt ? { attempt } : {}) }),
      );
      delivered = true;
    }
  } catch {
    // Keep the page safe if the native channel is unavailable.
  }
  if (delivered) return;

  const root = document.getElementById("app");
  if (root) root.textContent = "This remote session could not be started. Reopen it from the strIDEterm app.";
}
