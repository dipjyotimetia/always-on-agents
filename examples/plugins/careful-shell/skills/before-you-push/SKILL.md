---
name: before-you-push
description: Checklist to go through before pushing commits. Use it whenever a task ends in a git push.
license: MIT
---
1. Run the project's tests and read their output.
2. Read `git diff @{upstream}...` and take out anything that does not belong to the task.
3. Look for keys and passwords in the diff. Stop and tell the operator if there are any.
4. Push the branch. Never force a push.
