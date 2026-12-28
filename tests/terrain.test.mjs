import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { deflateSync, inflateSync } from 'node:zlib';
import { game } from './import.mjs';
import { fixture } from './fixture.mjs';

const { createMatch, step, snapshot } = await game('match.js');
const { landscape } = await game('online-state.js');
const { applyCut, RUBBLE } = await game('erosion.js');
const { clear } = await game('world.js');

function collect(room, s, g, eye) {
    room.regions.collect(g);
    const out = [];
    room.regions.send(s, g, eye, (_, packet) => out.push(JSON.parse(packet)));
    return out[0];
}

test('Sternwarte seed 713 replays the full collapse for a late observer', { timeout: 90000 }, () => {
    const { room, join, send } = fixture({ maps: [2] });
    const s = join(1, 0, false);
    const g = createMatch({ index: 2, teamSize: 8, botsOnly: true, seed: 713 });
    let count = 0;
    for (let i = 1; i <= 11180; i++) {
        step(g);
        if (i % 2) continue;
        room.regions.collect(g);
        const frame = snapshot(g, count);
        if (i === 11180) {
            assert.equal(count, 370);
            assert.equal(frame.cuts.length, 390);
            assert.equal(JSON.stringify(frame.cuts).length, 25486);
        }
        count = g.world.cuts.length;
    }
    const map = landscape(room.info());
    let bytes = 0, packed = 0, n = 0;
    for (;;) {
        const m = collect(room, s, g, g.actors[0]);
        if (!m) break;
        const raw = JSON.stringify(m), tiny = deflateSync(raw, { level: 1 });
        map.apply(JSON.parse(inflateSync(tiny)));
        send(s, { k: 'regionAck', n: m.n });
        bytes += raw.length;
        packed += tiny.length;
        n++;
    }
    assert.equal(s.inflight.size, 0);
    assert.deepEqual(map.world.cuts, g.world.cuts);
    assert.ok(n > 1 && packed < bytes / 2);
    console.log({ revisions: n, raw: bytes, deflated: packed });
});

test('missing Frostpass change, duplicate, early control, open gate and late join agree', () => {
    const { host, room, join, packets, send } = fixture({ maps: [6] });
    const s = join(1, 0, false);
    const g = room.g, w = g.world;
    const eye = { x: 32, y: 1, z: 4, yaw: 0 };
    const map = landscape(room.info()), received = [];
    const accept = host.orderedUpdates(m => {
        if (m.k === 'region') {
            map.apply(m);
            send(s, { k: 'regionAck', n: m.n });
        } else if (m.k === 'info') map.sync(m.changes);
        received.push(m.k);
    }, msg => send(s, msg));
    accept({ k: 'welcome', world: s.world });
    assert.equal(clear(map.world, 36, 4), false);
    const first = w.walls.length;
    applyCut(w, [31, 0, 3, 32, 1, 4, 383, RUBBLE]);
    const one = collect(room, s, g, eye);
    applyCut(w, [31, 0, 3, 31.4, 1, 4, first, 2]);
    const two = collect(room, s, g, eye);
    g.stage = 2;
    w.open = true;
    const changes = { stage: 2, objective: { x: 47, z: 4, kind: 'demolish' } };
    accept({ k: 'info', world: s.world, n: two.n, changes });
    assert.equal(map.world.open, false);
    packets.length = 0;
    accept(two);
    assert.deepEqual(received, ['welcome']);
    for (const [, , packet] of packets.splice(0)) accept(packet);
    accept(one);
    accept({ ...two, world: s.world - 1 });
    assert.deepEqual(received, ['welcome', 'region', 'region', 'info']);
    assert.equal(map.world.open, true);
    assert.equal(clear(w, 36, 4), true);
    assert.equal(clear(map.world, 36, 4), true);
    assert.equal(map.world.rubble.length, 1);
    assert.deepEqual(map.world.rubble[0].solids, w.rubble[0].solids);
    assert.equal(s.inflight.size, 0);
    const other = landscape(room.info());
    const late = join(2, 0, false);
    room.publish();
    const regions = packets.filter(([cid, , m]) => cid === late.cid && m.k === 'region');
    for (const [, , m] of regions) other.apply(m);
    other.sync(changes);
    assert.equal(clear(other.world, 36, 4), true);
    assert.deepEqual(other.world.rubble[0].solids, map.world.rubble[0].solids);
});

test('visible distant sectors are delivered before hidden sectors and use stable rubble IDs', () => {
    const { room, join, send } = fixture();
    const s = join(1), g = room.g, w = g.world;
    const a = { x: 0, z: 0, yaw: 0 };
    const map = landscape(room.info());
    const base = w.walls.length;
    for (const x of [-47, 49]) applyCut(w, [x, 0, 0, x + 1, 1, 1, -1, RUBBLE]);
    function sync() {
        const msg = collect(room, s, g, a);
        map.apply(msg);
        send(s, { k: 'regionAck', n: msg.n });
    }
    sync();
    assert.equal(map.world.rubble.length, 1);
    assert.equal(map.world.rubble[0].x, 49.5);
    a.yaw = Math.PI;
    applyCut(w, [-47, 0, 0, -46.6, 1, 1, base, 2]);
    sync();
    assert.equal(map.world.rubble.length, 2);
    assert.equal(map.world.rubble[1].x, -46.5);
    assert.deepEqual(map.world.rubble[1].solids, w.rubble[0].solids);
});

test('a blast targeting newer rubble first loads both revisions of the hidden origin', () => {
    const { room, join } = fixture();
    const s = join(1), g = room.g, w = g.world;
    const map = landscape(room.info()), base = w.walls.length;
    for (const x of [-47, -46]) applyCut(w, [x, 0, 0, x + 1, 1, 1, -1, RUBBLE]);
    const eye = { x: -13, z: 9, yaw: Math.PI / 2 };
    assert.equal(collect(room, s, g, eye), undefined);
    const first = w.cuts.length;
    for (const i of [1, 0]) applyCut(w, [-47 + i, 0, 0, -46.6 + i, 1, 1, base + i, 2]);
    g.events.push({ x: -47, z: 9, masonry: { first, end: w.cuts.length } });
    const m = collect(room, s, g, eye);
    assert.equal(m.batch.length, 3);
    map.apply(m);
    assert.equal(map.world.rubble.length, 2);
    for (const i of [0, 1]) assert.deepEqual(map.world.rubble[i].solids, w.rubble[i].solids);
});
