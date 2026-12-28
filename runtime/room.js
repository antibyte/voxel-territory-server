import { createMatch, step, giveOrder } from '@vt/match.js';
import { mapVersion, protocol } from '@vt/online-wire.js';
import { History } from './history.js';
import { receive, advance, resetInput } from './input.js';
import { assign } from './seats.js';
import { health } from '@vt/rules.js';
import { frame, project, resetView, resetWorld } from './replication.js';
import { Regions } from './regions.js';
import { arena } from '@vt/maps.js';
import { worldSteps } from '@vt/world.js';
import { prepareCrowns } from '@vt/fallen-foliage.js';

const isRole = n => Number.isInteger(n) && n >= 0 && n <= 4;
const stats = ['kills', 'points', 'deaths', 'revives', 'assists', 'heads', 'grenades'];
const notReady = -100000;

// A fresh scene per round. Joining, leaving and earning XP during preparation
// cannot change the pending world. Seats are assigned only at the handoff.
function* prepareLevel(c, round, swap) {
    const index = c.maps[(round - 1) % c.maps.length];
    const world = yield* worldSteps(index, c.mode === 'panzerfaust', arena(c.mode));
    yield* prepareCrowns(world);
    yield;
    const checksum = mapVersion(world);
    if (swap) return { world, checksum };
    yield;
    const game = createMatch({
        index, teamSize: c.player_slots / 2, mode: c.mode, friendly: c.friendly_fire,
        respawnDelay: c.respawn_seconds, difficulty: c.difficulty, botsOnly: true, seed: c.seed + round - 1,
    }, undefined, world);
    yield;
    return { game, checksum, roster: game.actors.map(a => ({ ...a })) };
}

export class Room {
    constructor(config, emit) {
        this.config = config;
        this.emit = emit;
        this.sessions = new Map();
        this.accounts = new Map();
        this.bindings = new Map();
        this.waiting = [];
        this.serial = this.round = this.world = this.clock = this.generation = this.awards = 0;
        this.start();
    }

    send(s, msg) {
        if (s.cid) this.emit(s.cid, 0, typeof msg === 'string' ? msg : JSON.stringify(msg));
    }
    warm(round, swap = false) {
        if (this.pending?.round !== round || this.pending.swap !== swap)
            this.pending = { round, swap, steps: prepareLevel(this.config, round, swap) };
        return this.pending.level ??= this.pending.steps.next().value;
    }

    start() {
        this.round++;
        this.bindings.clear();
        // Drain synchronously only at boot or after an early manual rotation.
        let level;
        do level = this.warm(this.round); while (!level);
        this.g = level.game;
        this.started = false;
        this.over = 0;
        // Hold one provisional place for each returning contender across map loading.
        const connected = [...this.sessions.values()];
        this.waiting = [...connected.filter(s => s.slot != null), ...this.waiting,
            ...connected.filter(s => s.play && s.team == null)];
        const left = [this.g.teamSize, this.g.teamSize];
        for (const s of this.accounts.values()) {
            if (!s.cid) this.accounts.delete(s.profile.id);
            s.slot = null;
            s.free = s.viewing = false;
        }
        for (const s of this.waiting) {
            const team = s.team ?? s.preferred;
            s.team = left[team] <= 0 && left[1 - team] > 0 ? 1 - team : team;
            left[s.team]--;
            this.bindings.set(s.profile.id, s.team);
        }
        this.prepare();
    }

