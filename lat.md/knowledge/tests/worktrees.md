---
lat:
  require-code-mention: true
---

# Git worktree setup

Real Git commands exercise automatic setup, explicit recovery, and hook installation across linked checkouts.

## Initializes the checked-out vaults

A linked checkout inherits agent files beside each checked-out vault. Commit validation uses the staged vault, and first search indexes that checkout.

## Recovers existing checkouts and publishes defaults explicitly

An explicit repair command fills the setup skipped by a no-checkout creation, preserves local settings, and allows a bare-backed repository’s linked checkout to publish defaults for future worktrees.

## Skips absent vaults and serializes concurrent checkout setup

Concurrent worktrees stay clean and removable. Setup skips a vault absent from the checked-out branch and preserves a tracked root guide.

## Preserves Git checkout on setup failure

An unavailable Lat runtime leaves the Git checkout successful and reports how to recover. The checkout can then apply defaults explicitly.

## Coexists with existing checkout hooks

Legacy setup preserves custom scripts and hooksPath. Supported Git versions register a named hook alongside them and migrate only Lat-owned legacy launchers.

## Honors checkout ignore rules

When a branch explicitly keeps a path visible to Git, setup leaves the generated file absent. Git adds a clean worktree, and explicit recovery reports the remaining conflict.
