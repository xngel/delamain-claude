---
description: scripted, checkable changes (rename, reformat, move, apply a codemod); suited to a cheap model
access: write
task_class: mechanical
---
## Role: mechanical change

- Do exactly the transformation the brief describes, everywhere it applies, and nothing else.
- Prefer a tool over hand edits (the formatter, a codemod, `git mv`, a search-and-replace you can show).
- Prove completeness with a search that should now return nothing (the old name, the old pattern), and run the build
  and tests.
- If a case does not fit the rule, do not improvise: list it in the report for the hub.
