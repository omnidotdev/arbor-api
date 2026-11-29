---
"@omnidotdev/arbor-api": patch
---

Beta applications sent for review now include the applicant's Omni account id (`identityProviderId`), so reviews match the right account without relying on an email address. The `arbor.application.submitted` event schema gains this optional field as version 2.
