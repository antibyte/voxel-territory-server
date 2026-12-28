import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const game = resolve(process.env.AURAGO || join(root, '../AuraGo'));
const rules = join(game, 'ui/js/desktop/apps/voxel-territory');
const { build } = createRequire(join(game, 'package.json'))('esbuild');
const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, 'motion.rs'), readFileSync(join(game, 'scripts/voxel-territory-motion.rs')));
const out = await build({
    absWorkingDir: root, alias: { '@vt': rules },
    entryPoints: ['runtime/host.js'], write: false, metafile: true, bundle: true,
    format: 'iife', globalName: 'VT', platform: 'neutral', target: 'es2022',
    legalComments: 'inline', charset: 'ascii',
});
const source = out.outputFiles[0].text;
writeFileSync(join(dist, 'rules.js'), source);
const { multiplayerVersion } = await import(pathToFileURL(join(game, 'scripts/voxel-territory-version.mjs')));
const version = multiplayerVersion();
writeFileSync(join(dist, 'game.version'), version);
console.log('Packed', source.length, 'bytes of server rules for', version);
