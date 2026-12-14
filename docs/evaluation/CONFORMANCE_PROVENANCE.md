# Conformance cohort provenance reconciliation

**Status:** engineering evidence only. This reconciliation does not authorize
clinical review, inference changes, or a production rerun.

## Finding

The 10,000-case and 2,000-case figures refer to two different committed
fixtures, not one cohort whose reported size was merely mistyped. The earlier
10,000-row fixture and report are present in git commit
`aec59d1627a5cb5a6f21b25839d27c64b848ccc6` (Round 6 rebuild). The tracked
fixture was reduced to 2,000 rows in
`20e0748616e35fdcd88858501cf55eabf71ccefb` (August 2026 security remediation).
In that change, the JSONL shrank by 8,138 lines; the later conformance report
describes 2,000 rows. The generator still defaults to 10,000, so its default
is not evidence that the checked-in fixture has 10,000 rows.

The current 2,000-row fixture is not the first 2,000 rows of the historic
10,000-row fixture: comparing parsed JSON objects finds only 1,931 equal rows
at the same positions, with the first difference at zero-based row 1. This is
consistent with different generated snapshots and precludes treating the
current delta as a scaled or directly comparable result from the historic
cohort. The seed is reported as `20260711` for both; seed equality alone does
not establish cohort identity across generator, model, runtime, and dependency
revisions.

## Reproducible snapshot facts

The following are read-only observations. Historical blob hashes are SHA-256
over bytes extracted with `git show`; git object IDs are also recorded for
traceability. Current hashes are over the checked-out files.

| Snapshot | Evidence | Count / result | SHA-256 |
|---|---|---:|---|
| Historic (`aec59d1`) | `patients_with_python_tier.jsonl` | 10,000 lines | `738d34b09e7cd57e4f3bb730441e02f8b764f1f9e4c13cfc95b514778e92e19b` |
| Historic (`aec59d1`) | `report.md` | Hybrid 10,000/10,000; rules-first changed 88/10,000; 35 upgrades, 53 downgrades; matrix contains 51 EMERGENCY→URGENT | `28ed9a0e379a2ff733d466335f8de8b44be97979ab81f01250727598d2195abb` |
| Current checkout | `patients_with_python_tier.jsonl` | 2,000 lines | `1dfb3cd6e75ee2a520f95b8b595f4cd2b0f7aee45499399bb242266c0f6d9469` |
| Current checkout | `report.md` | Hybrid 2,000/2,000 | `923b1d73280949805810320e9a91ba0ecca31a964f1ff87b03a5a1cf924a125e` |
| Current checkout | `RULES_FIRST_DELTA.md` | Changed 15/2,000; 9 EMERGENCY→URGENT and 6 upward changes | `b800b3a94ed6eb2aa389800e9b5f43a5bed19f08434ad5d2771af5c75ff1e5ab` |

The current fixture and artifact hashes also match the independently recorded
snapshot in `docs/CLINICAL_READINESS_GATES.md`. The current suite replays the
fixture; it does not freshly regenerate labels or re-establish the historical
10,000-case result.

## Isolated replay (2026-12-13)

The current tracked 2,000-row fixture and companion reports were verified
byte-identical to `/tmp/vnfinal.Vu08PTX2` before execution (fixture SHA-256
`1dfb3cd6…d9469`, hybrid report `923b1d73…a125e`, delta report
`b800b3a9…e5ab`). The same clinical-core tree and feature config were present
in that isolated copy (SHA-256 `b763dd9a…be506` and `bbb5b545…d6005`). The
conformance Vitest file writes its reports beside the fixture, so it was run
only in the isolated copy:

```sh
cd /tmp/vnfinal.Vu08PTX2
PATH=/tmp/vclean/bin:/tmp/pnpm9/node_modules/.bin:/tmp/vtools/node_modules/.bin:$PATH \
  pnpm --filter @vitalnet/clinical-core exec vitest run test/conformance/hybrid.conformance.test.ts
```

Observed result: **1 test file passed; 2 tests passed** (hybrid parity and
rules-first delta replay). The resulting report hashes in the isolated copy
remained identical to the tracked report hashes above. This reproduces the
current fixture's reported counts: hybrid 2,000/2,000; rules-first 15/2,000
changed, including 9 EMERGENCY→URGENT and 6 upward changes. This is a replay
of frozen Python-labeled records through the current TypeScript code and model
bundle; it is not a fresh synthetic generation or Python inference rerun.

## Reproduction commands

Run from the repository root. These commands only read git objects and the
tracked fixture; they do not invoke the exporter or write conformance data.

```sh
git show aec59d1627a5cb5a6f21b25839d27c64b848ccc6:packages/clinical-core/test/conformance/patients_with_python_tier.jsonl | wc -l
git show aec59d1627a5cb5a6f21b25839d27c64b848ccc6:packages/clinical-core/test/conformance/report.md
git show aec59d1627a5cb5a6f21b25839d27c64b848ccc6:packages/clinical-core/test/conformance/patients_with_python_tier.jsonl | sha256sum
wc -l packages/clinical-core/test/conformance/patients_with_python_tier.jsonl
sha256sum packages/clinical-core/test/conformance/patients_with_python_tier.jsonl packages/clinical-core/test/conformance/report.md packages/clinical-core/test/conformance/RULES_FIRST_DELTA.md
git diff --stat aec59d1 20e0748 -- packages/clinical-core/test/conformance
```

For parsed-row comparison without writing output, with the historic fixture
supplied to Python on stdin:

```sh
git show aec59d1627a5cb5a6f21b25839d27c64b848ccc6:packages/clinical-core/test/conformance/patients_with_python_tier.jsonl |
  python -c 'import json,sys; old=[json.loads(x) for x in sys.stdin]; new=[json.loads(x) for x in open("packages/clinical-core/test/conformance/patients_with_python_tier.jsonl")]; print("same-position matches in first 2000:",sum(a==b for a,b in zip(old[:len(new)],new)),"/",len(new)); print("first differing row:",next((i for i,(a,b) in enumerate(zip(old,new)) if a!=b),None))'
```

## Review implications and limits

- The 10,000-case report is historically supported by a committed fixture and
  report at `aec59d1`; the archived report gives 88 total changed tiers and
  51 EMERGENCY→URGENT. This establishes what that historical artifact says,
  not that it can be reproduced today from current source or dependencies.
- The current committed evidence is 2,000 cases and 15 changed tiers, with 9
  EMERGENCY→URGENT. It is the appropriate description of the current tracked
  replay fixture, not evidence for the historic 10,000-case claim.
- No fresh cohort was generated and no clinical-core inference or model
  artifact was changed in this reconciliation. Historic fixture inspection
  does not validate the labels, establish clinical performance, or show which
  result a clinician should approve.
- A future review packet needs one explicitly selected, regenerated and
  versioned fixture with source revision, generator revision, seed, sample
  count, Python/runtime and dependency versions, model/tree artifact identity,
  fixture hash, and matched report hashes. Until that packet exists, the
  historic and current counts must remain separately attributed and neither
  should be presented as an approved clinician-review result.
