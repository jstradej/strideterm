# GitLab live suite

Run the suite against a disposable GitLab project. It creates and updates merge requests, checks out worktrees and pushes to a fork.

## Local GitLab CE (Docker)

Plan for about 4 GB of RAM for Docker and several minutes for the first start.

```sh
docker compose -f scripts/gitlab-e2e/docker-compose.yml up -d
npx tsx scripts/gitlab-e2e/seed.mts --runner
set -a
. scripts/gitlab-e2e/.env.gitlab-e2e
set +a
npx vitest run --config vitest.backend.config.ts --disableConsoleIntercept electron/backend/gitlab.live.e2e.test.ts
```

Clean up when done. `-v` also removes the data volumes:

```sh
docker compose -f scripts/gitlab-e2e/docker-compose.yml --profile runner down -v
```

- The image tag is pinned (`gitlab/gitlab-ce:18.11.15-ce.0`, which has amd64 and arm64 builds). `external_url` must match
  the published port, because review checkouts clone from the URL GitLab derives from it.
- The ports are bound to `127.0.0.1` only. The instance has a known throwaway setup; never expose it.
- `seed.mts` creates two users, the project `e2e/sub/app`, a reviewer-owned fork and test merge requests on a fresh instance.
  It creates personal access tokens through `gitlab-rails runner` and passes the token values through the environment.
  The scope probe uses a separate token with just `read_repository`.
- The tokens and ids are written to `scripts/gitlab-e2e/.env.gitlab-e2e` (mode 0600, git-ignored) and never printed.
  The suite reads only `process.env`.

## Premium / Ultimate paths

CE has no approval rules, `reviewer_state` requests or other paid features. To exercise them, run the same version as
`gitlab/gitlab-ee:18.11.15-ee.0` and start a trial of the license from the instance's admin area. Compare the reviewer states and approval rules in the suite output.

## Pipelines

With `--runner`, the seed registers a project runner whose shell executor runs inside the runner container. The suite
then checks that job output is readable and that jobs can be retried and canceled. Omit `--runner` to exercise API reads
without running CI jobs.

## Search and issues

The live suite covers MR title search, revision-pinned hosted diffs, development checkout from an issue, the issue
lifecycle through the internal MCP broker, and issue automation events. It checks that comments trigger automation even
when the issue's update timestamp stays the same. The Playwright specs under `test/e2e/gitlab-*` exercise the inbox,
hosted previews and issue search at desktop and mobile widths using mock responses.

## gitlab.com

`STRIDETERM_GITLAB_E2E_ALLOW_REMOTE=1` loosens the backend test network guard for that one host (taken from
`STRIDETERM_GITLAB_E2E_URL`), so the suite can run against a gitlab.com project you own. Use a throwaway project and a
token that only has access to it. It creates and changes real merge requests.

## What it records

The `[gitlab-e2e]` lines show server-specific behavior such as scope errors, reviewer states, project metadata,
pipeline identity and auto-merge readiness.

## Manual UI checklist

Start the app with `npm run dev` and use the seeded instance.

1. In **Settings → Integrations → GitLab**, add a connection with `http://127.0.0.1:8929` and the reviewer token. The dialog shows the login, version,
   scopes and expiry. Check that a token without `api` shows the warning. Save the account and select **Edit**.
   Leave **PAT** empty and select **Test connection**. Check the login, click outside the dialog and confirm
   the form stays open. Use **Cancel** to return to the account list.
2. Inbox: both roles are listed, filters work, a card expands with checks and reviewers.
3. Open a review: Summary, Files, Comments, Conflicts and Pipelines tabs load; the diff of a renamed file is right.
4. Add an inline comment on an added, a removed and an unchanged line; publish with each of the three publish modes.
   After publishing, open the comments on GitLab and compare.
5. Resolve and reopen a thread; approve and withdraw the approval.
6. Merge request from a fork: **Push & publish** pushes to the fork's source branch; check what happens without write access.
7. Jira: **Start development** on an issue with a GitLab repository in the same profile.
8. Merge: **Merge** on a ready MR; **Auto-merge** on an MR with a running pipeline, then **Cancel auto-merge**; the
   squash option; a refusal (conflicts, unresolved discussions, failing pipeline) shows GitLab's reason.
9. Pipelines: open a job log (ANSI colours, a cut-off or erased log), **Retry** a failed job, **Cancel** a running one,
   **Retry** the pipeline. Needs a runner (`--runner`).
10. Open the inbox and an MR from a paired phone and a peer desktop. Check that the phone cannot change connections.
11. Issues: find an issue by its title and URL, open its notes, then use **Start development** on desktop to create
    or reopen its local workspace.
