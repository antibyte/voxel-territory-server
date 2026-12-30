# Voxel Territory server

## Purpose
Host one authoritative game on Linux. Keep offline play independent of this service.

## Ownership
This repository owns transport, persistence and server operation. `src/` hosts one isolate, network sessions and the SQLite writer. `runtime/` owns room state, input admission, rewind and replication. `web/` and `deploy/` provide standalone hosting and the TLS proxy example. The sibling AuraGo checkout owns the shared rules, client, maps and authored assets.

## Local contracts
Keep profiles, recovery material, local certificates and runtime state outside published files. Do not send unfiltered match snapshots or team chat to unauthorized peers. Wait for the actual bot respawn before transferring a seat. Disconnect after ten consecutive server measurements above 175 ms. Only neutral viewers without play intent are exempt from the sustained ping policy. Both stopwatch legs share the same team bindings.

Keep the world at 120 Hz and send each active viewer 30 updates per second. Stagger views over three steps and reserve the fourth for destruction. Keep event delivery ordered per viewer. A life or generation change invalidates input before the next simulation step, even between sends. Retest visibility at send time. Terrain packets must preserve dependency order and only merge the required prefixes of each region.

Run the fixed combat rehearsal in a throwaway room before admitting live sessions. Warm up to four AI seats when bots are enabled. Only the fresh room may emit network or XP records.

Prepare levels from the shared world generator before a round transition. Bind live profiles and seats at handoff. Do not retain provisional team or XP data in a staged scene.

## Work guidance
Keep transport, storage and metrics reporting off the fixed-step simulation. Pin the toolchain and dependency lockfile used for release testing. Do not commit generated game bundles.

## Verification
Run `npm run pack` before Cargo, then the Rust and browser checks in the README. Never aim load scripts at a public profile database. Verify the cross-runtime witness and at least one browser session on each transport before deploying a matching release. Measure 16 active seats plus four observers and two waiting connections on two vCPUs. Include the first combat, large collapses, late joins and rotation. Report the 6 ms headroom target, 8.33 ms overruns and missed deadlines separately.

## Child DOX index
None.
