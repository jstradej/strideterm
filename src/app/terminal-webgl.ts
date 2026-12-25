import { WebglAddon } from "@xterm/addon-webgl";
import type { Ref } from "vue";
import type { TerminalControllerApi, TerminalView } from "./terminal-controller.js";

/**
 * A context that ran this long before dying counts as healthy: the loss was
 * an isolated incident, so the next one starts from a fresh retry budget
 * instead of inheriting hours-old failures.
 */
const WEBGL_HEALTHY_UPTIME_MS = 5 * 60_000;

export interface TerminalWebglCtx {
  views: Ref<Map<string, TerminalView>>;
  api: TerminalControllerApi;
  diag: { webglAttachFailures: number; webglContextLosses: number; webglFallbacks: number };
  diagnosticsEnabled: () => boolean;
  disposeWebglAddon: (view: TerminalView, addon: WebglAddon) => void;
  scheduleWebglRearm: (view: TerminalView, sessionId: string, attempt: number) => number | null;
  loadTerminalFont: (view: TerminalView) => Promise<unknown>;
}

export function createTerminalWebgl(ctx: TerminalWebglCtx) {
  const { views, api, diag, diagnosticsEnabled } = ctx;
  const { disposeWebglAddon, scheduleWebglRearm, loadTerminalFont } = ctx;

  function tryAttachWebglAddon(view: TerminalView, reason: "open" | "reattach" | "context-loss-retry"): void {
    if (view.webglAttached || view.webglAttachPending) return;
    const log = api.logRenderer ?? (() => {});
    if (api.startupFlags?.disableWebgl) {
      if (reason === "open") log("info", "[webgl] skipped: disabled by --no-webgl / STRIDETERM_DISABLE_WEBGL");
      return;
    }
    const sessionId = view.mount.dataset.sessionId || "";
    /**
     * Keep the bounded re-arm schedule alive when a *recovery* attempt fails,
     * whether it threw or bailed out quietly. Dropping it here is what makes a
     * single lost context terminal after all — the exact degradation A2
     * exists to prevent. The failure counts against the same budget, so this
     * still converges. Returns null (and schedules nothing) for a view that
     * never lost a context: a first-ever failure is a capability verdict, not
     * a hiccup, and retrying it would poll forever on a machine without WebGL2.
     */
    const rearmAfterFailedRecovery = (): number | null => {
      if (view.webglContextLosses === 0) return null;
      view.webglContextLosses += 1;
      return scheduleWebglRearm(view, sessionId, view.webglContextLosses);
    };
    const loadWebgl = (): void => {
      view.webglAttachPending = false;
      if (views.value.get(sessionId) !== view) return;
      if (!view.mount.isConnected) return;
      let webglAddon: WebglAddon | null = null;
      try {
        const proposed = view.fitAddon.proposeDimensions();
        if (!proposed || proposed.cols <= 0 || proposed.rows <= 0) {
          // A pane that is momentarily 0×0 (mid-transition) must not silently
          // end the recovery — this exit throws nothing, so the catch below
          // would never see it.
          const retryInMs = rearmAfterFailedRecovery();
          if (retryInMs !== null) {
            log("warn", "[webgl] retry hit a zero-sized pane; re-arming", {
              sessionId,
              attempt: view.webglContextLosses,
              retryInMs,
            });
          }
          return;
        }
        view.fitAddon.fit();
        if (view.webglAttached) return;
        const addon = new WebglAddon();
        webglAddon = addon;
        let attachedAt = 0;
        addon.onContextLoss(() => {
          if (view.webglAddon !== addon) return;
          // A context that ran healthily for a long stretch means the earlier
          // losses were isolated incidents, not a systemic failure. Without
          // this reset a long-lived session accumulates its way past the
          // budget and stays on the DOM renderer for the rest of the day.
          if (attachedAt && Date.now() - attachedAt >= WEBGL_HEALTHY_UPTIME_MS) {
            view.webglContextLosses = 0;
          }
          view.webglContextLosses += 1;
          if (diagnosticsEnabled()) {
            diag.webglContextLosses++;
            // The live view just dropped from WebGL to the DOM renderer.
            diag.webglFallbacks++;
          }
          disposeWebglAddon(view, addon);
          const attempt = view.webglContextLosses;
          const retryInMs = scheduleWebglRearm(view, sessionId, attempt);
          if (retryInMs !== null) {
            log("warn", "[webgl] context lost; using DOM renderer and scheduling a retry", {
              sessionId,
              attempt,
              retryInMs,
            });
            return;
          }
          log("warn", "[webgl] context lost; using DOM renderer until the pane is reattached", {
            sessionId,
            losses: attempt,
          });
        });
        view.term.loadAddon(addon);
        attachedAt = Date.now();
        view.webglAttached = true;
        view.webglAddon = addon;
        log("info", `[webgl] renderer enabled (${reason})`);
      } catch (err) {
        if (webglAddon) disposeWebglAddon(view, webglAddon);
        if (diagnosticsEnabled()) diag.webglAttachFailures++;
        const retryInMs = rearmAfterFailedRecovery();
        log("warn", "[webgl] unavailable; using DOM renderer", {
          error: (err as Error)?.message || String(err),
          ...(retryInMs !== null ? { attempt: view.webglContextLosses, retryInMs } : {}),
        });
      }
    };

    view.webglAttachPending = true;
    void loadTerminalFont(view)
      .catch((err: unknown) => {
        log("warn", "[webgl] terminal font load failed; trying renderer with current metrics", {
          error: (err as Error)?.message || String(err),
        });
      })
      .then(loadWebgl);
  }

  return { tryAttachWebglAddon };
}
