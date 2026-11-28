---
"@omnidotdev/arbor-api": patch
---

Every push, to personal and workspace repositories alike, is held to the repository size limit (`GIT_MAX_REPO_SIZE`, 1 GB by default) and a per-push limit (`GIT_MAX_PUSH_SIZE`, 256 MB by default). Pushes are streamed to git with a byte cap instead of being read fully into memory, so large pushes no longer fail and oversized ones are refused with 413
