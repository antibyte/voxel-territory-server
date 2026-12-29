---
title: Verify the collapse burst before changing a seeded network replay
author: Andreas
date: 2026-12-28
branch: main
id: l-75b99a5c
scope: repo
status: active
src: agent
touches:
  - README.md
  - tests/room.test.mjs
  - tests/terrain.test.mjs
---

## Decided
Keep a burst of terrain changes inside the late observer replay because a small update can fit one message and miss reconstruction failures across multiple messages. When shared game rules change bot decisions, verify the simulation still produces a large burst before diagnosing transport or reconstruction.

## Tried and ruled out
A longer spawn shield changed the order of targets and attacks. The old replay tick contained zero new cuts. Updating the expected total alone would silently stop exercising a collapse.

## Watch out
Measure the change count since the previous two-tick snapshot, its serialized byte size, and the final world after all acknowledgements. Choose an equivalent or larger real burst and retain the full world comparison.

In the code: tests/terrain.test.mjs, the Sternwarte replay uses createMatch and snapshot. The old seed 713 at tick 11180 exercised 390 changes in 25486 bytes. With the longer shield, seed 777 at tick 18824 exercises 394 in 29800 bytes.
