import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { config, fixture } from './fixture.mjs';
import { load } from './import.mjs';

test('a lost tap reaches the server exactly once, expires, and cannot fire across a life', () => {
    const { room, join, host, run, send, packets } = fixture();
    const s = join(1), a = room.g.actors[s.slot];
    const commands = { k: 'i', rows: [host.sample(41, { shoot: true }), host.sample(42, {})] };
    const before = a.ammo;
    send(s, { k: 'i', rows: [null, [{}], {}] });
    send(s, commands);
    send(s, commands);
    run(32);
    send(s, commands);
    run(22);
    assert.equal(a.ammo, before - 1);
    assert.equal(a.shield, 0);
    assert.equal(s.sequence, 42);
    assert.equal(packets.flatMap(p => p[2].events || []).filter(e => e.type === 'shot').length, 1);
    send(s, { ...commands, life: 99, rows: [host.sample(43, { shoot: true })] });
    run(8);
    assert.equal(a.ammo, before - 1);
    send(s, { k: 'i', rows: [host.sample(43, { shoot: true, up: true })] });
    run(20);
    const x = a.x, ammo = a.ammo;
    run(60);
    assert.equal(a.ammo, ammo);
    assert.equal(a.x, x);
});
test('unchanged views stay quiet and two recipients get the same metadata delta', () => {
    const { room, join, packets } = fixture();
    const a = join(1), b = join(2);
    room.publish();
    packets.length = 0;
    room.publish();
    const changes = () => packets.flatMap(([id, , p]) =>
        (p.actors || []).filter(r => r[0] === a.slot).map(r => [id, ...r]));
    assert.deepEqual(changes(), []);
    const actor = room.g.actors[a.slot];
    actor.ammo--;
    room.publish();
    assert.deepEqual(changes(), [a, b].map(s => [s.cid, a.slot, { ammo: actor.ammo }, 1]));
});

test('queued teammates only, spectator limits, atomic handoff, delayed attribution and reconnect', () => {
    const { room, join, packets, run, send } = fixture({ bots_enabled: true, max_bots: 16 });
    const first = join(1), second = join(2);
    assert.equal(first.mode, 'team');
    assert.equal(second.pos, 2);
    assert.equal(room.g.actors[first.look].team, 0);
    for (let i = 3; i <= 5; i++) join(i, 1, false);
    assert.equal(room.sessions.get(5).mode, 'wait');
    const bot = room.g.actors[0];
    bot.down = 30;
    bot.hp = 0;
    run(4);
    assert.equal(first.slot, null);
    bot.down = 0;
    bot.hp = 50;
    run(4);
    assert.equal(first.slot, null);
    const mine = { kind: 'mine', owner: 0, team: 0, x: -59, y: 0, z: -35, live: 1000 };
    room.g.devices.push(mine);
    const healer = room.g.actors[4];
    healer.task = { target: bot, kind: 'syringe', last: room.g.time, until: 30 };
    bot.hp = 0;
    bot.respawn = (room.g.tick + 1) / 120;
    run(1);
    assert.equal(first.slot, 0);
    assert.equal(second.slot, null);
    assert.equal(mine.formerOwner.generation, bot.generation);
    assert.ok(!JSON.stringify(mine).includes('formerOwner'));
    assert.equal(healer.task, null);
    const player = room.g.actors[0];
    assert.notEqual(player.generation, bot.generation);
    assert.equal(player.shield, (room.g.tick + 600) * (1 / 120));
    assert.equal(player.points, 0);
    const old = first.serial;
    room.leave(1);
    run(6);
    const same = join(8, 1, true, 3, 1);
    assert.equal(same.slot, 0);
    assert.equal(same.team, 0);
    assert.notEqual(same.serial, old);
    assert.equal(room.g.actors[0], player);
    join(9, 0, true, 1, 1);
    assert.equal(room.sessions.has(8), false);
    assert.equal(room.accounts.get(1).slot, 0);
    room.leave(9);
    run(1199);
    assert.equal(second.slot, null);
    run(1);
    assert.equal(second.slot, 0);
    assert.equal(room.sessions.get(5).mode, 'free');
    assert(!packets.some(p => p[1] === 0 && p[2].k === 'chat'));
});
test('a rotation prepares a private arena and commits it only after intermission', () => {
    const { room, join, host, run } = fixture({ maps: [0, 6] });
    const first = join(1);
    const old = room.g;
    old.duration = 1 / 120;
    run(1);
    run(1);
    assert.ok(room.pending);
    assert.equal(room.pending.level, undefined);
    run(500);
    const { game, checksum } = room.pending.level;
    assert.equal(room.g, old);
    assert.equal(room.info().index, 0);
    assert.equal(game.index, 6);
    assert.equal(checksum, host.mapVersion(game.world));
    assert.equal(game.tick, 0);
    const next = join(2, 1);
    run(698);
    assert.equal(room.g, old);
    run(1);
    assert.equal(room.g, game);
    assert.equal(room.g.tick, 0);
    assert.equal(room.checksum, checksum);
    assert.equal(room.pending, null);
    assert.equal(first.world, room.world);
    assert.equal(next.world, room.world);
    assert.equal(room.g.actors.filter(a => a.vacant).length, room.g.actors.length);
    assert.equal(room.g.actors[0].base, 100);
});

