// Deterministic, network-independent room stressor for CPU profiling.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const [mode = 'objective', ticks = '7200', size = '16', index = '0'] = process.argv.slice(2);
const config = JSON.parse(readFileSync('server.example.json', 'utf8'));
const host = vm.runInThisContext(readFileSync('dist/rules.js', 'utf8') + '\nVT', {filename:'rules.js'});
let sent=0, worst=0;
const room = new host.Room({ ...config, mode, player_slots: +size, maps: [+index], bots_enabled:false },
    (cid, lane, data) => {
        if (lane < 2) {
            sent+=data.length;
            worst=Math.max(worst,data.length);
        }
    });
for(let i=0;i<+size+6;i++){
    room.join(i+1, {id:i+1,name:'Load-'+i,xp:Array(7).fill(0)}, { ...room.info(), play:i<+size || i>=+size+4, team:i%2, role:i%5 });
    const s=room.sessions.get(i+1);
    room.control(s,{k:'ready',world:s.world,checksum:room.checksum});
    room.publish();
    room.control(s,{k:'sync',world:s.world,n:s.sync});
}
const samples=[],slow=[];
const start=performance.now();
for(let i=0;i<+ticks;i++){
    if(i%2===0)for(const s of room.sessions.values()){
        s.confirmed=s.views.size ? Array.from(s.views.keys()).at(-1) : 0;
        s.received=s.regionSeq;
        s.inflight.clear();
        if(s.slot==null) continue;
        const a=room.g.actors[s.slot];
        const n=s.sequence+1, f=i/2+1+(s.cid-1)*37;
        const sample=host.sample(n,{up:f%360<265,right:f%270<80,left:f%270>195,sprint:f%460<140,jump:f%157===0,
            shoot:f%143<35,use:f%125<55,reload:f%520===370,lookX:.008*Math.sin(f/31)+(f%235<15?.045:0),
            lookY:.001*Math.cos(f/39),slot:f%580===0?4:f%580===150?3:f%720===100?5:0});
        room.control(s,{world:s.world,serial:s.serial,generation:a.generation,life:a.life,k:'i',rows:[sample],shown:room.g.tick-9});
    }
    const before=performance.now();
    room.tick([]);
    const duration=performance.now()-before;
    if(i>=800)samples.push(duration);
    if(duration>15)slow.push([i,Math.round(duration),room.g.world.cuts.length]);
}
samples.sort((a,b)=>a-b);
console.log({ms:Math.round(performance.now()-start),mean:samples.reduce((a,b)=>a+b)/samples.length,
    quantiles:[.5,.95,.99,.999,1].map(q=>Math.round(samples[Math.ceil(samples.length*q)-1]*1000)),
    sent,worst,slow:slow.sort((a,b)=>b[1]-a[1]).slice(0,5),cuts:room.g.world.cuts.length});
