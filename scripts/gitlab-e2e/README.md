# GitLab live suite

An opt-in check of the GitLab integration against a real GitLab. Nothing here runs in CI or ships with the app. The
suite and these files were written without a GitLab to run them against: **they have not been executed yet**. The first
run is how the behaviours that are still unverified get their evidence (see "What it records").

## Local GitLab CE (Docker)

Plan for about 4 GB of RAM for Docker and several minutes for the first start.

```sh
docker compose -f scripts/gitlab-e2e/docker-compose.yml up -d
npx tsx scripts/gitlab-e2e/seed.mts            # add --runner to also try to register a project runner (unverified)
set -a; . scripts/gitlab-e2e/.env.gitlab-e2e; set +a
STRIDETERM_GITLAB_E2E=1 npx vitest run --config vitest.backend.config.ts electron/backend/gitlab.live.e2e.test.ts
```

Clean up when done. `-v` also removes the data volumes:

```sh
docker compose -f scripts/gitlab-e2e/docker-compose.yml down -v
```

- The image tag is pinned (`gitlab/gitlab-ce:18.11.15-ce.0`, which has amd64 and arm64 builds). `external_url` must match
  the published port, because review checkouts clone from the URL GitLab derives from it.
- The ports are bound to `127.0.0.1` only. The instance has a known throwaway setup; never expose it.
- `seed.mts` waits for GitLab, creates two users, the group `e2e/sub`, the project `e2e/sub/app` with a seeded
  repository, a fork owned by the reviewer, and one merge request per destructive case. It differs from plan §12.4 on
  purpose: the plan creates users and tokens with `gitlab-rails runner`; here users, groups, projects and the fork go
  through the documented admin REST API (the Ruby needed to create a user is version dependent and could not be tried
  here), and only the four personal access tokens (root, author, reviewer, and a `read_repository`-only token for the
  `/metadata` scope probe) go through `gitlab-rails runner`. The token is passed through the environment, never in argv
  or in the Ruby snippet. After creating them the seed polls `/metadata` with each token until GitLab accepts it.
- The tokens and ids are written to `scripts/gitlab-e2e/.env.gitlab-e2e` (mode 0600, git-ignored) and never printed.
  The suite reads only `process.env`.

## Premium / Ultimate paths

CE has no approval rules, `reviewer_state` requests or other paid features. To exercise them, run the same version as
`gitlab/gitlab-ee:18.11.15-ee.0` and start a trial of the license from the instance's admin area. Which results change
between CE and EE is not verified; the suite records them instead of asserting them.

## Pipelines (optional, unverified)

Pipelines need a runner. `--runner` asks the seed to register a project runner with `POST /user/runners` (needs the
`create_runner` scope) and the compose file has a `runner` profile that mounts the Docker socket, which is root on the
host: use it on a throwaway machine only. The registration, the runner token format and the executor settings are not
verified. Without a runner the pipeline case records what it found and asserts nothing when the MR has no pipeline.

## gitlab.com

`STRIDETERM_GITLAB_E2E_ALLOW_REMOTE=1` loosens the backend test network guard for that one host (taken from
`STRIDETERM_GITLAB_E2E_URL`), so the suite can run against a gitlab.com project you own. Use a throwaway project and a
token that only has access to it. It creates and changes real merge requests.

## What it records

For behaviours the plan lists as unverified, the suite logs what the server did (`[gitlab-e2e] ...` lines) and asserts
only invariants. Read those lines after the first run and update the code or the docs from them: multi-line inline
ranges, `reviewer_state` after `bulk_publish`, draft toggling through the title, `simple=true` on `/projects`, the
`head_pipeline` of an MR, the auto-merge parameter names by server version.

## Manual UI checklist

Not covered by the suite. Run it once against the seeded instance with `npm run dev` started by you.

1. Add a GitLab connection with `http://127.0.0.1:8929` and the reviewer token. The dialog shows the login, version,
   scopes and expiry. Check that a token without `api` shows the warning.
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
10. Phone through the relay and a paired peer desktop: inbox, review and the connection dialog (read only on a remote
    client) behave as on the desktop.
