// Deterministic, network-independent room stressor for CPU profiling.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const [mode = 'objective', ticks = '7200', size = '16', index = '0'] = process.argv.slice(2);
const config = JSON.parse(readFileSync('server.example.json', 'utf8'));
const host = vm.runInThisContext(readFileSync('dist/rules.js', 'utf8') + '\nVT', {filename:'rules.js'});
const seats = Number(size), spectators = seats / 4;
if (![16, 32].includes(seats) || !Number.isSafeInteger(+ticks) || +ticks < 1 ||
    !Number.isInteger(+index) || +index < 0 || +index > 6) throw Error('Expected mode, tick count, 16 or 32 seats and map 0..6');
let sent = 0, worst = 0, start;
const samples = [], slow = [];
const cuts = host.exercise({ ...config, mode, player_slots: seats, spectator_slots: spectators, maps: [+index] },
    +ticks, (cid, lane, data) => {
        if (lane < 2) {
            sent += data.length;
            worst = Math.max(worst, data.length);
        }
    }, (room, messages, i) => {
        const before = performance.now();
        start ??= before;
        room.tick(messages);
        const duration = performance.now() - before;
        samples.push(duration);
        if (duration > 15) slow.push([i, Math.round(duration), room.g.world.cuts.length]);
    });
function stats(values) {
    values.sort((a,b)=>a-b);
    return { ticks:values.length, meanMs:values.reduce((a,b)=>a+b)/values.length,
        quantilesUs:[.5,.95,.99,.999,1].map(q=>Math.ceil(values[Math.ceil(values.length*q)-1]*1000)),
        over6:values.filter(t=>t>6).length, over:values.filter(t=>t>1000/120).length };
}
const warm = samples.length > 800 ? stats(samples.slice(800)) : undefined;
console.log({ seats, spectators, ms:Math.round(performance.now()-start), all:stats(samples), warm,
    sent,worst,slow:slow.sort((a,b)=>b[1]-a[1]).slice(0,5),cuts});
