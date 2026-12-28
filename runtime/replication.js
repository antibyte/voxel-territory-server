import { actorViews, snapshot } from '@vt/match.js';
import { visible } from '@vt/world.js';
import { inView } from '@vt/perception.js';
import { encodeActors, posePacket, liveKeys } from '@vt/online-wire.js';

export function resetView(room, s) {
    s.serial = ++room.serial;
    s.confirmed = 0;
    s.rendered = false;
    s.views = new Map();
    s.last = {};
    s.metadata = [];
    s.blockers = [];
    s.quiet = false;
}

export function resetWorld(room, s) {
    s.world = room.world;
    s.regions = new Map();
    s.inflight = new Map();
    s.repairAt = 0;
    s.cutCount = s.regionSeq = s.received = 0;
    s.ready = s.loaded = false;
    s.status = s.sync = null;
    s.look = -1;
    resetView(room, s);
}

// Serialize shared data once. Only reliable peers that saw the previous
// update for this exact actor are eligible for a metadata patch.
const common = new Set(['broken','shells','smoke','flights','debris','lostFrames','lostLadders',
    'objective','score','post','packs','decision','first']);
const omit = new Set(['actors','events','cuts','time','tick','remaining']);
export function frame(g, previous) {
    const actors = actorViews(g);
    const keys = Object.keys(actors[0]).filter(k => !liveKeys.has(k));
    const metadata = actors.map(a => {
        const source = g.actors[a.id];
        a.vy = source.vy;
        const generation = source.generation;
        const prev = previous?.[a.id];
        const same = prev && prev.generation === generation && prev.life === a.life;
        let values = same ? prev.values : new Array(keys.length);
        let diff;
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            const v = a[key];
            // Mutable task and wound records must be compared by value.
            const saved = v && typeof v === 'object' ? JSON.stringify(v) : v;
            if (same) {
                if (saved === values[i]) continue;
                if (!diff) {
                    values = values.slice();
                    diff = {};
                }
                diff[key] = v ?? null;
            }
            values[i] = saved;
        }
        if (same && !diff) return prev;
        return { stamp: {}, values, generation, life: a.life,
            patch: diff && JSON.stringify(diff), previous: prev?.stamp };
    });
    return { actors, metaKeys: keys, bytes: encodeActors(actors), metadata,
        context: { ...g, events: [] }, shared: Object.create(null) };
}

function allowed(g, viewer, s, b) {
    if (b.vacant) return false;
    if (s.free || b.team === s.team) return true;
    if (!viewer || b.hp <= 0 && !b.down && !b.fall) return false;
    return inView(g.world, viewer, b) && visible(g.world, viewer, b, s.blockers[b.id] ??= {});
}

const publicEvents = new Set(['blast', 'collapse', 'impact', 'masonry', 'mission', 'airstrike']);
function eventsFor(g, s, picture, visible, offsets, viewer) {
    const list = [];
    for (const e of picture.events) {
        const seen = (visible & (1 << e.id)) !== 0;
        if (e.type === 'radio' && ['win', 'defeat', 'start', 'last', 'done', 'lost'].includes(e.code)) {
            const reverse = e.team !== s.team && !s.free;
            const code = reverse && ({ win: 'defeat', defeat: 'win', done: 'lost', lost: 'done' })[e.code] || e.code;
            list.push({ ...e, id: viewer.id, team: viewer.team, x: viewer.x, y: viewer.y, z: viewer.z, code });
            continue;
        }
        if (!s.free && e.type === 'radio' && e.team !== s.team) continue;
        if ((e.type === 'promotion' || e.type === 'empty') && e.id !== s.slot) continue;
        const cue = e.passes?.[s.slot];
        if (!seen && !publicEvents.has(e.type)) {
            // Preserve a listener's own impact without identifying a hidden shooter.
            const hit = s.slot != null && e.victim === s.slot;
            if (e.type === 'shot' && (cue || hit || Math.hypot(viewer.x - e.x, viewer.z - e.z) < 70))
                list.push({ type: 'distant', code: 'shot', time: e.time, slot: e.slot, ...cue,
                    victim: hit ? s.slot : undefined, helmetHit: hit && e.helmetHit,
                    mounted: e.mounted, role: g.actors[e.id]?.role, team: e.team,
                    x: Math.round(e.x / 6) * 6, z: Math.round(e.z / 6) * 6, y: Math.round(e.y / 3) * 3 });
            continue;
        }
        const event = { ...e, ...cue };
        delete event.passes;
        if (event.by != null && !(visible & (1 << event.by))) delete event.by;
        if (event.victim != null && !(visible & (1 << event.victim))) delete event.victim;
        if (!seen) event.id = viewer.id;
        if (e.masonry) {
            const first = offsets?.get(e.masonry.first);
            event.masonry = first == null ? null : { ...e.masonry, first, end: first + e.masonry.end - e.masonry.first };
        }
        if (e.type === 'shot' && e.id === s.slot) event.sequence = s.sequence;
        list.push(event);
    }
    return list;
}