test('idle reset and stopwatch use clean worlds of the current map', () => {
    const { room, join, run, host } = fixture({ maps: [4, 6], mode: 'stopwatch' });
    const player = join(1);
    run(950);
    const next = room.g.online.returnWorld;
    assert.equal(next.index, 4);
    assert.notEqual(next, room.g.world);
    room.g.duration = (room.g.tick + 1) / 120;
    run(1);
    assert.equal(room.g.leg, 1);
    assert.equal(room.g.world, next);
    assert.equal(room.checksum, host.mapVersion(next));
    assert.equal(room.g.actors[player.slot].account, 1);
    room.leave(1, true);
    run(7199);
    const reset = room.pending.level.game;
    assert.equal(reset.index, 4);
    assert.equal(room.g.world, next);
    run(1);
    assert.equal(room.g, reset);
    assert.equal(room.round, 1);
    assert.equal(room.g.leg, 0);
    assert.equal(room.g.world.cuts.length, 0);
});

test('neutral viewing is bound to the profile for both stopwatch legs', () => {
    const { room, join, run, send } = fixture({ mode: 'stopwatch' });
    const s = join(1, 0, false);
    assert.equal(s.mode, 'free');
    send(s, { k: 'next', play: true });
    room.leave(1);
    const other = join(2, 1, true, 0, 1);
    assert.equal(other.slot, null);
    assert.equal(other.mode, 'free');
    room.g.duration = 1 / 120;
    run(1);
    assert.equal(room.g.leg, 1);
    assert.equal(room.bindings.get(1), -1);
    room.start();
    assert.equal(room.bindings.get(1), 1);
    assert(room.waiting.includes(other));
});
test('chat goes only to active teammates, data to their own camera, active players precede spectators', () => {
    const { join, packets, run, send, room } = fixture();
    const one = join(1), two = join(2), foe = join(3, 1);
    for (let i = 4; i <= 8; i++) join(i, 1, false);
    const late = join(9, 0);
    assert.equal(late.slot, 2);
    packets.length = 0;
    send(one, { k: 'chat', text: '<img> & hello' });
    send(one, { k: 'chat', text: 'repeat' });
    send(one, { k: 'order', code: 'medic' });
    send(room.sessions.get(4), { k: 'chat', text: 'invalid' });
    assert.deepEqual(packets.filter(p => p[2].k === 'chat').map(p => p[0]), [1, 2, 9]);
    const hidden = room.g.actors[foe.slot];
    hidden.x = 53; hidden.z = 33; hidden.y = 0;
    run(8);
    assert(!packets.filter(p => p[0] === two.cid && p[1] === 0)
        .some(p => JSON.stringify(p[2]).includes(foe.profile.name)));
    assert(!packets.some(p => p[0] === 8 && (p[1] === 1 || p[2].k === 'info')));
});
test('round change preserves full teams even when the last spectator loads first', () => {
    const { join, room, send } = fixture();
    const active = Array.from({ length: 16 }, (_, i) => join(i + 1));
    const extra = join(17, 0, false);
    send(extra, { k: 'next', play: true });
    room.start();
    for (const s of [extra, ...active.slice().reverse()]) {
        send(s, { k: 'ready', checksum: room.checksum });
        room.publish();
        send(s, { k: 'sync', n: s.sync });
    }
    assert.equal(extra.mode, 'team');
    assert.equal(extra.slot, null);
    assert.deepEqual(active.map(s => s.team), [...Array(8).fill(0), ...Array(8).fill(1)]);
    assert.equal(new Set(active.map(s => s.slot)).size, 16);
    assert(!active.some(s => s.slot == null));
    room.leave(active[0].cid);
    room.start();
    assert.equal(room.accounts.has(1), false);
    assert(room.waiting.includes(extra));
});

