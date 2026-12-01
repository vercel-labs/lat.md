---
lat:
  require-code-mention: true
---

# Init

Tests run non-interactive database flows through the built CLI in child processes; TTY-only menu branches use isolated mocks.

## Workspace members

Initialization can install agent guidance shared by members while keeping each member's configuration local.

### Installs shared member guidance once

Concurrent member setup lists each member once in root guidance and MCP config. Repeat runs preserve edits and root-vault instructions. Root MCP files stay ignored, and lifecycle hooks stay member-local.

### Preserves root MCP configuration

Member setup preserves tracked configs and equivalent existing registrations. New members merge into untracked root configs without replacing unrelated servers or installing root hooks.

### Migrates stock workspace guidance

Member setup replaces the stock generic block with a named entry while preserving surrounding instructions and line endings. A customized version of the old block stays intact.

### Skips unsafe root instruction destinations

When the Git-root instruction file points outside the worktree, member init reports the skipped update and completes member setup without writing through the link.

## Embedding setup

Initialization makes semantic search local-first while preserving deliberate choices on later re-runs.

### Fresh init pins local embeddings

A fresh or outdated non-interactive init records the repository's local embedding preference before agent selection, even when a key exists and no agent is selected.

The no-agent path also stamps the current init version so later runs preserve the choice.

### Outdated re-run keeps a working hosted index

An outdated init leaves a repository whose hosted index still has a provider/model-compatible key on its existing backend, because the local-first default re-fires on every version bump and must not repeatedly undo a deliberate choice.

### Outdated hosted provider mismatch defaults local

An outdated non-interactive init treats a hosted key for a different provider as incompatible with the stored model, applies the local-first default, and prints the local reindex command.

### Configured key asks for a backend

When an embedding key is available in an interactive fresh init, init asks whether the repository should remain local or explicitly use hosted embeddings, with local selected by default.

### Backend mismatch offers reindexing

When the selected backend differs from the database's recorded embedding model, interactive init offers to rebuild immediately through the existing reindex command.

### Hosted provider mismatch offers reindexing

A current non-interactive init detects when the configured hosted provider/model differs from the hosted index and prints `lat reindex --remote` instead of treating all hosted backends as interchangeable.

### Current setup preserves explicit backend choice

Re-running the current init version does not replace a backend choice the user may have made after initial setup.

### Hosted re-run defaults to hosted

An interactive re-run with a configured key defaults its backend menu to hosted when the stored index is hosted, so Enter preserves the choice instead of rebuilding.

### Non-interactive re-run does not choose

A current-version non-interactive init with a configured key neither displays a fake choice nor changes the repository's existing backend preference.

### Non-interactive mismatch prints command

A non-interactive init with a configured backend that differs from the stored index prints the exact reindex command without starting an expensive rebuild.

## Agent preferences

Interactive setup remembers machine-local agent selections without changing unrelated configuration or treating unattended runs as user choices.

### Remembers completed selections

Completed setup saves selected agents in ignored local YAML, preserves external-source settings and comments, and supplies those defaults on the next run. Confirming no agents replaces the saved selection with an empty list.

### Checklist restores editable defaults

The checklist renders saved agents checked, ignores unknown or duplicate IDs, and allows users to toggle the defaults. Non-TTY operation still returns no selection.

### Non-interactive runs preserve preferences

Unattended initialization neither creates nor erases agent preferences, and does not install agents merely because they were selected during an earlier interactive run.

### Aborted setup preserves preferences

Canceling the command-style prompt leaves the previous selection untouched because agent setup did not complete.

### Rejects invalid local preferences

Malformed YAML, non-mapping configuration, and incorrectly typed preferences produce an actionable file-specific error without overwriting local configuration.

## MCP registration

Init merges MCP server registrations into agent configuration while preserving user settings.

### Merges JSON registrations

The writer preserves unrelated settings and servers, registers the platform-appropriate invocation, and leaves a configured Lat entry intact on retry.

### Escapes TOML commands and arguments

The writer preserves the original TOML text and escapes backslashes and quotes in the appended command and arguments.

### Preserves custom TOML registrations

