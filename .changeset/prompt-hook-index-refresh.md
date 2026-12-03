---
'lat.md': patch
---

Prompt hooks now keep the search index current instead of serving whatever `lat search` last built. Before searching, a prompt incrementally indexes small vault edits, so a new or changed section is visible on the next prompt. A fresh clone or linked worktree without an index, or a change too large to embed inline, starts one detached background `lat search`; that prompt gets no extra search context or the previous results, and later prompts use the finished index. The hook never waits for another index writer, and backend failures such as a missing or rejected key stay silent. Git hooks that ran `lat reindex` as a workaround are no longer needed.
