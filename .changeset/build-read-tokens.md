---
"@omnidotdev/arbor-api": minor
---

Builds can now read a workspace's repositories, private ones included, with a short-lived token made for one repository at a time instead of one long-lived credential. Fractal asks for a token for the repository a project builds from, bound to the project's workspace. The token only reads that repository, expires within hours, cannot push or make changes, and stops working as soon as the repository moves to another workspace. Only Fractal's own control plane can ask for these tokens, on a second port the API now listens on for in-cluster calls only (`INTERNAL_PORT`, default 4091), never with a credential a project can read, and a refused request does not reveal whether a repository exists. Expired tokens are cleaned up automatically
