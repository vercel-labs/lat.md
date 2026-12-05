---
'lat.md': patch
---

`lat init` takes `--agents` and `--command`, so a coding agent or a script can set up agent integrations without a terminal: `lat init --agents claude,codex --command global`. Unknown values fail before init changes anything. An unattended run without `--agents` still sets up no agents, and now ends by printing the `lat init --agents` command for the coding agent running it. When no terminal can confirm replacing a generated file the user edited, init keeps the file.
