const CACHE = 'clinic-patients-v44';
const ASSETS = ['./', 'index.html', 'privacy.html', 'admin.html', 'admin.js', 'supabase-config.js', 'styles.css', 'app.js', 'pdf-libs.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png'];
const SUPABASE_CDN_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
const PDF_CDN_URLS = ['https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js', 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(ASSETS);
    // مكتبة Supabase اختيارية أثناء التثبيت: فشل CDN لا يمنع حفظ التطبيق نفسه.
    try { await cache.add(SUPABASE_CDN_URL); } catch (_) {}
    for (const url of PDF_CDN_URLS) { try { await cache.add(url); } catch (_) {} }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;

  // مكتبة Supabase فقط من CDN: نسخة الكاش أولاً حتى يفتح التطبيق دون نت،
  // مع تحديثها من الشبكة عند توفرها. لا نتدخل بطلبات Google أو Supabase API.
  if (event.request.url === SUPABASE_CDN_URL || PDF_CDN_URLS.includes(event.request.url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(event.request.url);
      const network = fetch(event.request).then((response) => {
        if (response.ok || response.type === 'opaque') {
          cache.put(event.request.url, response.clone()).catch(() => {});
        }
        return response;
      }).catch(() => cached || Response.error());
      return cached || network;
    })());
    return;
  }

  if (url.origin !== self.location.origin) return;
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cached) => {
      const network = fetch(event.request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return response;
      }).catch(() => cached);
      return network.catch(() => {
        if (cached) return cached;
        if (event.request.mode !== 'navigate') return Response.error();
        if (url.pathname.endsWith('/admin.html')) return caches.match('admin.html');
        if (url.pathname.endsWith('/privacy.html')) return caches.match('privacy.html');
        return caches.match('index.html');
      });
    })
  );
});
