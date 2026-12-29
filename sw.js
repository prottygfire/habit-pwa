// App-shell cache so the PWA opens at once, online or not. API calls (other origin) are never cached.
// The shell is answered from the cache without waiting for the network. A new version arrives as a whole: build.py writes a
// hash of the shell files into CACHE, so any change makes a new sw.js, the browser installs it in the background, and
// app.js switches over (see "new version" there). Never edit CACHE by hand.
var CACHE = 'habit-shell-ae381a97cfad';
var SHELL = ['./', 'index.html', 'style.css', 'app.js', 'logic.js', 'map.js', 'map/maps.json', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png'];

// The map pictures (a few MB in all) have their own store: build.py names it after the pictures themselves, so a new app version keeps
// them and only changed pictures are fetched again. Never edit MAP_CACHE by hand.
var MAP_CACHE = 'habit-map-a869e4f1ff5f';

function shellUrl(u) { return new URL(u, self.registration.scope).href; }

// All or nothing: one failed file keeps the old version working. The ?v= makes sure no server cache on the way hands out an old file.
self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    return Promise.all(SHELL.map(function (u) {
      return fetch(new Request(shellUrl(u) + '?v=' + CACHE, { cache: 'reload' })).then(function (r) {
        if (!r.ok) throw new Error(u + ' HTTP ' + r.status);
        return c.put(shellUrl(u), r);
      });
    }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE && k !== MAP_CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

function fromNetwork(req) {
  return fetch(new Request(req, { cache: 'no-cache' }));
}

self.addEventListener('fetch', function (e) {
  var req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  var plain = url.origin + url.pathname;   // ?tab=today, ?diary=... open the same page
  if (SHELL.map(shellUrl).indexOf(plain) >= 0) {
    e.respondWith(caches.open(CACHE).then(function (c) { return c.match(plain); }).then(function (hit) { return hit || fromNetwork(req); }));
    return;
  }
  if (/\/map\/[^/]+\.avif$/.test(url.pathname)) {   // map pictures: the copy first, the network only the first time
    e.respondWith(caches.open(MAP_CACHE).then(function (c) {
      return c.match(plain).then(function (hit) {
        return hit || fromNetwork(req).then(function (res) { if (res.ok) c.put(plain, res.clone()); return res; });
      });
    }).catch(function () { return Response.error(); }));
    return;
  }
  // The rest: network first, the copy only when offline.
  e.respondWith(fromNetwork(req).then(function (res) {
    var copy = res.clone();
    if (res.ok) caches.open(CACHE).then(function (c) { c.put(req, copy); });
    return res;
  }).catch(function () { return caches.match(req).then(function (hit) { return hit || (req.mode === 'navigate' ? caches.match(shellUrl('index.html')) : Response.error()); }); }));
});
