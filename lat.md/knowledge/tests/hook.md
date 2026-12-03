---
lat:
  require-code-mention: true
---

# Hook

Git and agent integration tests verify staged validation, manual-commit exclusions, conservative installation, and migration from completion hooks.

Tests use real temporary Git repositories and invoke the source CLI, including actual commits with Git-provided indexes and linked worktrees. Implementations live in [[tests/git-hook.test.ts]], [[tests/hook.test.ts]], and [[tests/hook-context.test.ts]].

The Git-hook suite yields to the event loop between tests so synchronous subprocess calls do not starve Vitest's reporting messages on slower runners.

## Legacy stop hooks are silent

In opted-in Git projects, Claude, Codex, and Cursor stop commands exit successfully without reading stdin or validating broken projects, so stale settings do not interrupt agents.

## Opted-in projects without Git keep stop validation

Outside a Git worktree, an opted-in project's stop commands still report check errors in each agent's format, and prompt guidance asks for a check before finishing instead of describing the Git hook.

## Prompt hooks do not expand references

Claude and Codex prompt hooks retain search guidance without expanding wiki links, requesting manual expansion, or asking users to repair unresolved prompt references.

## Prompt search refreshes an existing index

After a vault edit, the next prompt incrementally indexes the new section and injects it, without starting a background build. An unchanged project then reports a current index.

## Prompt search builds a missing index in the background

Without an index, a prompt injects no results, builds nothing inline, and claims one background build. Repeat prompts within the cooldown, or while a writer holds the lock, launch nothing; a finished index write releases the claim.

## Prompt search defers large or contended updates

A change needing more embeddings than the prompt budget, or a held writer lock, leaves the published index byte-identical and serves its stale results; the over-budget case starts a background update.

## Prompt hook builds the index through the CLI

A real prompt hook in a fresh vault returns no search results, its detached `lat search` publishes the index and clears the claim, and the next prompt injects matching sections.

## Prompt context prefers specific sections

When a parent section and one of its descendants both match a prompt, the descendant is rendered first so the specific section claims the context budget before the broad one.

## Prompt context summarizes subsections

A matched parent contributes its own body and one-line subsection overviews, never its children's full text or the code references that belong to them.

## Prompt context caps link lists

