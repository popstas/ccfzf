# Codex declared waits

Approved behavior: Stas approved the short design on 2026-12-16 (`1a`). This document records the behavior and the narrower implementation chosen after discovering the existing task boundary: support Codex only in wait commands, preserving the permissions of other actions. The implementation plan requires review before coding.

## Intent and scope

Codex head and coord sessions must declare, inspect and explicitly clear waits without setting CLAUDE_CODE_SESSION_ID. Their CODEX_THREAD_ID identifies the owner. The existing decision, review and external kinds, JSON schema, text output, atomic replacement, and repeated-clear semantics remain unchanged.

The same thread ID must identify the wait file, sessionId, setBy and the Codex row in ccfzf --state. waiting --tree must display both head and coord waits under the right relationship. A head may target its descendants by thread ID; a coord cannot change its parent or unrelated sessions.

## Constraints

- Scope is wait set/show/clear; preserve the permissions and default caller resolution of other commands.
- Validate Codex through the existing currentHead(env) live-bus identity check. Conflicting, missing, foreign or gone identities are refused before file changes.
- Do not set or synthesize CLAUDE_CODE_SESSION_ID.
- Preserve existing Claude Code and Antigravity behavior.
- Keep the existing wait file format and aggregation format; add no dependencies.
- Explicit clearing is in scope. Automatic clearing on UserPromptSubmit, quiet/bell behavior, notification CLI support and other Codex adaptations are out of scope.
- Code changes happen in an isolated worktree; the main checkout is live. Python commands use .venv.

## Approaches

1. Extend callerSessionId globally. Initially proposed and approved; closer inspection of the saved task exposed a requirement to preserve other commands' permissions. Rejected in the plan because it would enable unrelated actions for Codex.
2. Resolve and validate Codex locally in wait, reusing currentHead and the existing ownTarget/descendants checks. Selected by head under ap: shared identity validation, narrowly scoped authorization.
3. Set a fake CLAUDE_CODE_SESSION_ID. Rejected because it misrepresents the agent and conflicts with existing identity checks.

## Implementation boundaries

Make wait target resolution asynchronous so it can validate Codex. Add an optional explicit callerId to picture(env, options), preserving its existing default. Only the validated Codex wait branch supplies it. Keep own.mjs, context(env), and unrelated actions unchanged. Bind CODEX_THREAD_ID to the actual invoking interactive process using the existing bus identity machinery; live membership alone does not prove the caller owns that ID. Validate standing and execute the wait operation inside the existing asSelf members-lock callback.

For implicit targets, use the validated thread ID directly. For explicit targets, build the picture with that caller and apply existing ownTarget checks. Store the same validated caller in setBy. Do not translate a thread ID into the spawn ID used for launching its window.

For descendants whose threads moved after Codex /clear, follow the same existing codexSessions/movedTo history used by the session list. Keep that resolution local to wait; preserve ordinary tree and action ownership behavior. A foreign thread does not become a descendant because its state row claims a headId.

Normalize parent thread aliases as well as descendant thread aliases, so a head keeps its children after its own /clear. waiting --tree uses the same canonical parent information for display without changing ordinary action permissions. Resolve slow state/name selectors before taking the members lock; inside the lock re-read the bus/children, recheck caller, target identity and ownership, and immediately operate on the wait file. A delayed selector must not block unrelated bus operations. Codex default hints explain explicit wait clear; custom clearBy remains authoritative.

The existing shared age-based cleanup policy is unchanged. Changing retention for live but inactive sessions is separate from this identity/lifecycle fix.

## Acceptance

Automated tests cover head and coord, all three kinds, default and explicit self, descendant access, parent/stranger refusal, mixed/incomplete/stale identities, replacement/idempotent clearing, unchanged Claude/agy behavior, and unchanged permission boundaries for unrelated actions. Test aggregation and fingerprint updates for adding and clearing Codex waits.

Live checks use the real head and coord thread IDs: set, show, observe ccfzf --state and waiting --tree, clear, verify disappearance and file isolation. Before deployment these checks may invoke the worktree CLI against live state; record that PATH still uses the old version. Deployment and merge require a separate explicit approval. No Windows binaries need deployment for a ccfzf-only fix.
