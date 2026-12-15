---
"@omnidotdev/arbor-api": patch
---

Arbor no longer creates Fractal's old shared build account (`fractal-builds`) at startup. Fractal now reads each repository it builds with a short-lived token made for that repository and workspace, so the long-lived read credential that account held is revoked and the account is no longer needed. Existing databases keep the account, which has no credential left to sign in with
