---
description: TDD workflow — scout gathers context, tester writes failing tests, worker implements to pass them
---
Use the subagent tool with the chain parameter to execute this workflow:

1. First, use the "scout" agent to find all code relevant to: $@
   The scout should also find existing test patterns and test infrastructure in the project.
2. Then, use the "tester" agent to write tests for "$@" using the context from the previous step (use {previous} placeholder).
   The tester writes tests that FAIL (RED phase).
3. Finally, use the "worker" agent to implement the feature to make the tests pass (use {previous} placeholder).
   The worker should run the tests after implementation to confirm they pass (GREEN phase).

Execute this as a chain, passing output between steps via {previous}.