    prepare(prior) {
        const g = this.g;
        this.world++;
        const pending = this.pending?.level;
        this.checksum = pending?.game === g || pending?.world === g.world ? pending.checksum : mapVersion(g.world);
        this.pending = null;
        g.online = {
            inputs: [], orders: [null, null], history: new History(),
            handoff: a => this.promote(a.id),
            credit: (a, skill, amount) => {
                const s = this.accounts.get(a.account);
                if (!s || s.slot !== a.id || g.actors[a.id] !== a) return;
                s.award = ++this.awards;
                this.emit(0, 2, JSON.stringify([a.account, s.award, skill, amount]));
                this.send(s, { k: 'saving', n: s.award });
            },
        };
        this.regions = new Regions(g);
        this.metadata = [];
        this.delayed = [[], [], []];
        this.roster = pending?.roster ?? g.actors.map(a => ({ ...a }));
        const slots = new Map([...this.accounts.values()].filter(s => s.slot != null).map(s => [s.slot, s]));
        const reserved = [0, 0];
        for (const s of this.waiting) reserved[s.team]++;
        for (const a of g.actors) {
            const s = slots.get(a.id);
            if (s) {
                const b = assign(this, a.id, s);
                if (prior) for (const k of stats) b[k] = prior[a.id][k];
            } else {
                a.generation = ++this.generation;
                if (prior ? prior[a.id].vacant : a.id % g.teamSize < reserved[a.team] || !this.isBotSlot(a)) {
                    // A fresh placeholder owns no weapons, orders or contacts to retire.
                    a.vacant = true;
                    a.life = a.hp = a.down = a.respawn = 0;
                    g.online.inputs[a.id] = {};
                }
            }
        }
        for (const a of g.actors) health(g, a);
        g.botsOnly = slots.size === 0;
        g.online.history.record(g);
        this.newMapAt = this.clock;
        for (const s of this.accounts.values()) {
            resetWorld(this, s);
            resetInput(s);
            this.welcome(s);
        }
        this.emit(0, 3, JSON.stringify(this.info()));
    }

    info() {
        const g = this.g;
        return { protocol, world: this.world, round: this.round, leg: g.leg, index: g.index,
            checksum: this.checksum, mode: g.mode, teamSize: g.teamSize, duration: g.duration,
            spectators: this.config.spectator_slots, bots: this.config.bots_enabled ? this.config.max_bots : 0 };
    }
    welcome(s) {
        s.connectAt = this.clock;
        this.send(s, { k: 'welcome', play: s.play, ...this.info(), team: s.team, role: s.role, xp: s.profile.xp,
            locked: this.bindings.get(s.profile.id) === -1 });
    }
    isBotSlot(a) {
        return this.config.bots_enabled && 2 * (a.id % this.g.teamSize) + a.team < this.config.max_bots;
    }
    admission(s, play, team) {
        const id = s.profile.id, binding = this.bindings.get(id);
        const locked = binding === -1;
        s.play = play;
        s.preferred = team;
        s.team = locked || !play ? null : binding ?? team;
        if (s.team != null && binding == null) {
            const free = team => this.g.actors.filter(a => a.vacant && a.team === team).length -
                this.waiting.filter(p => p.team === team).length;
            if (free(team) <= 0 && free(1 - team) > 0) s.team = 1 - team;
        }
        if (s.team != null) {
            this.bindings.set(id, s.team);
            if (!this.waiting.includes(s)) this.waiting.push(s);
        }
    }

    join(cid, profile, m) {
        if (!m || m.protocol !== protocol || m.world !== this.world || m.checksum !== this.checksum ||
            !isRole(m.role) || (m.team !== 0 && m.team !== 1) || typeof m.play !== 'boolean') {
            this.emit(cid, 4, '{"k":"error","code":"version"}');
            return;
        }
        let s = this.accounts.get(profile.id);
        if (s) {
            if (s.cid) {
                this.emit(s.cid, 4, '{"k":"error","code":"replaced"}');
                this.sessions.delete(s.cid);
            }
            if (s.slot == null && !s.play && m.play) this.admission(s, true, m.team);
            s.profile.version = profile.version;
        } else {
            s = { profile, slot: null, role: m.role, free: false, lastChat: notReady, lastOrder: notReady };
            this.accounts.set(profile.id, s);
            this.admission(s, m.play, m.team);
        }
        s.wave = this.viewWave();
        s.cid = cid;
        s.expire = 0;
        this.sessions.set(cid, s);
        resetInput(s);
        resetWorld(this, s);
        if (s.slot != null) this.g.online.inputs[s.slot] = {};
        this.welcome(s);
    }

