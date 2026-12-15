---
"@omnidotdev/arbor-api": patch
---

The boot seed for Arbor's own service accounts now handles each account on its own. A failure on one no longer skips the rest, and an account whose handle another user already holds is skipped with a clear log line instead of stopping the seed. The other user's account is never changed
