import { X509Certificate, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function browserOptions(...extra) {
    const pin = process.env.VT_TEST_SPKI;
    return { executablePath: process.env.VT_CHROME, headless: true,
        args: [...extra, ...(pin?['--ignore-certificate-errors-spki-list=' + pin]:[]), '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'] };
}

// The test HTTPS pin alone does not authenticate a local WebTransport server.
export async function testPage(browser, options) {
    const page = await browser.newPage(options);
    if (process.env.VT_TEST_CERT && !process.env.VT_WSS_ONLY) {
        const cert = new X509Certificate(readFileSync(process.env.VT_TEST_CERT));
        const pin = hash => {
            const serverCertificateHashes = [{algorithm:'sha-256', value:new Uint8Array(hash)}];
            globalThis.WebTransport = class extends WebTransport {
                constructor(url) { super(url, { serverCertificateHashes }); }
            };
        };
        const hash = [...createHash('sha256').update(cert.raw).digest()];
        await page.addInitScript(pin, hash);
        // The game opens the connection inside a module worker, outside the page's init script.
        await page.route('**/simulation.js*', async route => {
            const response = await route.fetch();
            const script = '(' + pin + ')(' + JSON.stringify(hash) + ');\n';
            await route.fulfill({ response, body: script + await response.text() });
        });
    }
    return page;
}
