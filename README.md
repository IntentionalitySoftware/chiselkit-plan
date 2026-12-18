# ChiselKit Plan · stage 0

This is the **specification and test reference**, not a scheduler for deployment.
No product code or external services. From this directory:

```sh
python3 -IB verify.py
```

The offline check requires CPython 3.13.11 and the locked macOS 2026f TZif
files. It uses one process, the standard library and no host clock, default
zone or network. See [the contract](CONTRACT.md), [interchange profiles](PROFILES.md),
[license inventory](LICENSES.md) and [deviation register](DEVIATIONS.md).

## What the check establishes

- `lock.json` pins the Python version, tzdb release and SHA-256 of both TZif
  files, reference, checker, normative documents, fixture data and committed
  seeds. The verifier loads only those exact zone bytes. If macOS updates
  tzdb, restore the pinned environment or review a deliberate lock update;
  the verifier never fetches data or rewrites a lock or answer.
- `fixtures/` contains handwritten plan inputs and full comparison values.
  Replace each `calendar` key by its entry from `calendars.json`, add
  `version: 1` and omit `name` and `expected` to get a normalized input.
  `release.json` changes only Design's floor. `schedules.json` covers the
  working-time boundaries, link types, ties and float. `diagnostics.json`
  includes closed cycle witnesses and rejected calendars.
- `reference.py` materializes each slot. It starts every task at its lower
  bound, shifts both endpoints of a violating successor forward and repeats
  until stable. To find latest dates it starts every finish at project finish,
  shifts violating predecessors back and repeats. Each repair is forced by
  a bound and on a DAG propagation terminates. DFS only reports cycles;
  scheduling uses neither topological passes nor a cumulative interval index.
- Independently, `verify.py` enumerates **every** floor- and window-eligible
  start combination on a 16-slot calendar for a handwritten example and 64
  seeded tiny networks. It filters by endpoint inequalities, minimizes finish
  and checks simultaneous earliest/latest feasibility. For free float, only
  the task in question may move. This verifies the minute math, not the
  civil-time conversion; the latter has explicit handwritten answers.
- Reversing input order must not change output. Three deliberately wrong
  results must fail the same full-value comparison as the normal run. These
  are checker controls, not comparisons to any product implementation.

## License

Licensed under either of [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE)
at your option. © 2026 Intentionality Software. See the
[license inventory](LICENSES.md) for third-party terms.
