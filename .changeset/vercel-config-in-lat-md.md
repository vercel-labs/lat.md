---
'lat.md': patch
'@lat.md/core': patch
---

`lat check` accepts `vercel.json` and `vercel.toml` at the root of `lat.md/` without requiring a link from Markdown, so a vault can carry Vercel configuration for preview deployments. The same names in subdirectories are still reported.
