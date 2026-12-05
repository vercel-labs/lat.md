---
'lat.md': patch
---

Generated agent instructions no longer say that `lat search` needs an API key. They say it uses a bundled local model and needs no key, and describe `LAT_LLM_KEY` only for projects that opt into hosted embeddings, with `lat reindex --local` to switch back.
