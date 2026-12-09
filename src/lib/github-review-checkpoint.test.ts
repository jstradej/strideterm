import { expect, test } from "vitest";
import {
  compareReviewCheckpoint,
  compareReviewCheckpointThreads,
  reviewCheckpointThreadStamp,
  makeReviewCheckpoint,
  markReviewCheckpointFile,
  reviewCheckpointStorageKey,
  readReviewCheckpoint,
} from "./github-review-checkpoint.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const fingerprint = "c".repeat(64);

test("only hides matching verified files without thread or draft attention", () => {
  const saved = makeReviewCheckpoint(
    { headSha, baseSha },
    [
      { path: "same", reviewFileFingerprint: fingerprint },
      { path: "discussion", reviewFileFingerprint: fingerprint },
      { path: "edited", reviewFileFingerprint: fingerprint },
      { path: "removed", reviewFileFingerprint: fingerprint },
      { path: "old-name", reviewFileFingerprint: fingerprint },
      { path: "binary" },
    ],
    [],
  )!;
  const current = makeReviewCheckpoint(
    { headSha: "d".repeat(40), baseSha },
    [
      { path: "same", reviewFileFingerprint: fingerprint },
      { path: "discussion", reviewFileFingerprint: fingerprint },
      { path: "edited", reviewFileFingerprint: "d".repeat(64) },
      { path: "added", reviewFileFingerprint: fingerprint },
      { path: "new-name", previousPath: "old-name", reviewFileFingerprint: fingerprint },
      { path: "binary" },
    ],
    [],
  )!;
  const comparison = compareReviewCheckpoint(saved, current, new Set(["discussion"]), true);
  expect(comparison.changed).toEqual(new Set(["edited", "added", "new-name"]));
  expect(comparison.unverified).toEqual(new Set(["binary"]));
  expect(comparison.removed).toBe(1);
  expect(comparison.visible).toEqual(new Set(["edited", "added", "new-name", "binary", "discussion"]));

  const newBase = compareReviewCheckpoint(saved, { ...current, baseSha: "e".repeat(40) }, new Set(), true);
  expect(newBase.visible.size).toBe(current.files.length);
  expect(newBase.unverified.size).toBe(current.files.length);
  expect(newBase.removed).toBe(0);
});

test("records selected files without counting the other files as reviewed", () => {
  const files = [
    { path: "one.ts", reviewFileFingerprint: fingerprint },
    { path: "two.ts", reviewFileFingerprint: fingerprint },
  ];
  const current = makeReviewCheckpoint({ headSha, baseSha }, files, [
    { id: 1, stamp: "one" },
    { id: 2, stamp: "two" },
  ])!;
  const selected = markReviewCheckpointFile(undefined, current, "one.ts", new Set([1]))!;
  expect(selected).toMatchObject({ scope: "selected-files", files: [files[0]], threads: [{ id: 1, stamp: "one" }] });
  const comparison = compareReviewCheckpoint(selected, current, new Set(), true);
  expect([...comparison.unreviewed]).toEqual(["two.ts"]);
  expect([...comparison.visible]).toEqual(["two.ts"]);

  const both = markReviewCheckpointFile(selected, current, "two.ts", new Set([2]));
  const reviewedAt = { savedAt: expect.any(Number) };
  expect(both?.files).toEqual(files.map((file) => ({ ...file, ...reviewedAt })));
  const updated = { ...current, headSha: "d".repeat(40) };
  expect(markReviewCheckpointFile(both, updated, "two.ts", new Set([2]))?.files).toEqual([
    { ...files[1], ...reviewedAt },
  ]);
});

