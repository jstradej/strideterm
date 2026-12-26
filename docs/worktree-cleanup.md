# Clean up merged worktrees

## See what is merged

**Git → Worktrees** shows the main checkout at the top and groups the other worktrees by the state of their branch:

- **Not merged**: the branch has commits the target branch does not have. A squash merge is recognised by its content, but if the target later changed the same lines, the branch can still show here.
- **In progress**: no commits yet.
- **In _target_**: the branch was merged, or its changes are already in the target (rebased, cherry-picked or squash-merged).
- **Unknown**: there is not enough to judge by: a detached HEAD, a branch without history, one whose own commits were undone or rewritten, or one that only holds commits made elsewhere. Nothing here counts as merged.

The target is the remote's default branch, else `main`, `master` or `develop`, else the main checkout's branch. Nothing is fetched. Uncommitted files are counted when the list opens and again when the window regains focus. _Ready to clean up_ counts only merged worktrees with no uncommitted files that are not active or locked; cleanup checks each one again and can still skip it, and it skips those whose changes are in the target without their commits (remove them with **Delete**). **Merge…** appears when the local target can be fast-forwarded to the branch. Each row has one main button (**Open**, **Open terminal**, or **Merge…**) and a **⋯** menu with the other actions.

**Merge…** checks the branch under its row and shows the commits, changed files and warnings. Nothing is merged until you select **Merge into _target_**. To merge several branches in order or choose another target, use **Merge several branches** below the list.

**Clean up…** on the _In target_ group opens the cleanup described below, inside that group.

## Remove merged worktrees

Select **Clean up…** on the _In target_ group to review checkouts that can be removed. The same review is at the end of the **Merge several branches** panel, as **Review merged worktrees for cleanup**.

Only clean, inactive worktrees are selected initially. Active or dirty checkouts are listed with the reason they cannot be removed. The plan shows each checkout's last activity and estimated disk space. Review the selected paths and target branch before confirming. Local branches are kept unless **Delete local branches too** is selected.

Results are shown per branch, including failures, so a failed removal does not hide successful removals.

Cleanup is available in the local desktop app. The preview expires after five minutes and covers up to 100 selections per operation. StrideTerm rechecks each checkout immediately before removal. Locked worktrees, active sessions, unmerged branches, protected workspaces, and checkouts with untracked or ignored files (including local `.env` files) are skipped; an unchanged task file that New worktree wrote for an agent does not count. Size is an estimate and may be unavailable for large directories. Last activity is based on Git metadata. Optional branch removal uses Git’s non-forced deletion and can leave a branch in place if Git refuses.
