# AGVI usage analytics Rust prototype

This crate is an isolated, untracked prototype for the Rust-first usage-report strategy. It is not wired into src/tools/usage-report.ts, the plugin runtime, production configuration, or any release path.

## Boundary

The TypeScript adapter owns JSONL parsing, validation, model normalization, catalog lookup, metadata/effective-base handling, report-group ordering, formatting and fallback. It sends one bounded typed batch to Rust:

- modelSlot and groupSlot Uint32Array columns;
- four Float64Array token columns;
- rate plans with explicit known-vs-zero masks and ordered tiers.

Rust returns compact per-group records, token totals, USD and ordered unknown-rate class codes. No raw JSON, prompts, credentials or per-record estimate objects cross the boundary.

## Semantic contract

- Missing rates are represented by a mask; finite zero is known and billable-free.
- Metadata unknown-rate masking applies to the base rate set only; tier rate sets remain unchanged.
- Tier selection is first-match, half-open, ordered, gap-to-base and whole-request.
- Pricing/group identity is separate, so an unknown-model report label can coexist with a real catalog plan without using the wrong rates.
- Unknown-rate output preserves first occurrence order.
- Each class contribution is divided before addition, and records are accumulated sequentially.
- Unsupported shapes, malformed native results and native errors replay the authoritative TS report.

## Verification

- Rust unit tests: 3 passed.
- Adapter differential/fallback checks: 8 passed over a 100,000-record fixture.
- Main plugin TypeScript suite: 91/91 passed; typecheck passed.
- Offline Rust fmt, clippy with warnings denied, cargo test and release build passed.
- The optimized independent-process 1M benchmark and stage reports are in artifacts/agvi-pricing-rust-pilot-20261129/evidence/usage-analytics-rust/.

Production enablement remains a separate decision. The current prototype is suitable for further shadow/analytics research, not for automatic cutover.