test('all respawns discard previous-life input before the next tick, even between views', () => {
    const { join, packets, room, run, send, host } = fixture();
    const players = [join(1), join(2), join(3)];
    run(3);
    const serials = players.map(s => s.serial);
    for (const s of players) {
        const a = room.g.actors[s.slot];
        Object.assign(a, { hp: 0, down: 0, respawn: room.g.time + 1 / 120 });
        send(s, { k: 'i', rows: [1, 2, 3].map(n => host.sample(n, { up: true, shoot: true })) });
    }
    packets.length = 0;
    run(1);
    assert.ok(!packets.some(([, lane]) => lane === 1));
    players.forEach((s, i) => {
        assert.ok(s.serial > serials[i]);
        assert.equal(s.life, room.g.actors[s.slot].life);
        assert.equal(s.queue.length, 0);
        assert.equal(s.sequence, 0);
        assert.equal(room.g.online.inputs[s.slot].shoot, undefined);
    });
});

test('staggered 30 Hz views deliver each event once, including at the round boundary', () => {
    const { join, packets, room, run } = fixture();
    // Sparse connection IDs must not put every player in the same wave.
    const audience = Array.from({ length: 20 }, (_, i) => join(4 * i + 1, i % 2, i < 16));
    packets.length = 0;
    for (let i = 0; i < 12; i++) {
        room.g.events.push({ type: 'mission', id: 0, code: 'round-' + i });
        const from = packets.length;
        run(1);
        const poses = packets.slice(from).filter(([, lane]) => lane === 1).length;
        if (room.g.tick % 4 === 0) assert.equal(poses, 0);
        else assert.ok(poses === 6 || poses === 7);
    }
    for (const s of audience) assert.equal(packets.filter(p => p[0] === s.cid && p[1] === 1).length, 3);
    room.g.duration = room.g.time + 1 / 120;
    run(6);
    for (const s of audience) {
        const messages = packets.filter(p => p[0] === s.cid && p[2].k === 'info').map(p => p[2]);
        const events = messages.flatMap(m => m.events).filter(e => e.code?.startsWith?.('round-'));
        assert.deepEqual(events.map(e => e.code), Array.from({ length: 12 }, (_, i) => 'round-' + i));
        assert.ok(messages.some(m => m.changes.winner >= 0));
    }
    packets.length = 0;
    run(60);
    for (const s of audience) assert.equal(packets.filter(p => p[0] === s.cid && p[1] === 1).length, 1);
});

test('an overflow group entering the match spreads out across the three sends', () => {
    const { join, room } = fixture();
    const active = Array.from({ length: 16 }, (_, i) => join(i + 1, i % 2));
    for (let i = 0; i < 4; i++) join(17 + i, 0, false);
    const group = Array.from({ length: 12 }, (_, i) => join(21 + i, i % 2));
    assert.ok(group.every(s => s.mode === 'wait'));
    for (const s of active.slice(0, 12)) room.leave(s.cid, true);
    assert.ok(group.every(s => s.mode === 'play'));
    const loads = [0, 0, 0];
    for (const s of room.sessions.values()) loads[s.wave]++;
    assert.deepEqual(loads.sort(), [6, 7, 7]);
});

test('32 occupied poses fit one datagram and missing baselines recover', () => {
    const { host, room } = fixture({ player_slots: 32, bots_enabled: true, max_bots: 32 });
    const bytes = host.encodeActors(room.g.actors.map(a => ({ ...a, pace: 0 })));
    const full = host.posePacket(2, 4, 1, -1, bytes);
    const delta = host.posePacket(2, 8, 2, -1, bytes, { tick: 4, visible: -1, bytes });
    assert.equal(full.length, 792);
    assert.equal(delta.length, 24);
    const bases = new Map();
    assert(!host.readPose(delta, bases, 2, 32));
    assert(!host.readPose(full, bases, 1, 32));
    assert.equal(host.readPose(full, bases, 2, 32).rows.length, 32);
    assert.equal(host.readPose(delta, bases, 2, 32).rows[31].x, room.g.actors[31].x);
});
test('seven maps run with empty, mixed and filled rosters', { timeout: 90000 }, () => {
    for (const bots of [0, 7, 16]) {
        const { room, join, run, packets } = fixture({ bots_enabled: !!bots, max_bots: bots });
        for (let i = 0; i < 7; i++) {
            const a = join(1), b = join(2, 1);
            run(32);
            assert.equal(room.g.tick, 32);
            assert.equal(room.g.actors.filter(a => !a.vacant && !a.human).length, bots);
            assert.equal(a.slot == null, bots === 16);
            assert.equal(b.slot == null, bots === 16);
            packets.length = 0;
            room.leave(1, true); room.leave(2, true);
            room.start();
        }
    }
});

