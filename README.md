# Voxel Territory server

[Play online](https://auragobot.de/play/#multiplayer) · [AuraGo](https://github.com/antibyte/AuraGo)

A dedicated Linux server for one Voxel Territory match. Rust owns the connection, fixed clock and profile store. An embedded V8 isolate runs the same maps, bots, weapon rules and destruction logic as the browser. The service needs no graphics device or external JavaScript runtime. The Rust movement and body intersection routines also compile into the browser physics module.

## Build a matching pair

Build on a development machine. The 512 MB runtime target does not cover compilation. Tested with Linux x86-64, Rust 1.96.0, Node.js 24 and npm. Install a C/C++ toolchain, Python 3, Git, curl and the normal Linux development headers. Cargo downloads a matching prebuilt V8 library on the first build.

Place the [game checkout](https://github.com/antibyte/AuraGo) at `../AuraGo` or set `AURAGO` to an absolute path for the Node tools. Use the same game sources for **both** builds. The multiplayer files include `scripts/voxel-territory-version.mjs` and `scripts/voxel-territory-motion.rs`.

For rules ID `e8c15ce3d231e055c57fe228` use the following reproducible checkout. Run this from the server directory with **no existing** `../AuraGo` directory. The patch contains only the game sources, scripts, styles and translations for this build. Skip the patch if your checkout already has this matching revision.

```sh
(
  set -eu
  test ! -e ../AuraGo
  git clone --filter=blob:none --no-checkout https://github.com/antibyte/AuraGo.git ../AuraGo
  git -C ../AuraGo checkout --detach 8c9225abe302c2b9c39dc3e5b8863d61bd8c65b2
  patchfile=$(mktemp)
  trap 'rm -f -- "$patchfile"' EXIT
  curl -fsSLo "$patchfile" https://auragobot.de/play/source/voxel-territory-e8c15ce3d231e055c57fe228.patch
  printf '%s  %s\n' 6d395bb68cfbcdeee4d98d2074d8d382611aac098e4175860442dc62aa41508a "$patchfile" | sha256sum -c -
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

For two virtual CPUs with 512 MB available to the process start with 16 players and four viewers. Measure sustained combat before increasing capacity. Track `hz`, `p99`, `over6`, `over`, `queue` and peak memory in the ten-second server samples. A step has 8.33 ms. The performance target is 99% below 6 ms. Map loads and heavy collapses can exceed this.

## Playing and reconnecting

- A player with a free seat deploys immediately. If bots occupy the available places, the oldest eligible teammate takes the next bot respawn. A living or revivable bot keeps its place. While waiting, only friendly perspectives are available.
- Neutral spectators can watch both teams and fly freely. Once a profile has received a neutral view it cannot play until the next round, including after reconnects and between stopwatch legs. A request to play reserves a place in the next admission cycle.
- Press **Enter** for team text chat. Only active team members participate. The radio menu works separately. There is no microphone or voice transport.
- The server stops stale movement and fire after 150 ms of missing input. An unexpected disconnect reserves the vulnerable player for up to ten seconds. The browser retries transient outages for up to 90 seconds. A profile can hold one session.
- The server samples ping every two seconds. Three consecutive samples over 100 ms warn the player. Two samples at or below 100 ms clear the warning. Ten consecutive samples over 150 ms end the session with a message. Only pure spectators are exempt. Asking to play re-enables the checks, including during the wait.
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
VT_TEST_URL=https://game.example/play node --test tests/play.test.mjs
VT_BENCH=https://game.example VT_WEB=/play/ node scripts/load.mjs 7350 16 4 2 soak
```

Load arguments are duration in seconds, players, spectators, overflow players and profile (`clean`, `loss` or `soak`). The soak run reconnects one client and optionally requests the game bundle every two minutes. Reported acknowledgement times include input scheduling and network transit. They are distinct from transport ping. Use `node scripts/measure.mjs objective 12000 16 0` for a deterministic CPU-only comparison.
