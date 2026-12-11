# AskTrivial Benchmark

AskTrivial evaluates whether a model can recall and use previously recorded information after a single controlled compaction of a long conversation. This repository contains the benchmark runner, scoring rules, and offline metrics. Final cases are distributed separately through Hugging Face.

## Installation

Requires **Node.js 24+**. Running and scoring the benchmark require neither Python, a GPU, nor a model-based judge. Optional figure rendering uses Python 3.9+ and the plotting dependencies below.

```sh
npm --prefix harness ci --ignore-scripts --no-audit --no-fund
npm test
```

Pi and OpenCode V2 use the pinned DSH selection host to match compaction boundaries, so all three compactors require these dependencies. Tests use local mock responses and do not call model services.

## Dataset inputs

See [datasets/README.md](datasets/README.md) for the local dataset interface. Inputs must be **final cases with Trivial information already injected and the history physically cropped at Ask**. The runner does not generate facts, select new positions, or perform injection.

The three official splits are:

- `asktrivial-opq-600`: a single off-topic target.
- `asktrivial-opq-600-ontopic`: a single on-topic target.
- `asktrivial-opq-600-similar`: an off-topic target and one similar distractor.

Each split contains 600 cases, with independent Recall and Use probes per case. Both Full and Compact conditions are evaluated: 600 compactions and 2,400 answers, normally totaling 3,000 model requests. Network retries, truncation retries, and OpenCode template-repair requests are additional.

## Model configurations

Pass one of the following files to `--config`:

| Configuration | API model ID | Thinking parameters | Request format |
|---|---|---|---|
| [Qwen](examples/config.qwen.json) | `qwen3.8-flash` | enabled / medium | DashScope `enable_thinking` |
| [DeepSeek](examples/config.deepseek.json) | `deepseek-flash` | enabled / high | `thinking` + `reasoning_effort` |
| [GLM](examples/config.glm.json) | `glm-5.3-flash` | enabled / high | `thinking` + `reasoning_effort` |

These preserve the request settings used in the experiments. Thinking levels from different providers do not imply equal compute budgets. Model ID availability depends on the provider. For a custom gateway, edit `baseUrl` and `model` and select its supported `requestFormat`. Access to a harness vendor's native CLI service is not required.

Compaction and answering use the same model configuration, `temperature=0`, an 8,192-token summary output limit, and a 1,024-token answer output limit. The output limit is not a target summary length. Source-history reasoning is excluded from every condition.

Provide credentials through environment variables or a local `.env`. Copy `.env.example` to `.env` and fill in the values; existing environment variables take precedence. Configuration JSON files contain only the `apiKeyEnv` variable name, never the key itself.

## Validation and execution

Run the following commands from the repository root. Path arguments are relative to the current working directory. The default `.env` is located in this repository root.

```sh
node run-experiment-batch.mjs validate \
  --dataset-root /path/to/DATA_ROOT \
  --dataset asktrivial-opq-600 \
  --compressor dsh
```

`validate` (also available as `prepare`) checks final-case hashes, tool pairing, the Ask endpoint, and evidence coverage within the compaction region. It does not read credentials, call a model, or modify the dataset. Validation records are written to `outputs/validation/`.

Run Qwen with DSH:

```sh
node run-experiment-batch.mjs run \
  --dataset-root /path/to/DATA_ROOT \
  --dataset asktrivial-opq-600 \
  --config examples/config.qwen.json \
  --compressor dsh \
  --concurrency 8 \
  --output-dir outputs \
  --batch qwen-dsh-offtopic
```

Change the configuration file and `--compressor dsh|pi|opencode-v2` to run any of the nine combinations. Change `--dataset` for On-topic or Similar. Use a different batch name whenever the dataset, model, compactor, or inference parameters change. A batch name does not select configuration settings.

```sh
node run-experiment-batch.mjs status \
  --output-dir outputs --batch qwen-dsh-offtopic
```

Rerun the same command with the same batch name to resume saved stages. Completed cases do not issue new model requests. Concurrency supports 1–32 cases and may change on resume. An error stops new case dispatch; already active cases finish saving before the process exits. Changes to inputs, configuration, or compactor provenance prevent reuse of existing progress.

HTTP 502/503/504 failures receive at most three additional retries. Truncated outputs are retried with the same budget until success or manual interruption; the runner does not enlarge the budget automatically. Retries incur additional API usage. Responses record attempt information in `transport`.

## Metrics

Outputs use `Acc_full`, `Acc_comp`, and `Acc_retained`. See [METRICS.md](METRICS.md) for scoring rules, formulas, and missing-value conventions.

```sh
node analysis/calculate-metrics.mjs \
  --batch-dir outputs/batches/qwen-dsh-offtopic \
  --runs-dir outputs/runs \
  --out outputs/metrics/qwen-dsh-offtopic
```

The command writes `metrics.json` and `metrics.md`, with all / User / Agent / Tool summaries: three accuracies for both Recall and Use, retention, D, and pooled task averages. Specify the directory containing one batch's `state.json` to avoid mixing models or duplicate runs. Unfinished cases remain in the planned set and affected metrics are `null`; they are neither dropped nor scored as wrong. Historical runs with the same state/case/report format can also be recomputed offline.