    leave(cid, immediate = false) {
        const s = this.sessions.get(cid);
        if (!s) return;
        this.sessions.delete(cid);
        s.ready = s.free = false;
        s.cid = null;
        if (s.slot != null) this.g.online.inputs[s.slot] = {};
        if (immediate || s.slot == null) this.release(s);
        else s.expire = this.clock + 1200;
    }
    release(s) {
        if (s.slot != null) assign(this, s.slot, null);
        this.accounts.delete(s.profile.id);
        this.waiting = this.waiting.filter(p => p !== s);
        if (!this.accounts.size) this.vacantSince = this.clock;
        this.balance();
    }

    promote(id) {
        const a = this.g.actors[id];
        if (!this.waiting.length || this.g.winner !== -1) return false;
        const i = this.waiting.findIndex(s => s.team === a.team && s.cid && s.ready);
        if (i < 0) return false;
        // A faster map load must not displace a returning player.
        if (i && this.clock - this.newMapAt < 1200) {
            const held = this.waiting.slice(0, i).filter(s => s.team === a.team).length;
            const available = this.g.actors.filter(b => b.team === a.team && (b.vacant || b === a)).length;
            if (held >= available) return false;
        }
        const [s] = this.waiting.splice(i, 1);
        assign(this, id, s);
        this.g.botsOnly = false;
        this.setView(s, 'play', id);
        return true;
    }

    balance() {
        const g = this.g;
        const live = g.mode !== 'survival' || !this.started;
        let bots = 0;
        for (const a of g.actors) {
            if (a.vacant && live) this.promote(a.id);
            if (!a.vacant && !a.human) bots++;
        }
        if (live && this.config.bots_enabled && this.clock - this.newMapAt >= 1200) {
            for (const a of g.actors) {
                if (bots >= this.config.max_bots) break;
                if (a.vacant && this.isBotSlot(a) && !this.waiting.some(p => p.team === a.team && p.ready)) {
                    assign(this, a.id, 'bot');
                    bots++;
                }
            }
        }
        // Keep existing viewers first. Waiting outside the view limit does
        // not lose a team queue position or delay a free active place.
        let left = this.config.spectator_slots;
        const ready = [...this.sessions.values()].filter(s => s.ready && s.slot == null);
        ready.sort((a, b) => Number(!!b.viewing) - Number(!!a.viewing));
        for (const s of ready) {
            s.viewing = left-- > 0;
            s.free = s.viewing && s.team == null;
            if (s.free) this.bindings.set(s.profile.id, -1);
            const mode = !s.viewing ? 'wait' : s.free ? 'free' : 'team';
            this.setView(s, mode, s.viewing ? this.subject(s) : -1);
        }
        g.botsOnly = !g.actors.some(a => a.human);
    }

    subject(s, step = 0) {
        const list = this.g.actors.filter(a => !a.vacant && (s.free || a.team === s.team) && a.hp);
        if (!list.length) return -1;
        const i = list.findIndex(a => a.id === s.look);
        return list[i < 0 ? 0 : (i + step + list.length) % list.length].id;
    }
    viewWave() {
        const loads = this.delayed.map(() => 0);
        for (const other of this.sessions.values()) if (other.mode !== 'wait') loads[other.wave]++;
        return loads.indexOf(Math.min(...loads));
    }

    setView(s, mode, look) {
        // Overflow clients share no live view. Rebalance when one actually enters.
        if (s.mode === 'wait' && mode !== 'wait') s.wave = this.viewWave();
        const a = s.slot == null ? null : this.g.actors[s.slot];
        const pos = s.slot != null || s.team == null ? 0 : 1 + this.waiting.filter(p => p.team === s.team).indexOf(s);
        const identity = [mode, look, a?.generation, a?.life].join('/');
        if (s.status === identity && pos === s.pos) return;
        if (s.status !== identity) {
            resetView(this, s);
            resetInput(s);
            if (a) this.g.online.inputs[a.id] = {};
        }
        s.status = identity;
        s.life = a?.life;
        s.mode = mode;
        s.look = look;
        s.pos = pos;
        this.send(s, { k: 'seat', mode, look, pos, serial: s.serial, world: s.world,
            slot: s.slot, generation: a?.generation, life: a?.life, team: s.team,
            next: this.bindings.get(s.profile.id) === -1 && s.play });
    }

