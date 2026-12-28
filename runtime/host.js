import './platform.js';
import { createMatch, step } from '@vt/match.js';
import { applyCut } from '@vt/erosion.js';
import { kernel } from '@vt/physics.js';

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
export { Room };
export { mapVersion, posePacket, readPose, encodeActors, sample, orderedUpdates } from '@vt/online-wire.js';
let room;

export function pump(input) {
    if (input === 'witness') return VT_NATIVE.emit(0, 0, JSON.stringify([witness(), witness(false)]));
    if (room) room.tick(input ? JSON.parse(input) : []);
    else room = new Room(JSON.parse(input), VT_NATIVE.emit);
    return room.g.world.cuts.length;
}