## OPQ heatmaps

The plotting workflow produces six panels: Recall and Use for o-p, o-q, and p-q. Each panel uses four frozen 128K-token bins per axis (0-512K, K=1,000), summing over the unshown axis. Cell labels show actual accuracy and correct/eligible counts. The lowercase o on the figure corresponds to O in dataset metadata.

Install the optional plotting dependencies:

```sh
python3 -m pip install -r analysis/requirements-plot.txt
```

Export one completed batch using the same scoring and strict-retention implementation as the metrics command, then render the figure:

```sh
node analysis/export-heatmap-data.mjs \
  --batch-dir outputs/batches/qwen-dsh-offtopic \
  --runs-dir outputs/runs \
  --metric Acc_comp \
  --source all \
  --out outputs/figures/qwen-dsh-offtopic/data.json

python3 analysis/plot-heatmaps.py \
  --input outputs/figures/qwen-dsh-offtopic/data.json \
  --out outputs/figures/qwen-dsh-offtopic/heatmap \
  --color-scale relative
```

The output stem produces `heatmap.pdf`, `heatmap.svg`, `heatmap.png`, and `heatmap.json`. PDF and SVG are vector figures; PNG is rendered at 300 dpi. Figures use Times serif fonts, a shared YlGnBu palette, and a 7-inch two-column paper layout. Model titles and overall sample-count banners are omitted.

Options:

- `--metric Acc_full|Acc_comp|Acc_retained` selects the accuracy definition. Acc_retained uses retained cases as its cell denominator.
- `--source all|user|agent|tool` selects a source in the export step.
- Repeat `--batch-dir` to pool completed model/harness batches of **identical final cases**. Numerators and denominators are summed before division; cell percentages are not averaged. Duplicate batches and incompatible case sets are rejected. Off-topic, On-topic, and Similar should be exported separately because their final cases differ.
- `--color-scale relative` (default) uses the observed minimum and maximum across all six panels. The numbers remain actual accuracies, not relative changes. `--color-scale absolute` uses 0-100% and is suitable for comparisons across figures. Optional `--vmin 0 --vmax 0.6` sets shared limits; clipping observed rates is rejected.
- `--hide-counts` displays percentages only. `--formats pdf svg` skips PNG rendering.

Structurally infeasible cells are gray and blank. Feasible cells without observations or without retained cases are labeled N/A. Incomplete batches are rejected so missing cases cannot silently alter the distribution. The JSON sidecar preserves every cell's numerator, denominator, planned-case count, and color limits. These are marginal projections, not analyses holding the third axis fixed.

## Controlled compaction protocol

The recorded compact position splits the history. Only the preceding history is passed to the compactor; the original `q` suffix is appended afterward without further generation or compaction. Full uses the complete final-case history. The four Recall/Use × Full/Compact answers are independent and never receive each other's outputs.

All three compactors share the selection boundary. DSH manual selection may retain the final complete interaction unit before compact. Every complete target and distractor block must be inside the replaced region. Probe questions and scoring labels remain evaluation metadata and are not passed to the compactor. Use captures proposed tool names and arguments without executing tools.

| Harness | Component | Summary strategy |
|---|---|---|
| [DSH](harness/README.md) | Minimal host for a pinned npm engine | Request intent, technical details, files, errors, current work, and next steps |
| [Pi](pi-harness/README.md) | Core extracted from pinned source | Structured handoff; tool results serialized with at most their first 2,000 UTF-16 code units; file-operation lists appended |
| [OpenCode V2](opencode-harness/README.md) | Core extracted from pinned source | Objective / Important Context template, with one template-repair request when needed |

These are controlled adapters, not complete native CLI products. Pi's source-derived serialization truncation remains enabled; `toolResultPruner=false` does not mean that every component preserves complete tool text. See [NOTICE.md](NOTICE.md) for provenance and third-party licenses.

## Code map

| File or directory | Purpose |
|---|---|
| `run-experiment-batch.mjs` | Validation, concurrent execution, resume, and status |
| `lib/dataset.mjs` | Final-case schema and hash checks |
| `lib/runner.mjs` | One compaction, verbatim suffix replay, four independent probes, and stage persistence |
| `lib/batch.mjs` | Concurrent scheduling, batch locks, resume, and fixed-set aggregation |
| `lib/case.mjs` | Message validation and Recall / Use correctness scoring |
| `lib/deepseek.mjs` | Shared Chat Completions client, thinking controls, and retry policies |
| `lib/metrics.mjs` | Shared implementation of accuracy, retention, retained accuracy, D, and averages |
| `analysis/calculate-metrics.mjs` | Offline metrics entry point |
| `lib/heatmaps.mjs` | Frozen OPQ projections and count-based cell aggregation |
| `analysis/export-heatmap-data.mjs` | Export complete batch statistics for plotting |
| `analysis/plot-heatmaps.py` | Render six-panel PDF, SVG, and PNG heatmaps |
| `examples/` | Runnable model configuration templates |
| `tests/` | Offline regression tests |

`outputs/runs/<run-id>/` stores final cases, actual summary requests and responses, intermediate stages, and scoring reports. `outputs/batches/<batch>/` stores the planned set, status, and aggregate results. Outputs contain conversation text and should be managed separately from this code repository.
