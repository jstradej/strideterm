import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

/**
 * A free-text task reaches its agent through a file, never on the command line. On Windows an agent CLI is often a
 * `.cmd` shim, so cmd.exe would cut the text at a newline, expand %VARS% and run what follows `&`; elsewhere the text
 * would show in the process list.
 */
export const WORKTREE_TASK_DIR = ".strideterm/task";
const TASK_FILE = /^\.strideterm\/task\/task-[0-9a-f]{8}\.md$/u;
const HEADER = /^<!-- strIDEterm task sha256:([0-9a-f]{64}) -->\n\n([\s\S]*)$/u;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** An agent's tab name shows 50 characters of its topic. */
const SUBJECT_LENGTH = 50;

/** The start of the task's first line that has words, in characters no shell reads. Empty when there are none. */
function taskSubject(text: string): string {
  const line = text.split(/\r?\n/u).find((item) => /[\p{L}\p{N}]/u.test(item)) ?? "";
  let subject = "";
  // Only the start can be used, so a huge line is cut first.
  for (const match of line
    .slice(0, 1_000)
    .normalize("NFC")
    .match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? []) {
    const word = match.replace(/[._-]+$/u, "");
    const next = subject ? `${subject} ${word}` : [...word].slice(0, SUBJECT_LENGTH).join("");
    if ([...next].length > SUBJECT_LENGTH) break;
    subject = next;
  }
  return subject;
}

export function newWorktreeTaskPath(): string {
  return `${WORKTREE_TASK_DIR}/task-${randomBytes(4).toString("hex")}.md`;
}

/** The words of a branch name that say what it is for: "fix/42-login-redirect" of issue 42 is "login redirect". */
export function branchTopic(branch: string, issue: string | number = ""): string {
  const words = (branch.split("/").at(-1) ?? "").split(/[-_]+/u).filter(Boolean);
  if (words[0]?.toLowerCase() === "issue") words.shift();
  const id = String(issue).toLowerCase().split("-");
  if (id.every((part, index) => part === words[index]?.toLowerCase())) words.splice(0, id.length);
  return words.join(" ");
}

/**
 * How an agent's first message about an issue starts, so that its tab is named after it. It is made from the branch
 * name, which the user confirmed, and never from the title: that is external text, kept out of the instructions.
 */
export function issueTopic(issue: string | number, branch: string): string {
  const label = typeof issue === "number" ? `Issue ${issue}` : taskSubject(issue);
  return [label, taskSubject(branchTopic(branch, issue))].filter(Boolean).join(" - ");
}

/**
 * The only thing on the command line. It starts with what the task is about, because the agent names its conversation,
 * and so its tab, after it. Its own sentence, because Codex took "<subject>: read …" for an order. The path is relative with forward slashes, so an agent in WSL reads it too.
 */
export function worktreeTaskMessage(relativePath: string, text: string, issueNumber?: number): string {
  const about = [issueNumber ? `Issue ${issueNumber}` : "", taskSubject(text)].filter(Boolean).join(" - ");
  return `${about || "Task"}. The full task is in the file ${relativePath}. Read that file first, then do what it says.`;
}

/**
 * Synchronous, because it runs inside the session launch: a throw stops the start and the message stays pending.
 * Never follows a link out of the checkout and never replaces a file it did not write.
 */
export function writeWorktreeTask(root: string, relativePath: string, text: string): void {
  let dir = realpathSync(root);
  const segments = relativePath.split("/");
  const name = segments.pop()!;
  for (const segment of segments) {
    dir = path.join(dir, segment);
    try {
      mkdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const info = lstatSync(dir);
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new Error(`Refusing to write the task file: ${segment} in the checkout is a link or not a folder.`);
  }
  const file = path.join(dir, name);
  const content = `<!-- strIDEterm task sha256:${digest(`${text}\n`)} -->\n\n${text}\n`;
  try {
    writeFileSync(file, content, { flag: "wx", mode: 0o600 });
  } catch (error) {
    // A retry after a start that failed later finds its own file.
    const same =
      (error as NodeJS.ErrnoException).code === "EEXIST" &&
      lstatSync(file).isFile() &&
      readFileSync(file, "utf8") === content;
    if (!same) throw error;
  }
}

/**
 * Whether the only ignored things in a checkout are task files, unchanged since they were written: worktree cleanup
 * refuses ignored files, and these are ours.
 */
export async function holdsOnlyWorktreeTask(
  root: string,
  status: string,
  runGit: (args: string[]) => Promise<string>,
): Promise<boolean> {
  // Decided from the status rows first, so an ignored node_modules is never listed file by file.
  const ours = (row: string) =>
    row.startsWith("!! ") &&
    ([".strideterm/", `${WORKTREE_TASK_DIR}/`].includes(row.slice(3)) || TASK_FILE.test(row.slice(3)));
  if (!status.split("\0").filter(Boolean).every(ours)) return false;
  const files = (await runGit(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ".strideterm"]))
    .split("\0")
    .filter(Boolean);
  if (!files.length) return false;
  const base = await realpath(root);
  for (const name of files) {
    if (!TASK_FILE.test(name)) return false;
    const file = path.join(base, ...name.split("/"));
    if (!(await lstat(file)).isFile() || (await realpath(file)) !== file) return false;
    const match = HEADER.exec(await readFile(file, "utf8"));
    if (!match || digest(match[2]!) !== match[1]) return false;
  }
  return true;
}
