import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { X509Certificate, createHash } from 'node:crypto';
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const server = process.env.VT_TEST_URL;
export function browserOptions() {
    const pin = process.env.VT_TEST_SPKI;
    return { executablePath: process.env.VT_CHROME, headless: true,
        args: [...(pin?['--ignore-certificate-errors-spki-list=' + pin]:[]), '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'] };
}
export function client() {
    const game = resolve(process.env.AURAGO || '../AuraGo');
    const { buildSync } = createRequire(join(game,'package.json'))('esbuild');
    return buildSync({ stdin: { contents: "export * from './online-profile.js'; export * from './online-connect.js'; export * from './online-wire.js';",
        resolveDir: join(game,'ui/js/desktop/apps/voxel-territory') }, write:false, bundle:true,
        format:'iife',globalName:'client',define:{ VT_RULE_VERSION: JSON.stringify(readFileSync('dist/game.version','utf8')) } })
        .outputFiles[0].text;
}

test('two actual clients authenticate, send and receive input, reconnect and rotate a key', {
    skip: !server, timeout: 50000,
}, async () => {
    const browser = await chromium.launch(browserOptions());
    try {
        const bundle = client(), profile = 'Ops-' + Date.now();
        const pages = await Promise.all([0,1,2].map(async () => {
            const page = await browser.newPage();
            if (process.env.VT_TEST_CERT) {
                const cert = new X509Certificate(readFileSync(process.env.VT_TEST_CERT));
                await page.addInitScript(hash => {
                    const serverCertificateHashes = [{algorithm:'sha-256', value:new Uint8Array(hash)}];
                    window.WebTransport = class extends WebTransport {
                        constructor(url) { super(url, { serverCertificateHashes }); }
                    };
                }, [...createHash('sha256').update(cert.raw).digest()]);
            }
            await page.goto(server + '/v1/info');
            await page.addScriptTag({ content: bundle });
            await page.evaluate(server => {
                window.server = server;
                window.enter = async (tcp,team=0) => {
                    window.messages = [];
                    window.historyFrames = new Map();
                    window.framesIn = 0;
                    window.link = await client.connect({server, team, play:true,role:0,tcp}, (m,link) => {
                        if (m.k === 'welcome') link.send({k:'ready',world:m.world, checksum:m.checksum});
                        if (m.k === 'region') link.send({k:'regionAck',world:m.world,n:m.n});
                        if (m.k === 'sync') link.send({...m,k:'sync'});
                        if (m.k === 'seat') window.seat = m;
                        if (m instanceof Uint8Array) {
                            if (!window.seat) return;
                            const p = client.readPose(m, historyFrames, seat.serial, 16);
                            if (p) {
                                window.pose = p;
                                window.framesIn++;
                                if (p.rows[seat.slot]) window.lastX = p.rows[seat.slot].x;
                                link.send({ ...seat, k:'ack',ack:p.tick },true);
                            }
                        } else messages.push(m);
                    },()=>window.closedLink=true);
                    return link.type;
                };
            },server);
            return page;
        }));
        const [p,q,r] = pages;
        async function loseResponse(page,op) {
            await page.evaluate(op=>{
                const send = window.fetch;
                window.fetch = async (url,options)=>{
                    const response = await send(url,options);
                    if (url.endsWith('/v1/proof') && JSON.parse(options.body).op === op && response.ok) {
                        window.fetch = send;
                        await response.arrayBuffer();
                        throw Error('lost response');
                    }
                    return response;
                };
            },op);
        }
        await loseResponse(p,'register');
        await assert.rejects(p.evaluate(async n=>client.identify(server,'register',n),profile), /lost response/);
        const code = await p.evaluate(async name => (await client.identify(server,'register',name)).recovery,profile);
        await assert.rejects(q.evaluate(async n => client.identify(server,'register',n),profile.toUpperCase()),/taken/);
        await q.evaluate(async name => {await client.identify(server,'register',name);}, profile + 'B');
        const types = await Promise.all([p.evaluate(()=>enter(false)), q.evaluate(()=>enter(true))]);
        console.log('connected', types);
        if (process.env.VT_REQUIRE_QUIC) assert.equal(types[0],'WebTransport');
        assert.equal(types[1],'WebSocket');
        for (const page of [p,q]) await page.waitForFunction(()=>window.framesIn>3);
        const x = await p.evaluate(()=>lastX);
        await p.evaluate(()=>{
            link.send({...seat,k:'chat',text:'hello!'});
            const rows=[];
            window.movement=setInterval(()=>{
                rows.push(client.sample(rows.at(-1)?.[0]+1 || 1,{up:true,shoot:true}));
                if(rows.length>3)rows.shift();
                link.send({...seat,k:'i',rows,ack:pose.tick},true);
            },16);
        });
        await q.waitForFunction(()=>messages.some(m=>m.k==='chat'&&m.text==='hello!'));
        await p.waitForFunction(x=>Math.abs(window.lastX-x)>.4&&pose.ack>2,x);
        await p.evaluate(()=>clearInterval(movement));
        const first=await p.evaluate(()=>[seat.slot,seat.generation]);
        await p.evaluate(()=>link.close());
        await p.evaluate(()=>enter(true));
        await p.waitForFunction(()=>framesIn>1);
        assert.deepEqual(await p.evaluate(()=>[seat.slot,seat.generation]),first);
        await loseResponse(r,'recover');
        await assert.rejects(r.evaluate(async ([n,c])=>client.identify(server,'recover',n,c),[profile,code]), /lost response/);
        const fresh = await r.evaluate(async ([name,code]) => (await client.identify(server,'recover',name,code)).recovery,[profile,code]);
        assert.notEqual(fresh,code);
        await assert.rejects(p.evaluate(async ()=>client.identify(server)),/invalid/);
        await assert.rejects(q.evaluate(async ([n,c])=>client.identify(server,'recover',n,c),[profile,code]),/invalid/);
        await r.evaluate(()=>enter(true));
        await r.waitForFunction(()=>framesIn>1);
        assert.deepEqual(await r.evaluate(()=>[seat.slot,seat.generation]),first);
        // Keep acknowledging poses while withholding only the matching heartbeat.
        await r.evaluate(()=>{
            const send = WebSocket.prototype.send;
            WebSocket.prototype.send = function (data) {
                if (JSON.parse(data).k !== 'pong') send.call(this,data);
            };
        });
        const before = await q.evaluate(()=>framesIn);
        await r.waitForFunction(()=>window.closedLink, null, {timeout:16000});
        assert.ok(await q.evaluate(()=>!window.closedLink && framesIn)>before+100);
    } finally { await browser.close(); }
});
