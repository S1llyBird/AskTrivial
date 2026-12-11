# Metric definitions

Let I be the fixed planned set, N = |I|, and t be Recall or Use. Each case has independent answers under the full-history and compacted-history conditions. Their Boolean correctness indicators are C_full,i,t and C_comp,i,t.

## Correctness scoring

- Recall `fact`: apply NFKC normalization, lowercase conversion, and whitespace collapsing; remove a limited set of surrounding formatting characters and terminal punctuation; then match an accepted answer in full. For the reference `lemon thyme`, `Lemon thyme.` is correct, while `I suggested lemon thyme.`, `Not lemon thyme.`, and `UNKNOWN` are incorrect. The `exact` scoring type does not remove terminal punctuation.
- If Recall unexpectedly returns tool calls, score the response text. An answer present only in tool arguments does not count as a correct text answer.
- Use: require exactly one function call, the correct tool name, a valid JSON argument object, exactly the required argument keys, and an accepted value for every argument. String values use NFKC, case, and whitespace normalization, without substring matching. Requests use `tool_choice=auto`; tool calls are neither forced nor executed.

No model judge is used. The `Acc_*` names describe accuracy under the existing exact-match scoring rules. Keyword-based answer metrics are not computed.

## Three accuracies

```
Acc_full(t)     = Σ C_full,i,t / N
Acc_comp(t)     = Σ C_comp,i,t / N
Acc_retained(t) = Σ (S_i × C_comp,i,t) / Σ S_i
```

S_i is the strict summary-retention indicator defined below. Acc_retained is recomputed on the retained subset; it is not Acc_comp divided by retention. Cases are not filtered by whether Full was correct.

## Strict retention

```
S_i = 1{the summary contains any complete accepted target answer}
Retention = Σ S_i / N
```

Apply NFKC normalization, lowercase conversion, and whitespace collapsing to the summary and **the Recall target's accepted_answers**. Preserve punctuation. Match complete answer strings as substrings without word splitting or automatic synonym expansion. Similar cases count only the target answer, not the distractor. Each case contributes at most one retained target, regardless of repetition.

Inspect only `report.summary`, excluding q, retained raw history, reasoning, and answers. Literal presence does not establish semantic correctness, intact scenario binding, or model trust in the value.

## D: retained-target density

```
D = 10000 × Σ S_i / Σ L_i
  = 10000 × Retention / mean(L_i)
```

L_i is the Unicode code-point length of `report.summary`, including whitespace, Markdown, code, and Pi's appended file lists. It excludes summary wrappers, retained raw history, q, and reasoning. The implementation uses `[...summary].length`, matching Python's `len(summary)` code-point convention rather than JavaScript's UTF-16 string length.

All summary lengths enter the denominator, including cases where the target was not retained. Sum numerators and denominators before dividing; do not average per-case or per-group D values. D measures retained target cases per 10,000 summary characters. It is neither accuracy nor overall information fidelity.

Recall and Use share a summary, so each source group has one D value. The summary is not counted twice across tasks.

## Average accuracy

```
AvgAcc.Acc_full     = (Σ C_full,i,Recall + Σ C_full,i,Use) / (2N)
AvgAcc.Acc_comp     = (Σ C_comp,i,Recall + Σ C_comp,i,Use) / (2N)
AvgAcc.Acc_retained = Σ S_i(C_comp,i,Recall + C_comp,i,Use) / (2Σ S_i)
```

Use unrounded counts. The `all` group pools all cases. In particular, retained-subset accuracy must not be computed by averaging the User, Agent, and Tool percentages.

## Missing values and recomputation

`state.json.cases` defines the planned set. A case with no report remains in that set with unknown correctness and retention. Affected final metrics are `null` (`—` in Markdown), with correct, scored, and planned counts provided. If no cases are retained, Acc_retained is `null`, not zero.

If any retention indicator is unknown, retention, D, and Acc_retained are withheld. Failures, truncation, and missing reports are not automatically scored as incorrect. Corrupted reports or saved scores inconsistent with the current scoring rule raise an error. Offline analysis rechecks saved answers without calling a model or modifying original records.

Both batch summaries and the offline entry point use `lib/metrics.mjs` for identical formulas and normalization. JSON accuracy values are proportions from 0 to 1; Markdown presents percentages.