    control(s, m) {
        if (!m || typeof m !== 'object') return;
        const g = this.g, a = s.slot == null ? null : g.actors[s.slot];
        if (m.k === 'leave') {
            this.leave(s.cid, true);
            return;
        }
        if (m.world !== s.world) return;
        if (m.k === 'ready' && !s.loaded && m.checksum === this.checksum) {
            s.loaded = true;
            return;
        }
        if (!s.loaded) return;
        if (m.k === 'sync' && !s.ready && s.sync != null && s.sync === m.n && m.n <= s.regionSeq) {
            s.ready = true;
            s.received = m.n;
            s.inflight.clear();
            if (a) this.setView(s, 'play', a.id);
            this.balance();
            return;
        }
        if (m.k === 'regionAck' && Number.isSafeInteger(m.n) && m.n === s.received + 1 && m.n <= s.regionSeq) {
            s.received = m.n;
            s.inflight.delete(m.n);
            return;
        }
        if (m.k === 'regionMiss' && m.n === s.received + 1 && this.clock >= s.repairAt) {
            s.repairAt = this.clock + 60;
            for (const packet of s.inflight.values()) this.send(s, packet);
            return;
        }
        if (!s.ready || s.serial !== m.serial) return;
        if (m.k === 'next' && s.free) {
            s.play = !!m.play;
            if (m.team === 0 || m.team === 1) s.preferred = m.team;
            this.send(s, { k: 'next', play: s.play });
        }
        if (m.k === 'watch' && !a && s.mode === 'team' && (m.dir === 1 || m.dir === -1)) {
            this.setView(s, 'team', this.subject(s, m.dir));
            return;
        }
        if (Number.isInteger(m.ack) && s.views.has(m.ack) && m.ack > s.confirmed) s.confirmed = m.ack;
        if (!a || a.life !== m.life || a.generation !== m.generation) return;
        if (m.k === 'focus' && typeof m.quiet === 'boolean') {
            if (Number.isSafeInteger(m.through) && m.through > s.sequence && m.through <= s.sequence + 2048)
                s.sequence = m.through;
            s.quiet = m.quiet;
            s.queue.length = 0;
            g.online.inputs[a.id] = {};
            return;
        }
        if (m.k === 'i' && !s.quiet) receive(s, a, this.clock, m.rows, m.shown);
        if (m.k === 'role' && isRole(m.role) && !a.launcherOnly) {
            a.nextRole = s.role = m.role;
            a.baseSpawn = !!m.base;
        }
        if (m.k === 'order' && this.clock - s.lastOrder >= 120) {
            s.lastOrder = this.clock;
            const x = Number.isFinite(m.x) && Math.abs(m.x) <= 60 ? m.x : null, z = Number.isFinite(m.z) && Math.abs(m.z) <= 40 ? m.z : null;
            giveOrder(g, m.code, x, z, s.slot);
        }
        if (m.k === 'chat' && this.clock - s.lastChat >= 60 && typeof m.text === 'string') {
            const line = m.text.trim();
            if (!line || [...line].length > 160 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line)) return;
            s.lastChat = this.clock;
            for (const to of this.sessions.values()) {
                if (to.ready && to.slot != null && to.team === a.team)
                    this.send(to, { k: 'chat', world: s.world, name: s.profile.name, text: line });
            }
        }
    }

    publish(wave = null) {
        const g = this.g;
        this.regions.collect(g);
        const fresh = g.events.splice(0);
        const events = [];
        for (let i = 0; i < this.delayed.length; i++) {
            if (wave != null && wave !== i) {
                for (const e of fresh) this.delayed[i].push(e);
                continue;
            }
            events[i] = this.delayed[i].length ? this.delayed[i].concat(fresh) : fresh;
            this.delayed[i].length = 0;
        }
        let pic;
        const send = (peer, msg) => this.send(peer, msg);
        for (const s of this.sessions.values()) {
            if (!s.loaded || !events[s.wave]) continue;
            if (!s.ready) {
                if (s.sync != null || s.regionSeq - s.received >= 2) continue;
                const view = s.slot != null ? g.actors[s.slot] : null;
                const preparing = view || (s.team != null && g.actors.some(a => a.vacant && a.team === s.team));
                if (!preparing || this.regions.send(s, g, view, send, true).complete) {
                    s.sync = s.regionSeq;
                    send(s, { k: 'sync', n: s.sync, world: s.world, stage: g.stage, tick: g.tick });
                }
                continue;
            }
            if (s.mode === 'wait') continue;
            let viewer = g.actors[s.slot ?? s.look];
            if (s.slot != null) {
                if (!viewer.hp && !viewer.down) {
                    const watch = this.subject(s);
                    viewer = g.actors[watch] || viewer;
                }
            } else if (!viewer?.hp || viewer.vacant) {
                const watch = this.subject(s);
                this.setView(s, s.mode, watch);
                viewer = g.actors[watch];
            }
            if (!viewer) {
                if (!s.free) continue;
                viewer = g.actors[0];
            }
            const delivery = s.regionSeq - s.received < 3
                ? this.regions.send(s, g, viewer, send) : null;
            if (!s.rendered && !delivery?.complete) continue;
            // The final pose is frozen. Keep the terrain stream and late joins live.
            if (this.over && s.views.has(g.tick) && !events[s.wave].length && (this.clock >> 2) % 15) continue;
            s.rendered = true;
            if (!pic) {
                pic = frame(g, this.metadata[wave ?? 0]);
                if (wave == null) this.metadata = this.delayed.map(() => pic.metadata);
                else this.metadata[wave] = pic.metadata;
            }
            pic.events = events[s.wave];
            project(this, s, pic, viewer, delivery?.locations);
        }
    }

    tick(messages) {
        this.clock++;
        for (const [type, cid, data, more] of messages) {
            const s = this.sessions.get(cid);
            if (type === 'join') this.join(cid, data, more);
            else if (type === 'leave') this.leave(cid);
            else if (type === 'saved') {
                const owner = this.accounts.get(cid);
                if (owner?.cid) this.send(owner, { k: 'saved', n: data, ok: more });
            } else if (s && type === 'message') this.control(s, data);
            else if (s && type === 'rtt' && s.slot != null) this.g.actors[s.slot].rtt = data;
        }
        for (const s of this.accounts.values()) {
            if (!s.cid && s.expire <= this.clock) this.release(s);
            else if (s.cid && !s.ready && this.clock - s.connectAt > 1800) {
                this.emit(s.cid, 4, '{"k":"error","code":"timeout"}');
                this.leave(s.cid);
            }
        }
        if (!this.accounts.size) {
            if (this.started && this.vacantSince != null) {
                const empty = this.clock - this.vacantSince;
                if (empty >= 6000) this.warm(this.round);
                if (empty >= 7200) {
                    this.round--;
                    this.start();
                }
            }
            return;
        }
        const g = this.g;
        if (this.over) this.warm(this.round + 1);
        else if (g.mode === 'stopwatch' && !g.leg && !g.online.returnWorld && this.clock % 4 === 2)
            g.online.returnWorld = this.warm(this.round, true)?.world;
        if (this.over && this.clock >= this.over) {
            this.start();
            return;
        }
        if (!(this.clock % 60)) this.balance();
        let participants = 0;
        for (const s of this.accounts.values()) {
            if (s.ready) participants++;
            if (s.slot != null) advance(s, g.actors[s.slot], g.online, this.clock);
        }
        if (!this.started && participants && (g.mode !== 'survival' ||
            [0, 1].every(team => g.actors.some(a => a.team === team && !a.vacant)))) this.started = true;
        if (this.started && !this.over) {
            const leg = g.leg, prev = g.actors;
            step(g);
            if (g.leg !== leg) {
                this.prepare(prev);
                return;
            }
            // A respawn invalidates old inputs on this step, independent of send order.
            for (const s of this.sessions.values()) {
                if (s.ready && s.slot != null && g.actors[s.slot].life !== s.life)
                    this.setView(s, 'play', s.slot);
            }
            g.online.history.record(g);
            if (g.winner !== -1) this.over = this.clock + 1200;
        }
        // One 30 Hz view per client. Leave every fourth step free for destruction.
        if (this.over === this.clock + 1200) this.publish();
        else {
            const phase = (this.started && !this.over ? g.tick : this.clock) & 3;
            if (phase) this.publish(phase - 1);
        }
    }
}
