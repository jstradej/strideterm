interface GitHubPatchLine {
  text: string;
  hunk: number;
  oldLine?: number;
  newLine?: number;
}

function parseRange(value: string): [number, number] | null {
  const segments = value.split(",");
  if (segments.length > 2 || segments.some((segment) => !/^\d{1,10}$/.test(segment))) return null;
  return [Number(segments[0]), Number(segments[1] ?? "1")];
}

export function parseGitHubPatch(patch: string) {
  if (!patch.startsWith("@@ ")) return null;
  let hunkIndex = 0;
  let left = 0;
  let right = 0;
  let remainingLeft = 0;
  let remainingRight = 0;
  let additions = 0;
  let deletions = 0;
  const lines: GitHubPatchLine[] = [];
  for (const text of patch.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")) {
    if (text.startsWith("@@ ")) {
      if (remainingLeft || remainingRight) return null;
      const match = text.match(/^@@ -([^ ]+) \+([^ ]+) @@/);
      if (!match) return null;
      const before = parseRange(match[1]);
      const after = parseRange(match[2]);
      if (!before || !after) return null;
      [left, remainingLeft] = before;
      [right, remainingRight] = after;
      lines.push({ text, hunk: ++hunkIndex });
      continue;
    }
    const row: GitHubPatchLine = { text, hunk: hunkIndex };
    switch (text[0]) {
      case "+":
        if (--remainingRight < 0) return null;
        row.newLine = right++;
        additions++;
        break;
      case "-":
        if (--remainingLeft < 0) return null;
        row.oldLine = left++;
        deletions++;
        break;
      case " ":
        if (--remainingLeft < 0 || --remainingRight < 0) return null;
        left++;
        row.newLine = right++;
        break;
      case "\\":
        if (text !== "\\ No newline at end of file") return null;
        break;
      default:
        return null;
    }
    lines.push(row);
  }
  return remainingLeft || remainingRight ? null : { lines, additions, deletions };
}