Backlinks are listed by id without snippets up to [[src/cli/prompt-context-settings.ts#PROMPT_CONTEXT_MAX_LIST_ITEMS]], followed by an "and N more" line pointing to `lat refs`.

## Prompt context stays within its byte budget

A broad parent with thirty long children, test references, and a dozen backlinks, matched alongside several children, stays within [[src/cli/prompt-context-settings.ts#PROMPT_CONTEXT_MAX_BYTES]]: long bodies are truncated with a `lat section` pointer and lower-ranked matches are named in an omission note.

## Prompt context settings merge project and local values

Without settings the defaults apply; `lat.prompt-context` in `lat.md/lat.md` overrides them, and `prompt-context` in `config.local.yaml` overrides the project key by key.

## Prompt context honors configured limits

Configured byte, section, and list limits shape the injected context; `max-bytes: 0`, or a budget too small for the header and omission note, injects nothing.

## Invalid prompt context settings fall back to defaults

A negative value or unknown key in either file is reported with its file and contributes nothing, so the defaults still apply and the prompt is never blocked.

## Codex hook setup preserves non-lat hooks

Syncing Codex hooks installs the selected workflow while preserving unrelated handlers and metadata. Stable setup includes Stop validation; opted-in projects retain only prompt context.

## Local JavaScript hook commands retain Node

Local compiled JavaScript entry points retain the Node launcher in generated prompt hooks, so non-executable compiler output remains usable.

## Agent detection protects manual commits

Package detection recognizes agent commands while broad Claude IDE markers alone skip enforcement. Explicit agent identity and the Claude child marker enable validation; manual commits skip even broken staged docs.

## Validates the index without touching work

An initial commit validates staged blobs, rejects staged errors even when working files are fixed, and preserves both the original index bytes and unstaged edits.

## Uses Git commit indexes

Real commit-all and path-specific commits validate correctly in both modes. Staged mode checks Git's supplied index; working-tree mode checks the project directory despite temporary commit index overrides.

## Working-tree validation resolves local targets

Working-tree mode resolves symbols in ignored nested checkouts and links to untracked or ignored files just like regular validation. Staged mode rejects those absent targets, and neither mode modifies the real index or source contents.

## Working-tree validation uses current file contents

Unstaged source repairs can satisfy working-tree validation, while unstaged documentation errors still block it even with the review bypass. Validation leaves the real index unchanged.

## Validation mode comes from staged configuration

The mode defaults to staged validation until an explicit working-tree choice is staged. Unstaged configuration cannot change that choice, and invalid modes fail even with the review bypass.

## Checks deletions and nested projects

Nested Lat projects are discovered from the index in both modes; deleting a referenced source file fails validation in the owning project.

## Contains staged symlinks

A staged link escaping the exported tree is rejected before validation can read outside the snapshot.

## Accepts contained symlinks under aliased temporary directories

A temporary directory with a symlink ancestor accepts staged links whose targets stay inside the snapshot, covering macOS temporary paths and equivalent aliases on other systems.

## Excludes fixture projects using staged configuration

Both modes honor staged exclusions for deliberately broken fixtures; unstaged exclusions have no effect. Directory boundaries preserve similarly named siblings, and ancestor projects still validate their own graph and source references.

## Rejects invalid project exclusions

Malformed exclusion lists, absolute paths, and dot components fail validation instead of silently skipping projects or broadening the configured scope.

## Installs only owned Git hooks

Fresh hooks install and refresh idempotently. Existing custom hooks and edited Lat hooks remain unchanged, with integration instructions instead of replacement.

[[src/cli/git-hook-install.ts#installGitHook]] repairs missing executable bits on Unix. Windows treats matching hook content as already configured because Unix executable bits are unavailable there; repeated setup must not rewrite that hook.

## Preserves hook managers and custom paths

On Git versions before configuration hooks, Husky, pre-commit, Lefthook, and custom hooksPath configurations receive integration instructions without writing a competing Git hook.

## Detects configuration hook support

Git 2.54 and newer select named repository hooks, including Windows and Apple version strings. Older or unrecognized versions retain the legacy launcher path.

## Migrates owned hooks to repository configuration

Unchanged legacy launchers migrate to a named local hook without duplicate events. Repeat setup and runtime updates are idempotent; edited legacy or configured launchers remain untouched.

## Preserves configured hook overrides

Conflicting, disabled, inherited, duplicate-event, and incomplete user configurations are preserved with integration guidance instead of being overwritten or silently re-enabled.

## Configured hooks coexist with existing workflows

Named Lat hooks preserve existing hook managers, custom hooksPath, scripts, and unrelated configured hooks. On supported Git, real commits run existing hooks and honor their failures.

## Shares hooks across worktrees

Linked worktrees share legacy and configured hooks, but validation reads the committing worktree and does not capture the installation directory. Real commits reject broken staged documentation through either installation format.

## Recognizes aliased Git directories

On case-insensitive filesystems, setup through differently cased paths recognizes the existing hook without rewriting configuration. Native path resolution also normalizes Windows short names when comparing shared launcher paths.

## Migrates lifecycle hooks without collateral changes

Migration removes Lat commands within mixed hook entries while retaining unrelated commands, event matchers, and Cursor prompt handlers.

## Missing runtime does not strand commits

If an installed runtime disappears, the launcher permits commits and prints a repair instruction instead of leaving the repository unusable.

## Exits silently when check passes and no diff

When `lat check` passes and there is no git diff output, the hook produces no stdout and no stderr — the agent stops cleanly.

## Supports projects outside Git

Git version control is optional. Outside a Git worktree, the Stop hook skips diff-based sync analysis but still runs `lat check`; valid projects exit silently, while validation errors still block.

## Blocks when lat check fails

When `lat check` finds errors, the hook outputs a block decision with a reason mentioning `lat check` and the error count.

## Blocks when code diff is large but lat.md/ not updated

When check passes but `git diff --numstat` shows code changes above the threshold with no `lat.md/` changes, the hook blocks with a reminder to update `lat.md/`.

## Exits silently when lat.md/ changes are proportional

When code changes are large but `lat.md/` changes exceed the 5% ratio, the hook exits silently.

## Exits silently when code diff is below threshold

When code changes are below 5 lines, the ratio check is skipped and the hook exits silently.

## Blocks with both messages when check fails and diff needs sync

When `lat check` fails and the diff also needs sync, the block reason covers both updating `lat.md/` and running `lat check` until it passes.

## Exits silently on second pass when check passes

On the second pass (`stop_hook_active: true`), if `lat check` passes, the hook exits silently with no output.

## Prints stderr warning on second pass when check still fails

On the second pass, if `lat check` still fails, the hook prints a warning to stderr but does not block — the loop stops.

## Ignores non-code files in diff

Files that don't match `SOURCE_FILE_EXTENSIONS` (e.g. `.md`) are not counted toward code lines, so a large markdown-only diff does not trigger a sync reminder.

## Cursor stop hook returns follow-up work instead of a Claude block

When Cursor needs more work at stop time, the hook returns a `followup_message` payload instead of Claude's `decision: "block"` shape so the agent keeps going in Cursor's native hook format.

## Codex stop hook returns a block decision

When Codex needs more work at stop time, the hook returns the same guarded `decision: "block"` continuation payload used for Claude.

## Counts tracked and untracked files together

Diff analysis combines tracked churn with relevant untracked `lat.md/` and supported source files while respecting nested `.gitignore` rules and safely skipping unrelated paths.

The integration fixture nests the Lat project inside a larger worktree, verifies sibling changes are excluded, and covers spaces and non-ASCII characters in untracked paths.

## Counts untracked files before the first commit

When `HEAD` does not exist yet, tracked diff analysis may fail but untracked `lat.md/` and supported source files still contribute their complete line counts.

## Prompt guidance follows the selected workflow

Prompt hooks read each project's saved experiment choices and describe completion checks by default or staged commit checks when opted in.

## Git validation requires explicit opt-in

Missing or disabled project choices make the Git hook skip even broken staged graphs. Linked worktrees retain independent opt-ins despite sharing the installed launcher.

## Staged code review requires acknowledgment

In both validation modes, an initial agent commit with enough staged code stops for review even when Lat changes are staged. Only an explicit retry with bypass value `1` succeeds; other values do not acknowledge review.

## Review reminders use only staged code churn

Suggestions ignore untracked code, unstaged edits, documentation-only changes, and small staged edits. Staged additions and deletions count, unusual filenames remain intact, and validation failures take precedence over review reminders.

## Review reminders respect project scope

Suggestions count only source changes within affected opted-in projects and outside excluded fixture subtrees. A root project’s opt-out prevents unrelated root changes from triggering reminders for an opted-in nested project.

## Review bypass preserves validation and other hooks

Real Git commits with the review bypass still reject validation errors and run other Git hooks in both modes. The flag acknowledges semantic review without weakening structural validation or unrelated checks.
