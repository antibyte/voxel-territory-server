import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { chromium } from 'playwright-core';
import { browserOptions, testPage } from './browser.mjs';

const target = process.env.VT_TEST_URL;
test('two game clients register, deploy, confirm movement and exchange private team chat', {
    skip: !target,timeout:105000
}, async () => {
    const browser = await chromium.launch(browserOptions('--enable-unsafe-swiftshader'));
    const errors = [];
    const clients = [];
    const profile = 'Test-' + Date.now().toString(36);
    try {
        for (const i of [0,1]) {
            const page = await testPage(browser,{viewport:{width:960,height:540}});
            clients.push(page);
            page.setDefaultTimeout(15500);
            page.on('pageerror',e=> errors.push(e.stack?.slice(0,500) || e.message));
            page.on('console',m=>{ if(m.type()==='error')errors.push(m.text().slice(0,200)); });
            page.on('response',r=>{if(r.status()>=400)errors.push([r.status(),new URL(r.url()).pathname]);});
            if (process.env.VT_WSS_ONLY) {
                await page.route('**/v1/info',async route=>{
                    const response = await route.fetch();
                    await route.fulfill({response,json:{...await response.json(),webtransport:false}});
                });
            }
            await page.goto(target+'/?lang='+(i?'en':'de')+'#multiplayer');
            await page.locator('form .vt-netInput').fill(profile + i);
            await page.locator('form .vt-launch').click();
            const code = page.locator('input[readonly]');
            await code.waitFor();
            assert((await code.inputValue()).length>=30);
            await page.locator('.vt-dossier .vt-launch').click();
            await page.locator('.vt-dossier .vt-recover').click();
            const back = page.getByRole('button', { name: i ? 'Back' : 'Zurück', exact: true });
            assert.equal(await back.count(), 1);
            if (i) await page.keyboard.press('Escape');
            else await back.click();
            await page.locator('.vt-netPair select').nth(1).selectOption(String(i));
            await page.locator('.vt-netPair .vt-launch').click();
            await page.waitForFunction(()=> window.VoxelTerritoryApp.inspect('play')?.frames > 2);
            const state = await page.evaluate(()=>window.VoxelTerritoryApp.inspect('play'));
            assert.equal(state.network.mode,'play');
            if(process.env.VT_WSS_ONLY)assert.equal(state.network.transport,'WebSocket');
            if(process.env.VT_REQUIRE_QUIC)assert.equal(state.network.transport,'WebTransport');
            assert.equal(state.role,i);
            console.log('Playing',state.network.transport,state.network.mode,state.index,state.tick,state.frames);
        }
        const [sender,recipient] = clients;
        await sender.bringToFront();
        const inspect = page => page.evaluate(()=>window.VoxelTerritoryApp.inspect('play'));
        if ((await inspect(sender)).mode==='pause') await sender.locator('.vt-dialog .vt-launch').first().click();
        const before = await inspect(sender);
        await sender.keyboard.down('w');
        await sender.waitForFunction(b=>{
            const s=window.VoxelTerritoryApp.inspect('play');
            return s.tick>b.tick+5 && Math.hypot(s.player.x-b.x,s.player.z-b.z)>.1;
        }, {tick:before.tick,x:before.player.x,z:before.player.z});
        await sender.keyboard.up('w');
        await sender.keyboard.press('Enter');
        await sender.locator('.vt-teamCompose input').fill('Rechte Seite <b>frei</b>');
        await sender.keyboard.press('Enter');
        await recipient.locator('.vt-teamFeed').getByText('Rechte Seite <b>frei</b>',{exact:false}).waitFor();
        assert.equal(await recipient.locator('.vt-teamFeed b').count(),0);
        const after = await inspect(sender);
        assert(after.tick>before.tick);
        assert.deepEqual(errors,[]);
    } catch (e) {
        for(const p of clients) {
            const diag=await p.evaluate(()=>{
                const s=window.VoxelTerritoryApp?.inspect('play');
                return [s?.mode,s?.tick,s?.frames,s?.network,document.querySelector('.vt-netStatus')?.textContent,
                  document.querySelector('.vt-error')?.textContent,document.querySelector('.vt-layer')?.className];
            }).catch(()=>null);
            console.log('Client',diag);
        }
        console.log('Errors',errors.slice(0,5));
        throw e;
    } finally { await browser.close(); }
});
