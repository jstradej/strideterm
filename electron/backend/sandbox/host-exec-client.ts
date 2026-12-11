/**
 * What an isolated tab gets for each host command (see `host-commands.ts`): a one-line `/bin/sh` shim named after the
 * command, and one shared client script. The client posts the arguments, the folder and (when it is piped) the standard
 * input to the host gateway through the sandbox's proxy, and prints what comes back. It uses Node built-ins only and
 * holds no secret: the capability is in the URL the service puts in the tab's environment.
 */

export const HOST_EXEC_CLIENT_FILE = "host-exec-client.mjs";
export const HOST_EXEC_URL_ENV = "STRIDETERM_HOST_EXEC_URL";

export const HOST_EXEC_CLIENT_SOURCE = String.raw`import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import tty from "node:tty";

const MAX_STDIN_BYTES = 8 * 1024 * 1024;
const name = process.argv[2];
const args = process.argv.slice(3);

function fail(message, code = 126) {
  process.stderr.write("strIDEterm: " + message + "\n");
  process.exit(code);
}

if (!name) fail("no host command name was given.");
const urlText = process.env.STRIDETERM_HOST_EXEC_URL || "";
let target = null;
try {
  target = new URL(urlText);
} catch {}
if (!target) fail("host commands are not available in this tab (STRIDETERM_HOST_EXEC_URL is not set).");
let proxy = null;
try {
  proxy = new URL(process.env.HTTP_PROXY || process.env.http_proxy || "");
} catch {}
if (!proxy || proxy.protocol !== "http:") fail("the sandbox proxy is not available (HTTP_PROXY is not set).");

// An agent's shell tool may leave stdin as a pipe nobody writes to or closes: reading it to the end would hang the
// command. A file is read; a FIFO (a shell pipeline "a | b") is read to its end. Node's stdio "pipe", which agent
// CLIs' shell tools use, gives the child a UNIX socket instead: only when that has data or ends within a moment is it
// input. Anything else is no input.
const STDIN_WAIT_MS = 200;

function stdinKind() {
  try {
    const stat = fs.fstatSync(0);
    if (stat.isFile()) return "file";
    if (stat.isFIFO()) return "fifo";
    if (stat.isSocket()) return "socket";
  } catch {}
  return null;
}

function stdinStarts() {
  return new Promise((resolve) => {
    const done = (result) => {
      clearTimeout(timer);
      process.stdin.off("readable", onReady);
      process.stdin.off("end", onReady);
      resolve(result);
    };
    const onReady = () => done(true);
    const timer = setTimeout(() => done(false), STDIN_WAIT_MS);
    process.stdin.once("readable", onReady);
    process.stdin.once("end", onReady);
  });
}

// A FIFO is read with blocking reads on the descriptor itself: Node's stream over a FIFO never ends on macOS.
function readFd0ToEnd() {
  const chunks = [];
  let size = 0;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    let count;
    try {
      count = fs.readSync(0, buffer, 0, buffer.length, null);
    } catch (error) {
      if (error && error.code === "EAGAIN") {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        continue;
      }
      if (error && error.code === "EOF") break;
      return null;
    }
    if (!count) break;
    size += count;
    if (size > MAX_STDIN_BYTES) fail("standard input is larger than 8 MiB.");
    chunks.push(Buffer.from(buffer.subarray(0, count)));
  }
  return chunks.length ? Buffer.concat(chunks) : null;
}

async function readStdin() {
  if (tty.isatty(0)) return null;
  const kind = stdinKind();
  if (!kind) return null;
  if (kind === "fifo") return readFd0ToEnd();
  if (kind === "socket" && !(await stdinStarts())) {
    process.stdin.pause();
    process.stdin.unref?.();
    return null;
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > MAX_STDIN_BYTES) fail("standard input is larger than 8 MiB.");
      chunks.push(chunk);
    }
  } catch {
    return null;
  }
  return chunks.length ? Buffer.concat(chunks) : null;
}

const input = await readStdin();
const body = JSON.stringify({
  name,
  args,
  cwd: process.cwd(),
  ...(input ? { stdin: input.toString("base64") } : {}),
});
const headers = {
  host: target.host,
  "content-type": "application/json",
  "content-length": Buffer.byteLength(body),
  accept: "application/x-ndjson",
};
if (proxy.username) {
  const user = decodeURIComponent(proxy.username);
  const pass = decodeURIComponent(proxy.password);
  headers["proxy-authorization"] = "Basic " + Buffer.from(user + ":" + pass).toString("base64");
}

const request = http.request(
  { host: proxy.hostname, port: Number(proxy.port) || 80, method: "POST", path: target.href, headers },
  (response) => {
    if (response.statusCode !== 200) {
      const chunks = [];
      response.on("data", (chunk) => chunks.length < 8 && chunks.push(chunk));
      response.on("end", () =>
        fail("the host gateway answered " + response.statusCode + ": " + Buffer.concat(chunks).toString("utf8").trim().slice(0, 300)),
      );
      return;
    }
    let pending = "";
    let result = null;
    const emit = (stream, bytes) => {
      if (!stream.write(bytes)) {
        response.pause();
        stream.once("drain", () => response.resume());
      }
    };
    const handle = (line) => {
      if (!line) return;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof frame.o === "string") emit(process.stdout, Buffer.from(frame.o, "base64"));
      else if (typeof frame.e === "string") emit(process.stderr, Buffer.from(frame.e, "base64"));
      else if (typeof frame.error === "string") result = { error: frame.error };
      else if ("exit" in frame) result = { exit: frame.exit, signal: frame.signal };
    };
    response.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        handle(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
    });
    response.on("close", () => {
      handle(pending);
      if (!result) return fail("the connection ended before the command finished.");
      process.stdout.write("", () => {
        if (result.error !== undefined) return fail(result.error);
        if (typeof result.exit === "number") return process.exit(result.exit);
        const number = result.signal ? os.constants.signals[result.signal] : undefined;
        process.exit(number ? 128 + number : 1);
      });
    });
  },
);
request.on("error", (error) => fail("the host gateway could not be reached: " + error.message));
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.on(signal, () => {
    request.destroy();
    process.exit(code);
  });
}
request.end(body);
`;

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

