---
"@omnidotdev/arbor-api": patch
---

A plan lookup that fails now logs why and enforces the free-tier limits, never a paid tier, and the API warns at boot when `BILLING_SERVICE_API_KEY` is missing, so a missing or refused billing key can no longer quietly put every workspace on free limits.
