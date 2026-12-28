// Hitscan only. Vehicle transforms are immutable. Cut cells carry the first
// tick when the volume opened. No shot mutates the live geometry to rewind.
export class History {
    constructor() {
        this.frames = Array.from({ length: 13 }, () => ({ actors: [] }));
        this.cuts = -1;
    }
    record(g) {
        const w = g.world;
        const f = this.frames[g.tick % this.frames.length];
        f.tick = g.tick;
        f.open = w.open;
        f.convoy = w.convoy;
        if (w.pass) {
            const d = w.pass.door;
            f.door = { x0: d.x0, x1: d.x1, z0: d.z0, z1: d.z1, y: d.y, h: d.h, kind: d.kind };
        }
        if (w.cuts.length !== this.cuts || w.broken.length !== this.broken || w.open !== this.open) {
            for (const a of w.walls) {
                if (a.gone) a.goneAt ??= g.tick;
                if (a.parent?.gone) a.parent.goneAt ??= g.tick;
            }
            this.cuts = w.cuts.length;
            this.broken = w.broken.length;
            this.open = w.open;
        }
        for (const a of g.actors) {
            const p = f.actors[a.id] ??= {};
            p.x = a.x; p.y = a.y; p.z = a.z;
            p.yaw = a.yaw; p.lean = a.lean; p.height = a.height;
            p.life = a.life; p.generation = a.generation; p.shield = a.shield;
            p.hp = a.hp;
            // The medic hit volumes bend toward the patient. Keep its old
            // position even if treatment ends or that slot changes hands.
            const task = a.task;
            p.task = task?.kind === 'syringe' && task.target
                ? { kind: 'syringe', last: task.last, until: task.until,
                    target: { x: task.target.x, z: task.target.z } } : null;
        }
        w.serverTick = g.tick + 1;
    }
    at(g, a) {
        // A claimed display tick may shorten the server-measured allowance.
        const limit = Math.min(12, 4 + Math.ceil((a.rtt || 0) * .12));
        const tick = Math.max(0, g.tick - limit, Math.min(g.tick - 1, a.shown || g.tick - limit));
        const f = this.frames[tick % this.frames.length];
        if (f.tick !== tick) return;
        const p = f.actors[a.id];
        if (p?.generation === a.generation && p.life === a.life) return f;
    }
}
