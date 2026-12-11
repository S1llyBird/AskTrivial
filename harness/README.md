# DSH adapter

This directory provides the minimal DSH compaction-engine host used by AskTrivial. Dependency versions are pinned in `package-lock.json`. Run `npm ci --ignore-scripts --no-audit --no-fund` in this directory before use. The adapter inspects history, performs compaction, and returns the summary. It does not launch the full DSH application or execute tools recorded in the history.
