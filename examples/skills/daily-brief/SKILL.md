---
name: daily-brief
description: Compose the operator's morning brief from routines, open tasks and machine health.
metadata:
  schedule: "30 7 * * 1-5"
---
1. search_sessions for anything from the last 24 hours that is unresolved.
2. read_memory progress/ files that are not complete.
3. delegate to sysadmin: "Check disk, memory and failed services".
4. notify_user with at most 8 bullets: decisions needed first, then changes, then FYI.
   If nothing needs attention, record_silence instead.
