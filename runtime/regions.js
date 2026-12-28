import { RUBBLE, PAVING, LADDER, DECOR } from '@vt/erosion.js';
import { spawns } from '@vt/maps.js';

// An entire blast is one revision. Keep object dependencies together even
// when a footprint straddles grid cells. Each peer stores version numbers,
// never a copy of the complete destruction log.
export class Regions {
    constructor(g) {
        this.statics = g.world.walls.length;
        this.next = this.statics;
        this.cursor = 0;
        this.zones = new Map();
        this.owners = new Map();
    }
    collect(g) {
        const w = g.world;
        if (this.cursor === w.cuts.length) return;
        const blasts = new Map();
        for (const e of g.events) {
            const m = e.masonry;
            if (m && m.end > m.first && !blasts.has(m.first)) blasts.set(m.first, e);
        }
        while (this.cursor < w.cuts.length) {
            const start = this.cursor;
            const source = blasts.get(start);
            const end = source?.masonry.end ?? start + 1;
            const cuts = w.cuts.slice(start, end);
            const c = cuts[0], a = w.walls[c[6]];
            const x = source?.x ?? a?.x ?? (c[0] + c[3]) / 2;
            const z = source?.z ?? a?.z ?? (c[2] + c[5]) / 2;
            const key = 1 + Math.floor((x + 80) / 8) * 24 + Math.floor((z + 80) / 8);
            const id = Number.isFinite(key) ? key : 0;
            let region = this.zones.get(id);
            if (!region) {
                this.zones.set(id, region = { id, x, z, radius: 0, entries: [], links: [] });
            }
            const born = this.next;
            let needs;
            for (const cut of cuts) {
                const kind = cut[7];
                if (kind === RUBBLE) {
                    this.owners.set(this.next++, [id, region.entries.length + 1]);
                } else if (kind !== PAVING && kind !== LADDER && kind !== DECOR) {
                    const ref = this.owners.get(cut[6]);
                    if (ref && ref[0] !== id) {
                        needs ??= new Map();
                        needs.set(ref[0], Math.max(needs.get(ref[0]) || 0, ref[1]));
                    }
                }
                const dx = Math.max(Math.abs(cut[0] - region.x), Math.abs(cut[3] - region.x));
                const dz = Math.max(Math.abs(cut[2] - region.z), Math.abs(cut[5] - region.z));
                region.radius = Math.max(region.radius, Math.hypot(dx, dz) || 0);
            }
            // The journal is immutable. Encode the shared revision once,
            // regardless of audience size or late arrivals.
            const v = region.entries.length;
            const encoded = JSON.stringify([id, v, v + 1, start, born, cuts]);
            if (needs) region.links.push({ v, needs });
            region.entries.push({ start, count: cuts.length, encoded });
            this.cursor = end;
        }
    }

    send(s, g, eye, send, prepare = false) {
        if (s.cutCount === this.cursor) return current;
        const visible = new Map();
        const viewpoints = [];
        if (eye) viewpoints.push(eye);
        if (prepare && s.team !== null) viewpoints.push(...spawns(g, s.team));
        for (const r of this.zones.values()) {
            if ((s.regions.get(r.id) || 0) === r.entries.length) continue;
            for (const p of viewpoints) {
                const dx = r.x - p.x, dz = r.z - p.z, d = Math.hypot(dx, dz);
                if (s.free || d < 32 + Math.min(12, p.speed || 0) + r.radius ||
                    p.yaw != null && dx * Math.cos(p.yaw) + dz * Math.sin(p.yaw) + r.radius > .23 * d) {
                    visible.set(r.id, r.entries.length);
                    break;
                }
            }
        }
        if (!visible.size) return current;
        // Only cross-sector rubble references can extend the visible prefixes.
        const queue = [...visible.keys()];
        for (let i = 0; i < queue.length; i++) {
            const id = queue[i], from = s.regions.get(id) || 0, end = visible.get(id);
            for (const link of this.zones.get(id).links) {
                if (link.v >= end) break;
                if (link.v < from) continue;
                for (const [region, version] of link.needs) {
                    if (Math.max(visible.get(region) || 0, s.regions.get(region) || 0) < version) {
                        visible.set(region, version);
                        queue.push(region);
                    }
                }
            }
        }
        // Merge one head per sector. A late join never sorts the entire match log.
        const heads = [], batch = [], locations = new Map();
        for (const [id, end] of visible) {
            const entries = this.zones.get(id).entries;
            const v = s.regions.get(id) || 0;
            heads.push({ id, entries, v, end, entry: entries[v] });
        }
        heads.sort((a, b) => b.entry.start - a.entry.start);
        let size = 0;
        while (heads.length) {
            const head = heads[heads.length - 1], e = head.entry;
            if (size && size + e.encoded.length > 24000) break;
            batch.push(e.encoded);
            s.regions.set(head.id, ++head.v);
            locations.set(e.start, s.cutCount);
            s.cutCount += e.count;
            size += e.encoded.length;
            if (head.v === head.end) heads.pop();
            else {
                head.entry = head.entries[head.v];
                let i = heads.length - 1;
                while (i && heads[i - 1].entry.start < head.entry.start) {
                    heads[i] = heads[i - 1];
                    i--;
                }
                heads[i] = head;
            }
        }
        const n = ++s.regionSeq;
        const packet = '{"k":"region","world":' + s.world + ',"n":' + n + ',"batch":[' + batch.join(',') + ']}';
        s.inflight.set(n, packet);
        send(s, packet);
        return { locations, complete: !heads.length };
    }
}

const current = { locations: new Map(), complete: true };
