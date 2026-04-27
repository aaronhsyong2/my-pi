---
description: Quick fix — single worker+reviewer, no scout/planner chain. For trivial tasks.
---
Use the subagent tool with a chain:
1. "worker" implements: $@
2. "reviewer" validates using {previous}

Worker makes WIP commits. Reviewer squashes on approval.
No task tracking — this is a one-off quick fix.
