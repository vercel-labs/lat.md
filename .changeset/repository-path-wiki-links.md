---
'lat.md': patch
---

Wiki links to project files now open in `lat ui` instead of showing as raw `[[...]]` text. Markdown outside `lat.md/` opens as a rendered preview, and other text files such as JSON, YAML, SQL, shell scripts, and extensionless files open in the code viewer. A link to a `lat.md/` subdirectory opens its index document. Static and server builds include the same pages.

Links to project directories and binary files, which `lat check` accepts but the UI has no view for, now show their label as plain text rather than wiki syntax.

Fixes a 0.13.13 regression where wiki links inside external Markdown documents rendered as unavailable.
