import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { fixture } from './fixture.mjs';
import { game } from './import.mjs';

const { roadHeight } = await game('frostpass.js');

// Skip the long approaches. Complete each stage via the player's regular
// controls, including the tank repair, gate shot, bomb placement and fuse.
for (let index = 0; index < 7; index++) test('both outcomes and a mid-round arrival on map ' + index, () => {
    for (const timeout of [false, true]) {
        const { room, join, run, packets, host, send } = fixture({ maps: [index] });
        const g = room.g;
        const s = join(1, g.attack, true, 2);
        const a = g.actors[s.slot];
        run(12);
        assert.equal(join(2, 1 - g.attack).mode, 'play');
        const use = () => {
            send(s, { k: 'i', rows: [host.sample(s.sequence + 1, { use: true })] });
            run(6);
        };
        if (timeout) {
            g.duration = g.time + 1 / 120;
            run(2);
        } else for (let i = 0; i < 3; i++) {
            const o = g.objective;
            assert.equal(g.stage, i);
            if (o.kind === 'demolish') {
                assert(g.world.open);
                Object.assign(a, { x: o.x, z: o.z, y: 0, vy: 0, charge: 1 });
                for (let j = 0; j < 175 && !g.devices.some(m => m.depot); j++) {
                    use();
                    packets.length = 0;
                }
                assert(g.devices.some(m => m.depot));
                run(1752);
                assert(o.blown);
                continue;
            }
            if (o.path) {
                o.part = o.path.length - 1;
                const [x, z] = o.path[o.part];
                Object.assign(o, { x: x - .0001, z, yaw: 0 });
                if (o.tank) o.y = roadHeight(o.x);
                run(6);
            } else g.progress = .9999999;
            Object.assign(a, { x: o.x, z: o.z + (o.path ? 2.6 : 0), y: o.y || 0, vy: 0 });
            if (o.tank && !i) {
                Object.assign(o, { broken: true, integrity: 0, service: .999999 });
                use();
                assert(!o.broken && o.integrity === 100);
            }
            use();
            if (o.fired) run(36);
        }
        const winner = timeout ? 1 - g.attack : g.attack;
        assert.equal(g.winner, winner);
        for (const [cid, team] of [[1, g.attack], [2, 1 - g.attack]]) {
            const finished = packets.filter(([id, , m]) => id === cid && m.k === 'info' && m.changes.winner === winner);
            assert.equal(finished.length, 1);
            const code = team === winner ? 'win' : 'defeat';
            assert(finished[0][2].events.some(e => e.type === 'radio' && e.code === code));
        }
    }
});
