# Deviation register

No unresolved deviations in the stage-0 handwritten and exhaustive checks.
No candidate, desktop file, interchange round-trip or production parity has
been tested. Explicit exclusions in the contract and profiles are not passes.

For each discrepancy:

1. Preserve the failing seed and versions, reduce to a small independent
   fixture, identify the violated guarantee and reproduce without private data.
2. Record `ID | status | owner | versions | fixture/seed | clause | expected |
   observed | user impact | decision and evidence | retest`. Unresolved
   differences in a documented guarantee block that claim.
3. Review the arithmetic or wire evidence independently. Fix the implementation
   or explicitly narrow the supported profile with a diagnostic. A reference
   correction requires a reviewed specification/fixture explanation and a
   separate intentional lock change. Never regenerate goldens from a candidate.
4. Re-run the committed checks, document the public limitation and retest
   result, and retain closed entries. Keep exploratory random seeds nonblocking
   until an independently reproduced case is promoted.

Known boundaries: small normalized inputs only, two pinned zones in this
reference pack, no offset transition inside a shift, no parser or real Project
sample, no production limits or compatibility measurements. Interchange and
candidate comparisons require later approval.
