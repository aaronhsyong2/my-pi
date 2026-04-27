---
description: Refactor workflow — scout explores, planner designs changes, worker implements, reviewer validates
---
Use the subagent tool with the chain parameter to execute this workflow:

1. First, use the "scout" agent to thoroughly explore: $@
   The scout should map all usages, dependencies, and consumers of the code being refactored.
2. Then, use the "planner" agent to design the refactoring plan using the context from the previous step (use {previous} placeholder).
   The planner should ensure no breaking changes and identify all files that need updating.
3. Then, use the "worker" agent to execute the refactoring plan from the previous step (use {previous} placeholder).
   The worker should commit after each logical step.
4. Finally, use the "reviewer" agent to review the refactoring from the previous step (use {previous} placeholder).
   The reviewer should verify no regressions, no dead code left behind, and all tests pass.

Execute this as a chain, passing output between steps via {previous}.
