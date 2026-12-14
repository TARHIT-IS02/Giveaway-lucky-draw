// ==========================================
// LUCKY DRAW EVENT STUDIO — SERVICE WORKER (v2)
// ==========================================
// Strategy:
//   - Network-first (with cache fallback) -> HTML/JS/CSS app shell & Firestore images
//     so bug fixes and fairness updates take effect immediately on reload.
//   - Cache-first -> external fonts & confetti CDN library.
const STATIC_CACHE = 'lds-static-v5';
const RUNTIME_CACHE = 'lds-runtime-v5';

const APP_SHELL_ASSETS = [
    './',
    './index.html',
    './styles.css',
    './assets/favicon/favicon.ico',
    './assets/favicon/favicon-16x16.png',
    './assets/favicon/favicon-32x32.png',
    './assets/favicon/apple-touch-icon.png',
    './assets/favicon/android-chrome-192x192.png',
    './assets/favicon/favicon.jpg',
    './js/main.js',
    './js/config/constants.js',
    './js/core/rng.js',
    './js/core/draw-engine.js',
    './js/core/perf-governor.js',
    './js/firebase/streams.js',
    './js/firebase/transactions.js',
    './js/ui/alerts.js',
    './js/ui/auth-ui.js',
    './js/ui/carousel.js',
    './js/ui/modals.js',
    './js/utils/participant-utils.js'
];

const EXTERNAL_STATIC_ASSETS = [
    'https://fonts.googleapis.com/css2?family=Poppins:wght@600;700;800&display=swap',
    'https://cdn.jsdelivr.net/npm/canvas-confetti@1.6.0/dist/confetti.browser.min.js'
];

const DYNAMIC_IMAGE_HOSTS = [
    'raw.githubusercontent.com',
    'firebasestorage.googleapis.com',
    'firebasestorage.app'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(STATIC_CACHE)
            .then((cache) => cache.addAll([...APP_SHELL_ASSETS, ...EXTERNAL_STATIC_ASSETS]))
            .catch(() => {
                // Never block SW install on an offline or opaque CDN failure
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

function isSameOriginAppShell(url) {
    try {
        const parsed = new URL(url);
        return parsed.origin === self.location.origin;
    } catch (e) {
        return false;
    }
}

function isCacheableResponse(response) {
    return response && response.ok && (response.type === 'basic' || response.type === 'cors');
}

self.addEventListener('fetch', (event) => {
    const { request } = event;
    if (request.method !== 'GET') return;

    // Network-first for dynamic images AND same-origin app shell (HTML/CSS/JS)
    if (isDynamicImage(request.url) || isSameOriginAppShell(request.url)) {
        const targetCache = isDynamicImage(request.url) ? RUNTIME_CACHE : STATIC_CACHE;
        event.respondWith(
            fetch(request)
                .then((response) => {
                    if (isCacheableResponse(response)) {
                        const clone = response.clone();
                        caches.open(targetCache).then((cache) => cache.put(request, clone));
                    }
                    return response;
                })
                .catch(() => caches.match(request))
        );
        return;
    }

    // Cache-first for external CDN assets (fonts, confetti)
    event.respondWith(
        caches.match(request).then((cached) => {
            if (cached) return cached;
            return fetch(request)
                .then((response) => {
                    if (isCacheableResponse(response)) {
                        const clone = response.clone();
                        caches.open(STATIC_CACHE).then((cache) => cache.put(request, clone));
                    }
                    return response;
                })
                .catch(() => cached);
        })
    );
});
