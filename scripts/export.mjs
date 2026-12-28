// Allowlist the game and its licences. Neither checkout is a web root.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strict as assert } from 'node:assert';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const game = resolve(process.env.AURAGO || join(root,'../AuraGo'));
const out = join(root,'dist/site');
const read = name => readFile(join(game,'ui',name),'utf8');
const vendor = 'js/vendor/voxel-territory/', base = '3d/voxel-territory/';
const manifest = JSON.parse(await read(vendor + 'manifest.json'));
const version = await readFile(join(root,'dist/game.version'),'utf8');
let total = 0;
const hashes = [], files = new Map();
async function put(path,data,expected) {
    assert.match(path,/^[a-zA-Z0-9._/-]+$/);
    assert(!path.includes('..') && !path.startsWith('/'));
    const digest = createHash('sha256').update(data).digest('hex');
    if (expected) assert.equal(digest,expected,'Rebuild the client before exporting ' + path);
    hashes.push(digest + '  ' + path);
    assert(!files.has(path), 'Duplicate public file ' + path);
    files.set(path,data);
    total += Buffer.byteLength(data);
}
async function copy(path,destination=path,expected) {
    const file = await readFile(join(game,'ui',path));
    if (path.endsWith('.js') && path.startsWith(vendor)) assert(file.includes(version), 'Outdated ' + path);
    await put(destination,file,expected);
}
for (const [file,entry] of Object.entries(manifest.files)) await copy(vendor + file,undefined,entry.sha256);
const audio = Object.entries(manifest.audio);
for (let i=0; i<audio.length; i+=32) {
    await Promise.all(audio.slice(i,i+32).map(([file,entry]) => copy(base + file,undefined,entry.sha256)));
}
for (const k of ['kit','posters','portraits','newspapers']) {
    await copy(base + k + (k === 'kit'? '.json' : '.webp'),undefined,manifest[k]);
}
for (const lang of 'cs da de el en es fr hi it ja nl no pl pt sv zh'.split(' ')) {
    const words = Object.fromEntries(Object.entries(JSON.parse(await read('lang/desktop/' + lang + '.json')))
        .filter(([k]) => k.startsWith('voxel_territory.')));
    assert(words['voxel_territory.multiplayer'] && words['voxel_territory.teamChat']);
    await put('lang/' + lang + '.json',JSON.stringify(words));
}
await copy('fonts/BarlowCondensed-SemiBold.ttf');
await copy('fonts/special-elite-latin-400-normal.woff2');
await copy('img/desktop-icons/voxel-territory.svg','icon.svg');
await copy('js/desktop/apps/voxel-territory.js','adapter.js');
for (const p of ['index.html','play.js']) await put(p,await readFile(join(root,'web',p)));
const css = await read('css/desktop-app-voxel-territory.css');
await put('game.css',css.replaceAll("url('/fonts/","url('./fonts/") + `
html,body,#host{margin:0;width:100%;height:100%;overflow:hidden;background:#182624;color:#eddcb2}
.vt-game .vt-menuBar select{background:#151715dd;border:1px solid #efdeb760;color:#eee6d0;max-width:9em;padding:6px}
.vt-game .vt-service{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:4px 12px}
.vt-game .vt-service a{color:inherit;white-space:nowrap}
`);
await put('licenses.txt',[
    'Voxel Territory  /  AuraGo contributors · antibyte',
    'https://github.com/antibyte/AuraGo', 'https://github.com/antibyte/voxel-territory-server',
    await read(vendor + 'LICENSE.txt'), await read(base + 'music/LICENSE.md'),
    await read(base + 'radio/LICENSE.md'), await read(base + 'pain/CREDITS.md'), await read(base + 'foley/CREDITS.md'),
    'Special Elite by Astigmatic. https://fonts.google.com/specimen/Special+Elite',
    await read('fonts/BarlowCondensed-LICENSE.txt'),
    await readFile(join(game,'licences/texts/Apache-2.0.txt'),'utf8'),
    await readFile(join(game,'LICENSE'),'utf8'),
].join('\n\n'));
// Validate the full input before touching the previous export. Refuse to
// publish leftovers or follow links in a reused build directory.
await mkdir(out,{recursive:true});
assert((await lstat(out)).isDirectory());
for (const item of await readdir(out,{recursive:true,withFileTypes:true})) {
    const path = relative(out,join(item.parentPath,item.name)).split(sep).join('/');
    assert(item.isDirectory() || (item.isFile() && files.has(path)), 'Unexpected path under dist/site: ' + path);
}
for (const [path,data] of files) {
    await mkdir(dirname(join(out,path)),{recursive:true});
    await writeFile(join(out,path),data);
}
await writeFile(join(root,'dist/site.sha256'),hashes.sort().join('\n')+'\n');
console.log('Verified',hashes.length,'files,',total,'bytes, game version',version);
