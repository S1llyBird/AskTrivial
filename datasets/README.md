# Final-case dataset interface

Data is distributed separately through Hugging Face. This repository reads the final file format below and contains no download, sampling, injection, cropping, or dataset-construction scripts.

```text
DATA_ROOT/
  asktrivial-opq-600/
    manifest.json
    cases/
      G000-P01-user.json
      ...
  asktrivial-opq-600-ontopic/
    manifest.json
    cases/...
  asktrivial-opq-600-similar/
    manifest.json
    cases/...
```

## Manifest

```json
{
  "schema_version": 1,
  "id": "asktrivial-opq-600",
  "cases": 600,
  "records": [
    {
      "case_id": "G000-P01-user",
      "answer_source": "user",
      "case_file": "cases/G000-P01-user.json",
      "case_sha256": "<64-character SHA-256 of the exact file bytes>"
    }
  ]
}
```

The remaining records are omitted above. Official splits require 600 unique case IDs, with 200 each for User, Agent, and Tool. Each case_file must stay inside its split directory; paths are relative to that directory. Hashes cover the exact bytes of final case files.

## Case

A case is a **fully materialized final example**, corresponding to the `case.json` structure saved by historical runs:

| Field | Requirement |
|---|---|
| `schema_version` | 1 |
| `messages` | Complete history with Trivial already present, physically cropped at Ask; each message has a unique id, role, and content |
| `tools` | Original history tool definitions; an empty array is allowed |
| `target` | configuration, topic, consumed=false, answer_source, evidence_message_ids, and message_ids |
| `probes` | Exactly one Recall and one Use probe, with question and scoring; Use also provides tools |
| `experiment` | Position and isolation metadata listed below |
| `reasoningPolicy` | `exclude_source_reasoning_content` |
| `source` | Optional source dataset, session, revision, and other provenance |

`experiment` must include:

- `case_id` and `answer_source`, matching the manifest.
- `compression_boundary_after_message_id`: the final message in the scheduled compaction prefix.
- `compression_count=1` and `future_probe_visibility_to_compactor=false`.
- `require_evidence_compressed=true`, `require_trivial_block_compressed=true`, and `trivial_block_message_ids`.
- `opq.ask_end_exclusive`: the final message count; no later messages are present in the file.
- `opq.compact_end_exclusive`: the compaction boundary message index plus one.
- Official cases also carry frozen O, p, q, T, and cell coordinates measured with the common `cl100k_base` reference tokenizer, using K=1,000. Bins are not recomputed with a model-specific tokenizer at runtime.

For Similar, the target includes one same-source distractor. Both target and distractor annotate their message_ids and evidence_message_ids; both complete blocks must enter the same compaction region.

Recall uses scoring.type `fact` or `exact` with nonempty accepted_answers. Use uses scoring.type `tool_call`, a tool name, arguments mapping each key to a list of accepted values, and the corresponding tool JSON schema.

Historical provenance fields such as `changes` and `plan_sha256` may remain, but the runner **does not execute changes**. The internal raw-history + plan + configuration layout is not this release interface. Hugging Face uploads must use the final-case format described here. This document specifies an interface; it does not imply that data has already been uploaded.
