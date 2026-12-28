import { spawn } from '@vt/match.js';
import { health, emptySkills } from '@vt/rules.js';
import { arena } from '@vt/maps.js';
import { leaveGun } from '@vt/placement.js';
import { resetInput } from './input.js';

export function retire(g, a) {
    if (a.vacant) return;
    leaveGun(g, a);
    // Detached weapons retain the original team and a private scoring record.
    // They never keep the entire previous actor graph reachable.
    const former = { id: a.id, team: a.team, role: a.role, xp: a.xp.slice(), human: false,
        generation: a.generation, hp: 0, kills: 0, points: 0, assists: 0, heads: 0,
        x: a.x, y: a.y, z: a.z, yaw: a.yaw, life: a.life };
    function detach(p) {
        if (p && p.owner === a.id && !p.formerOwner)
            Object.defineProperty(p, 'formerOwner', { value: former });
    }
    for (const list of [g.devices, g.shells, g.flights, g.packs]) for (const p of list) detach(p);
    for (const b of g.actors) {
        detach(b.shock);
        if (b.task?.target === a) b.task = null;
        if (b.target === a) b.target = null;
        if (b.owner === a.id) b.reserved = 0;
    }
    a.hp = a.down = a.respawn = 0;
    a.vacant = true;
    for (const reports of g.contacts) delete reports[a.id];
    const order = g.online.orders[a.team];
    if (order?.sender === a.id || order?.ids.includes(a.id)) g.online.orders[a.team] = null;
    g.online.inputs[a.id] = {};
    if (g.order === order) g.order = null;
}

export function assign(room, id, seat) {
    const g = room.g;
    const prev = g.actors[id];
    retire(g, prev);
    const base = room.roster[id];
    const a = g.actors[id] = { ...base, xp: emptySkills(), generation: ++room.generation,
        hp: 0, life: 0, points: 0, assists: 0, revives: 0, heads: 0, deaths: 0, kills: 0,
        grenades: base.launcherOnly ? 0 : 2, vacant: !seat, human: false, down: 0, respawn: 0 };
    if (seat && seat !== 'bot') {
        a.human = true;
        a.name = seat.profile.name;
        a.xp = arena(g.mode) ? emptySkills() : seat.profile.xp;
        a.role = a.nextRole = base.launcherOnly ? 0 : seat.role;
        a.baseSpawn = !!g.world.pass && a.team !== g.attack && !arena(g.mode);
        a.account = seat.profile.id;
        seat.slot = id;
        seat.team = a.team;
        resetInput(seat);
        g.online.inputs[id] = {};
    }
    if (seat) spawn(g, a);
    if (!seat || a.role === 1 || prev.role === 1)
        for (const b of g.actors) if (b.team === a.team) health(g, b);
    return a;
}
