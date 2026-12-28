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

test('a late viewer merges large sector journals one bounded batch at a time', () => {
    const { room, join, send } = fixture();
    const s = join(1, 0, false), g = room.g;
    const count = 12000;
    for (let i = 0; i < count; i++) {
        const x = (i % 7) * 12 - 36;
        g.world.cuts.push([x, 0, 0, x + 1, 1, 1, -1, RUBBLE]);
    }
    room.regions.collect(g);
    let reads = 0;
    for (const zone of room.regions.zones.values()) {
        zone.entries = new Proxy(zone.entries, {
            get(t, k) { if (k !== 'length') reads++; return t[k]; },
        });
    }
    let next = 0;
    while (next < count) {
        reads = 0;
        const m = collect(room, s, g, g.actors[0]);
        assert.ok(m.batch.length > 0 && JSON.stringify(m).length <= 25000);
        assert.ok(reads <= m.batch.length + room.regions.zones.size);
        for (const row of m.batch) assert.equal(row[3], next++);
        send(s, { k: 'regionAck', n: m.n });
    }
    assert.equal(s.cutCount, count);
    assert.equal(collect(room, s, g, g.actors[0]), undefined);
});

const { makeWorld } = await game('world.js');
const { PAVING } = await game('erosion.js');
const { startFall, resolvePaths } = await game('falling-blocks.js');
const { prepareCrowns, prepareTree, screenCrown } = await game('fallen-foliage.js');
const { voxelFailure, prepareFracture, fractureTick } = await game('voxel-failure.js');
const { materialGrid } = await game('lattice.js');

test('staged debris hits the release geometry before the first damaging contact', () => {
    const w = makeWorld(0);
    const deck = w.box(-5, -34, 9, 7, 0.26, 'loft', 5);
    const shape = [[-7, 8, -35, -3, 9, -33, 100]];
    const start = () => {
        const f = { land: 3, x: -5, y: 9, z: -34, side: 1, n: 0, pitch: 0.25 };
        startFall({ world: w, time: 2 }, f, shape);
        return f;
    };
    const sync = start();
    assert.ok(sync.blocks.some(b => b.deck === deck));
    w.serverTick = 240;
    const staged = start();
    assert.ok(staged.paths);
    w.serverTick++;
    deck.gone = true;
    deck.goneAt = w.serverTick;
    w.box(-5, -34, 9, 7, 0.3, 'roof', 7).bornAt = w.serverTick;
    for (let i = 0; i < 24 && staged.paths; i++) resolvePaths(w, staged);
    assert.ok(!staged.paths);
    for (const k of ['land', 'sweep', 'blocks', 'impacts']) assert.deepEqual(staged[k], sync[k]);
});

test('a tree gives no cover in flight and respects a later crater when it lands', () => {
    const w = makeWorld(0);
    for (const _ of prepareCrowns(w)) { /* initial map build */ }
    const a = w.trees[0];
    a.fall = [0, 1, 0, 4, 0.5];
    const f = { serial: a.serial };
    for (let i = 0; i < 160 && !f.screen; i++) prepareTree(w, f);
    assert.ok(f.screen?.root);
    assert.equal(w.crowns?.length ?? 0, 0);
    const b = f.screen.root.b;
    applyCut(w, [b[0] - 1, -0.7, b[2] - 1, b[3] + 1, 0.1, b[5] + 1, -1, PAVING]);
    screenCrown(w, a, f.screen);
    screenCrown(w, a);
    assert.notEqual(w.crowns[0], f.screen);
    assert.deepEqual(w.crowns[0].boxes, w.crowns[1].boxes);
});

test('staged floor failure survives scratch reuse and rejects stale supports', () => {
    const w = makeWorld(0);
    const a = w.box(0, 0, 12, 12, 0.25, 'loft', 7);
    a.member = w.frames.length;
    w.frames.push({ parts: [a] });
    const exact = voxelFailure(w, a);
    assert.ok(exact.length);
    w.serverTick = 1;
    w.voxelQueue = new Set([a]);
    const g = { world: w };
    prepareFracture(w);
    assert.ok(w.fracture && !w.fracture.loose);
    w.voxelQueue.add(a);
    assert.equal(fractureTick(g, assert.fail), false);
    assert.ok(w.voxelQueue.has(a));
    assert.ok(!w.fracture);
    for (let i = 0; i < 8 && !w.fracture?.loose; i++) {
        prepareFracture(w);
        materialGrid(40000).fill(2);
    }
    let count = 0;
    assert.equal(fractureTick(g, (_, frame, parts) => {
        count++;
        assert.equal(frame, w.frames[a.member]);
        assert.deepEqual(parts, exact);
    }), true);
    assert.equal(count, 1);
    assert.equal(fractureTick(g, assert.fail), false);
});