test("carries only unchanged reviewed files across a verified push", () => {
  const prior = makeReviewCheckpoint(
    { headSha, baseSha },
    [
      { path: "unchanged.ts", reviewFileFingerprint: fingerprint },
      { path: "changed.ts", reviewFileFingerprint: fingerprint },
      { path: "removed.ts", reviewFileFingerprint: fingerprint },
    ],
    [],
  )!;
  const after = makeReviewCheckpoint(
    { headSha: "d".repeat(40), baseSha },
    [
      { path: "unchanged.ts", reviewFileFingerprint: fingerprint },
      { path: "changed.ts", reviewFileFingerprint: "e".repeat(64) },
      { path: "selected.ts", reviewFileFingerprint: fingerprint },
    ],
    [],
  )!;
  const result = markReviewCheckpointFile(prior, after, "selected.ts", new Set(), true)!;
  expect(result.files.map(({ path }) => path)).toEqual(["unchanged.ts", "selected.ts"]);
  expect([...compareReviewCheckpoint(result, after, new Set(), true).unreviewed]).toEqual(["changed.ts"]);
  expect(
    markReviewCheckpointFile(prior, { ...after, baseSha: "f".repeat(40) }, "selected.ts", new Set(), true)?.files.map(
      ({ path }) => path,
    ),
  ).toEqual(["selected.ts"]);
});

test("marking a later file keeps the earlier file's review time for new threads", () => {
  const at = (time: string) => Date.parse(`2026-03-17T${time}:00Z`);
  const files = [
    { path: "b.ts", reviewFileFingerprint: fingerprint },
    { path: "c.ts", reviewFileFingerprint: fingerprint },
  ];
  const current = makeReviewCheckpoint({ headSha, baseSha }, files, [])!;
  const markedB = markReviewCheckpointFile(undefined, current, "b.ts", new Set(), false, at("10:00"))!;
  // The caller stamps the checkpoint itself when it writes it.
  const savedB = { ...markedB, savedAt: at("10:00") };
  const markedC = markReviewCheckpointFile(savedB, current, "c.ts", new Set(), false, at("12:00"))!;
  const savedC = { ...markedC, savedAt: at("12:00") };
  const changes = compareReviewCheckpointThreads(savedC, [
    { id: 7, filePath: "/b.ts", status: "active", publishedDate: "2026-03-17T11:00:00Z" },
    { id: 8, filePath: "c.ts", status: "active", publishedDate: "2026-03-17T11:00:00Z" },
  ]);
  expect(changes).toEqual(new Map([[7, { kind: "new", newReplyIds: new Set() }]]));

  // A checkpoint stored before per-file times keeps its own time for the files it already held.
  const legacy = { ...savedB, files: savedB.files.map(({ savedAt: _savedAt, ...file }) => file) };
  const fromLegacy = {
    ...markReviewCheckpointFile(legacy, current, "c.ts", new Set(), false, at("12:00"))!,
    savedAt: at("12:00"),
  };
  expect(fromLegacy.files.map(({ path, savedAt }) => [path, savedAt])).toEqual([
    ["b.ts", at("10:00")],
    ["c.ts", at("12:00")],
  ]);
  expect(
    compareReviewCheckpointThreads(fromLegacy, [
      { id: 7, filePath: "b.ts", status: "active", publishedDate: "2026-03-17T11:00:00Z" },
    ]).get(7),
  ).toEqual({ kind: "new", newReplyIds: new Set() });
});

test("checkpoint keys are scoped to the verified account, connection, repository and profile", () => {
  const revision = {
    headSha,
    baseSha,
    apiOrigin: "https://api.github.com",
    repositoryId: "20",
    accountId: "31",
    profileId: "work",
  };
  const key = reviewCheckpointStorageKey("github:42", "gh", "work", revision);
  expect(key).toBeTruthy();
  expect(reviewCheckpointStorageKey("github:42", "gh", "personal", revision)).toBeUndefined();
  expect(reviewCheckpointStorageKey("github:42", "other", "work", revision)).not.toBe(key);
  expect(reviewCheckpointStorageKey("github:42", "gh", "work", { ...revision, accountId: "32" })).not.toBe(key);
  expect(reviewCheckpointStorageKey("github:42", "gh", "work", { ...revision, repositoryId: "21" })).not.toBe(key);
});