test('five seconds of spawn protection apply at the rewound shot time', () => {
    for (const shown of [599, 600]) {
        const { room, join, host, run, send } = fixture();
        const s = join(1), other = join(2, 1);
        const g = room.g, shooter = g.actors[s.slot], target = g.actors[other.slot];
        assert.equal(target.shield, 5);
        Object.assign(shooter, { x: -56, y: 0, z: -4, yaw: Math.PI / 2, pitch: -.1, releaseFire: false });
        Object.assign(target, { x: -56, y: 0, z: 0 });
        const hp = target.hp;
        run(shown + 3);
        send(s, { k: 'i', shown, rows: [host.sample(1, { shoot: true })] });
        run(1);
        assert.equal(g.online.history.at(g, shooter).tick, shown);
        assert.equal(target.hp < hp, shown === 600);
    }
});

test('rewound medic keeps the patient position after treatment stops', () => {
    const { room, join, host, run, send } = fixture();
    const s = join(1), med = join(2, 1, true, 1);
    const g = room.g, shooter = g.actors[s.slot], medic = g.actors[med.slot];
    Object.assign(shooter, {x: 4, y: 0, z: -30, yaw: 0, pitch: -.3, shield: 0, next: 0, releaseFire: false});
    Object.assign(medic, {x: 6, y: 0, z: -30, shield: 0, task: {kind: 'syringe', last: 0, until: 3.2,
        target: {x: 7.6, z: -30}}});
    const oldHP = medic.hp;
    g.online.history.record(g);
    medic.task.target.z += 10;
    medic.task = null;
    send(s, {k: 'i', rows: [host.sample(1, {shoot: true})]});
    run(1);
    assert.equal(g.online.history.at(g, shooter).actors[med.slot].task.target.z, -30);
    assert(medic.hp < oldHP);
});

test('only confirmed spectator intent bypasses ping checks, including during reconnect', () => {
    const { join, send, packets } = fixture();
    const active = join(1);
    const viewer = join(2, 0, false);
    const intent = id => packets.findLast(([cid, , m]) => cid === id && m.k === 'welcome')[2].play;
    assert.equal(intent(1), true);
    assert.equal(intent(2), false);
    send(active, { k: 'next', play: false });
    assert.equal(active.play, true);
    send(viewer, { k: 'next', play: true });
    assert.equal(viewer.mode, 'free');
    assert.equal(packets.at(-1)[2].play, true);
    assert.equal(join(3, 0, false, 0, 1).slot, active.slot);
    assert.equal(intent(3), true);
    assert.equal(join(4, 0, false, 0, 2).mode, 'free');
    assert.equal(intent(4), true);
});

test('startup warms a throwaway room without sending trial packets, saving XP or moving the real match', () => {
    const host = load(), packets = [];
    const cfg = { ...config, bots_enabled: true, max_bots: 12, maps: [0] };
    const game = host.startRoom(cfg, (cid, lane, raw) => packets.push([cid, lane, JSON.parse(raw)]));
    assert.deepEqual(packets, [[0, 3, JSON.parse(JSON.stringify(game.info()))]]);
    assert.equal(game.round, 1);
    assert.equal(game.clock, 0);
    assert.equal(game.g.tick, 0);
    assert.equal(game.accounts.size + game.sessions.size + game.waiting.length, 0);
    assert.equal(game.g.actors.filter(a => !a.vacant).length, 12);
    assert.equal(game.awards, 0);
    const cold = new host.Room(cfg, () => {});
    assert.equal(game.checksum, cold.checksum);
    assert.equal(game.g.world.cuts.length, cold.g.world.cuts.length);
    assert.equal(game.g.random(), cold.g.random());
});
