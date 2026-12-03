# CLI

The `lat` command line tool. Entry point: [[src/cli/index.ts]].

Human-readable command output uses Markdown-like text: headings, lists, and inline code for paths and command names.

**Design principle: shared core, thin wrappers.** Every CLI command and its corresponding [[cli#mcp]] tool share the same command function (e.g. `locateCommand`, `sectionCommand`, `refsCommand`). Each command function accepts a `CmdContext` (with a `Styler` abstraction for chalk vs plain formatting) and returns a `CmdResult` (`{ output, isError? }`). CLI and MCP are thin wrappers that construct the appropriate context and handle the result — CLI calls `handleResult` (print + exit code), MCP calls `toMcp` (wrap in MCP response). Some commands have a separate business-logic layer (e.g. `getSection`, `findRefs`, `runSearch`) that returns structured data, called by the command function. Shared types live in [[packages/core/src/context.ts]]. Never duplicate business logic between CLI and MCP.

## locate

Find sections by query. Strips `[[brackets]]` and leading `#` from the query before searching. Results are returned in priority order:

1. **Exact match** — full section path matches (case-insensitive). If the query contains `#` (a full path) and matches exactly, returns immediately.
2. **File stem match** — for bare names (no `#`), the query is matched against file stems via `buildFileIndex`. e.g. `locate` matches the root section of `tests/locate.md`. For queries with `#`, the file part is expanded: `setup#Install` → `guides/setup#Install`. Results sorted by depth (shallower first) then path depth.
3. **Subsection match** — the query matches a trailing segment of a section id. e.g. `Frontmatter` matches `markdown#Frontmatter`. Skipped when the query contains `#`.
4. **Subsequence match** — query `#`-segments are a subsequence of the section id segments. e.g. `Markdown#Resolution Rules` matches `markdown#Wiki Links#Resolution Rules` (1 intermediate section skipped). Requires at least 2 query segments.
5. **Fuzzy match** — sections whose id or trailing segments are within edit distance (Levenshtein, max 40% of string length). e.g. `Frontmattar` matches `markdown#Frontmatter`. For queries with `#`, when the file part matches exactly, only the heading portion is compared — prevents the shared file prefix from inflating similarity (e.g. `cli#locat` matches `cli#locate` but not `cli#prompt`).

Outputs a [[cli#Section Preview]] for each match.

Usage: `lat locate <query>`

Implementation: [[packages/core/src/cli/locate.ts]], matching logic in [[packages/core/src/lattice-model.ts#findSections]]

## section

Show a section's full content including all subsections, along with outgoing and incoming wiki link references. Companion to [[cli#search]] — search gives RAG results, `section` lets you browse them by showing the full context of each result.

Accepts any valid section id (short-form, full-path, with or without `[[brackets]]`). Uses the same resolution logic as [[cli#refs]].

Output:

1. Section header with id and file location
2. Section content blockquoted (`>`) from `startLine` through the end of the last descendant subsection
3. **This section references** — all wiki link targets found within the section or its descendants, including lat.md section refs with complete leading paragraphs, source code refs with line ranges and snippets, and external refs
4. **Referenced by** — other sections in `lat.md/` that contain wiki links pointing to this section, shown with their complete leading paragraphs
5. **Referenced by code** — source files containing `@lat:` comments that reference this section or any descendant, each shown with file path, line number, and a 5-line snippet centered on the reference
6. **Navigation hints** — same footer as [[cli#search]], suggesting `lat section` and `lat search` as next steps

Reference paragraphs rely on the 250-character section-summary invariant. As a fallback for documents that currently fail validation, output truncates them after 300 characters.

Source snippet lines in outgoing-reference and code-backlink blocks use Markdown inline-code delimiters. Lines containing backticks receive a longer delimiter so template literals remain valid Markdown.

Usage: `lat section <query>`

Core logic in [[packages/core/src/cli/section.ts#getSection]] (returns structured result), used by both the CLI command and [[cli#mcp]] `lat_section` tool.

## refs

Find sections that reference a given target via [[parser#Wiki Links]]. The query can be a section id or a source file path.

**Section queries** (e.g. `section-parsing#Heading`) are resolved via `findSections` when `resolveRef` doesn't produce an exact match, as long as the result is unambiguous (exact, stem-expanded, or section-name match). If no confident match exists, shows "Did you mean:" suggestions and exits.

**Source file queries** (e.g. `src/app.rs#greet`, `src/app.ts`) are detected when the file part has a recognized source extension and exists on disk. File-level queries (no `#`) match all wiki links targeting that file or any symbol in it. Symbol-level queries match exactly.

Outputs a [[cli#Section Preview]] for each referring section.

Usage: `lat refs <query> [--scope=md|code|md+code]`

### Scope

- `md` — search `lat.md` markdown files for wiki links targeting the query
- `code` — scan source files for `@lat: [[...]]` comments matching the query
- `md+code` (default) — both

Core logic in [[packages/core/src/cli/refs.ts#findRefs]] (returns structured result), used by both the CLI command and [[cli#mcp]] `lat_refs` tool.

## check

Validation command group. Without a subcommand it runs every check against the
discovered `lat.md/`; an explicit `-- <directory>` suffix validates any
Markdown directory instead.

Usage: `lat check [md|links|code-refs|index|sections|diagrams] [-- <directory>]`; use
`lat check --profile [-- <directory>]` to profile the full validation run.

The separator is required. It keeps directory names distinct from subcommands:
`lat check links` runs the relative-link subcommand against the discovered
`lat.md/`, while `lat check -- links` runs every validator against a directory
named `links`. Exactly one directory must follow `--`.

Every subcommand supports the same suffix, such as
`lat check code-refs -- docs`. For explicit directories, section ids remain
relative to the containing project root and code references are scanned from
that root. The full check skips the `lat init` version warning because the
directory is not required to have lat setup metadata.

Emits a stale-init warning before any errors so the user sees setup issues first. The init version check compares [[packages/core/src/init-version.ts#INIT_VERSION]] against the version in `lat.md/.cache/lat_init.json` written by [[cli#init]]. A current setup recorded without Git that now sits in a repository gets the [[cli#init#Experiments#Projects without Git|rerun-init warning]] instead. If the total check took longer than one second and ripgrep is not installed, shows a tip suggesting the user install it for faster scanning. A successful full check ends with its total elapsed time, such as `All checks passed in 250ms`; file-extension counts are omitted because the validators perform different kinds of work.

`--profile` adds a nested timing report for every validator and its major operations. Markdown and external-document timing explicitly report parser-module import durations on misses and zero-duration skipped-import events on hits; worker runs report one Markdown analyzer import per worker. Markdown and source timing also distinguish file reads, hashing, persistent parser-cache hits or misses, cache publication, and actual parser work. Repeated work is aggregated with call counts, average and maximum duration, and the slowest file or target so large-repository bottlenecks remain visible without one output line per file. Concurrent timings remain attributed to their initiating validator and may overlap within the total wall time.

The full check runs its validators concurrently through one lazy command-scoped context backed by [[architecture-analysis#Project snapshot]]. Markdown files are read and parsed once; their AST-free facts and indexes are shared while syntax trees are discarded. Promise-backed code scanning, external resolution, and source-symbol checks coalesce in-flight work. Runtime state ends with the atomic command, while versioned AST-free parser entries remain as disposable input-hash caches.

Implementation: [[packages/core/src/cli/check.ts]], with check-specific inputs in [[packages/core/src/cli/check-context.ts]] and shared Markdown analysis in [[packages/core/src/project-analysis.ts]].

### md

Validate that every [[parser#Wiki Links|wiki link]] points to an existing section, an in-project file or directory, or a symbol in a supported source file.

### diagrams

Validate Mermaid flowchart box count and estimated horizontal readability using [[markdown#Mermaid Diagrams#Readability checks]]. Both this subcommand and the full check report size and readability warnings without failing.

[[packages/core/src/cli/check.ts#checkDiagrams]] consumes shared Markdown fence facts. Output identifies each fence, reports upstream syntax errors, excessive box counts, or small estimated label sizes, and offers optional suggestions to re-align the diagram, shorten labels, or split it into multiple diagrams. `lat check diagrams -- docs` supports explicit directories. Flowcharts without reliable font estimates still receive box-count validation; absence of a warning is not a rendered readability guarantee. Warnings include a suppression hint: add `%% lat-lint: ignore` on its own line inside the diagram. Parse errors still fail, even with the marker.

### links

Validate that ordinary markdown links in the checked files point to existing files, Markdown fragments use GitHub heading ids, and all reference-style links have definitions. See [[markdown#Relative Links]] for exact rules.

### code-refs

Two validations:

1. Every `// @lat: [[...]]` or `# @lat: [[...]]` comment in source code must point to a real section in `lat.md/`
2. For files with [[markdown#Frontmatter#require-code-mention]], every leaf section must be referenced by at least one `// @lat:` comment in the codebase

[[packages/core/src/code-refs.ts#extractCodeRefTargets]] feeds comment targets into [[packages/core/src/extensions/wiki-link/body-parser.ts#WikiLinkBodyParser]], the same grammar used by the Markdown tokenizer. Ripgrep results, the TypeScript fallback, and [[src/view/store.ts#codeRefsFromContent|live UI updates]] share this scanner.

When balanced parsing fails, code comments retain the legacy interpretation: a nonempty sequence without a closing bracket followed by `]]`. This preserves unmatched opening brackets, empty aliases, and whitespace-only targets for downstream validation. Neither path crosses a newline or a subsequent marked reference. This compatibility fallback does not change Markdown wiki-link parsing or introduce escapes.

### sections

Validate that every section has a well-formed leading paragraph. Two checks:

1. **Missing leading paragraph** — every section must have at least one paragraph before its first child heading. Sections with only headings and no prose are errors.
2. **Overly long leading paragraph** — the first paragraph must be ≤250 characters (excluding `[[wiki link]]` content). This guarantees the section's essence fits in search chunks and command output without truncation.

The character count strips all `[[...]]` wiki link syntax before measuring, so long link targets don't penalize the count.

### index

Validate directory index files. Every directory inside `lat.md/` (including the root) must have an index file named after the directory with a bullet list of its contents.

Each index file must contain a bullet list covering every visible file and subdirectory with a one-sentence description, using wiki links: `- [[name]] — description`. File entries omit the `.md` extension (e.g. `[[cli]]` not `[[cli.md]]`). Root example: `lat.md/lat.md`; subdirectory example: `lat.md/api/api.md`.

Four checks:

1. **Non-markdown files** — any file without a `.md` extension is flagged as an error (only markdown belongs in the checked directory)
2. **Missing index file** — errors with a ready-to-copy bullet list snippet
3. **Missing entries** — index file exists but doesn't list all visible entries
4. **Stale entries** — index file lists an entry that doesn't exist on disk

Only `.md` files participate in index validation — non-markdown files are reported separately and excluded from the directory listing.

For the discovered `lat.md/`, the full check and this subcommand also run [[packages/core/src/cli/check.ts#checkDocumentRoutes]]: documents whose paths contain `@`, the [[architecture#Browser Architecture#Runtime boundary|reserved UI namespace]], or collide with exported files are errors, since `lat ui` refuses to serve such a vault. Explicit directories skip this rule.

Directory walking uses [[dev-process#File Walking]] to respect `.gitignore` rules — hidden/ignored entries (`.cache`, `.obsidian`, etc.) are automatically excluded.

## expand

Expand `[[refs]]` in text to resolved `lat.md` section paths with location context. Designed for coding agents to pipe user prompts through before processing. Renamed from `prompt` (which remains as a hidden deprecated alias).

Usage: `lat expand <text>` or `echo "text" | lat expand`

For each `[[ref]]` in the input, uses `findSections()` directly (no `resolveRef`):

1. **Best match** — resolves to the top result from `findSections` (exact > file stem > subsection > subsequence > fuzzy)
2. **No match** — errors out, tells the agent to ask the user to correct the reference

Output replaces `[[ref]]` with `[[resolved-id]]` inline and appends a `<lat-context>` block as a nested outliner. For exact matches: `is referring to:`. For non-exact: `might be referring to either of the following:` with all candidates, match reasons, locations, and body text.

Implementation: [[packages/core/src/cli/expand.ts]]

## gen

Generate a file to stdout from a built-in template.

Usage: `lat gen <target>`

Supported targets:

- `agents.md` — generate an `AGENTS.md` with instructions for coding agents on how to use `lat.md` in the project
- `claude.md` — alias for `agents.md`
- `cursor-rules.md` — generate Cursor rules for `.cursor/rules/lat.md`
- `pi-extension.ts` — generate the Pi extension template (tools + lifecycle hooks)
- `skill.md` — generate the Agent Skills spec `SKILL.md` for the `lat-md` skill (authoring guide for `lat.md/` files)

Output is written to stdout so it can be redirected: `lat gen agents.md > AGENTS.md`.

Generation follows the current or `--dir` project's saved [[cli#init#Experiments|experiment choices]]. Stable templates retain end-of-task validation; templates in [[templates/experimental]] describe commit-time validation. Opted-in projects [[cli#init#Experiments#Projects without Git|without Git]] keep the stable instructions, while their Pi and OpenCode templates take a workflow value that init injects.

Implementation: [[src/cli/gen.ts]]

## init

Interactive setup wizard. Walks the user through initializing lat.md in a project, with per-agent configuration for multiple coding tools.

Usage: `lat init [dir] [--experimental]`

Steps:

1. **lat.md/ directory** — if not present, asks whether to create it (via a one-off readline interface that is closed before step 2). Scaffolds from `templates/init/` (`.gitignore` and `README.md`). If it already exists, skips ahead.
2. **Embedding setup** — fresh and outdated setups default to a per-repository local preference before agent selection, unless the repo already has a _working_ hosted setup (a hosted `meta.embedding_model` plus a resolvable key for the same provider and model). That exception matters because the outdated check re-fires on every `INIT_VERSION` bump, so pinning local unconditionally would keep undoing a deliberate hosted choice; a hosted index with no compatible key is unusable, so it does fall back to local. In a TTY, if a key resolves from `LAT_LLM_KEY`, `LAT_LLM_KEY_FILE`, `LAT_LLM_KEY_HELPER`, or user config, init asks whether to stay local or use hosted embeddings; fresh repos default local, while re-runs default to their existing backend. When that choice differs from `meta.embedding_model`, including a change between hosted providers, interactive init offers to reindex immediately. Non-interactive init never chooses: it applies the local default only where no working hosted setup exists, and prints the required command for any mismatch.
3. **Agent selection** — interactive checklist menu ([[src/cli/checklist-menu.ts#checklistMenu]]). All agents are shown at once with `[x]`/`[ ]` checkboxes; the cursor row is highlighted with `chalk.bgCyan`. Keys: up/down (j/k) to move, Space to toggle, Enter to confirm, Ctrl+C to abort. Returns an array of selected agent values. Non-TTY fallback returns `[]`. After confirmation, prints a summary line (e.g. "Selected: Claude Code, Cursor" or dim "None"). **Important:** the persistent readline interface is created _after_ this step — `checklistMenu` puts stdin into raw mode with its own `data` listener, which corrupts any co-existing readline interface.
4. **Command style** — if any agent is selected, a `selectMenu` asks "How should agents run lat?" with three options: `lat` (global install, portable), the resolved local invocation, or `npx lat.md@latest` (slow but zero-install). Local JavaScript builds retain the exact Node executable that launched init, and TypeScript entry points also retain their loader flags; wrapper scripts and standalone binaries remain direct commands. The choice determines hook commands and structured executable/argument descriptors for MCP and generated tools. Non-interactive mode defaults to `local`. Global and npx commands are portable on Unix; Windows generated tools use explicit Node entry points to avoid shell wrappers.
5. **AGENTS.md** — created whenever any agent is selected, including Claude Code. Shared instruction file. Uses marker-based append mode (see below).
6. **Per-agent setup** — configures each selected agent (see subsections below). Each step prints a brief explanation of _why_ it's needed (e.g. how hooks reinforce project instructions, why MCP is registered alongside CLI access).
7. **Version stamp + file hashes** — writes `INIT_VERSION` and SHA-256 hashes of all template-generated files to `lat.md/.cache/lat_init.json`. The version is also stamped when no agents are selected, because embedding setup has completed and must not be treated as fresh on the next run. On re-run, compares current file content against stored hashes: unmodified files are silently updated to the latest template; user-modified files trigger a Y/n prompt offering to overwrite with the latest template, declining suggests [[cli#gen]].
8. **Next steps** — after all setup completes, prints agent-specific guidance for having the agent document the codebase. For Claude Code, shows a runnable `claude "..."` command. For IDE agents (Cursor, Copilot, Pi, OpenCode, Codex), shows the prompt to paste into agent chat. Both suggest running `lat check` when done.

Initialization also adds `.lat-build` to the project-level `.gitignore`, keeping Lat's default static and Node-server outputs out of version control. Platform-specific output remains the project's responsibility.

Completed interactive setup stores selected agent IDs under `init.agents` in the ignored `lat.md/config.local.yaml`. Subsequent checklists preselect those agents; unknown IDs are ignored. An explicitly empty selection is saved, while canceled setup and non-interactive runs leave preferences unchanged. Deselecting an agent does not uninstall its existing integration.

[[src/cli/init-preferences.ts]] updates only this preference, preserving external-source overrides, unrelated settings, and YAML comments. Invalid YAML or preference shapes produce an error instead of overwriting the file. Existing setups without a saved selection start unchecked.

At the very end, after all steps complete, init checks whether ripgrep (`rg`) is available. If missing, prints a tip suggesting the user install it for faster code scanning, with a link to the ripgrep installation guide.

At the very start, before any steps, init prints the ASCII `lat.md` logo (cyan, matching the website) followed by "Checking latest version..." and awaits [[src/version.ts#fetchLatestVersion]] (3s timeout). If a newer version exists, prints an update notice so the user can upgrade before proceeding. If the fetch fails or the version matches, the message is cleared silently.

### Claude Code

Sets up shared instructions and prompt plus completion hooks by default. The [[cli#init#Experiments|commit-hooks experiment]] keeps prompt context and moves validation to Git.

- `AGENTS.md` — created in the shared step using marker-based append mode, preserving user content outside the managed markers. Init does not create or update `CLAUDE.md`; existing files are left untouched.
- [[src/cli/init.ts#syncLatHooks]] refreshes Lat commands in `.claude/settings.json` while preserving unrelated commands and metadata, including mixed entries. The stable workflow installs both events; the commit-hooks experiment installs only prompt context. Both hooks call [[cli#hook]]:
  - `UserPromptSubmit` → `lat hook claude UserPromptSubmit` — injects lat.md workflow reminders and size-capped search context for the prompt
  - `Stop` → `lat hook claude Stop` — reminds the agent to update `lat.md/` before finishing
- `.claude/skills/lat-md/SKILL.md` — skill spec generated from `templates/skill/SKILL.md`. Teaches the agent how to author and maintain `lat.md/` files. Claude Code discovers it automatically from `.claude/skills/`.
- `.claude` directory added to `.gitignore` (settings contain local absolute paths in hook commands)
- [[cli#mcp]] server registered in `.mcp.json` at the project root (added to `.gitignore` since it contains absolute paths)

### Experiments

[[src/cli/experiments.ts#EXPERIMENTS]] lists individually selectable experiments. `lat init --experimental` explains each one and opens a checklist using the project's saved choices.

The first experiment, `commit-hooks`, moves validation from agent completion to staged Git commits. It is disabled by default. Ordinary `lat init` preserves choices; rerun with `--experimental` and uncheck an experiment to disable it. Noninteractive experimental selection is rejected rather than implicitly accepting or clearing choices. Canceling before setup leaves previous choices intact.

[[src/cli/experiments.ts#writeExperiments]] atomically writes confirmed booleans to the local `lat.md/.cache/experiments.json`, with `version: 1` and an `experiments` mapping. Unknown IDs are preserved for future experiments. [[src/cli/experiments.ts#readExperiments]] rejects malformed or unsupported settings without overwriting them; missing settings disable all experiments.

[[src/cli/experiments.ts#isExperimentEnabled]] reads the active project's choices each time, so hook invocations and generated templates do not depend on shell variables or process-global state. Explicit init targets use their own choices. Deleting the cache resets experiments; rerun init to synchronize installed integrations afterward. Existing custom instructions and hooks retain their normal ownership protections.

#### Projects without Git

The commit-hooks experiment needs a commit to hook into. Outside a Git worktree, init warns the user and offers end-of-turn agent hooks as a fallback.

After experiment selection, [[packages/core/src/init-version.ts#isGitWorktree]] tests the target of an opted-in init. Without Git, init warns that Lat works best where `lat check` can be enforced as a pre-commit hook and suggests running `git init` before `lat init`. An interactive user may stop there, leaving saved choices and agent files untouched, or continue without Git.

Continuing asks whether `lat check` may be enforced through coding agent hooks instead. The answer selects the run's [[src/cli/init.ts#Workflow]]:

- **commit** — opted in, inside Git. Installs the [[cli#init#Git hook installation|Git hook]]; agents get prompt context only.
- **completion** — opted in, no Git, hooks accepted. Keeps Claude/Codex `Stop` hooks and the Cursor `stop` hook, and enables the Pi and OpenCode completion callbacks. Noninteractive runs use this workflow without asking.
- **manual** — opted in, no Git, hooks declined. Nothing enforces validation; instructions still ask the agent to run `lat check` after every task.
- **stable** — not opted in. Git is never probed and nothing is asked.

Opted-in Pi and OpenCode plugins share one template each; init injects the workflow, which gates the completion callback and selects the reminder wording. Their callback only runs `lat check`. `AGENTS.md`, Copilot instructions, and Cursor rules use the stable templates unless the workflow is commit.

Runtime hooks and [[cli#gen]] apply the same rule through [[src/cli/experiments.ts#usesCommitChecks]], so the fallback needs no saved answer and init asks again on each run.

A project that later gains a repository has silent stop hooks until init is rerun. To close that gap, init records the opted-in workflow in `lat.md/.cache/lat_init.json`, read by [[packages/core/src/init-version.ts#readInitValidation]]. A full [[cli#check]] that finds a completion or manual setup inside a Git worktree warns that a pre-commit hook would serve better and asks the user to rerun `lat init`. Only such projects pay for the Git probe.

### Git hook installation


[[src/cli/git-hook-install.ts#installGitHook]] installs agent-only commit validation when the project has enabled the commit-hooks experiment and sits inside a Git worktree, preserving existing hook ownership and configuration.

[[src/cli/git-hook-install.ts#supportsConfiguredHooks]] selects repository configuration hooks on Git 2.54 and newer. Init registers `hook.lat-md.command` and its `pre-commit` event in local Git config, pointing to a separate launcher in the common Git directory. Existing scripts, hook managers, and `core.hooksPath` remain intact. Named hooks run before traditional scripts; workflows that stage files in those scripts must run `lat hook git-pre-commit` again after staging to validate the final index.

On older or unrecognized Git versions, init uses the default `hooks/pre-commit` launcher. Custom or edited hooks, hook managers, and any configured hooksPath receive integration instructions instead of automatic installation. Neither path redirects hooksPath, appends to unknown scripts, or changes global hooks.

Launchers use [[src/cli/agent-invocation.ts#resolveLatInvocation]] to capture the installed runtime without an npm download at commit time, resolving the active worktree at execution time. Missing runtime or entrypoint permits the commit and prints a repair instruction. Common Git directories support linked worktrees and nested project initialization; non-Git projects skip installation.

A content hash identifies unmodified Lat launchers for idempotent refresh. Upgrading to configuration hooks removes an unchanged legacy Lat script only after registering its replacement. Edited Lat launchers and conflicting, inherited, or disabled `hook.lat-md` configuration remain untouched and require manual integration. Unrelated named hooks are preserved.

[[src/cli/git-hook-install.ts#installGitHook]] uses native filesystem resolution for the common Git directory so case differences, symlink aliases, and Windows short names do not make worktrees disagree about the configured launcher path.

Init removes legacy Lat stop handlers from existing Claude, Codex, and Cursor settings, even for agents not selected again. Existing Pi/OpenCode plugins are refreshed through the normal generated-file ownership and overwrite rules; user-modified plugins remain subject to those rules. Generated instructions move validation from every response to commit time. The stable initialization version is unchanged, so existing projects are not prompted to migrate to an experiment.

Disabling the experiment restores installed completion integrations, including previously configured agents not selected again. The shared Git launcher remains installed and skips projects without a saved opt-in, preserving enabled projects in other worktrees.

### Initialization write boundaries

Setup validates project destinations before reading or writing them, rejecting escaping or dangling symlinks in files and ancestor directories.

The shared [[packages/core/src/project-write.ts]] guard covers generated instructions, skills, plugins, hooks, MCP settings, ignore files, local preferences, experiment choices, and init metadata. Git launchers use the Git-discovered common metadata directory as their boundary. Writes replace validated files atomically and preserve existing in-project symlinks and user-edit prompts. This protects against repository-planted paths; it does not promise isolation from a same-user process racing filesystem changes.

### Pi

Sets up a Pi extension that registers lat tools as native Pi tools and hooks into the agent lifecycle.

- `AGENTS.md` — shared instruction file (created in the shared step)
- `.pi/extensions/lat.ts` — TypeScript extension generated from `templates/pi-extension.ts` with an executable and prefix argument array injected. [[src/cli/agent-invocation.ts#resolveLatInvocation]] runs local `.js` builds through their Node executable, captures `node <execArgv> <script>` for `.ts` source files run via tsx, and invokes executable wrappers or standalone binaries directly. Registers six tools (`lat_search`, `lat_section`, `lat_locate`, `lat_check`, `lat_expand`, `lat_refs`) that invoke the CLI without a shell, preserving queries as literal arguments. Query tools run asynchronously and honor cancellation; a failed or timed-out command surfaces the CLI's message as a tool error rather than an empty result. `lat_search` allows two minutes because a first search may build the index, and other tools allow 30 seconds. Each tool provides a `renderCall` method so the Pi TUI displays the query/parameters inline in the tool call header (e.g. `lat search "query text"`). The `lat_search` and `lat_section` tools also provide a `renderResult` method that shows a collapsed preview (first 4 lines) by default and renders the full output as styled markdown (via pi's `Markdown` component and `getMarkdownTheme()`) when expanded via Ctrl+O (`expandTools` keybinding). Registers custom message renderers for `lat-reminder` and `lat-check` that show a collapsed one-liner by default and expand to full markdown-rendered content on Ctrl+O. Hooks into `before_agent_start` (injects a visible search reminder via `customType` message with `display: true`) and `agent_end` (runs `lat check` + diff analysis, sends a visible follow-up message if something needs fixing).
- `.pi/skills/lat-md/SKILL.md` — skill spec generated from `templates/skill/SKILL.md`. Teaches the agent how to author and maintain `lat.md/` files (section structure, wiki links, code refs, test specs). Pi discovers it automatically from the `.pi/skills/` directory.
- `.pi` directory added to `.gitignore` (extension and skills contain local paths)

### Cursor

Sets up `.cursor/rules`, a Cursor stop hook, and the MCP server for Cursor.

- `.cursor/rules/lat.md` — rules file generated from `templates/cursor-rules.md`, references MCP tools instead of CLI commands
- `.cursor/hooks.json` — generated stop hook config (`version: 1`) that runs `lat hook cursor stop`. It enforces the end-of-task `lat check` and `lat.md/` sync reminder in Cursor's native hook format.
- [[cli#mcp]] server registered in `.cursor/mcp.json`
- `.agents/skills/lat-md/SKILL.md` — skill spec for authoring `lat.md/` files, placed in the cross-agent standard skills directory

The `.cursor` directory is added to `.gitignore` because its hooks and MCP config may contain local paths. Cursor still relies on rules plus MCP for prompt-time search guidance because its hooks do not reliably inject prompt-specific context the way Claude/Pi integrations do.

### VS Code Copilot

Sets up `copilot-instructions.md` and registers the MCP server for VS Code Copilot.

- `.github/copilot-instructions.md` — instructions file written using marker-based append mode, preserving any user content outside the markers
- [[cli#mcp]] server registered in `.vscode/mcp.json`
- `.agents/skills/lat-md/SKILL.md` — skill spec for authoring `lat.md/` files, placed in the cross-agent standard skills directory

### OpenCode

Sets up an OpenCode plugin that registers lat tools as native OpenCode tools and hooks into the session lifecycle. Tool arguments are passed literally to the child process, without shell evaluation.

- `AGENTS.md` — shared instruction file (created in the shared step)
- `.opencode/plugins/lat.ts` — TypeScript plugin generated from `templates/opencode-plugin.ts` with the lat invocation command injected. Uses `@opencode-ai/plugin` to register six tools (`lat_search`, `lat_section`, `lat_locate`, `lat_check`, `lat_expand`, `lat_refs`) that invoke the CLI without a shell, preserving queries as literal arguments. Query tools share Pi's asynchronous execution, timeouts, and error reporting. Hooks into `session.idle` (runs `lat check` + diff analysis, logs a warning via `client.app.log` if something needs fixing).
- `.agents/skills/lat-md/SKILL.md` — skill spec for authoring `lat.md/` files, placed in the cross-agent standard skills directory
- `.opencode` directory added to `.gitignore` (plugin contains local absolute paths)

### Codex

Sets up AGENTS.md, lifecycle hooks, the MCP server, and skills for the Codex CLI agent.

- `AGENTS.md` — shared instruction file (created in the shared step)
- `.codex/hooks.json` — merges lat-owned `UserPromptSubmit` and `Stop` command hooks while preserving unrelated hooks. The prompt hook injects reminders and supplies indexed lat.md context; the stop hook runs validation and continues the turn when documentation needs work. Codex requires users to review and trust project hooks through `/hooks` before they run.
- [[cli#mcp]] server registered in `.codex/config.toml` as a `[mcp_servers.lat]` TOML table
- `.codex` directory added to `.gitignore` (hooks and config can contain local absolute paths)
- `.agents/skills/lat-md/SKILL.md` — skill spec for authoring `lat.md/` files, placed in the cross-agent standard skills directory
- `.codex/skills/lat-md/SKILL.md` — same skill spec in Codex's native skills directory

All setup steps are idempotent — existing configuration is detected and skipped.

`.gitignore` entries are only added if the target path is not already tracked in git (`git ls-files`); if tracked, the step prints a warning and skips to avoid a no-op ignore rule.

### Generated instruction ownership

Generated agent instructions and `lat-md` skills direct project-specific documentation into `lat.md/` so it survives setup refreshes.

The `AGENTS.md` and `lat-md` `SKILL.md` templates state that these generated files are owned by lat tooling and may be replaced by a later `lat init`. Agents must record project guidance in `lat.md/` rather than changing generated copies.

The [shared authoring guidance](../../templates/skill/SKILL.md) directs agents to bind implementation-owned symbols and defaults to validated source links instead of copying bare identifiers or literal values. It prefers the narrowest relevant symbol over a whole-file link, reserving file and directory links for module-level explanations or targets without a supported symbol.

Generated Markdown instructions obey Lat's local validation rules, so symlinked or shared instruction files remain valid even when they also live inside the project's graph directory.

### Marker-based append mode

Shared files use `appendTemplateSection` to preserve user content outside lat's managed section.

Template content is wrapped in visible `%% lat:begin %%` / `%% lat:end %%` markers. Applies to AGENTS.md and `.github/copilot-instructions.md`. On re-run: if markers exist and the section matches, it's skipped ("already up to date"); if the section matches the stored hash (unmodified by user), it's replaced in-place; if the user edited the section, init asks before replacing. If the file exists but has no markers (old full-overwrite init), and the full-file hash matches the stored hash, the existing content is migrated to marker format in-place. If the file has user content and no markers, the section is appended to the end. All other agent files (rules, skills, hooks, extensions, plugins) still use full-file `writeTemplateFile` since lat owns those entirely.

Implementation: [[src/cli/init.ts]], checklist menu in [[src/cli/checklist-menu.ts]], single-select menu in [[packages/core/src/cli/select-menu.ts]], version tracking in [[packages/core/src/init-version.ts]]

## paths

Print resolved configuration, cache, and project storage locations as Markdown headings and lists, with inline-code paths and short descriptions. Missing files are labeled without creating them, and the command works outside a project.

`lat paths --config` prints only the user configuration file location and existence status. The previous `lat config` command remains a hidden compatibility alias. Neither command displays secrets or runs credential helpers.

`--dir` selects the project. Project output includes canonical and local configuration, configured local external working trees, the managed Git cache, parsed results, and downloaded external files. The full CLI also lists search databases and locks, initialization state, and default UI build outputs. Transient implementation storage is omitted. `lat-core paths` lists only core storage.

Implementation: [[packages/core/src/cli/paths.ts#pathsCommand]]

## Configuration File

User-level configuration stores embedding preferences and optional hosted credentials. `lat paths --config` reports the effective path, honoring `XDG_CONFIG_HOME`.

Defaults are `~/.config/lat/config.json` on Linux, `~/Library/Application Support/lat/config.json` on macOS, and `%APPDATA%\Config\lat\config.json` on Windows. On Windows, a `config` subdirectory is also appended to `XDG_CONFIG_HOME`; the XDG library matches the parent directory’s capitalization.

Currently supports:

- `repos` — per-repository embedding preferences keyed by absolute `lat.md/` path; `lat init` records `embedding: "local"` unless the user explicitly selects hosted embeddings
- `llm_key` — optional hosted embedding API key, set manually by power users and used when `LAT_LLM_KEY` is not set

Key resolution order: `LAT_LLM_KEY` > `LAT_LLM_KEY_FILE` > `LAT_LLM_KEY_HELPER` > config file `llm_key`. This applies to `lat search`, `lat reindex`, `lat init`, and the MCP `lat_search` tool.

Implementation: [[packages/core/src/config.ts]]

## hook

Handle agent hook events. Called by agent hooks configured during `lat init`, not directly by users.

Usage: `lat hook <agent> <event>` or `lat hook git-pre-commit`.

Currently supports:

- `claude` with `UserPromptSubmit` and `Stop`
- `codex` with `UserPromptSubmit` and `Stop`
- `cursor` with `stop`
- `git-pre-commit` for opted-in projects

### UserPromptSubmit

Reads the hook input from stdin (Claude JSON with `user_prompt` or Codex JSON with `prompt`). Outputs the shared Claude/Codex JSON shape with `additionalContext` containing:

1. A directive to ALWAYS run `lat search` on the user's intent before starting work — even for seemingly straightforward tasks — because search may reveal critical design details, protocols, or constraints. Includes a hard gate: do not read files, write code, or run commands until search is done.
2. A reminder that `lat.md/` must stay in sync with meaningful codebase state: update relevant current-state sections for implemented behavior, architecture, or test changes. Plans may be drafted in `lat.md/` alongside implementation, with the intent that by commit time they describe what was implemented. Otherwise, keep proposals, hypothetical designs, and future work outside `lat.md/` unless the user explicitly requests them there. Do not use `lat.md/` as a journal/changelog or grow it for insignificant details.
3. Runs [[src/cli/search.ts#runPromptSearch]] on the user prompt, which keeps the index current without blocking the prompt on a full embed pass (see [[cli#hook#UserPromptSubmit#Prompt search index]]). Then [[src/cli/hook-context.ts#formatPromptSearchContext]] renders the matches as a compact, size-capped summary (see [[cli#hook#UserPromptSubmit#Prompt context budget]]) so the agent sees what is relevant before it starts work and reads the rest with `lat section`. Gracefully degrades when nothing is indexed yet or the backend can't serve the index.

#### Prompt search index

Prompt hooks refresh an existing index inline when the change is small and build a missing or heavily changed index in a detached process, so vault edits are visible on the next prompt.

[[src/cli/search.ts#runPromptSearch]] uses the same incremental path as `lat search`: an unchanged project reuses the published index, and an edit re-embeds only passages whose input hashes are new. It bounds that work with [[src/cli/search.ts#IndexLimits]]. More than [[src/cli/search.ts#PROMPT_INDEX_MAX_EMBEDDINGS]] new passages make [[src/search/index.ts#indexSections]] stop with [[src/search/index.ts#IndexBudgetExceededError]] before any write. The hook never waits for another writer: a held writer lock fails at once with [[src/search/lock.ts#SearchBusyError]]. In both cases it searches the previously published index, which stays intact because writers work on a staging copy.

Without `search.db` (a fresh clone or linked worktree, each of which has its own `lat.md/.cache`), the hook injects no search results and never loads an embedder. [[src/search/background.ts#startBackgroundIndex]] then launches the current CLI as a detached `lat search` with no query, which builds the index with the usual backend selection. An over-budget change starts the same background update.

Concurrent prompts start at most one build. The launcher first probes the writer lock without waiting and skips when a writer is active. It then claims [[src/search/background.ts#BACKGROUND_INDEX_MARKER]] in the cache directory by exclusive creation. [[src/search/cache.ts#writeIndex]] removes the claim after any successful index write. A failed build (rejected key, unsupported key, reindex required) leaves its claim, so retries wait out [[src/search/background.ts#BACKGROUND_INDEX_COOLDOWN_MS]] instead of spawning on every prompt. All failures stay silent: the prompt still receives its reminders and the agent can run `lat search` itself. Setting `_LAT_DISABLE_BACKGROUND_INDEX=1` stops the hook from launching builds.

#### Prompt context budget

Prompt hook search context is hook-only and bounded: broad sections stop crowding out specific ones, and every prompt pays a predictable cost. `lat section` CLI and MCP output stay complete.

Full section output repeats every descendant's text and every backlink with code snippets, which reached 6–28 KB per prompt on this vault. Instead, [[src/cli/hook-context.ts#formatPromptSearchContext]]:

- Orders matches with [[src/cli/hook-context.ts#preferSpecificMatches]]: a section whose descendant also matched moves behind all more specific matches, keeping search rank otherwise.
- Renders each section's own body only (up to its first child heading), truncated to [[src/cli/prompt-context-settings.ts#PROMPT_SECTION_BODY_MAX_BYTES]] with a `lat section "<id>"` pointer, followed by its subsections as ids with overview paragraphs.
- Lists subsections, outgoing links, and backlinks (Markdown sections and `@lat:` code locations, without snippets) up to [[src/cli/prompt-context-settings.ts#PROMPT_CONTEXT_MAX_LIST_ITEMS]] each, then an "and N more" line naming `lat section` or `lat refs`. Descendants' code references stay with the descendants.
- Keeps the whole search context within [[src/cli/prompt-context-settings.ts#PROMPT_CONTEXT_MAX_BYTES]] (6 KB by default) by dropping whole lower-ranked sections that no longer fit and naming them in a closing note. Five default results at about 1.2 KB each fit, so the full hook payload with its guidance stays near 7 KB. A budget too small for even the header and omission note injects nothing.

These are defaults; [[cli#hook#UserPromptSubmit#Prompt context settings]] can change each of them.

#### Prompt context settings

Projects and individual machines can tune the prompt hook's result count and size limits without code changes; unset keys keep the defaults.

[[src/cli/prompt-context-settings.ts#readPromptContextSettings]] merges, key by key, the defaults in [[src/cli/prompt-context-settings.ts#DEFAULT_PROMPT_CONTEXT_LIMITS]], then `lat.prompt-context` in the `lat.md/lat.md` frontmatter (shared with the repository), then `prompt-context` in the gitignored `lat.md/config.local.yaml` (this machine only):

```yaml
---
lat:
  prompt-context:
    max-results: 5           # search results requested; 0 disables prompt search
    max-bytes: 6144          # whole injected search context; 0 injects nothing
    section-max-bytes: 1200  # one section's own body
    max-list-items: 5        # subsections, references, and backlinks per list
---
```

Values are non-negative integers (`section-max-bytes` at least 1, `max-results` at most 50); unknown keys are rejected. The hook never fails on a bad setting: an invalid file contributes nothing, the remaining layers still apply, and the injected context starts with one `Ignoring invalid prompt hook setting in <file>: <reason>` line per rejected file so the agent can point it out.

### git-pre-commit

[[src/cli/git-hook.ts#gitPreCommit]] validates affected opted-in Lat projects for detected agents. Validation defaults to staged contents, with an optional working-tree mode; substantial staged code churn also requests a coverage review.

[[src/cli/git-hook.ts#isAgentCommit]] uses `@vercel/detect-agent`. Claude and Cowork additionally need an explicit `AI_AGENT` identity or the child-session marker, because broad Claude IDE markers can appear in manual terminals. Unknown identities skip checks. This is a workflow guardrail, not tamper-proof enforcement.

Each project's opt-in comes from its local experiment settings in the committing worktree; those settings are not copied into the staged snapshot. A shared launcher skips projects with missing or disabled choices. The hook honors Git's supplied index, including temporary indexes for path-specific commits, and discovers affected root and nested projects from staged paths. In the default staged mode, [[src/cli/git-hook.ts#exportIndex]] streams raw blobs into a temporary tree without checkout filters, stashing, or modifying the working tree or index. Gitlinks become empty directories; submodule working files and unstaged or untracked files are not copied. Containment compares canonical paths so an aliased temporary directory accepts internal symlinks. Escaping or dangling staged symlinks fail validation.

Each affected project runs the full checker in a subprocess with Git repository-local environment variables cleared. Staged mode supplies a staged-file inventory, reports original project paths, and asks the agent to stage fixes before retrying. Its temporary tree and external checkout caches are removed afterward. External references use staged canonical configuration without ignored local overrides, so staged checks may require retrieval on a cold snapshot.

[[src/cli/git-hook.ts#requestDocumentationReview]] stops an otherwise valid commit when staged source additions and deletions total at least [[src/cli/git-hook.ts#REVIEW_CODE_LINES|the review threshold]] across affected opted-in projects. Its message asks the agent to review whether important behavior, architecture, and test changes are covered in Lat.

After review, the agent may retry the original commit command with `LAT_BYPASS_COMMIT_HOOK=1` when no documentation update is needed or coverage is already sufficient. If coverage is missing, the agent updates and stages the relevant documentation before retrying with that flag. Only the exact value `1` skips the review reminder; validation in either mode and other Git hooks still run. Nothing is persisted between attempts.

The review heuristic uses Git’s active index, including initial and partial commits. It ignores unstaged and untracked work, binary diffs, documentation paths, and excluded fixture subtrees. Existing Lat edits do not suppress it: line counts cannot establish semantic coverage. Validation failures take precedence and are reported without the review reminder. Failure to read the heuristic diff is ignored.

Only commits invoking this hook are covered; automatic merge commits need separate pre-merge-commit wiring. Generated instructions describe the scoped environment flag for review acknowledgment instead of Git’s general `--no-verify` bypass.

#### Validation mode

[[src/cli/git-hook.ts#readHookConfig]] reads the repository-wide validation mode from the staged root document. The default is `staged`; `working-tree` opts into checking files as they exist on disk.

Set `lat.git-pre-commit.validation: working-tree` in the Git repository's `lat.md/lat.md` frontmatter and stage that file. The mode applies to all affected opted-in projects, including nested ones. Unknown or malformed values fail validation; an unstaged configuration edit cannot change the selected mode.

Working-tree mode invokes the regular full checker in each affected project's directory without exporting an index snapshot or replacing its caches. Ignored checkouts, untracked link targets, local external-source overrides, and unstaged edits have the same visibility as an ordinary `lat check`. Validation may therefore pass for unstaged repairs or fail for unstaged errors; it does not certify the committed file versions. The review reminder still counts only staged code churn. See [[lat-workflow#Pre-commit validation mode]] for configuration syntax.

#### Excluded fixture projects

[[src/cli/git-hook.ts#readHookConfig]] reads repository-wide project exclusions from the staged root document, allowing deliberately invalid fixtures without disabling validation of real projects.

The Git repository's `lat.md/lat.md` frontmatter may set `lat.git-pre-commit.exclude-projects` to a list of repository-relative directory paths. Each path excludes that project and all descendant projects from automatic hook discovery. Paths use forward slashes, with no leading or trailing slash, empty components, `.` or `..` components, or glob syntax. Malformed settings fail the hook.

Only the staged configuration applies in either validation mode; unstaged exclusion edits cannot suppress errors. Exclusions do not remove files from validation inputs, suppress checks in ancestor projects, or change explicit `lat check` behavior. This repository excludes `tests/cases` because it contains intentionally invalid graphs. See [[lat-workflow#Fixture projects]] for configuration syntax.

### Stop

The default workflow validates at completion. Opted-in projects inside a Git worktree treat Claude/Codex Stop and Cursor stop commands as silent no-ops, including stale installed handlers.

[[src/cli/experiments.ts#usesCommitChecks]] makes that decision on each invocation. Opted-in projects without Git keep validating here.

Conditionally continues Claude or Codex — only when something is actually wrong. Both agents use the same `decision: "block"` response and `stop_hook_active` loop guard.

1. **No `lat.md/` dir** — exit silently.
2. **Run `lat check`** — always, on both first and second pass.
3. **Second pass** (`stop_hook_active` true) — if check still fails, print warning to stderr (no block, loop stops). If check passes, exit silently.
4. **First pass** — measure churn via [[src/cli/hook.ts#analyzeDiff]]: project-relative `git diff HEAD --numstat --relative -- .` covers tracked changes, while NUL-delimited `git ls-files --others --exclude-standard -z -- .` discovers untracked files and respects Git ignore rules. Both scans stay within the discovered Lat project when it is nested in a larger Git worktree. The hook counts regular files under `lat.md/` plus code files matching [[packages/core/src/source-formats.ts#SOURCE_FILE_EXTENSIONS]]; it classifies untracked paths before reading them, so unrelated files are skipped. This makes a freshly scaffolded, never-committed `lat.md/` visible. Outside a Git worktree, diff analysis contributes zero churn by design: Git is optional, so validation still runs but the sync reminder is disabled. Skip the ratio check if `codeLines < 5` or `latMdLines >= 50`; otherwise flag `needsSync` when `latMdLines < codeLines * 5%`.
5. **Decision** — both pass: exit silently, clean output. Check failed + needs sync: block ("update relevant current-state `lat.md/` sections if needed, then run `lat check` until it passes"). Check failed only: block ("run `lat check` until it passes"). Needs sync only: block with explicit context ("not updated" when 0 lat.md lines, "may not be fully in sync (N lines)" when some changes exist but below ratio) and a reminder not to add journal/changelog noise.

### cursor stop

Runs the same `lat check` and diff analysis as Claude's `Stop` hook, but emits Cursor's `followup_message` payload instead of Claude's block response so the agent continues its loop in Cursor.

Implementation: [[src/cli/hook.ts]]

## mcp

Start the MCP (Model Context Protocol) server over stdio. Exposes lat.md tools to any MCP-capable coding agent (Claude Code, Cursor, VS Code Copilot).

Usage: `lat mcp`

Clients invoke this as `lat mcp`. The `lat init` wizard registers the MCP server using the absolute path to the current `lat` binary, so it works regardless of how `lat` was installed. The server exposes six tools:

- **lat_locate** — find sections by name (wraps [[cli#locate]])
- **lat_section** — show section content with outgoing/incoming refs (wraps [[cli#section]])
- **lat_search** — semantic search across sections (wraps [[cli#search]])
- **lat_expand** — expand `[[refs]]` in text (wraps [[cli#expand]])
- **lat_check** — validate links and code refs (wraps [[cli#check]])
- **lat_refs** — find references to a section (wraps [[cli#refs]])

Each MCP tool calls the same command function as the CLI (e.g. `locateCommand`, `refsCommand`, `searchCommand`), passing a `CmdContext` with `plainStyler` and `mode: 'mcp'`. The `toMcp()` helper converts `CmdResult` to MCP response format. Uses `@modelcontextprotocol/sdk` with stdio transport. Resolves `lat.md/` from cwd.

Implementation: [[src/mcp/server.ts]]

## search

Hybrid lexical and semantic search returns ranked sections with matching source passages. Local embeddings work offline; hosted models remain available through the existing backend selection rules.

Usage: `lat search [query] [--limit <n>] [--min-similarity <score>] [--preview passage|intro|both] [--debug]`.

With no query, search builds or updates the index. With a query it checks document freshness before retrieval. Unchanged projects reuse their published index without embedding or copying a generation. Prompt hooks apply small updates inline and leave larger or initial builds to a background `lat search` ([[cli#hook#UserPromptSubmit#Prompt search index]]).

The semantic minimum defaults to 0.20 ([[src/search/search.ts#DEFAULT_MIN_SIMILARITY]]). Lexical evidence qualifies independently. The limit defaults to five ([[src/search/search.ts#DEFAULT_SEARCH_LIMIT]]); the UI requests ten. Empty queries return no matches and oversized embedding queries fail explicitly.

Passage previews are the default. `--preview intro` restores introduction previews; `both` displays both without changing ranking. `--debug` includes hybrid rank score, channel ranks and contributions, cosine similarity, and candidate-budget diagnostics. Hybrid scores are not confidence values.

CLI and MCP share [[src/cli/search.ts#runSearch]]. The MCP argument is `minSimilarity`; the old threshold option is removed. [[src/search/query.ts#openIndexedSearchSession]] owns one published database generation and embedder for repeated runtime queries.

### Backend selection

lat.md contains no embedding-generation logic — [[src/search/embedder.ts#embedderForIndex]] resolves
an `Embedder` and hands it to the pipeline. The backend is **governed by the index**, not re-decided
from the environment on each search: `meta.embedding_model` (see [[cli#search#Storage]]) is
authoritative.

- **Fresh index** (no `meta` yet — first run, the regenerable `.cache` was wiped, or a legacy
  `.cache` from a version that never recorded the model) — a durable per-repo preference wins first:
  [[cli#init]] defaults new repositories to local and asks before using an available hosted key;
  [[cli#reindex]] maintains explicit backend changes in the config's `repos` map, keyed by lat.md
  dir. A local preference rebuilds locally and ignores any key. Repositories without a preference
  decide from the environment (key → hosted, else local). The resulting model is recorded in `meta`
  only after the index build succeeds, so a failed build never pins a broken backend. A legacy
  `.cache` that has rows but no recorded
  model is dropped and rebuilt from scratch (its vectors may be a different dimension), never queried.
- **`local:`-prefixed model** — use the local backend; `LAT_LLM_KEY` is ignored entirely.
- **Remote model** — the key is required and is used to embed the query on **every** search. If it
  is absent, rejected (401/403 → `EmbeddingAuthError`), or resolves to a different model, `lat search`
  throws [[src/search/embedder.ts#ReindexRequiredError]] and stops — it never silently switches or
  rebuilds. The user runs [[cli#reindex]] to re-decide the backend.

Key resolution is unchanged ([[packages/core/src/config.ts#getLlmKey]], priority: `LAT_LLM_KEY` →
`LAT_LLM_KEY_FILE` → `LAT_LLM_KEY_HELPER` → `llm_key` config). The key prefix picks the hosted
provider (detected in `@lat.md/embed`):

- (no key) — **local** `@lat.md/embed-minilm-fp16` (all-MiniLM-L6-v2, 384 dims, name `local:minilm-l6-v2`)
- `sk-...` — OpenAI (`text-embedding-3-small`, 1536 dims)
- `vck_...` — Vercel AI Gateway (`openai/text-embedding-3-small`, 1536 dims)
- `sk-ant-...` — Anthropic (not supported, errors with guidance)
- `REPLAY_LAT_LLM_KEY::<url>` — test-only replay server for the hosted path

Implementation: [[src/search/embedder.ts]], [[packages/core/src/config.ts]]

### Embeddings

[[rag-architecture#Embedding backends]] defines the shared local and hosted embedder contract, tokenizer limits, and model selection. This command uses that implementation for indexing and query vectors.

### Storage

[[rag-architecture#Search database storage]] defines the embedded database, staging-file replacement, writer locking, and fresh rebuilds used by search.

### Indexing

[[rag-architecture#Coverage and ownership]], [[rag-architecture#Chunk boundaries]], and [[rag-architecture#Embedding reuse after edits]] define passage construction and vector reuse. Ordinary search updates the index; explicit reindexing rebuilds it.

### Vector Search

[[rag-architecture#Lexical analysis]] and [[rag-architecture#Candidate retrieval and fusion]] define the shared retrieval algorithm. [[rag-architecture#Result contract]] describes scores and evidence returned to command, MCP, and browser consumers.

## reindex

Explicitly rebuilds the complete hybrid index; ordinary search also performs incremental indexing. Usage:
`lat reindex [--local] [--remote] [--yes]`.

Backend selection honors the **durable per-repo preference**: a repo pinned to local rebuilds local
and ignores `LAT_LLM_KEY` (printing a note when a key is nonetheless set). Flags override: `--local`
forces the offline model; `--remote` re-resolves from the key (the escape hatch back to hosted, and
errors if no key is set). A bare run on an _unpinned_ repo decides from the environment. This is how
a user migrates — e.g. after removing a key, or when a key is rejected.

If a key is used but rejected, `lat reindex` verifies it with a probe embed first (so an invalid key
never wipes a working index), then **asks the user to confirm** the switch to local. On yes it
rebuilds local, records `local:…` in `meta`, and sets the durable `local` preference — so subsequent
`lat search` runs ignore the key and the choice survives a `.cache` wipe or fresh clone (choosing
remote clears it). `--yes` skips the confirmation (CI / non-interactive); when the shell isn't a TTY
and `--yes` isn't given, it errors rather than switching without consent.

A rejected key (401/403) is distinct from a **malformed or unsupported key prefix** (e.g. an
Anthropic `sk-ant-…` key, or an unrecognized prefix): the latter can't resolve a provider at all, so
`lat reindex` surfaces the provider-detection error as a clean message and exits without touching the
index — it never offers the local switch or crashes.

Implementation: [[src/cli/reindex.ts#reindexCommand]]

## Section Preview

Shared output format used by [[cli#locate]], [[cli#refs]], and [[cli#search]]. Each section is rendered as a bullet (`*`) with:

1. Kind label (`File:` or `Section:`) — file root sections vs subsections
2. Section id in `[[wiki link]]` syntax (path segments dimmed, final segment bold)
3. Match reason in parentheses (e.g. `(exact match)`, `(section name match)`, `(fuzzy match, distance 2)`)
4. "Defined in" label with file path (cyan) and line range
5. Body text quoted with `>` (first paragraph, guaranteed ≤250 chars by [[cli#check#sections]])

Commands that return multiple results use `formatResultList()` which adds a markdown `##` heading and consistent spacing.

Implementation: [[packages/core/src/format.ts]] — exports [[packages/core/src/format.ts#formatSectionId]], [[packages/core/src/format.ts#formatSectionPreview]], [[packages/core/src/format.ts#formatResultList]], and [[packages/core/src/format.ts#formatNavHints]]
