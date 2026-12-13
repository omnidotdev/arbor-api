---
"@omnidotdev/arbor-api": patch
---

A personal access token confined to named repositories is now confined over GraphQL too, as it already was over git and MCP. Its list queries return only rows from its repositories, single-row reads and writes outside them are refused with `FORBIDDEN`, moving a ref or merging needs that ref in the token's ref patterns, and repository-wide changes need the whole repository. A confined token can no longer mint tokens or reach the wider workspace (people's other work, projects, topics, relationship edges). Separately, a pull request's author can no longer edit, delete, close, or reopen it after losing write access to the repository