/**
 * The shim `<bin>/<name>`: runs the client under the sandbox's Node. `node` is the command to run it with (the WSL
 * distro's `node`, or on a native host the app's own executable, which needs `ELECTRON_RUN_AS_NODE`).
 */
export function hostExecShim(input: {
  node: string;
  asElectron: boolean;
  client: string;
  name: string;
  /** macOS: Electron logs a code-signing check that Seatbelt refuses before the client runs; drop that one line. */
  dropElectronCodesignLine?: boolean;
}): string {
  // A bare `node` is looked up on PATH skipping this shim's own folder: the WSL `node` shim sits there and would rewrite
  // a drive-letter argument (`C:\x`) the host command must receive unchanged.
  const bare = !input.node.includes("/");
  const lookup = bare
    ? [
        'here=$(cd "$(dirname "$0")" && pwd)',
        "real=",
        "old_ifs=$IFS",
        "IFS=:",
        "for dir in $PATH; do",
        '  [ -z "$dir" ] && continue',
        '  [ "$dir" = "$here" ] && continue',
        `  if [ -x "$dir/"${shellQuote(input.node)} ]; then real="$dir/"${shellQuote(input.node)}; break; fi`,
        "done",
        "IFS=$old_ifs",
        'if [ -z "$real" ]; then echo "strIDEterm sandbox: node was not found" >&2; exit 127; fi',
      ]
    : [];
  const run = `${bare ? '"$real"' : shellQuote(input.node)} ${shellQuote(input.client)} ${shellQuote(input.name)} "$@"`;
  // Only stderr goes through grep: stdout and stdin stay the caller's, and the client's exit code is passed on.
  const filtered = [
    "exec 3>&1",
    `status=$( { { ${run} 2>&1 1>&3 3>&- 4>&-; echo $? >&4; } | grep -v --line-buffered 'codesign_util\\.cc' >&2 3>&- 4>&-; } 4>&1 )`,
    'exit "${status:-1}"',
  ];
  return [
    "#!/bin/sh",
    ...(input.asElectron ? ["ELECTRON_RUN_AS_NODE=1", "export ELECTRON_RUN_AS_NODE"] : []),
    ...lookup,
    ...(input.dropElectronCodesignLine ? filtered : [`exec ${run}`]),
    "",
  ].join("\n");
}
