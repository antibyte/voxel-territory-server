import './platform.js';
import { createMatch, step } from '@vt/match.js';
import { applyCut } from '@vt/erosion.js';
import { kernel } from '@vt/physics.js';
import { groundMap } from '@vt/verges.js';

// Run the same authored fixture in the browser, Node, and the isolated server.
export function witness(revive = true) {
    if (!kernel) throw Error('Missing physics kernel');
    const config = { index: 0, teamSize: 8, seed: 713, botsOnly: true };
    const game = createMatch(config);
    const [shooter, target, medic] = [game.actors[0], game.actors[8], game.actors[9]];
    const inputs = [];
    game.online = { inputs, orders: [null, null], handoff: () => false };
    game.botsOnly = false;
    game.events.length = 0;
    for (const a of game.actors) {
        if (![shooter, target, medic].includes(a)) {
            a.hp = 0;
            a.vacant = true;
            continue;
        }
        inputs[a.id] = {};
        Object.assign(a, { human: true, shield: 0, yaw: 0, pitch: -0.07, y: 0, z: -30,
            x: a === shooter ? 1 : a === target ? 6 : 7.6, nextRole: a.role, releaseFire: false });
    }
    target.hp = 12;
    const rows = [], commands = [];
    for (let tick = 1; tick <= (revive ? 580 : 1400); tick++) {
        const command = tick === 1 || tick === 50 ? [0, { shoot: true }] :
            tick === 2 || tick === 51 ? [0, {}] :
            tick === 80 ? [0, { up: true, right: true, sprint: true }] :
            tick === 96 ? [0, {}] :
            tick === 60 ? (revive ? [9, { shoot: true, slot: 5 }] : [8, { jump: true }]) : null;
        if (command) {
            commands.push([tick, command[0], { ...command[1] }]);
            inputs[command[0]] = command[1];
        }
        const first = game.world.cuts.length;
        if (tick === 24) applyCut(game.world, [2.77, 0.1, -30.8, 3.23, 2.2, -29.2, 62, 2]);
        step(game);
        const events = game.events.splice(0).map(e => [e.type, e.code, e.id, e.victim, e.hit]);
        if (events.length || command || tick % 10 === 0 || game.world.cuts.length !== first)
            rows.push([tick, shooter.ammo, target.hp, target.down, target.respawn, target.life, medic.revives,
                target.x, target.y, target.z, game.world.cuts.slice(first).map(c => [c[6], c[7]]), events, shooter.x, shooter.z]);
    }
    return { config, commands, rows };
}

import { Room } from './room.js';
import { sample } from '@vt/online-wire.js';
export { Room };
export { mapVersion, posePacket, readPose, encodeActors, sample, orderedUpdates } from '@vt/online-wire.js';
let room;

function createRoom(config, emit) {
    // The first grenade bounce or mine check must never rasterize a whole map.
    for (const index of new Set(config.maps)) groundMap(index);
    return new Room(config, emit);
}

// Exercise the real join, input and replication paths before accepting peers.
// This room has its own output sink. It can never save XP or send test packets.
export function exercise(config, count, emit, measure, offset = 0) {
    const bots = !measure && config.bots_enabled ? Math.min(config.max_bots, 4) : 0;
    const seats = config.player_slots - bots, viewers = config.spectator_slots;
    const trial = createRoom({ ...config, bots_enabled: bots > 0, max_bots: bots }, emit);
    for (let i = 0; i < seats + viewers + 2; i++) {
        const id = i + 1;
        trial.join(id, { id, name: 'Load-' + i, xp: Array(7).fill(0) }, {
            ...trial.info(), play: i < seats || i >= seats + viewers, team: i % 2, role: i % 5,
        });
        const s = trial.sessions.get(id);
        trial.control(s, { k: 'ready', world: s.world, checksum: trial.checksum });
    }
    trial.publish();
    for (const s of trial.sessions.values()) trial.control(s, { k: 'sync', world: s.world, n: s.sync });
    for (let i = 0; i < count; i++) {
        const messages = [];
        if (i % 2 === 0) for (const s of trial.sessions.values()) {
            const ack = Array.from(s.views.keys()).at(-1) ?? 0;
            const { world, serial, cid } = s;
            for (let n = s.received + 1; n <= s.regionSeq; n++)
                messages.push(['message', cid, { k: 'regionAck', world, n }]);
            if (s.slot == null) {
                messages.push(['message', cid, { k: 'ack', world, serial, ack }]);
                continue;
            }
            const a = trial.g.actors[s.slot];
            const n = s.sequence + 1, f = i / 2 + 1 + (cid - 1) * 37 + offset;
            const row = sample(n, {
                up: f % 360 < 265, right: f % 270 < 80, left: f % 270 > 195,
                sprint: f % 460 < 140, jump: f % 157 === 0, shoot: f % 143 < 35,
                use: f % 125 < 55, reload: f % 520 === 370,
                lookX: .008 * Math.sin(f / 31) + (f % 235 < 15 ? .045 : 0),
                lookY: .001 * Math.cos(f / 39),
                slot: f % 580 === 0 ? 4 : f % 580 === 150 ? 3 : f % 720 === 100 ? 5 : 0,
            });
            if (n === 1) s.repeated = [];
            s.repeated.push(row);
            if (s.repeated.length > 3) s.repeated.shift();
            messages.push(['message', cid, {
                world, serial, generation: a.generation, life: a.life,
                k: 'i', rows: s.repeated, shown: trial.g.tick - 9, ack,
            }]);
        }
        if (measure) measure(trial, messages, i);
        else trial.tick(messages);
    }
    return trial.g.world.cuts.length;
}

export function startRoom(config, emit) {
    // Compile hot paths with 3.5 s of simulated combat before the 120 Hz clock starts.
    exercise(config, 420, () => {}, null, 344);
    return createRoom(config, emit);
}

export function pump(input) {
    if (input === 'witness') return VT_NATIVE.emit(0, 0, JSON.stringify([witness(), witness(false)]));
    if (room) room.tick(input ? JSON.parse(input) : []);
    else room = startRoom(JSON.parse(input), VT_NATIVE.emit);
    return room.g.world.cuts.length;
}
