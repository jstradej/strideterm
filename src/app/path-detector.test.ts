import { describe, expect, test } from "vitest";
import { detectPaths } from "./path-detector.js";

/**
 * Path detection has to walk a tightrope: be liberal enough to catch the
 * paths users actually want to click (compiler output, log lines, custom
 * scripts, error traces) while filtering enough false positives that the
 * terminal doesn't underline every fraction (`1/2`) or stack frame.
 *
 * The rule of thumb encoded here: a candidate must either start with an
 * explicit path anchor (`/`, `\\`, `~/`, `./`, `../`, drive letter) OR end
 * with a `:line[:col]` / `(line[,col])` suffix that follows a filename
 * with an extension. Pure-digit bodies are rejected to keep ratios out.
 *
 * Validation that the file actually exists on disk happens at click time
 * via an IPC call — that's where ambiguous detections get a final filter.
 */

describe("detectPaths", () => {
  describe("Unix absolute paths", () => {
    test("detects a plain absolute path", () => {
      const r = detectPaths("see /usr/local/bin/node for the binary");
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ path: "/usr/local/bin/node", start: 4, length: 19 });
    });

    test("detects a single-segment absolute path with extension", () => {
      const r = detectPaths("config: /etc/hosts");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/etc/hosts");
    });

    test("detects /etc/passwd (no extension)", () => {
      const r = detectPaths("read /etc/passwd");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/etc/passwd");
    });

    test("does not match a single-segment numeric path /2 (ratio false positive)", () => {
      const r = detectPaths("progress: 1/2 done");
      expect(r).toHaveLength(0);
    });

    test("does not match 1/2/3 (date-like ratio)", () => {
      const r = detectPaths("ratio 1/2/3 is meaningless");
      expect(r).toHaveLength(0);
    });

    test("does not match plain time stamps like 12:34:56", () => {
      const r = detectPaths("at 12:34:56 we logged out");
      expect(r).toHaveLength(0);
    });
  });

  describe("Unix relative paths", () => {
    test("detects ./foo/bar.ts", () => {
      const r = detectPaths("edit ./src/components/App.vue now");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("./src/components/App.vue");
    });

    test("detects ../foo/bar.js", () => {
      const r = detectPaths("from ../shared/utils.js export");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("../shared/utils.js");
    });

    test("does not match foo/bar without leading ./ or ../", () => {
      // Implicit relative paths are too ambiguous (matches "a/b" arguments,
      // ratio 7/14, etc.). They're only matched if accompanied by :line:col.
      const r = detectPaths("look at foo/bar/baz");
      expect(r).toHaveLength(0);
    });
  });

  describe("Home-relative paths", () => {
    test("detects ~/Documents/file.txt", () => {
      const r = detectPaths("config in ~/Documents/notes.md");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("~/Documents/notes.md");
    });

    test("does not match a bare ~", () => {
      const r = detectPaths("see ~ for home");
      expect(r).toHaveLength(0);
    });
  });

  describe("Slash-command false positives (Claude Code, Codex CLI, etc.)", () => {
    // Single-segment Unix-absolute paths are indistinguishable from the
    // slash-command tokens our supported AI agents print in their welcome
    // banners. The detector rejects the bare /word shape but still accepts
    // /word/ (trailing slash flags it as a directory) and any nested form.
    test("rejects /init (Claude Code slash command)", () => {
      const r = detectPaths("Run /init to create a CLAUDE.md file");
      expect(r).toHaveLength(0);
    });

    test("rejects /release-notes (Claude Code slash command)", () => {
      const r = detectPaths("/release-notes for more");
      expect(r).toHaveLength(0);
    });

    test("rejects /help / /clear / /compact / /model bare commands", () => {
      const r = detectPaths("commands: /help /clear /compact /model");
      expect(r).toHaveLength(0);
    });

    test("accepts bare /etc / /var / /usr (whitelisted Unix root dirs)", () => {
      const r = detectPaths("see /etc and /var and /usr for system stuff");
      expect(r).toHaveLength(3);
      expect(r.map((m) => m.path)).toEqual(["/etc", "/var", "/usr"]);
    });

    test("accepts macOS top-level /Users and /Applications", () => {
      const r = detectPaths("backup /Users then /Applications");
      expect(r).toHaveLength(2);
      expect(r.map((m) => m.path)).toEqual(["/Users", "/Applications"]);
    });

    test("rejects custom single-segment roots like /data, /work, /storage", () => {
      // Trade-off: not on the whitelist, looks too much like a slash
      // command. Users with custom roots should include a subpath.
      const r = detectPaths("see /data and /work and /storage");
      expect(r).toHaveLength(0);
    });

    test("still matches /etc/ (trailing slash) — explicit directory marker", () => {
      const r = detectPaths("contents of /etc/ are interesting");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/etc/");
    });

    test("still matches /data/ (custom dir) when trailing slash flags it", () => {
      // Not on the whitelist, but the trailing slash distinguishes a real
      // directory token from a slash command (commands never have one).
      const r = detectPaths("contents of /data/ now");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/data/");
    });

    test("still matches a multi-segment slash path even if the first segment looks command-like", () => {
      // /init/foo could be a real path; we only reject when the body has no
      // further separator. Two segments → accept and let fs.stat validate.
      const r = detectPaths("logs at /init/foo/bar.log");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/init/foo/bar.log");
    });
  });

  describe("Directory paths (no extension required)", () => {
    test("Unix nested directory without trailing slash", () => {
      const r = detectPaths("ls /var/log");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/var/log");
    });

    test("Windows single-segment directory C:\\temp", () => {
      const r = detectPaths("contents of C:\\temp now");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("C:\\temp");
    });

    test("Windows two-segment directory C:\\temp\\test", () => {
      const r = detectPaths("created C:\\temp\\test (master)");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("C:\\temp\\test");
    });

    test("Windows directory with forward slashes", () => {
      const r = detectPaths("see C:/temp/test for the cache");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("C:/temp/test");
    });

    test("relative directory ./src", () => {
      const r = detectPaths("cd ./src then run");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("./src");
    });

    test("directory with trailing slash kept verbatim", () => {
      const r = detectPaths("cd /var/log/ now");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/var/log/");
    });
  });

  describe("Windows absolute paths", () => {
    test("detects C:\\Users\\foo\\bar.txt with backslashes", () => {
      const r = detectPaths("open C:\\Users\\alice\\file.txt please");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("C:\\Users\\alice\\file.txt");
    });

    test("detects D:/Users/foo/bar.txt with forward slashes (mixed Windows)", () => {
      const r = detectPaths("alt path D:/projects/strideterm/README.md");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("D:/projects/strideterm/README.md");
    });

    test("detects lowercase drive letter c:\\foo", () => {
      const r = detectPaths("legacy c:\\windows\\system32\\drivers");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("c:\\windows\\system32\\drivers");
    });

    test("detects UNC \\\\server\\share\\file", () => {
      const r = detectPaths("net mount \\\\fileserver\\public\\report.docx");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("\\\\fileserver\\public\\report.docx");
    });

    test("does not treat a single backslash followed by digits as a path", () => {
      const r = detectPaths("escape \\1 in regex");
      expect(r).toHaveLength(0);
    });
  });

  describe("Diacritics and unicode", () => {
    test("detects path with Czech diacritics (Unix)", () => {
      const r = detectPaths("read /Users/jaroš/Příklad/Doklad.pdf");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/Users/jaroš/Příklad/Doklad.pdf");
    });

    test("detects path with German umlauts (Windows)", () => {
      const r = detectPaths("open C:\\Benutzer\\Müller\\Bürozeit.xlsx");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("C:\\Benutzer\\Müller\\Bürozeit.xlsx");
    });

    test("detects path with CJK characters", () => {
      const r = detectPaths("open /home/用户/文档/笔记.txt");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/home/用户/文档/笔记.txt");
    });

    test("detects path with emoji-style unicode (rare but valid filename)", () => {
      const r = detectPaths("save ./files/résumé-final.pdf");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("./files/résumé-final.pdf");
    });
  });

  describe("Line and column suffixes", () => {
    test.each(["foo.ts", "src/lib/foo.ts", "./Makefile", "C:\\work\\foo.ts", "~/file.md", "/src/foo.ts"])(
      "recognizes complete ranges on %s including the second L",
      (path) => {
        const link = path + "#L42-L58";
        expect(detectPaths("at " + link + ", here")).toEqual([
          { path, line: 42, endLine: 58, lineAnchor: true, start: 3, length: link.length },
        ]);
      },
    );
    test.each([
      "src/app.ts#L0",
      "src/app.ts#L7-L3",
      "src/app.ts#L42-",
      "src/app.ts#L42-L",
      "src/app.ts#L3-L4suffix",
      "https://example.com/src/app.ts#L42-L58",
    ])("rejects malformed or web references %s", (value) => {
      expect(detectPaths(value)).toEqual([]);
    });
    test("treats a quoted path with spaces as a single reference", () => {
      expect(detectPaths('see "my app/src/index.ts#L3-L4" here')).toEqual([
        { path: "my app/src/index.ts", line: 3, endLine: 4, lineAnchor: true, start: 5, length: 25 },
      ]);
    });

    test("agent output can wrap a range in backticks", () => {
      expect(detectPaths("see `src/foo.ts#L3-L4`")).toEqual([
        { path: "src/foo.ts", line: 3, endLine: 4, lineAnchor: true, start: 5, length: 16 },
      ]);
    });

    test("retains literal hashes in filenames", () => {
      expect(detectPaths("./a#foo.ts#L2")[0]).toMatchObject({ path: "./a#foo.ts", line: 2 });
      expect(detectPaths("/src/a#L4.txt")[0].path).toBe("/src/a#L4.txt");
    });

    test("captures a GitHub-style line anchor", () => {
      const r = detectPaths("at src/app.ts#L42");
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ path: "src/app.ts", line: 42, lineAnchor: true });
    });

    test("captures a GitHub-style line range", () => {
      const r = detectPaths("at /src/app.ts#L42-L58");
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({
        path: "/src/app.ts",
        line: 42,
        endLine: 58,
        lineAnchor: true,
      });
    });

    test("captures a GitHub-style anchor on a Windows path", () => {
      const r = detectPaths("at C:/proj/src/app.ts#L7");
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ path: "C:/proj/src/app.ts", line: 7, lineAnchor: true });
    });

    test("does not treat malformed or unrelated hashes as line anchors", () => {
      expect(detectPaths("src/app.ts#Lnope")).toHaveLength(0);
      expect(detectPaths("src/app.ts#feature")).toHaveLength(0);
    });

    test("captures :line on Unix path", () => {
      const r = detectPaths("error at /src/foo.ts:42 something");
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ path: "/src/foo.ts", line: 42, column: undefined });
    });

    test("captures :line:col on Unix path", () => {
      const r = detectPaths("/src/foo.ts:42:5");
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ path: "/src/foo.ts", line: 42, column: 5 });
    });

    test("captures :line:col on Windows path with forward slashes", () => {
      const r = detectPaths("at C:/proj/src/main.cs:120:8 (warning)");
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ path: "C:/proj/src/main.cs", line: 120, column: 8 });
    });

    test("captures (line,col) suffix", () => {
      const r = detectPaths("error in ./src/foo.ts(42,5) — fix it");
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ path: "./src/foo.ts", line: 42, column: 5 });
    });

    test("captures (line) suffix without column", () => {
      const r = detectPaths("see ./foo.ts(99)");
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ path: "./foo.ts", line: 99, column: undefined });
    });

    test("detects implicit relative filename with :line:col (compiler output)", () => {
      // Without the line:col suffix this would be too ambiguous, but
      // `name.ext:42:5` is a strong signal of a compiler/linter reference.
      const r = detectPaths("src/foo.ts:42:5: error TS2304");
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ path: "src/foo.ts", line: 42, column: 5 });
    });

    test("detects implicit relative filename with deep dirs and :line:col", () => {
      const r = detectPaths("at packages/web/src/index.tsx:10:3");
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ path: "packages/web/src/index.tsx", line: 10, column: 3 });
    });

    test("does not match bare filename.ext without line:col suffix", () => {
      // A bare "foo.ts" is too ambiguous on its own; we only match when
      // the user has given us a strong signal (compiler-format suffix).
      const r = detectPaths("look at foo.ts please");
      expect(r).toHaveLength(0);
    });

    test("does not match digits-only path with :digit suffix as a path", () => {
      const r = detectPaths("ratio 1/2:3 is not a path");
      expect(r).toHaveLength(0);
    });
  });

  describe("Multiple matches in one line", () => {
    test("finds two paths", () => {
      const r = detectPaths("compare /etc/hosts and /etc/services");
      expect(r).toHaveLength(2);
      expect(r[0].path).toBe("/etc/hosts");
      expect(r[1].path).toBe("/etc/services");
    });

    test("finds path and compiler-format reference", () => {
      const r = detectPaths("see /src/index.ts and helper.ts:42");
      expect(r.map((m) => m.path)).toEqual(["/src/index.ts", "helper.ts"]);
      expect(r[1].line).toBe(42);
    });
  });

  describe("Trailing punctuation", () => {
    test("strips trailing period from /foo/bar.", () => {
      const r = detectPaths("see /usr/local/bin.");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/usr/local/bin");
    });

    test("strips trailing comma from /foo/bar,", () => {
      const r = detectPaths("paths /foo/a, /foo/b");
      expect(r).toHaveLength(2);
      expect(r[0].path).toBe("/foo/a");
      expect(r[1].path).toBe("/foo/b");
    });

    test("strips trailing semicolon from /foo/bar;", () => {
      const r = detectPaths("export PATH=/usr/local/bin;");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/usr/local/bin");
    });

    test("strips trailing closing paren but keeps inner extension dot", () => {
      const r = detectPaths("see (/usr/local/bin/foo.sh)");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/usr/local/bin/foo.sh");
    });

    test("does not strip trailing slash (it's a directory marker)", () => {
      const r = detectPaths("cd /usr/local/");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/usr/local/");
    });

    test("strips trailing question mark", () => {
      const r = detectPaths("does /foo/bar.txt exist?");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/foo/bar.txt");
    });
  });

  describe("URLs are NOT detected as paths", () => {
    test("does not match http://example.com/path", () => {
      const r = detectPaths("see http://example.com/foo/bar");
      expect(r).toHaveLength(0);
    });

    test("does not match https://example.com/path", () => {
      const r = detectPaths("see https://example.com/foo/bar.html");
      expect(r).toHaveLength(0);
    });

    test("does not match file://server/path (different scheme)", () => {
      const r = detectPaths("file://server/share/foo.txt");
      expect(r).toHaveLength(0);
    });
  });

  describe("Edge cases", () => {
    test("empty string returns no matches", () => {
      expect(detectPaths("")).toEqual([]);
    });

    test("whitespace-only string returns no matches", () => {
      expect(detectPaths("   \t  ")).toEqual([]);
    });

    test("single slash / alone is not a path", () => {
      const r = detectPaths("just / nothing");
      expect(r).toHaveLength(0);
    });

    test("single dot . alone is not a path", () => {
      const r = detectPaths("just . here");
      expect(r).toHaveLength(0);
    });

    test("./ alone (cwd marker) is not a path", () => {
      const r = detectPaths("see ./ for context");
      expect(r).toHaveLength(0);
    });

    test("paths separated only by whitespace are detected separately", () => {
      const r = detectPaths("/a/b /c/d");
      expect(r).toHaveLength(2);
      expect(r[0].path).toBe("/a/b");
      expect(r[1].path).toBe("/c/d");
    });

    test("path correctly captures start offset", () => {
      const r = detectPaths("xx /foo/bar yy");
      expect(r[0].start).toBe(3);
      expect(r[0].length).toBe(8);
    });

    test("Windows path with embedded spaces is NOT supported (terminal output rarely quotes)", () => {
      // We deliberately stop at whitespace because terminal output almost
      // never escapes spaces. Users with spaced filenames are out of luck
      // on this v1; the regex would otherwise grab too much following text.
      const r = detectPaths("C:\\Program Files\\App\\bin.exe");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("C:\\Program");
    });

    test("path with hyphens and underscores", () => {
      const r = detectPaths("see /opt/my-app_v2/bin/run.sh");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/opt/my-app_v2/bin/run.sh");
    });

    test("path with version number in directory", () => {
      const r = detectPaths("nvm ~/.nvm/versions/node/v22.12.0/bin/node");
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("~/.nvm/versions/node/v22.12.0/bin/node");
    });

    test("captures correct length when line:col follows", () => {
      const input = "err /src/a.ts:42:5 done";
      const r = detectPaths(input);
      expect(r).toHaveLength(1);
      expect(r[0].path).toBe("/src/a.ts");
      expect(r[0].start).toBe(4);
      // Length should cover "/src/a.ts:42:5"
      expect(input.substr(r[0].start, r[0].length)).toBe("/src/a.ts:42:5");
    });
  });
});
