// ==========================================
// LUCKY DRAW EVENT STUDIO — SERVICE WORKER
// ==========================================
// Strategy:
//   - Cache-first  -> static assets that rarely change (app shell, Poppins font,
//                     canvas-confetti library). Instant repeat loads, especially
//                     valuable on slow/congested venue Wi-Fi.
//   - Network-first -> Firestore/Admin-Panel-driven prize images. These can change
//                      at any moment mid-event, so a fresh network response must
//                      always win when available; cache is only a fallback for
//                      when the device goes offline.
const STATIC_CACHE = 'lds-static-v1';
const RUNTIME_CACHE = 'lds-runtime-v1';

const STATIC_ASSETS = [
    './',
    './index.html',
    './styles.css',
    './script.js',
    'https://fonts.googleapis.com/css2?family=Poppins:wght@600;700;800&display=swap',
    'https://cdn.jsdelivr.net/npm/canvas-confetti@1.6.0/dist/confetti.browser.min.js'
];

// Hosts that serve the live, Admin-Panel-driven prize/character images — anything
// matched here is treated as "may have just changed" and goes network-first.
const DYNAMIC_IMAGE_HOSTS = [
    'raw.githubusercontent.com',
    'firebasestorage.googleapis.com',
    'firebasestorage.app'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(STATIC_CACHE)
            .then((cache) => cache.addAll(STATIC_ASSETS))
            .catch(() => {
                // A single failed asset (e.g. opaque cross-origin response) must never
                // block install — the SW still activates and caches opportunistically
                // via the fetch handler below.
            })
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => Promise.all(
            keys
                .filter((key) => key !== STATIC_CACHE && key !== RUNTIME_CACHE)
                .map((key) => caches.delete(key))
        ))
    );
    self.clients.claim();
});

function isDynamicImage(url) {
    try {
        const { hostname } = new URL(url);
        return DYNAMIC_IMAGE_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`));
    } catch (e) {
        return false;
    }
}

self.addEventListener('fetch', (event) => {
    const { request } = event;
    if (request.method !== 'GET') return; // Never intercept Firestore writes or non-GET calls

    if (isDynamicImage(request.url)) {
        // NETWORK-FIRST: always try the live image first so a freshly synced Grand
        // Prize shows immediately; fall back to whatever was last cached only if the
        // network request fails (offline / venue Wi-Fi drop).
        event.respondWith(
            fetch(request)
                .then((response) => {
                    const clone = response.clone();
                    caches.open(RUNTIME_CACHE).then((cache) => cache.put(request, clone));
                    return response;
                })
                .catch(() => caches.match(request))
        );
        return;
    }

    // CACHE-FIRST: static app-shell/font/library assets.
    event.respondWith(
        caches.match(request).then((cached) => {
            if (cached) return cached;
            return fetch(request)
                .then((response) => {
                    const clone = response.clone();
                    caches.open(STATIC_CACHE).then((cache) => cache.put(request, clone));
                    return response;
                })
                .catch(() => cached);
        })
    );
});
