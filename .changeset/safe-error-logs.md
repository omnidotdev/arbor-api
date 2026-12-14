---
"@omnidotdev/arbor-api": patch
---

Server logs no longer record pull request and comment text, account details, or access token hashes when a database query fails. Failures are logged by their message and the database's own error, without the query's parameters.
