---
title: Verify the terrain burst after changes to bot timing
author: Andreas
date: 2026-12-29
branch: main
id: l-0e413ee0
scope: repo
status: active
replaces: l-75b99a5c
src: agent
touches:
  - README.md
  - tests/room.test.mjs
  - tests/terrain.test.mjs
---

## Decided
Validate the two-tick burst before treating a deterministic terrain replay failure as a network regression. A late viewer must rebuild the complete terrain across several acknowledged messages, and a quiet frame does not exercise that boundary.

## Tried and ruled out
The original combat replay produced zero new cuts at the expected tick after spawn protection changed. Another seed worked until bot equipment timing was separated from protection. Updating totals by itself could turn a collapse test into an empty replay.

## Watch out
Measure new cuts since the preceding two-tick snapshot, serialized bytes and equality after the last acknowledgement. Find a comparable or larger burst in a real seeded match, preserving all three checks.

In the code: tests/terrain.test.mjs. The original seed 713 produced 390 changes in 25486 bytes. With five seconds of protection and the separate two-second equipment pause, seed 793 at tick 21860 produced 432 changes in 28946 bytes.
