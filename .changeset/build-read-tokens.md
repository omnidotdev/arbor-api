---
"@omnidotdev/arbor-api": minor
---

Builds can now read a workspace's repositories, private ones included, with a short-lived token made for one repository at a time instead of one long-lived credential. Fractal asks for a token for the repository a project builds from, bound to the project's workspace. The token only reads that repository, expires within hours, cannot push or make changes, and stops working as soon as the repository moves to another workspace. Expired tokens are cleaned up automatically
