---
"@omnidotdev/arbor-api": patch
---

People who leave a workspace now lose access to its private repositories in every view, not only when cloning. Before, someone who had left, including the person who created a repository, could keep seeing a workspace's private repositories in Arbor.

Leaving is picked up the next time they sign in or use an access token, and removing a member takes effect right away wherever the identity provider's removal events are delivered to Arbor. In any case, a membership stops counting within two weeks of the member's last sign-in. Access tokens keep working for their owner's workspaces for up to two weeks after the owner last signed in, and lose a workspace at their next use once the owner has left it. A token can never gain a workspace its owner was not already confirmed in at sign-in, and checking a token's workspaces never slows down the token's own requests.
