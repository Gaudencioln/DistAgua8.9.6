const CACHE_VERSION='agua-lirios-v8.9.6-flat'; // === v5.0 ALTERAÇÃO ===
// === v4.7 ALTERAÇÃO === Adicionados backup.js e app.js; renomeado style.css para styles.css
// === v5.0 ALTERAÇÃO === logo-topo.png adicionado ao precache para funcionar offline
const PRECACHE=[ './', './index.html', './styles.css', './backup.js', './app.js', './manifest.json', './sw.js', './logo-topo.png' ];

self.addEventListener('install', event=>{
  event.waitUntil(caches.open(CACHE_VERSION).then(cache=>cache.addAll(PRECACHE)).then(()=>self.skipWaiting()));
});
self.addEventListener('activate', event=>{
  event.waitUntil((async ()=>{
    const keys = await caches.keys();
    await Promise.all(keys.map(k=> k!==CACHE_VERSION ? caches.delete(k) : Promise.resolve()));
    await self.clients.claim();
  })());
});
function isNav(req){
  return req.mode==='navigate' || (req.method==='GET' && req.headers.get('accept') && req.headers.get('accept').includes('text/html'));
}
self.addEventListener('fetch', event=>{
  const req = event.request;
  if(req.method!=='GET') return;
  if(isNav(req)){
    event.respondWith((async ()=>{
      try{
        const fresh = await fetch(req);
        const cache = await caches.open(CACHE_VERSION);
        cache.put('./index.html', fresh.clone());
        return fresh;
      }catch(e){
        return (await caches.match(req)) || (await caches.match('./index.html')) || (await caches.match('./'));
      }
    })());
    return;
  }
  event.respondWith((async ()=>{
    const cache = await caches.open(CACHE_VERSION);
    const cached = await cache.match(req);
    const fetchPromise = fetch(req).then(res=>{ if(res && res.status===200) cache.put(req, res.clone()); return res; }).catch(()=>null);
    return cached || (await fetchPromise) || caches.match('./index.html');
  })());
});