export function project(room, s, picture, viewer, offsets) {
    const g = room.g;
    const player = s.slot ?? viewer.id;
    const a = g.actors[player];
    const v = picture.context;
    Object.assign(v, { player, team: a.team, role: a.nextRole ?? a.role, botsOnly: s.free,
        baseSpawn: !!a.baseSpawn, order: g.online.orders[a.team], xp: a.xp });
    const data = snapshot(v, g.world.cuts.length, picture.actors, picture.data);
    if (!picture.data) {
        picture.data = data;
        picture.keys = Object.keys(data).filter(k => !omit.has(k));
        for (const k of common) picture.shared[k] = JSON.stringify(data[k]) ?? 'null';
    }
    const updates = [];
    let mask = 0;
    for (const b of g.actors) {
        if (!allowed(g, viewer, s, b)) {
            s.metadata[b.id] = undefined;
            continue;
        }
        mask |= 1 << b.id;
        const meta = picture.metadata[b.id];
        if (s.metadata[b.id] !== meta.stamp) {
            const patch = meta.patch && s.metadata[b.id] === meta.previous;
            if (!patch && !meta.full) {
                const row = { generation: meta.generation };
                for (const k of picture.metaKeys) row[k] = picture.actors[b.id][k];
                meta.full = JSON.stringify(row);
            }
            s.metadata[b.id] = meta.stamp;
            updates.push('[' + b.id + ',' + (patch ? meta.patch + ',1' : meta.full) + ']');
        }
    }
    let base = s.views.get(s.confirmed);
    if (!base || g.tick - base.tick > 48 || g.tick % 120 < 4) base = null;
    const bytes = posePacket(s.serial, g.tick, s.sequence, mask, picture.bytes, base);
    s.views.set(g.tick, { tick: g.tick, visible: mask, bytes: picture.bytes });
    if (s.views.size > 24) s.views.delete(s.views.keys().next().value);
    const events = eventsFor(g, s, picture, mask, offsets, viewer);
    const fields = [];
    for (const k of picture.keys) {
        const raw = data[k];
        const value = picture.shared[k] ?? (Number.isFinite(raw) || typeof raw === 'boolean'
            ? raw : JSON.stringify(raw) ?? 'null');
        if (s.last[k] !== value) {
            fields.push('"' + k + '":' + value);
            s.last[k] = value;
        }
    }
    if (fields.length || updates.length || events.length) {
        const info = '{"k":"info","world":' + s.world + ',"n":' + s.regionSeq +
            ',"serial":' + s.serial + ',"tick":' + g.tick +
            ',"changes":{' + fields.join(',') + '},"actors":[' + updates.join(',') +
            '],"events":' + JSON.stringify(events) + '}';
        room.emit(s.cid, 0, info);
    }
    room.emit(s.cid, 1, bytes);
}
