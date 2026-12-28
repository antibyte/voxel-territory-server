import { load } from './import.mjs';
export const config = {
    player_slots: 16, spectator_slots: 4, bots_enabled: false, max_bots: 0,
    seed: 713, maps: [0, 6, 2, 4, 1, 3, 5], mode: 'objective', difficulty: 1,
    friendly_fire: true, respawn_seconds: 10,
};
export function fixture(opts = {}) {
    const host = load();
    const packets = [];
    const room = new host.Room({ ...config, ...opts }, (cid, lane, value) =>
        packets.push([cid, lane, typeof value === 'string' ? JSON.parse(value) : value]));
    function join(cid, team = 0, play = true, role = 0, id = cid) {
        const profile = { id, name: 'Test ' + id, xp: Array(7).fill(0) };
        room.join(cid, profile, { ...room.info(), play, team, role });
        const s = room.sessions.get(cid);
        room.control(s, { k: 'ready', world: s.world, checksum: room.checksum });
        room.publish();
        room.control(s, { k: 'sync', world: s.world, n: s.sync });
        return s;
    }
    function send(s, props) {
        const a = room.g.actors[s.slot];
        room.control(s, { world: s.world, serial: s.serial, generation: a?.generation, life: a?.life, ...props });
    }
    function run(n) {
        for (let i = 0; i < n; i++) room.tick([]);
    }
    return { packets, room, join, host, run, send };
}
