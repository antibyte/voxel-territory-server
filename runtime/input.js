import { pressed, unpack } from '@vt/online-wire.js';

export function resetInput(s) {
    s.sequence = 0;
    s.lastPacket = -Infinity;
    s.queue = [];
}
export function receive(s, a, frame, rows, shown) {
    if (!Array.isArray(rows) || !rows.length || rows.length > 3) return;
    if (Number.isSafeInteger(shown) && shown > 0 && shown <= s.confirmed) a.shown = shown;
    for (const row of rows) {
        // Most datagrams repeat two already received inputs.
        if (!Array.isArray(row) || !Number.isSafeInteger(row[0]) ||
            row[0] <= (s.queue.at(-1)?.n ?? s.sequence) || row[0] > s.sequence + 2048) continue;
        const c = unpack(row);
        if (!c) continue;
        s.queue.push({ n: row[0], c });
        if (s.queue.length > 6) s.queue.shift();
        s.lastPacket = frame;
    }
}
export function advance(s, a, online, frame) {
    if (!s.ready || s.quiet || frame - s.lastPacket >= 18) {
        s.queue.length = 0;
        if (s.activeInput) online.inputs[a.id] = {};
        s.activeInput = false;
        return;
    }
    const next = s.queue.shift();
    if (next) {
        online.inputs[a.id] = next.c;
        s.sequence = next.n;
        s.activeInput = true;
    } else {
        const c = online.inputs[a.id];
        for (const key of pressed) c[key] = false;
        c.slot = 0;
        c.lookX = c.lookY = 0;
    }
}
