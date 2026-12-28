import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { fixture } from './fixture.mjs';

test('only the affected player gets flybys and impacts from behind', () => {
    for (const offset of [0, .4]) {
        const { room, join, host, run, packets, send } = fixture();
        const s = join(1), other = join(2, 1);
        const bystander = join(3, 0);
        Object.assign(room.g.actors[bystander.slot], { x: -50, z: 6 });
        const g = room.g, a = g.actors[s.slot], b = g.actors[other.slot];
        Object.assign(a, { x: -56 + offset, y: 0, z: -4, yaw: Math.PI/2, pitch: 0, next: 0,
            slot: 2, pistol: 8, shield: 0, releaseFire: false });
        Object.assign(b, { x: -56, y: 0, z: 0, yaw: Math.PI/2, shield: 0 });
        packets.length = 0;
        send(s, { k:'i', rows:[host.sample(1,{ shoot:true })] });
        run(4);
        const shots = id => packets.filter(([cid,,m])=>cid===id && m.k==='info')
            .flatMap(([,,m])=>m.events).filter(e=>e.type==='shot' || e.type==='distant');
        const [own] = shots(2);
        assert.equal(own.type, 'distant');
        assert.equal(own.id, undefined);
        if (offset) assert.ok(own.headPass && Number.isFinite(own.pass));
        else assert.equal(own.victim, other.slot);
        for (const id of [1,3]) {
            const [shot] = shots(id);
            assert.equal(shot.pass, undefined);
            assert.equal(shot.passes, undefined);
        }
    }
});

const samples = process.env.VT_RTT_SAMPLES && JSON.parse(readFileSync(process.env.VT_RTT_SAMPLES));
for (const ms of [20, 50, 80]) test(`crossing the Hafenfeuer doorway at ${ms} ms RTT`, () => {
    const { room, join, host, run, packets, send } = fixture();
    const A = join(1), B = join(2, 1);
    const g = room.g;
    const wall = g.world.walls.find(b => b.x === 3 && b.z1 === -27.5 && b.kind === 'wall');
    assert(wall);
    let count = 0, close = 0, miss = 0;
    for (const [s, victim] of [[A, B], [B, A]]) {
        const a = g.actors[s.slot], b = g.actors[victim.slot];
        for (const before of [true, false]) for (let i = 0; i < 100; i++) {
            const rtt = samples ? samples[ms][count] : ms + count % 17 - 8;
            assert.ok(Number.isFinite(rtt));
            const delay = Math.min(12, Math.round(rtt * .12) + 1);
            const margin = 1 + i % 4;
            const z = wall.z1 + (before ? 1 : -1) * margin * .05;
            const frame = g.tick + 1;
            g.tick = frame;
            Object.assign(a, {x: 5, y: 0, z, yaw: Math.PI, pitch: -.1, next: 0, releaseFire:false, shield:0, ammo: 20,
                hp:100, reload: 0, height: 1.75, lastShot:-100, rtt, lean:0, shock:null, bullet:null});
            Object.assign(b, {x:1, z, y:0, height:1.75, hp:100, shield:0, lean:0, shock:null, bullet:null});
            wall.gone = false;
            wall.goneAt = undefined;
            g.online.history.record(g);
            // The wall disappears the step after the observed position.
            wall.gone = true;
            wall.goneAt = frame + 1;
            for (let step = 1; step < delay; step++) {
                b.z = z - step * .05;
                g.tick++;
                g.online.history.record(g);
            }
            g.time = g.tick / 120;
            s.confirmed = frame;
            const row = host.sample(s.sequence+1,{shoot:true,zoom:true});
            const c = {k:'i', rows:[row], shown:frame};
            send(s, c);
            send(s, c);
            run(1);
            assert.equal(a.ammo, 19);
            if ((b.hp < 100) !== before) {
                if (margin <= 1) close++; else miss++;
            }
            send(s,{k:'i', rows:[row,host.sample(s.sequence+1,{})]});
            run(1);
            assert.equal(a.ammo, 19);
            count++;
            packets.length = 0;
        }
    }
    assert.equal(count, 400);
    assert.equal(miss, 0, 'incorrect decision outside one tick');
    assert.equal(close, 0, 'incorrect decision within one tick');
});

test('a late shot cannot hurt a replacement, and an excessive ping cannot extend rewind', () => {
    const { room, join, host, run, send } = fixture();
    const s = join(1), other = join(2, 1);
    const g = room.g, a = g.actors[s.slot], b = g.actors[other.slot];
    Object.assign(a, { x: 4, y: 0, z: -30, yaw: 0, pitch: -.1, next: 0, shield: 0, releaseFire: false, rtt: 300 });
    Object.assign(b, { x: 6, y: 0, z: -30, hp: 100, shield: 0 });
    for (g.tick = 1; g.tick < 20; g.tick++) g.online.history.record(g);
    s.confirmed = 1;
    b.generation++;
    const ammo = a.ammo;
    send(s, { k: 'i', rows: [host.sample(1, { shoot: true })], shown: 1 });
    run(1);
    assert.equal(a.ammo, ammo - 1);
    assert.equal(g.online.history.at(g, a).tick, g.tick - 12);
    assert.equal(b.hp, 100);
});
