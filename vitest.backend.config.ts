import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Keep the real SQLite databases and file fixtures on the runner's scratch
// disk. On hosted Windows the default user temp directory is on the OS disk.
const runnerTemp = process.platform === "win32" && process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP;

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "electron/backend/**/*.test.js",
      "electron/backend/**/*.test.ts",
      // Shared, framework-free helpers (e.g. workspace-display) — node env
      // is fine since they don't touch DOM. Including them here avoids
      // a separate vitest config for a handful of pure-function tests.
      "electron/shared/**/*.test.js",
      "electron/shared/**/*.test.ts",
      // Electron-adapter modules that sit beside main.ts (e.g. the
      // performance-metrics sampler). Pure, node-env-friendly logic.
      "electron/*.test.js",
      "electron/*.test.ts",
      "scripts/**/*.test.ts",
    ],
    // Windows CI runners hit the default 5000ms ceiling on a few runtime
    // tests that exercise the full createRuntime → stop lifecycle (e.g.
    // "does not rewrite the store during runtime stop" — body itself is
    // trivial, but createFixture + runtime.stop wall-clock exceeds 5s
    // there on cold workers). Linux / macOS finish in ~2s. Bumping to
    // 30s eliminates the Windows-only flake without hiding genuinely
    // hung tests.
    // The real-Git suites (review-git engine/service, base-manager, the
    // git-manager fixtures, git-cache) spawn hundreds of git processes each.
    // On Windows a test that takes 10–25 s alone passed 30 s once every
    // worker ran at the same time, and so did their fixture-building hooks.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    setupFiles: [fileURLToPath(new URL("./test/vitest-backend-setup.ts", import.meta.url))],
    // The shared notify-URL registry lives in the user's HOME by design (it
    // has to be reachable from every data dir). A test run must never write
    // there, so point both sides of the hook — runtime.ts and notify.mjs — at
    // a scratch directory instead.
    env: {
      ...(runnerTemp ? { TEMP: runnerTemp, TMP: runnerTemp } : {}),
      STRIDETERM_HOOKS_DIR: fileURLToPath(new URL("./node_modules/.tmp/strideterm-hooks-test", import.meta.url)),
    },
  },
});
