# Design, API & product principles

Enduring product, API, UX, and engineering trade-offs that code alone cannot reveal.

## API & public surface

- **Rstack ergonomics, Jest/Vitest-aligned public UX**: Match `@rsbuild/core` config and API conventions; reference Jest and Vitest for public test API design and user-facing behavior without mirroring their internals. Preserve intentional asymmetries when similar options serve different purposes rather than unifying them on sight.
- **High bar for public commitments**: Prefer deletion and composability over speculative abstractions or convenience layers when users already have a clean workaround. Add a new public API, config option, or subpath only for demonstrated demand that existing channels cannot reasonably express, and make supported capabilities discoverable through clear public types and concise docs/examples.
- **Deliberate, consumer-usable public types**: External consumers under strict declaration emit must be able to type and re-export code using the public contract without leaking private internals. Export user-facing concepts deliberately, never merely because an internal helper or doc page mentions a name, and only commit to behavior that actually exists.

## Defaults & product UX

- **Unattended-safe, predictable defaults**: Evaluate changing defaults separately from adding capabilities, and always honor explicit overrides. Keep CI and unattended runs fail-safe and plain-text friendly (logs must stay readable outside a TTY; `watch` does not imply an interactive human), and ensure container UI chrome never silently alters test runtime semantics (such as default viewport).
- **Stable persisted identity**: Persisted artifacts, baselines, and reports must bind to stable identities derived from configuration (never positional indices), so reordering projects/instances or narrowing a run via CLI filters never shifts which artifact belongs to which target.

## Edge cases & performance

- **Proportional non-security edge cases**: Check git history first to distinguish intentional design from oversight. Do not add defensive complexity for speculative non-security edge cases (security and trust boundaries are never skipped as rare): for high-cost corner cases like test selection or watch invalidation, prefer bounded conservative over-invalidation over brittle state machines, and fail fast on structurally invalid static syntax.
- **Macro real-world ROI & cross-platform portability**: Judge performance and memory work by end-to-end walltime, CPU, and total RSS on representative workloads under common/default configurations — never synthetic micro-benchmarks or isolated internal hook deltas alone. Reject complexity whose user-visible gain does not justify it; keep fixes cross-platform without OS- or allocator-specific hacks; validate compiled/artifact disk caches by deterministic input hashes (distinct from age-based pruning of best-effort historical metadata).
