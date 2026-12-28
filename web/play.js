const languages = ['cs','da','de','el','en','es','fr','hi','it','ja','nl','no','pl','pt','sv','zh'];
const url = new URL(location.href);
const candidates = [url.searchParams.get('lang'), ...navigator.languages, 'en'];
const lang = candidates.map(n => n?.split('-')[0].toLowerCase()).map(n => n === 'nb' || n === 'nn' ? 'no' : n)
    .find(n => languages.includes(n));
document.documentElement.lang = lang;
const host = document.querySelector('#host'), base = new URL('./', url);
const words = await (await fetch(new URL('lang/' + lang + '.json',base))).json();
window.AuraLazyAssets = { versionedURL: path => new URL('.'+path,base).href };
const selector = document.createElement('select');
selector.setAttribute('aria-label',new Intl.DisplayNames(lang, { type: 'language' }).of(lang));
for (const n of languages) {
    const option = new Option(new Intl.DisplayNames(n,{ type: 'language' }).of(n),n,false,n===lang);
    option.lang = n;
    selector.add(option);
}
selector.onchange = () => {
    url.searchParams.set('lang',selector.value);
    location.replace(url);
};
const credits = document.createElement('a');
credits.href = 'licenses.txt';
credits.target = '_blank';
credits.rel = 'noopener';
credits.textContent = '© AuraGo';
const observer = new MutationObserver(() => {
    const bar = host.querySelector('.vt-menuBar');
    if (bar && selector.parentNode !== bar) bar.append(selector);
    const service = host.querySelector('.vt-service');
    if (service && credits.parentNode !== service) service.append(credits);
});
observer.observe(host,{childList:true,subtree:true});
window.addEventListener('pagehide',e=>{
    if (e.persisted) return;
    observer.disconnect();
    window.VoxelTerritoryApp.dispose('play');
});
await window.VoxelTerritoryApp.render(host,'play',{
    t: key => words[key] || key, isActive: () => true, multiplayerServer: location.origin,
});
