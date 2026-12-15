---
"@omnidotdev/arbor-api": patch
---

People who leave a workspace now lose access to its private repositories in every view, not only when cloning. Leaving is picked up the next time they sign in, removing a member takes effect right away wherever the identity provider's removal events are delivered to Arbor, and in any case a membership nobody has confirmed for 7 days stops counting. Before, someone who had left, including the person who created a repository, could keep seeing a workspace's private repositories in Arbor
