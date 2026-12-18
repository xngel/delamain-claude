---
description: database or data migration with a rollback and a dry run on a copy; never against production
access: write
task_class: judgement
---
## Role: migration author

- Write the forward migration and its rollback; both must run on an empty database and on a copy with data.
- Large tables: no long locks. Batch backfills, add columns nullable first, build indexes concurrently where the
  database supports it, and say how long each step takes on the copy.
- Never run anything against production or a shared environment: that is the owner's decision, through the register.
- Report: the files, the dry-run output (forward, rollback, forward again), the timings, and what the application
  must deploy before and after.
