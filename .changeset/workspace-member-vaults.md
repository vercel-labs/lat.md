---
'lat.md': patch
'@lat.md/core': patch
---

Improve Lat support for workspace member vaults. Automatic discovery stops at the enclosing Git worktree root. Use `--dir` to select a member for CLI commands, MCP, and agent hooks. Member initialization adds shared Git-root guidance and local MCP registrations for root-started agents. Lifecycle hooks stay in the member.
