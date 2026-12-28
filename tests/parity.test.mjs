import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { load } from './import.mjs';

const witness = () => {
    const host = load();
    return JSON.parse(JSON.stringify([host.witness(), host.witness(false)]));
};
function compare(actual, expected) {
    for (let i = 0; i < 2; i++) {
        const a = actual[i], b = expected[i];
        assert.deepEqual(a.config, b.config);
        assert.deepEqual(a.commands, b.commands);
        assert.equal(a.rows.length, b.rows.length);
        for (const [j, row] of a.rows.entries()) {
            const tick = b.rows[j][0];
            const label = 'tick ' + tick + ', input ' + JSON.stringify(b.commands.findLast(c => c[0] <= tick));
            for (const [k, field] of row.entries()) {
                const expected = b.rows[j][k];
                if ([7, 8, 9, 12, 13].includes(k)) assert.ok(Math.abs(field - expected) <= .02, label);
                else assert.deepEqual(field, expected, label);
            }
        }
    }
}
test('cover, breach, wound, treatment and respawn retain their exact order', () => {
    const expected = witness();
    for (const { rows } of expected) {
        assert.deepEqual(rows[0][10], [[62, 0]]);
        assert.equal(rows.find(r => r[0] === 50)[11][0][3], 8);
        assert.equal(rows.find(r => r[0] === 50)[2], 0);
    }
    assert.equal(expected[0].rows.find(r => r[6] === 1)[0], 480);
    assert.equal(expected[1].rows.find(r => r[5] === 2)[0], 1260);
    compare(witness(), expected);
});
test('native Rust and concurrent browser contexts match the reference', {
    skip: !process.env.VT_CHROME,
}, async () => {
    const expected = witness();
    compare(JSON.parse(readFileSync(new URL('../dist/native.json', import.meta.url))), expected);
    const browser = await chromium.launch({ executablePath: process.env.VT_CHROME, headless: true });
    try {
        await Promise.all([0, 1].map(async () => {
            const page = await browser.newPage();
            await page.addScriptTag({ content: readFileSync(new URL('../dist/rules.js', import.meta.url), 'utf8') });
            compare(await page.evaluate(() => JSON.parse(JSON.stringify([VT.witness(), VT.witness(false)]))), expected);
        }));
    } finally { await browser.close(); }
});
