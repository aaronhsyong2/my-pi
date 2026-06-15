---
description: Find deepening opportunities in a codebase — turn shallow modules into deep ones for testability and AI-navigability
---
# Improve Codebase Architecture

Surface architectural friction and propose **deepening opportunities** — refactors that turn shallow modules into deep ones.

## Glossary

Use these terms exactly:

- **Module** — anything with an interface and an implementation. _Avoid_: unit, component, service.
- **Interface** — everything a caller must know: types, invariants, error modes, ordering, config.
- **Implementation** — the code inside. **Adapter**: when the seam is the topic.
- **Depth** — leverage at the interface. **Deep** = high leverage. **Shallow** = interface nearly as complex as the implementation.
- **Seam** — where an interface lives; a place behaviour can be altered without editing in place.
- **Adapter** — a concrete thing satisfying an interface at a seam.
- **Leverage** — what callers get from depth.
- **Locality** — what maintainers get from depth: change, bugs, knowledge concentrated in one place.

Key principles:
- **Deletion test**: imagine deleting the module. If complexity vanishes, it was a pass-through.
- **The interface is the test surface.** Callers and tests cross the same seam.
- **One adapter = hypothetical seam. Two adapters = real seam.**

## Process

### 1. Explore

Read the project's domain glossary and any ADRs first.

Then use the "scout" agent via the subagent tool to walk the codebase. Note where you experience friction:

- Where does understanding one concept require bouncing between many small modules?
- Where are modules **shallow**?
- Where have pure functions been extracted just for testability, but the real bugs hide in how they're called?
- Where do tightly-coupled modules leak across their seams?
- Which parts are untested, or hard to test through their current interface?

Apply the **deletion test** to anything you suspect is shallow.

### 2. Present candidates

Present a numbered list. For each candidate:

- **Files** — which files/modules are involved
- **Problem** — why the current architecture is causing friction
- **Solution** — plain English description of what would change
- **Benefits** — explained in terms of locality and leverage, and how tests would improve

**Use CONTEXT.md vocabulary for the domain, and the glossary above for the architecture.**

Do NOT propose interfaces yet. Ask the user: "Which of these would you like to explore?"

### 3. Grilling loop

Once the user picks a candidate, walk the design tree — constraints, dependencies, the shape of the deepened module, what sits behind the seam, what tests survive.

Side effects happen inline:
- **New term not in CONTEXT.md?** Add it.
- **Sharpening a fuzzy term?** Update CONTEXT.md right there.
- **User rejects with a load-bearing reason?** Offer an ADR.

### 4. Design It Twice (optional)

When the user wants alternative interfaces, spawn 3+ sub-agents in parallel via the subagent tool. Each produces a radically different interface:

- Agent 1: "Minimize the interface — 1–3 entry points max."
- Agent 2: "Maximise flexibility — support many use cases."
- Agent 3: "Optimise for the most common caller."

Each outputs: interface, usage example, what the implementation hides, dependency strategy, trade-offs.

Present designs, compare by depth, locality, and seam placement. Be opinionated.

$@
