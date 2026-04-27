---
description: Bug fix workflow — scout finds relevant code, worker diagnoses and fixes the bug
---
Use the subagent tool with the chain parameter to execute this workflow:

1. First, use the "scout" agent to find all code relevant to this bug: $@
   The scout should look for error handling, related tests, recent changes, and the specific area described.
2. Then, use the "worker" agent to diagnose and fix the bug using the context from the previous step (use {previous} placeholder).
   The worker should: identify root cause, implement the fix, run tests to verify, and commit with a "fix:" message.

Execute this as a chain, passing output between steps via {previous}.
