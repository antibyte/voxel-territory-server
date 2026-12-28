import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
export const script = new vm.Script(readFileSync(new URL('../dist/rules.js', import.meta.url), 'utf8'));
export function load() {
    const context = {};
    script.runInNewContext(context);
    return context.VT;
}
export const game = file => import(pathToFileURL(resolve(process.env.AURAGO || '../AuraGo',
    'ui/js/desktop/apps/voxel-territory', file)));