Quoted and nested Lat tables count as existing registrations. An inline server table is left for manual editing so adding Lat cannot invalidate the document.

## Generated instructions

Generated agent guidance must remain valid Markdown wherever project layouts expose it to Lat's graph scanner.

### Templates satisfy graph validation

Every generated Markdown instruction template passes local graph validation and omits default prompt-expansion guidance, so setup neither breaks graph checks nor directs agents to expand prompts.

### Claude Code shares AGENTS.md

Claude-only setup creates shared instructions and Claude hooks and skills without generating CLAUDE.md. Re-running setup preserves existing CLAUDE.md content and keeps AGENTS.md unchanged when already current.

## Lat-owned build output ignore

Initialization adds `.lat-build` to a Git project's root `.gitignore` while leaving platform-specific output to project configuration.

## Generated tools preserve literal arguments

Pi and OpenCode callbacks pass quotes, newlines, shell substitutions, and spaces as literal CLI arguments without executing them. Command descriptors retain launcher flags and support each installation style.

## Generated tools report CLI failures

Pi and OpenCode query tools reject with the CLI's own error output when a command fails, rather than an empty result that reads as no matches. A search killed by its timeout names the timeout and points to building the index from a shell.

## Initialization confines every write

Every init destination rejects external and dangling symlinks, including linked parent directories. Valid in-project instruction symlinks, user text, and unrelated settings survive setup.

## Migrates installed completion integrations

Opted-in initialization installs the Git hook, removes old stop commands from selected and previously installed agents, and refreshes unchanged Pi/OpenCode plugins even when they are not selected again.

## Experiment choices persist and remain editable

Interactive experiment selection records enabled and disabled choices, preserves unknown IDs, and reuses saved choices on ordinary init. Disabling commit hooks restores completion integrations, including agents not selected again.

Experiment setup leaves the root ignore file unchanged when cache files are already covered by `lat.md/.gitignore`; Git still ignores the saved experiment choices through that existing rule.

## Experiment selection requires confirmation

Noninteractive experimental selection and canceled setup preserve existing choices, preventing accidental opt-in or opt-out without confirmation.

## Experiment settings are local and reloadable

Experiments default off and reload independently for each project. Unknown boolean IDs survive storage, and deleting the settings resets all opt-ins.

## Malformed experiment settings fail safely

Invalid JSON, unsupported versions, and nonboolean choices report errors without overwriting local settings or silently enabling features.

## Generated templates follow project experiments

Generated instructions and Pi/OpenCode plugins follow the explicit project's persisted choices; opted-in plugins carry a workflow placeholder for init. Both sets of Markdown templates satisfy graph validation.

## CLI generation honors the selected project

The CLI's `--dir` option selects the saved experiment choices used by template generation, even when invoked from outside that project.

## Experiments preserve unrelated agent settings

Enabling and disabling experiments does not add Lat hooks to unselected agents whose existing settings contain only unrelated handlers.

## Opted-in projects without Git keep task checklists

Outside a Git worktree, an opted-in project still generates the stable end-of-task instructions, while its plugin templates remain the opted-in ones awaiting an injected workflow.

## Experiment warns and can stop outside Git

Opting in outside a Git worktree explains that Lat works best with Git and suggests `git init`. Declining to continue skips agent selection and leaves experiment choices unsaved.

## Stable setup ignores missing Git

Without the experiment, init outside Git prints no warning, asks nothing, installs completion hooks as before, and records no workflow.

## Completion hooks replace commit checks outside Git

Continuing an opted-in setup without Git and accepting agent hooks installs Stop and stop handlers, enables Pi/OpenCode completion callbacks, and writes post-task instructions. Noninteractive runs get the same setup without being asked.

## Declining agent hooks leaves validation manual

Continuing without Git but declining agent hooks keeps prompt hooks only: no stop handlers or Cursor hook file, plugins marked manual, and instructions that still ask for `lat check`.

## Check suggests commit checks once Git exists

An opted-in project initialized without Git records its fallback workflow. Once a repository exists, `lat check` recommends rerunning init for the pre-commit hook; the warning is absent before Git exists and after init switches to commit checks.
