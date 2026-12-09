import { execFile } from "node:child_process";
import { deflateSync } from "node:zlib";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { extractGitHubAttachmentReferences } from "../shared/github-issue-attachments.js";
import { createGhRunner, uploadAttachmentsWithGh } from "./github-cli.js";
import { createGitHubIssueAttachmentReader } from "./github-issue-attachment-fetch.js";

/**
 * Live check against the fixture repository, run with `STRIDETERM_GH_LIVE=1`. It creates one issue, adds two
 * attachments through the user's own `gh` (one name contains `#`), reads the issue back, fetches an asset the
 * way the app does, and closes the issue. The token is read in-process from `gh auth token` and never printed.
 */
const live = process.env.STRIDETERM_GH_LIVE === "1";
const REPO = "jstradej/strideterm-gh-fixture";

function crc32(buffer: Buffer): number {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return ~crc >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function png(rgb: [number, number, number]): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(16, 0);
  header.writeUInt32BE(16, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: 16 }, () => rgb).flat())]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: 16 }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe.skipIf(!live)("GitHub issue attachments (live)", () => {
  test("create, attach two files, read back, fetch, close", async () => {
    const token = (await promisify(execFile)("gh", ["auth", "token"])).stdout.trim();
    const api = async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`https://api.github.com${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
      });
      if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${init.method ?? "GET"} ${path}`);
      return response.json() as Promise<Record<string, unknown>>;
    };
    const created = await api(`/repos/${REPO}/issues`, {
      method: "POST",
      body: JSON.stringify({
        title: "strIDEterm attachment live test (safe to ignore)",
        body: "Created by a live test.",
      }),
    });
    const number = created.number as number;
    console.info(`live test issue: ${REPO}#${number}`);
    try {
      const files = [
        { name: "first.png", type: "png" as const, bytes: png([200, 40, 40]) },
        { name: "shot #2 view.png", type: "png" as const, bytes: png([40, 40, 200]) },
      ];
      const results = await uploadAttachmentsWithGh(
        { run: createGhRunner(), timeoutMs: 120_000 },
        { host: "github.com", repository: REPO, issueNumber: number, files },
      );
      expect(results.map((result) => result.state)).toEqual(["uploaded", "uploaded"]);

      const issue = await api(`/repos/${REPO}/issues/${number}`);
      const references = extractGitHubAttachmentReferences(String(issue.body), "github.com");
      expect(references).toHaveLength(2);

      const fetchAttachment = createGitHubIssueAttachmentReader();
      const fetched = await fetchAttachment(
        {
          webHost: "github.com",
          token,
          fetchImpl: globalThis.fetch,
          readJson: (path) => api(path),
        },
        { connectionId: "live", repository: REPO, issueNumber: number, assetUrl: references[0]!.url },
      );
      console.info(`live fetch result: ${fetched.state}${fetched.state === "error" ? ` ${fetched.code}` : ""}`);
      expect(fetched.state).toBe("ok");
      if (fetched.state === "ok") {
        expect(fetched.contentType).toBe("image/png");
        expect(Buffer.from(fetched.data, "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      }
    } finally {
      await api(`/repos/${REPO}/issues/${number}`, {
        method: "PATCH",
        body: JSON.stringify({ state: "closed", state_reason: "not_planned" }),
      });
    }
  }, 240_000);
});
