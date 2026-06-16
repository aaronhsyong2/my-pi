# Local Review: Agent Observability (uncommitted)

**Reviewed**: 2026-06-16
**Branch**: `feat/agent-observability`
**Decision**: APPROVE with comments (after fixes applied this round)

## Summary
New observability system: pi extension (emit-only) → standalone Node collector (node:http + node:sqlite + SSE) → vanilla-JS dashboard, plus a `/implement-team` parallel patch. Two parallel reviews (TypeScript correctness + security) ran. The high-value security findings were fixed inline; remaining items are MEDIUM/LOW and tracked below. No build/lint/test tooling in repo → validation is `node --check` (syntax) only, all pass.

## Fixed this round
| Sev | File | Issue | Fix |
|---|---|---|---|
| HIGH | `index.ts` boot_snapshot | System prompt persisted + streamed over unauth SSE (secret-leak risk) | Redact by default; raw only if `OBS_CAPTURE_PROMPT=1`; length kept as drift signal |
| HIGH | `collector.ts` `readBody` | Unbounded body read → heap DoS | `MAX_BODY_BYTES` (4 MB) cap, destroy socket |
| MED | `collector.ts` `serveStatic` | `startsWith(PUBLIC_DIR)` traversal bypass via `public-evil/` sibling | Compare against `PUBLIC_DIR + sep` |
| MED | `collector.ts` `handleEvents` | Broadcast raw untrusted `ev` over SSE (injection sink) | Broadcast whitelisted projection only |
| MED | `collector.ts` request catch | 500 leaks file paths / SQL fragments | Generic message to client, detail to stderr |

## Fixed second round (deferred MEDIUMs, all 4)
| Sev | File | Issue | Fix |
|---|---|---|---|
| MED | `collector.ts` `/shutdown`,`/clear` | Unauthenticated destructive endpoints | `X-Obs-Token` gate; shared 32-byte token at `~/.pi/obs/token` (0600), created O_EXCL by collector, read by `index.ts`. Verified: no-token→401, token→200 |
| MED | `collector.ts` SSE set | Unbounded `sseClients` → FD/mem DoS | `MAX_SSE_CLIENTS` (50) cap, 503 before handshake |
| MED | `index.ts` `nextSeq` | Hook firing during `session_start` awaits → `session` null → seq=0 collision | Init session state synchronously before any await; patch identity after |
| MED | `collector.ts` `OBS_DB` | Arbitrary path accepted | `resolveDbPath()` — override honored only if absolute + under `homedir()`, else default + stderr warn |

## Deferred (LOW only — localhost dev tool mitigates)
| Sev | File | Issue | Note |
|---|---|---|---|
| LOW | `collector.ts` static | `readFileSync` blocks event loop | async read; low concurrency makes it minor |
| LOW | `app.js` (1273 L) | Exceeds 800-line convention | Intentional single-file vanilla JS; could split |
| LOW | `app.js` dedup | O(N) backward scan per event | Binary search (events are seq-sorted) |
| LOW | `app.js` `isRoot` | Falls back to `agent === "main"` even when `is_root === false` | Only fall back when `is_root` undefined |
| LOW | `collector.ts:54` | `__filename` CJS shim self-references in dead branch | Empirically fine (ESM path taken); cleanup only |
| LOW | `index.ts` `OBS_ROOT` | Env propagation to subagents is load-bearing for grouping | Verified: subagent spawn inherits parent env (no `env` override) |

## Validation
| Check | Result |
|---|---|
| Type check (tsc) | Skipped (no tsconfig) |
| Lint | Skipped (none) |
| Tests | Skipped (none) |
| `node --check` (all files) | Pass |

## Files Reviewed
Added: `extensions/observability/{types,index,collector}.ts`, `public/{app.js,index.html,styles.css}`. Modified: `README.md`, `install.sh`, `prompts/implement-team.md`.
