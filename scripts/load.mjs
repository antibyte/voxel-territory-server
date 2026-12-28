// Run only on a private test instance with a disposable profile database.
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { strict as assert } from 'node:assert';
import { generateKeyPairSync, sign, randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { inflateSync } from 'node:zlib';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const { protocol, sample, readPose } = await import(pathToFileURL(resolve(process.env.AURAGO || '../AuraGo',
    'ui/js/desktop/apps/voxel-territory/online-wire.js')));
const origin = process.env.VT_BENCH;
assert(origin && new URL(origin).protocol === 'https:' && origin === new URL(origin).origin,'Set VT_BENCH to the private HTTPS origin');
const tls = process.env.VT_CA ? {ca:readFileSync(process.env.VT_CA)} : {};
const [seconds,playing,watching,waiting] = process.argv.slice(2,6).map(Number);
const profile = process.argv[6] || 'clean';
const total = playing + watching + waiting;
assert(seconds>=5 && seconds<=9000 && playing>=0 && watching>=0 && waiting>=0 && total<=48);
assert(['clean','loss','soak'].includes(profile));
const start = performance.now(), prefix = randomBytes(5).toString('hex');
const maps = new Set(), clients = [];
const perf = () => performance.now() - start;
let seed=713, bad = 0, finished = false, downloaded = 0, received = 0, sent = 0, regions = 0, largest = 0;
const rand=()=> (seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296;
function http(path,data) {
    return new Promise((ok,fail)=>{
        const headers = {origin};
        if(data)headers['content-type']='application/json';
        const req=request(origin+path,{...tls,headers,method:data?'POST':'GET',timeout:8000},res=>{
            const parts=[];
            res.on('data',p=>parts.push(p)).on('end',()=>{
                if(res.statusCode!==200)return fail(Error(path+' '+res.statusCode));
                const bytes=Buffer.concat(parts);
                if(path.startsWith('/v1/'))ok(JSON.parse(bytes)); else {downloaded+=bytes.length;ok();}
            });
        }).on('timeout',()=>req.destroy(Error('timeout'))).on('error',fail);
        req.end(data&&JSON.stringify(data));
    });
}
function quantiles(samples) {
    if(!samples.length)return [];
    samples.sort((a,b)=>a-b);
    return [.5,.95,.99,1].map(q=>Math.round(samples[Math.ceil(samples.length*q)-1]*10)/10);
}
class Client {
    constructor(id) {
        this.id = id;
        this.name = 'Load-'+prefix+'-'+id;
        this.play = id<playing || id>=playing+watching;
        this.team = id&1;
        this.weak = profile==='loss' && !id;
        this.reloads=[];
        this.latencies=[];
        this.samples=[];
        this.bytes=0;
        this.bases=new Map();
        this.frames=0;
        this.tick=0;
        this.pose=0;
        this.ready=0;
        const {privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'P-256'});
        this.privateKey=privateKey;
        this.key=publicKey.export({format:'der',type:'spki'}).subarray(-65).toString('base64url');
    }
    async connect(op='register') {
        this.since=perf();
        const {nonce}=await http('/v1/challenge',{});
        const proof=['VT1',op,nonce,this.name,this.key].join('\n');
        const signature=sign('sha256',Buffer.from(proof),{key:this.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');
        const {ticket}=await http('/v1/proof',{op,nonce,name:this.name,key:this.key,signature});
        const {checksum,world,version,teamSize}=await http('/v1/info');
        this.count=teamSize*2;
        const ws=new WebSocket(origin.replace('https:','wss:')+'/v1/ws',{...tls,origin,perMessageDeflate:false});
        this.socket=ws;this.seat=null;
        ws.on('open',()=>this.send({k:'join',version,checksum,world,protocol,ticket,compact:true,team:this.team,play:this.play,role:this.id%5}));
        ws.on('error',e=>{ console.error('Socket',this.id,e.message); });
        ws.on('close',()=>{
            if(!finished && this.socket===ws) {
                this.seat=null;bad++;
                console.error('Closed',this.id,Math.round(perf()));
            }
        });
        ws.on('message',(data,binary)=>{
            received+=data.length;this.bytes+=data.length;
            if(this.socket!==ws)return;
            if(binary && data.readUInt32BE()===0xffffffff)this.message(JSON.parse(data[4]===123?data.subarray(4):inflateSync(data.subarray(4))));
            else if(binary)this.pipe(()=>{ if(this.socket===ws)this.read(data); });
            else this.message(JSON.parse(data));
        });
    }
    // Impair only the replaceable datagram traffic, including duplication
    // and a short blackout. Reliable messages remain ordered.
    pipe(action) {
        if(!this.weak)return action();
        const t=perf()%35000;
        if(t>20000&&t<22000||rand()<.10)return;
        setTimeout(action,150+(rand()-.5)*18+(rand()<.07?52:0));
        if(rand()<.02)setTimeout(action,207);
    }
    send(m,fast=false) {
        const ws=this.socket;
        const text=JSON.stringify(m);
        const emit=()=>{
            if(ws!==this.socket || ws?.readyState!==1)return;
            sent+=text.length;
            ws.send(text);
        };
        if(fast)this.pipe(emit);else emit();
    }
    message(m) {
        if(m.k==='ping')this.send({k:'pong',n:m.n});
        if(m.k==='error')throw Error('rejected '+m.code);
        if(m.k==='welcome'){
            this.seat=null; this.region=0;
            maps.add(m.index);
            this.send({k:'ready',world:m.world,checksum:m.checksum});
        }
        if(m.k==='region') {
            assert.equal(m.n,++this.region);regions++;
            largest=Math.max(largest,Buffer.byteLength(JSON.stringify(m)));
            this.send({k:'regionAck',world:m.world,n:m.n});
        }
        if(m.k==='sync') {
            assert.equal(m.n,this.region);
            this.send({k:'sync',world:m.world,n:m.n});
        }
        if(m.k==='seat' && this.seat?.serial!==m.serial) {
            if(this.since!=null){this.reloads.push(perf()-this.since);this.since=null;}
            this.seat=m;this.bases.clear();this.rows=[];this.stamps=new Map();
            this.seq=this.last=this.pose=0;this.next=perf();
        }
    }
    read(data) {
        const seat=this.seat;
        if(!seat)return;
        const pose=readPose(data,this.bases,seat.serial,this.count);
        if(!pose||pose.tick<this.pose)return;
        this.frames++;
        this.pose=pose.tick;
        if(seat.mode!=='play')return this.send({...seat,k:'ack',ack:this.pose},true);
        if(pose.ack<=this.last)return;
        this.last=pose.ack;
        const stamp=this.stamps.get(this.last);
        if(stamp && stamp>10000){
            const ms=perf()-stamp;
            this.latencies.push(ms);
            this.samples.push(ms);
        }
        for(const n of this.stamps.keys()) { if(n>pose.ack)break;this.stamps.delete(n); }
    }
    advance(t) {
        if(this.seat?.mode!=='play'||this.next>t)return;
        this.next=Math.max(t+2,this.next+1000/60);
        const n=++this.seq, f=n+this.id*37;
        const ctrl={ up:f%360<265, right:f%270<80, left:f%270>195, sprint:f%460<140,
            jump:f%157===0, shoot:f%143<35, use:f%125<55, reload:f%520===370,
            lookX:.008*Math.sin(f/31)+(f%235<15?.045:0),lookY:.001*Math.cos(f/39),
            slot:f%580===0?4:f%580===150?3:f%720===100?5:0 };
        this.rows.push(sample(n,ctrl));
        this.stamps.set(n,t);if(this.stamps.size>280)this.stamps.delete(n-280);
        if(this.rows.length>3)this.rows.shift();
        const {world,serial,generation,life}=this.seat;
        this.send({world,serial,generation,life,k:'i',rows:this.rows,shown:Math.max(0,this.pose-5),ack:this.pose},true);
    }
}

for(let i=0;i<total;i++) {
    const client=new Client(i);clients.push(client);
    await client.connect();
    await wait(6);
}
const run=performance.now();
const timer=setInterval(()=>{const t=perf();for(const c of clients)c.advance(t);},2);
function report(final=false) {
    const modes={};
    for(const c of clients) { const k=c.seat?.mode||'enter';modes[k]=(modes[k]||0)+1; }
    const metric=c=>final?c.latencies:c.samples.splice(0);
    const good=clients.filter(c=>!c.weak && c.id<playing);
    const perPeer=final?good.map(c=>quantiles(c.latencies)[2]):undefined;
    console.log(JSON.stringify({s:Math.round((performance.now()-run)/1000),modes,maps:[...maps],
        ack:quantiles(good.flatMap(metric)),impaired:clients[0]?.weak?quantiles(metric(clients[0])):undefined,
        p99:perPeer,join:quantiles(clients.flatMap(c=>c.reloads)),bad,regions,largest,downloaded,received,sent,
        n:clients.reduce((acc,c)=>acc+c.frames,0)}));
    return modes;
}
try{
    let next=30;
    while(performance.now()-run<seconds*1000){
        await wait(Math.min(1000,Math.max(1,seconds*1000+run-performance.now())));
        if(bad)throw Error('Disconnected clients: '+bad);
        const t=Math.floor((performance.now()-run)/1000);
        if(t>=next) {
            report();
            if(profile==='soak' && next%120===0 && t+15<seconds) {
                const c=clients[(next/120)%Math.max(playing,1)];
                const old=c.socket;
                c.socket=null;c.seat=null;
                old.terminate();
                await c.connect('login');
                if(process.env.VT_WEB)await http(process.env.VT_WEB+'js/vendor/voxel-territory/game.esm.js');
            }
            next+=30;
        }
    }
    const modes=report(true);
    assert.equal(bad,0);
    assert.equal(modes.play||0,playing);
    assert.equal((modes.team||0)+(modes.free||0),watching);
    assert.equal(modes.wait||0,waiting);
    assert(clients.slice(0,playing).every(c=>c.frames>seconds*8 && c.latencies.length>=(seconds-12)*8));
} finally {
    finished=true;
    clearInterval(timer);
    for(const c of clients) {
        if(!c.socket)continue;
        c.send({k:'leave',world:c.seat?.world});
        c.socket.close();
    }
}
