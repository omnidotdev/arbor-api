---
"@omnidotdev/arbor-api": patch
---

Paid graph features are now enforced on the server. Reading cross-repository relationship edges across a list of repositories (the org-wide polyrepo graph), or every edge from the root `repositoryRelationships` field, requires the Pro graph capability whether or not the operation requests `polyrepoGraphAccess`, and is refused with `GRAPH_TIER_REQUIRED` below it; the per-project graph is unchanged. Blast radius on a personal repository now resolves against its owner's personal workspace plan instead of the best plan among all their workspaces, so a paid team workspace no longer unlocks it on members' personal repositories. Moving a repository into another workspace (`transferRepository`, `transferWorkspaceRepository`) now checks the target's storage limit with the repository's size and is refused when it would exceed it

Workspace plans now actually apply in Arbor. Plan lookups were made with Arbor's own workspace id, which billing does not know, so every workspace (paid ones included) was held to the free tier's limits and graph features; they now use the workspace's identity id
