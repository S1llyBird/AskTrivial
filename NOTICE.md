# Provenance and licensing

This repository contains AskTrivial execution and metrics code, together with controlled adapters for the following third-party compaction components.

- DSH: `@deepseek-ai/dsh-compaction-basic@0.2.2-alpha.3` and related packages, with exact versions and integrity recorded in `harness/package-lock.json`. Source reference: <https://github.com/deepseek-ai/deepseek-harness/tree/8bd073392eef6f54e921a093b95076248eb08cbb>. The npm release and GitHub reference are tracked separately and are not asserted to be identical. Package licenses are distributed with the npm dependencies.
- Pi: <https://github.com/earendil-works/pi/tree/827383a15262905f82e418483825a49dbb1adbf5>. The extracted core, original provenance manifest, and MIT license are preserved at `pi-harness/upstream-core.mjs`, `pi-harness/upstream/provenance.json`, and `pi-harness/upstream/LICENSE`.
- OpenCode V2: <https://github.com/anomalyco/opencode/tree/2b2c6054f5861a3fc02943323eaded5f2874c990>. Corresponding files reside in `opencode-harness/`, including the MIT license and provenance manifest.

Generated cores retain their frozen versions. This usage distribution does not include complete upstream repositories or extraction/build scripts. Files listed in provenance manifests identify audited source material; the lists do not imply that all upstream files are bundled.

No root license for the original AskTrivial code was supplied, so this distribution does not introduce a new license grant. Project maintainers must choose the license for their own code. Third-party licenses do not automatically cover AskTrivial code, and this notice does not change dataset licensing.
