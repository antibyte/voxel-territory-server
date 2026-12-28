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
        while (this.cursor < w.cuts.length) {
            const start = this.cursor;
            const source = g.events.find(e => e.masonry?.first === start && e.masonry.end > start);
            const end = source?.masonry.end ?? start + 1;
            const cuts = w.cuts.slice(start, end);
            const c = cuts[0], a = w.walls[c[6]];
            const x = source?.x ?? a?.x ?? (c[0] + c[3]) / 2;
            const z = source?.z ?? a?.z ?? (c[2] + c[5]) / 2;
            const key = 1 + Math.floor((x + 80) / 8) * 24 + Math.floor((z + 80) / 8);
            const id = Number.isFinite(key) ? key : 0;
            let region = this.zones.get(id);
            if (!region) {
                this.zones.set(id, region = { id, x, z, radius: 0, entries: [] });
            }
            const born = this.next;
            const needs = new Map();
            for (const cut of cuts) {
                const kind = cut[7];
                if (kind === RUBBLE) {
                    this.owners.set(this.next++, [id, region.entries.length + 1]);
                } else if (kind !== PAVING && kind !== LADDER && kind !== DECOR) {
                    const ref = this.owners.get(cut[6]);
                    if (ref && ref[0] !== id) needs.set(ref[0], Math.max(needs.get(ref[0]) || 0, ref[1]));
                }
                const dx = Math.max(Math.abs(cut[0] - region.x), Math.abs(cut[3] - region.x));
                const dz = Math.max(Math.abs(cut[2] - region.z), Math.abs(cut[5] - region.z));
                region.radius = Math.max(region.radius, Math.hypot(dx, dz) || 0);
            }
            // The journal is immutable. Encode the shared revision once,
            // regardless of audience size or late arrivals.
            const v = region.entries.length;
            const encoded = JSON.stringify([id, v, v + 1, start, born, cuts]);
            region.entries.push({ start, needs, count: cuts.length, encoded });
            this.cursor = end;
        }
    }

    send(s, g, eye, send, prepare = false) {
        const locations = new Map();
        if (s.cutCount === this.cursor) return { locations, complete: true };
        const visible = new Map(), pending = [];
        const viewpoints = [];
        if (eye) viewpoints.push(eye);
        if (prepare && s.team !== null) viewpoints.push(...spawns(g, s.team));
        for (const r of this.zones.values()) {
            if ((s.regions.get(r.id) || 0) === r.entries.length) continue;
            for (const p of viewpoints) {
                const dx = r.x - p.x, dz = r.z - p.z, d = Math.hypot(dx, dz);
                const range = 32 + Math.min(12, p.speed || 0) + r.radius;
                const view = p.yaw != null && dx * Math.cos(p.yaw) + dz * Math.sin(p.yaw) + r.radius > .23 * d;
                if (d < range || view || s.free) {
                    visible.set(r.id, r.entries.length);
                    break;
                }
            }
        }
        // References always point back in time. Flatten the dependency chain
        // iteratively, then replay in original order across newly visible cells.
        const queue = [...visible.keys()];
        for (let i = 0; i < queue.length; i++) {
            const id = queue[i], r = this.zones.get(id);
            for (let v = s.regions.get(id) || 0; v < visible.get(id); v++) {
                const e = r.entries[v];
                for (const [region, version] of e.needs) {
                    if (Math.max(visible.get(region) || 0, s.regions.get(region) || 0) < version) {
                        visible.set(region, version);
                        queue.push(region);
                    }
                }
            }
        }
        for (const [id, end] of visible) {
            const r = this.zones.get(id);
            for (let v = s.regions.get(id) || 0; v < end; v++) pending.push([r.entries[v], id, v]);
        }
        pending.sort((a, b) => a[0].start - b[0].start);
        const batch = [];
        let size = 0;
        for (const [e, id, v] of pending) {
            if (size && size + e.encoded.length > 24000) break;
            batch.push(e.encoded);
            s.regions.set(id, v + 1);
            locations.set(e.start, s.cutCount);
            s.cutCount += e.count;
            size += e.encoded.length;
        }
        if (batch.length) {
            const n = ++s.regionSeq;
            const packet = '{"k":"region","world":' + s.world + ',"n":' + n + ',"batch":[' + batch.join(',') + ']}';
            s.inflight.set(n, packet);
            send(s, packet);
        }
        return { locations, complete: pending.length === batch.length };
    }
}
