# Voxel Territory server

## Purpose
Host one authoritative game on Linux. Keep offline play independent of this service.

## Ownership
This repository owns transport, persistence and server operation. `src/` hosts one isolate, network sessions and the SQLite writer. `runtime/` owns room state, input admission, rewind and replication. `web/` and `deploy/` provide standalone hosting and the TLS proxy example. The sibling AuraGo checkout owns the shared rules, client, maps and authored assets.

## Local contracts
Keep profiles, recovery material, local certificates and runtime state outside published files. Do not send unfiltered match snapshots or team chat to unauthorized peers. Wait for the actual bot respawn before transferring a seat. Exempt only neutral viewers without play intent from the sustained ping policy. Both stopwatch legs share the same team bindings.

## Work guidance
Keep transport and storage off the fixed-step simulation. Pin the toolchain and dependency lockfile used for release testing. Do not commit generated game bundles.

## Verification
Run `npm run pack` before Cargo, then the Rust and browser checks in the README. Never aim load scripts at a public profile database. Verify the cross-runtime witness and at least one browser session on each transport before deploying a matching release.

## Child DOX index
None.
