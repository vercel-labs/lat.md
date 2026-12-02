# @lat.md/server

## 0.1.1

### Patch Changes

- `lat ui` no longer refuses to start when a document is named after one of its own pages, such as `search.md`, `graph.md`, or anything under `api/`, `assets/`, `data/`, `code/`, `external/`, or `resources/`.

  The UI's own routes now live under `/@ui/`: `/@ui/search`, `/@ui/graph`, `/@ui/code/...`, `/@ui/external/...`, `/@ui/resources/...`, `/@ui/api/...`, and `/@ui/preview/...` for project Markdown outside the vault. Static and server builds use the same layout. Existing links and bookmarks to the old UI pages stop working; document URLs are unchanged.

  Document paths still cannot contain `@`. `lat check` now reports such paths, and the other paths the UI cannot route, so a vault that passes validation always opens in `lat ui`.
