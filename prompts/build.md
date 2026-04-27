---
description: Full implementation workflow — scout gathers context, planner creates plan, worker implements, reviewer validates
---
Before running the chain, ask me 2-3 clarifying questions about:
- Edge cases I may not have considered
- Tradeoffs between approaches
- Any constraints or preferences for the implementation

Wait for my answers, then use the subagent tool with the chain parameter:

1. "scout" finds all code relevant to: $@
2. "planner" creates an implementation plan using {previous}
3. "worker" implements the plan using {previous}. Worker makes WIP commits and tracks progress.
4. "reviewer" validates all changes using {previous}. Runs build/lint/types/tests/secrets. Squashes WIP commits on approval.

After the chain, call save_plan with the planner's output, then:
- If reviewer approves: call task_complete
- If reviewer rejects: call task_move to "ready" with the reason
