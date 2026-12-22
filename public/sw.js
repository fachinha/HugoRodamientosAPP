/*
 * Service worker de HugoRodamientosAPP: permite abrir el sistema sin internet en las PC de cobro.
 * - Páginas: primero la red; sin conexión, la última versión guardada.
 * - Archivos de la app (/assets, imágenes): de la copia guardada, y se actualizan solos.
 * - La API (/api) y los catálogos PDF nunca se guardan acá.
 */
const CACHE = 'hugo-app-v2';
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/favicon-64.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/*
 * Recién publicada una versión, el servidor puede devolver por unos segundos la página (HTML) en lugar del
 * código o la imagen pedida. Esa respuesta no se guarda ni se usa: la app quedaría en blanco.
 */
const isFile = (req) => /\.(?!html$)[a-z0-9]+$/i.test(new URL(req.url).pathname);
const isWrong = (req, res) => isFile(req) && (res.headers.get('content-type') || '').includes('text/html');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchFile(req) {
  for (const delay of [0, 1500, 3000, 5000]) {
    if (delay) await wait(delay);
    const res = await fetch(req.clone(), delay ? { cache: 'reload' } : undefined);
    if (!isWrong(req, res)) return res;
  }
  return Response.error();
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/catalogs/')) return;
  // Páginas sueltas (política de privacidad): no son la app, no se guardan como index.
  if (url.pathname.endsWith('.html') && url.pathname !== '/index.html') return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put('/index.html', copy));
          }
          return res;
        })
        .catch(() => caches.match('/index.html').then((r) => r || caches.match('/'))),
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((stored) => {
      const cached = stored && !isWrong(req, stored) ? stored : undefined;
      const network = fetchFile(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => cached || Response.error());
      return cached || network;
    }),
  );
});
