# Release verification

Verification date: 2026-12-11.

- 68 Node.js offline tests and 4 Python plotting-data checks passed, covering message and scoring rules, client parameters and retries, selection by all three compaction adapters, future-query isolation, verbatim q replay, batch concurrency, stage recovery, missing results, Unicode code-point counting, strict retention, D, and conditional accuracy.
- Tests used existing local DSH dependencies matching the bundled lockfile. No node_modules directory is included in the distribution. Dependencies were not reinstalled over the network, and no live model requests were made.
- All 600 historical Qwen × DSH cases were recomputed read-only. Per-source accuracy counts, strict retention counts, retained-subset correct counts, and D matched the frozen records.
- Overall results: Recall Acc_full 57.6667%, Use Acc_full 77.1667%, Recall Acc_comp 26.0000%, Use Acc_comp 28.3333%, strict retention 216/600 = 36.0000%, D = 0.3225620024649113, Recall Acc_retained 71.2963%, and Use Acc_retained 78.7037%.
- One final case from each of the 11 existing experiment groups passed the release schema checks. A full published dataset should still be checked with `validate` before use.
- Historical results were not modified. The distribution contains no real cases, runtime outputs, credentials, or dependencies on local absolute paths.

Some earlier analyses used punctuation-relaxed retention. This version consistently preserves punctuation and uses strict retention; conditional accuracies from relaxed and strict subsets should not be mixed. Renaming accuracy columns does not change the underlying correctness rules.

The heatmap exporter was verified against all six Qwen × DSH frozen projections (600 cases), including every cell numerator and denominator. PDF/SVG/PNG rendering was checked visually. Plotting tests cover pooled counts, conditional denominators, missing batches, incompatible case sets, zero denominators, and color-scale clipping.
