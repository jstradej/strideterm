import { spawn } from "node:child_process";
import { opendir } from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldTurn, setTimeout as delay } from "node:timers/promises";
import { FILE_SEARCH_PAGE_SIZE, createFileRanker, type FileSearchResult } from "../shared/file-search.js";
import type { FileSearch } from "./ipc-schemas.js";

type CheckFolder = (folder: string) => Promise<void>;
type Scan = { signal: AbortSignal; paths: string[]; partial: boolean };

// Don't run a shell or resolve programs with the workspace as the working directory.
// NUL framing preserves spaces, embedded newlines and split UTF-8 characters.
export function relativeSearchPath(root: string, entry: string, platform: NodeJS.Platform = process.platform) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const relative = paths.relative(root, entry);
  if (!relative || relative === ".." || relative.startsWith(".." + paths.sep) || paths.isAbsolute(relative))
    return null;
  return relative.split(paths.sep).join("/");
}
const skip = new Set([".git", ".hg", ".svn", "node_modules", ".venv", "__pycache__", ".cache"]);
export function gitSearchArgs(root: string) {
  return [
    "-C",
    root,
    "ls-files",
    "-t",
    "-z",
    "--cached",
    "--deleted",
    "--others",
    "--exclude-standard",
    "--",
    ".",
    ...Array.from(skip, (name) => `:(exclude,glob)**/${name}/**`),
  ];
}
async function enumerateCommand(root: string, scan: Scan, git: boolean) {
  const child = spawn(
    git ? "git" : "rg",
    git
      ? gitSearchArgs(root)
      : [
          "--files",
          "--hidden",
          "--no-config",
          "--threads",
          "2",
          "-0",
          ...Array.from(skip).flatMap((name) => ["-g", "!" + name]),
          "--",
          root,
        ],
    { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  const stop = () => {
    child.kill();
  };
  scan.signal.addEventListener("abort", stop, { once: true });
  const exit = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  let rest = "",
    previous = "";
  try {
    child.stdout.setEncoding("utf8");
    for await (const data of child.stdout) {
      if (scan.signal.aborted) return true;
      const records = (rest + data).split("\0");
      rest = records.pop()!;
      for (const entry of records) {
        if (git) {
          // A cached entry can be immediately followed by its deletion record.
          const file = entry.slice(2);
          if (previous && previous !== file) scan.paths.push(previous);
          previous = entry[0] === "R" || entry[0] === "S" || file.endsWith("/") ? "" : file;
        } else {
          const relative = relativeSearchPath(root, entry);
          if (relative) scan.paths.push(relative);
        }
      }
      await yieldTurn();
    }
    if (previous) scan.paths.push(previous);
    const code = await exit;
    if (code === 0 || (!git && code === 1)) return true;
    if (scan.paths.length) {
      scan.partial = true;
      return true;
    }
    return false;
  } finally {
    scan.signal.removeEventListener("abort", stop);
    if (child.exitCode === null && !child.killed) stop();
  }
}

async function walkFolders(root: string, scan: Scan, check: CheckFolder) {
  const folders = [root];
  for (const folder of folders) {
    if (scan.signal.aborted) return;
    try {
      await check(folder);
      if (scan.signal.aborted) return;
      const dir = await opendir(folder);
      for await (const entry of dir) {
        if (scan.signal.aborted) return;
        const child = path.join(folder, entry.name);
        if (entry.isDirectory() && !skip.has(entry.name)) folders.push(child);
        else if (entry.isFile() && entry.name !== ".git")
          scan.paths.push(path.relative(root, child).split(path.sep).join("/"));
      }
    } catch (error) {
      if (folder === root) throw error;
      scan.partial = true;
    }
  }
}

async function enumerate(root: string, scan: Scan, check: CheckFolder) {
  await check(root);
  if (scan.signal.aborted || (await enumerateCommand(root, scan, false))) return;
  if (scan.signal.aborted || (await enumerateCommand(root, scan, true))) return;
  await walkFolders(root, scan, check);
}

function start(root: string, request: FileSearch, check: CheckFolder) {
  const controller = new AbortController();
  const scan: Scan = { signal: controller.signal, paths: [], partial: false };
  const state = {
    id: request.session,
    root,
    controller,
    scan,
    finished: false,
    error: undefined as unknown,
    query: request.query,
    ranker: createFileRanker(request.query ?? "", request.recent ?? []),
    offset: 0,
    expiry: undefined as NodeJS.Timeout | undefined,
  };
  enumerate(root, scan, check).then(
    () => {
      state.finished = true;
    },
    (error: unknown) => {
      state.error = error;
      state.finished = true;
    },
  );
  return state;
}
type Session = ReturnType<typeof start>;
const sessions = new Map<string, Session>();
function stop(owner: string, state: Session) {
  if (sessions.get(owner) !== state) return;
  sessions.delete(owner);
  clearTimeout(state.expiry);
  state.controller.abort();
  state.scan.paths.length = 0;
}
export function cancelFileSearch(owner: string) {
  const state = sessions.get(owner);
  if (state) stop(owner, state);
}
const empty: FileSearchResult = { done: true, scanned: 0, partial: false, count: 0, matches: [] };

// A single temporary list per viewer, only for the open picker. A new query reuses
// the paths already seen. Nothing is written to disk or watched between searches.
export async function searchFiles(
  owner: string,
  root: string,
  request: FileSearch,
  check: CheckFolder,
): Promise<FileSearchResult> {
  let state = sessions.get(owner);
  if (request.action === "cancel") {
    if (state?.id === request.session) stop(owner, state);
    return empty;
  }
  if (request.action === "next" && !state) return { ...empty, expired: true };
  if (request.action === "start" || !state) {
    if (state) stop(owner, state);
    state = start(root, request, check);
    sessions.set(owner, state);
  }
  if (state.id !== request.session || root !== state.root) return empty;
  const current = state;
  clearTimeout(state.expiry);
  // One-shot cleanup if the browser disappears without a cancel message.
  state.expiry = setTimeout(() => stop(owner, current), 30000).unref();
  if (state.query !== request.query) {
    state.query = request.query;
    state.offset = 0;
    state.ranker = createFileRanker(request.query ?? "", request.recent ?? []);
  }
  const ranker = state.ranker;
  const deadline = performance.now() + 40;
  for (;;) {
    if (state.scan.signal.aborted || ranker !== state.ranker) return empty;
    if (state.error) {
      stop(owner, state);
      throw state.error;
    }
    // Browsing keeps the scan order stable across pages as new paths arrive.
    // Send only the requested slice and avoid fuzzy scoring an empty query.
    if (!request.query) {
      const offset = request.offset ?? 0;
      const { paths, partial } = state.scan;
      if (state.finished || performance.now() >= deadline) {
        return {
          matches: paths.slice(offset, offset + FILE_SEARCH_PAGE_SIZE).map((path) => ({ path, hits: [] })),
          count: paths.length,
          scanned: paths.length,
          done: state.finished,
          partial,
        };
      }
      await delay(5);
      continue;
    }
    const end = Math.min(state.offset + 1024, state.scan.paths.length);
    while (state.offset < end) ranker.add(state.scan.paths[state.offset++]);
    if (state.finished && state.offset === state.scan.paths.length) break;
    if (performance.now() >= deadline) break;
    if (state.offset === state.scan.paths.length) await delay(5);
    else await yieldTurn();
  }
  return {
    ...ranker.result(),
    scanned: state.offset,
    done: state.finished && state.offset === state.scan.paths.length,
    partial: state.scan.partial,
  };
}
