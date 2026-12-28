---
title: Keep pose delivery staggered until faster updates also meet the combat deadline
author: Andreas
date: 2026-12-28
branch: main
id: l-7da54ac2
scope: repo
status: active
src: agent
touches:
  - AGENTS.md
  - README.md
  - runtime/host.js
  - runtime/regions.js
  - runtime/replication.js
  - runtime/room.js
  - scripts/measure.mjs
  - src/sim.rs
  - tests/connect.test.mjs
  - tests/play.test.mjs
---

## Decided
Keep active pose updates at 30 Hz per viewer on the two-vCPU target. Phase the work across three of four 120 Hz steps. Judge a change by individual work times and deadline misses on whole games, including first contact, not just average Hz.

## Tried and ruled out
Doubling pose delivery with identical scripted controls increased overruns at both 16 and 32 seats. More frequent messages competed with terrain and hit tests. Rehearsing only human inputs left the first bot decision cold. Running every bot during rehearsal crowded out serialization work. A mixed throwaway room covers both.

## Watch out
A lost input and an actor life transition can occur between a player's view updates. Reset control state at the life change and preserve per-view event order. One client with packet loss must never stall room publication. Compare the startup scene with a fresh room before using a new rehearsal.

In the code:
- runtime/room.js and runtime/replication.js own wave membership, visibility and event order.
- runtime/host.js isolates rehearsal traffic and XP. scripts/measure.mjs supplies a repeatable CPU workload.
- src/sim.rs counts work-budget overruns and missed deadlines separately. Use the private checks in README.md for real transports.
