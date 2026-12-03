---
'lat.md': patch
'@lat.md/core': patch
---

Prompt hooks now inject a compact, size-capped summary of search matches instead of every match's full section output. More specific matches come before their parent sections, a matched parent shows its own text and one-line subsection overviews rather than every child, link and backlink lists stop after five entries without code snippets, and the whole search context stays within 6 KB, naming any dropped matches so agents can read them with `lat section`. `lat section` output in the CLI and MCP is unchanged. Projects can tune the result count and limits under `lat.prompt-context` in `lat.md/lat.md`, and each machine can override them under `prompt-context` in `lat.md/config.local.yaml`; invalid settings fall back to the defaults with a one-line notice.
