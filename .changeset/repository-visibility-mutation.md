---
"@omnidotdev/arbor-api": minor
---

Repository visibility now has its own mutation, `setRepositoryVisibility`, and is no longer part of `updateRepository`. Before, a request that made a workspace repository private and changed something else at the same time could fail with an error and still leave the repository private. Now the visibility change is the request's only write, so it either happens completely or not at all. Who may change visibility is unchanged: the repository's administrators and admin collaborators. Clients that set `visibility` through `updateRepository` must switch to the new mutation
