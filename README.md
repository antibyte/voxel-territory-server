# Voxel Territory server

[Play online](https://auragobot.de/play/#multiplayer) · [AuraGo](https://github.com/antibyte/AuraGo)

A dedicated Linux server for one Voxel Territory match. Rust owns the connection, fixed clock and profile store. An embedded V8 isolate runs the same maps, bots, weapon rules and destruction logic as the browser. The service needs no graphics device or external JavaScript runtime. The Rust movement and body intersection routines also compile into the browser physics module.

## Build a matching pair

Build on a development machine. The 512 MB runtime target does not cover compilation. Tested with Linux x86-64, Rust 1.96.0, Node.js 24 and npm. Install a C/C++ toolchain, Python 3, Git, curl and the normal Linux development headers. Cargo downloads a matching prebuilt V8 library on the first build.

Place the [game checkout](https://github.com/antibyte/AuraGo) at `../AuraGo` or set `AURAGO` to an absolute path for the Node tools. Use the same game sources for **both** builds. The multiplayer files include `scripts/voxel-territory-version.mjs` and `scripts/voxel-territory-motion.rs`.

For rules ID `53712998deda3c61564e47c5` use the following reproducible checkout. Run this from the server directory with **no existing** `../AuraGo` directory. The patch contains only the game sources, scripts, styles and translations for this build. Skip the patch if your checkout already has this matching revision.

```sh
(
  set -eu
  test ! -e ../AuraGo
  git clone --filter=blob:none --no-checkout https://github.com/antibyte/AuraGo.git ../AuraGo
  git -C ../AuraGo checkout --detach 8c9225abe302c2b9c39dc3e5b8863d61bd8c65b2
  patchfile=$(mktemp)
  trap 'rm -f -- "$patchfile"' EXIT
  curl -fsSLo "$patchfile" https://auragobot.de/play/source/voxel-territory-53712998deda3c61564e47c5.patch
  printf '%s  %s\n' 5592e7dc432163bea33bb6884c02303f0ceab74827a69ae1891a4c73d0541a69 "$patchfile" | sha256sum -c -
  git -C ../AuraGo apply "$patchfile"
)
```

From the server checkout run

```sh
(cd "../AuraGo" && npm ci && node scripts/build-voxel-territory.mjs)
npm ci
npm run pack
cargo build --locked --release
node scripts/export.mjs
(cd dist/site && sha256sum --quiet -c ../site.sha256)
```

`npm run pack` embeds the server rules, compatibility ID and native motion sources at compile time. Repack before rebuilding Rust whenever shared code changes. The optional exporter checks the game manifest and writes just the browser, public assets, licences and translations to `dist/site`. Keep that directory dedicated to the export. Serve neither source tree. Deploy the executable and matching client together. A client with a different rules ID or map checksum cannot join.

## Run locally

Copy the example to a new private configuration. The example listens on loopback, uses local WebSockets and runs the game service alone. Set `web_root` to `"dist/site"` to serve the browser too.

```sh
umask 077
cp -n server.example.json server.json
# After editing server.json
./target/release/voxel-territory-server server.json
```

Check [server information](http://127.0.0.1:8787/v1/info). For a combined server open [the lobby](http://127.0.0.1:8787/#multiplayer). Use different browser profiles for simultaneous players. The standalone client connects to its own origin. Offline matches keep their local profiles and work without a running game server.

## Configure a match

| Option | Meaning |
| --- | --- |
| `player_slots` | 16 or 32 total active slots, divided equally between teams |
| `spectator_slots` | 4 or 8 live views shared by neutral spectators and queued players. Overflow waits without a live view |
| `bots_enabled`, `max_bots` | Disable fill or cap the total number of bots. Start with 12 bots on a 16-slot server to leave four places immediately available |
| `maps` | Rotation of map indices 0 through 6. The example plays all seven |
| `mode` | `objective`, `stopwatch`, `survival` or `panzerfaust` |
| `friendly_fire`, `respawn_seconds`, `difficulty`, `seed` | Team damage, 3 or 10 second respawn, bot skill 0–2 and first-round seed |
| `database` | Private SQLite file, outside the web root. Paths are relative to the working directory unless absolute |

Startup runs 420 simulated combat steps in a disposable room to warm the script engine before accepting players. When bots are enabled, up to four of those seats run AI so the first human does not pay its full startup cost. The dedicated measurement script still fills all seats with scripted human input. Allow a few seconds for the first successful `/v1/info` response. The live room starts with fresh terrain and no rehearsal profiles or XP.

Start with 16 players and four viewers on two virtual CPUs with 512 MB available to the process. Measure sustained combat before increasing capacity. The world runs at 120 Hz. Clients send 60 input batches per second. Each active viewer receives 30 pose updates per second. Three groups share the sends over each four-step interval. The fourth step handles the heaviest damage work.

The goal is to finish 99% of steps below 6 ms within the 8.33 ms budget. Check whole matches, including the first engagement and map change. A mean rate near 120 Hz can hide spikes. Each sample covers 1,200 steps. Reporting uses a bounded background queue, so a busy reporter may skip a sample.

- `mean_us`, `tick_us_p50`, `p95`, `p99` and `max` measure step duration in microseconds, including optional V8 maintenance. `over6` counts steps over 6,000 µs, `over` counts those over one interval, and `missed` also accounts for late starts.
- `wake_us`, `work_us` and `idle_us` give separate maxima for late starts, processing through packet dispatch and V8 maintenance. They can come from different steps. `late_us` is the maximum time past a deadline.
- `slow_map` and `slow_cuts` identify the map and new terrain changes on the slowest step. Inspect `queue` for pending bytes, `peak_kib` for process high-water memory and the cgroup for the service memory limit.

## Playing and reconnecting

- A player with a free seat deploys immediately. If bots occupy the available places, the oldest eligible teammate takes the next bot respawn. A living or revivable bot keeps its place. While waiting, only friendly perspectives are available.
- Players and bots have up to five seconds of protection after spawning, including when a waiting teammate takes a bot slot. A medic revival gives two seconds. Attacking ends protection immediately.
- At the same difficulty, multiplayer bots have 5% more firearm spread than offline bots. Human accuracy and damage are unchanged.
- Neutral spectators can watch both teams and fly freely. Once a profile has received a neutral view it cannot play until the next round, including after reconnects and between stopwatch legs. A request to play reserves a place in the next admission cycle.
- Press **Enter** for team text chat. Only active team members participate. The radio menu works separately. There is no microphone or voice transport.
- The server stops stale movement and fire after 150 ms of missing input. An unexpected disconnect reserves the vulnerable player for up to ten seconds. The browser retries transient outages for up to 90 seconds. A profile can hold one session.
- The server samples ping every two seconds. Three consecutive samples over 100 ms warn the player. Two samples at or below 100 ms clear the warning. Ten consecutive samples over 175 ms end the session with a message. Only pure spectators are exempt. Asking to play re-enables the checks, including during the wait.
- Each unique name is bound to a non-exportable browser signing key. Keep the one-use recovery code privately. Recovering the name rotates both the key and the code. Without the browser key or recovery code there is no self-service recovery. The server persists seven XP tracks and derives ranks from them. Use a consistent HTTPS origin so the browser can find its key.

## Public hosting

Use an exact HTTPS origin without a trailing slash. Supply a certificate chain and its private key together. Direct serving uses TCP and UDP on `bind`. When UDP is unavailable, the client can use secure WebSockets. The example under [deploy](deploy) keeps the homepage independent and hosts the game at `/play/`.

1. Replace `game.example` in the three deployment templates. Put the executable at `/srv/voxel-territory/current/server` and the verified export at `/srv/voxel-territory/current/site/`. Use a new directory per deployment and switch the `current` symlink as a unit.
2. Install `deploy/proxy.json` as `/etc/voxel-territory/server.json` and the service in `/etc/systemd/system/`. The service reads certificate material via systemd credentials and keeps private state in `/var/lib/voxel-territory`. Never place credentials or the SQLite database under a static directory.
3. Include `deploy/nginx.conf` inside the HTTPS virtual host. Nginx handles TCP 443 and overwrites `X-Real-IP` on the loopback proxy. Rust listens on UDP 443 for WebTransport. Reserve this UDP port for the game. With a separate `quic_bind`, only a trusted local proxy may reach the backend.
4. Check `nginx -t`, reload Nginx, run `systemctl daemon-reload` and `systemctl enable --now voxel-territory`. Check `/v1/info`, the lobby and both transports. On certificate renewal reload Nginx and restart the game service to refresh the credentials. A restart resets the round. Stop with SIGTERM to drain pending XP writes.
5. For backups use a private SQLite online backup or stop the service before copying the database and its WAL. Verify integrity on a separate copy before restoring. Keep the previous matching client and executable for rollback.

## Network and verification

The server runs 120 simulation steps per second. Clients sample at 60 Hz and repeat the two preceding inputs. Acknowledged pose deltas go out at 30 Hz per peer. Full pose frames for 16 and 32 actors are 408 and 792 bytes before transport overhead. Reliable messages carry seat changes, team chat and ordered, compressed terrain revisions. A player gets nearby changes and visible distant sectors with their dependencies. Neutral free flight can see the full world. Hitscan uses server-measured latency and a maximum 100 ms of history, including cover. Slow readers have separate bounded queues.

```sh
cargo fmt --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
./target/release/voxel-territory-server --witness > dist/native.json
VT_CHROME=/path/to/chrome npm test
```

The browser parity test needs `VT_CHROME` and the native witness. Use a **private disposable instance** for the following checks. They create real profiles. The browser game test needs two immediate seats on the same team. For load measurements disable bot fill, set 16 active slots and four spectators, and run from a separate machine or separate CPU cores.

```sh
export VT_CHROME=/path/to/chrome
VT_TEST_URL=https://game.example VT_REQUIRE_QUIC=1 node --test tests/connect.test.mjs
VT_TEST_URL=https://game.example/play VT_REQUIRE_QUIC=1 node --test tests/play.test.mjs
VT_TEST_URL=https://game.example/play VT_WSS_ONLY=1 node --test tests/play.test.mjs
VT_BENCH=https://game.example VT_WEB=/play/ node scripts/load.mjs 7350 16 4 2 soak
```

For a local test certificate, give Chrome its public key pin in `VT_TEST_SPKI` and set `VT_TEST_CERT` to the public PEM file for WebTransport. Set `NODE_EXTRA_CA_CERTS` to the test CA when the test worker fetch needs it. Leave these variables unset for a normally trusted host.

Load arguments are duration in seconds, players, spectators, overflow players and profile (`clean`, `loss` or `soak`). The soak run reconnects one client and optionally requests the game bundle every two minutes. Reported acknowledgement times include input scheduling and network transit. They are distinct from transport ping. Use `node scripts/measure.mjs objective 12000 16 0` for a deterministic CPU-only comparison. Arguments select mode, ticks, player slots (16 or 32) and map (0–6). The room also has four or eight spectators and two waiting connections. The tool measures input processing through replication from a cold room, excluding socket I/O and the separate startup rehearsal. It prints all steps and a second sample after 800 warm-up steps. `quantilesUs` lists p50, p95, p99, p99.9 and maximum in microseconds.
