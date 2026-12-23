# Clean up merged worktrees

After integrating branches, open **Review merged worktrees for cleanup** in the Integrate branches panel to review checkouts that can be removed. The same action is available whenever you want to check for merged worktrees.

Only clean, inactive worktrees are selected initially. Active or dirty checkouts are listed with the reason they cannot be removed. The plan shows each checkout's last activity and estimated disk space. Review the selected paths and target branch before confirming. Local branches are kept unless **Delete local branches too** is selected.

Results are shown per branch, including failures, so a failed removal does not hide successful removals.

Cleanup is available in the local desktop app. The preview expires after five minutes and covers up to 100 selections per operation. StrideTerm rechecks each checkout immediately before removal. Locked worktrees, active sessions, unmerged branches, protected workspaces, and checkouts with untracked or ignored files (including local `.env` files) are skipped. Size is an estimate and may be unavailable for large directories. Last activity is based on Git metadata. Optional branch removal uses Git’s non-forced deletion and can leave a branch in place if Git refuses.