test("identifies new GitHub replies and confirmed status transitions by thread and comment ID", () => {
  const prior = [
    { id: 1, status: "resolved", comments: [{ id: 1 }, { id: 10 }] },
    { id: 2, status: "active", comments: [{ id: 2 }] },
    { id: 3, status: "resolved", comments: [{ id: 3 }] },
  ];
  const checkpoint = {
    ...makeReviewCheckpoint(
      { headSha, baseSha },
      [],
      prior.map((thread) => ({
        id: thread.id,
        stamp: reviewCheckpointThreadStamp(thread),
      })),
    )!,
    savedAt: Date.parse("2026-03-17T10:00:00Z"),
  };
  const newer = "2026-03-17T11:00:00Z";
  const older = "2026-03-17T09:00:00Z";
  const changes = compareReviewCheckpointThreads(checkpoint, [
    {
      id: 1,
      filePath: "src/one.ts",
      status: "active",
      comments: [
        { id: 1 },
        { id: 10, publishedDate: newer },
        { id: 11, publishedDate: older },
        { id: 12, publishedDate: newer },
      ],
    },
    { id: 2, filePath: "src/two.ts", status: "resolved", comments: [{ id: 2 }] },
    { id: 3, filePath: "src/two.ts", status: "unknown", comments: [{ id: 3 }] },
    { id: 4, filePath: "src/new.ts", status: "active", publishedDate: newer },
    { id: 5, filePath: "src/old.ts", status: "active", publishedDate: older },
    { id: 6, status: "active", publishedDate: newer },
  ]);
  expect(changes).toEqual(
    new Map([
      [1, { kind: "reopened", newReplyIds: new Set([12]) }],
      [2, { kind: "resolved", newReplyIds: new Set() }],
      [4, { kind: "new", newReplyIds: new Set() }],
    ]),
  );
});

test("legacy checkpoints detect added reply IDs without assuming when they were published", () => {
  const root = { id: 1, filePath: "src/file.ts", status: "active", comments: [{ id: 1 }] };
  const checkpoint = makeReviewCheckpoint(
    { headSha, baseSha },
    [],
    [{ id: 1, stamp: reviewCheckpointThreadStamp(root) }],
  )!;
  const changes = compareReviewCheckpointThreads(checkpoint, [
    {
      ...root,
      comments: [...root.comments, { id: 2, publishedDate: "2026-03-17T11:00:00Z" }],
    },
  ]);
  expect(changes.get(1)).toEqual({ kind: "changed", newReplyIds: new Set() });
});

test("finds review checkpoints after a repository rename without mixing PR identities", () => {
  const identity = {
    apiOrigin: "https://api.github.com",
    accountId: "31",
    profileId: "work",
    repositoryId: "20",
    headSha,
    baseSha,
    pullRequestNodeId: "PR_stable",
  };
  const old = reviewCheckpointStorageKey("gh:acme/old:42", "gh", "work", identity)!;
  const renamed = reviewCheckpointStorageKey("gh:acme/new:42", "gh", "work", identity)!;
  expect(renamed).toBe(old);
  expect(
    reviewCheckpointStorageKey("gh:acme/new:42", "gh", "work", { ...identity, pullRequestNodeId: "PR_other" }),
  ).not.toBe(old);
  const legacy = reviewCheckpointStorageKey("gh:acme/old:42", "gh", "work", identity, { legacy: true })!;
  const checkpoint = makeReviewCheckpoint({ headSha, baseSha }, [], []);
  const storage = {
    getItem: (key: string) => (key === legacy ? JSON.stringify(checkpoint) : null),
  } as Storage;
  expect(readReviewCheckpoint(storage, old, legacy)).toEqual(checkpoint);
});
