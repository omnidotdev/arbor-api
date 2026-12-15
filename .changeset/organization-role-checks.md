---
"@omnidotdev/arbor-api": patch
---

Fix workspace role checks on organization update and delete. Arbor now asks Warden with its service key about the caller's Gatekeeper id, so owners and admins can update a workspace's organization and owners can delete it, and everyone else is refused. Setting an organization's deletion marker through an update now takes an owner, as a delete does, and a deleted organization can no longer be changed through the API.
