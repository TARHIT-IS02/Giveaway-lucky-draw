// ==========================================
// ADAPTIVE PERFORMANCE GOVERNOR
// Classifies the device once at boot (CPU cores, RAM, connection), then
// corrects that classification against reality by measuring actual delivered
// frame times during the first seconds of real animation (the carousel
// loop). Every animation-heavy system in this file/stylesheet reads the
// live tier from here instead of guessing — one source of truth, adjusted
// continuously, never a one-shot device sniff that goes stale.
// ==========================================
const PerfGovernor = (() => {
    const TIERS = { HIGH: 'high', MID: 'mid', LOW: 'low' };
    let tier = TIERS.HIGH;
    const listeners = new Set();

    function classifyStatic() {
        const cores = navigator.hardwareConcurrency || 4;
        const mem = navigator.deviceMemory || 4; // GB, undefined on some browsers -> assume mid-range
        const conn = navigator.connection || navigator.webkitConnection;
        const saveData = !!(conn && conn.saveData);
        const slowNet = !!(conn && /^(slow-2g|2g|3g)$/.test(conn.effectiveType || ''));

        if (saveData || cores <= 2 || mem <= 2 || slowNet) return TIERS.LOW;
        if (cores <= 4 || mem <= 4) return TIERS.MID;
        return TIERS.HIGH;
    }

    function setTier(next) {
        if (next === tier) return;
        tier = next;
        document.documentElement.setAttribute('data-perf', tier);
        listeners.forEach(fn => { try { fn(tier); } catch (e) {} });
    }

    // Live correction: sample real frame deltas for a short window. A device that
    // misreports its own core/memory info (common on iOS Safari, WebViews) still
    // gets caught here because we're measuring what the compositor actually
    // delivers, not what the device claims.
    function measureRealFrameRate(sampleFrames = 50) {
        let samples = [];
        let last = performance.now();
        function tick(now) {
            const dt = now - last;
            last = now;
            samples.push(dt);
            if (samples.length < sampleFrames) {
                requestAnimationFrame(tick);
                return;
            }
            samples.sort((a, b) => a - b);
            const median = samples[Math.floor(samples.length / 2)];
            const impliedFps = 1000 / median;

            let measured;
            if (impliedFps >= 100) measured = TIERS.HIGH;      // 120Hz-class panels holding pace
            else if (impliedFps >= 50) measured = TIERS.MID;   // solid 60Hz
            else measured = TIERS.LOW;                          // struggling to hold 60, adapt down

            // Never upgrade past what static device signals already said — a device
            // that's briefly idle-fast at boot but is low-RAM will still choke once
            // real DOM work (carousel, modals) starts. Only allow live measurement
            // to move the tier DOWN from the static classification, or confirm it.
            const rank = { [TIERS.LOW]: 0, [TIERS.MID]: 1, [TIERS.HIGH]: 2 };
            if (rank[measured] < rank[tier]) setTier(measured);
        }
        requestAnimationFrame(tick);
    }

    function init() {
        setTier(classifyStatic());
        document.documentElement.setAttribute('data-perf', tier);
        // Delay the live probe until after first paint so it measures genuine
        // steady-state compositor performance, not page-load jank.
        window.addEventListener('load', () => {
            requestAnimationFrame(() => measureRealFrameRate());
        }, { once: true });
    }

    init();

    return {
        get tier() { return tier; },
        TIERS,
        onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
    };
})();

// ==========================================
// CAROUSEL IMAGE PRELOADER
// ==========================================
// Warms the browser's image cache for a batch of URLs via new Image() BEFORE they're
// swapped into HighEndCarousel.setImages(), so a newly-synced Grand Prize image never
// pops in mid-drift on slower connections. Already-loaded URLs are skipped on repeat
// calls, and a timeout guard means a single slow/broken asset can never block the
// carousel from updating indefinitely.
const _preloadedCarouselImages = new Set();
function preloadCarouselImages(urls, timeoutMs = 2500) {
    const toLoad = (Array.isArray(urls) ? urls : []).filter(u => u && !_preloadedCarouselImages.has(u));
    if (toLoad.length === 0) return Promise.resolve();

    const loaders = toLoad.map(url => new Promise((resolve) => {
        const img = new Image();
        img.onload = () => { _preloadedCarouselImages.add(url); resolve(); };
        img.onerror = () => resolve(); // Never let one broken URL block the rest of the batch
        img.src = url;
    }));
    const timeoutGuard = new Promise((resolve) => setTimeout(resolve, timeoutMs));
    return Promise.race([Promise.all(loaders), timeoutGuard]);
}

// ==========================================
// HIGH PERFORMANCE INFINITE CAROUSEL ENGINE (120FPS GPU-COMPOSITED, ADAPTIVE)
// ==========================================
const CAROUSEL_PAUSE_DURATION = 1.0; // In Seconds

class HighEndCarousel {
    constructor(id) {
        this.viewport = document.getElementById(id);
        if(!this.viewport) return;
        this.track = this.viewport.querySelector('.carousel-track');
        this.cards = [];
        this.numCards = 5; // Internal track count to maintain infinite rendering loop
        this.gap = 38; // Fallback horizontal spacing — overridden by --carousel-gap below
        this.itemWidth = 170; // Recalculated dynamically once real card size is known
        this.currentImages = []; // Live-synced Grand Prizes image list (Admin Panel driven)

        this.x = 0;
        this.targetX = 0;

        this.isDragging = false;
        this.startX = 0;
        this.dragStartX = 0;
        this.velocity = 0; // px/ms, time-normalized for frame-rate-independent momentum
        this.lastMoveTime = 0;

        this.idleTime = 0;
        this.lastTime = performance.now();
        this._frameParity = 0; // Drives the adaptive frame-skip governor in loop()

        // Dual-mode motion physics: ambient auto-drift glides slowly/smoothly, while
        // manual drag/release tracking stays fast and responsive. See loop().
        this.isAutoDrifting = false;
        this.ambientSmoothing = 6.5;  // Slow, continuous glide for the idle auto-drift sweep
        this.manualSmoothing = 9.5;   // Fast catch-up for post-drag momentum snapping

        this.buildDOM(this.numCards);
        this.measure();
        this.bindEvents();

        // Keep spacing accurate across responsive breakpoints (clamp()-based sizing).
        // ResizeObserver catches container/orientation changes that don't always fire
        // a window 'resize' event (e.g. mobile browser chrome show/hide).
        window.addEventListener('resize', () => this.measure());
        if (window.ResizeObserver) {
            this.resizeObserver = new ResizeObserver(() => this.measure());
            this.resizeObserver.observe(this.viewport);
        }

        requestAnimationFrame((t) => this.loop(t));
    }

    measure() {
        // Single source of truth for spacing: read --carousel-gap from CSS so the gap
        // scales with the same responsive unit family as the card width (clamp()-based),
        // instead of a hardcoded pixel value fighting a fluid layout.
        //
        // BUGFIX: getComputedStyle(...).getPropertyValue('--carousel-gap') returns the
        // custom property's raw, UNRESOLVED token string (e.g. "clamp(24px, 4.5vh, 38px)")
        // — custom properties are not resolved against a value grammar the way normal CSS
        // properties are. parseFloat() on that string always produced NaN, so this.gap was
        // silently stuck on the hardcoded 38 fallback forever, and the gap never actually
        // tracked viewport height as the clamp() was designed to. Applying the variable to
        // a real layout property on a throwaway probe element forces the browser to resolve
        // it into true pixels, which getBoundingClientRect() can then read back correctly.
        const probe = document.createElement('div');
        probe.style.cssText = 'position:absolute;visibility:hidden;height:0;width:var(--carousel-gap);pointer-events:none;';
        this.viewport.appendChild(probe);
        const cssGap = probe.getBoundingClientRect().width;
        probe.remove();
        if (cssGap > 0) this.gap = cssGap;

        const firstCard = this.cards[0] && this.cards[0].el;
        if (firstCard) {
            const realWidth = firstCard.getBoundingClientRect().width;
            // itemWidth depends only on the measured single-card width + gap — never on
            // this.numCards — so the spacing "signature" is identical whether the loop
            // is managing 1, 2, or 10+ images.
            if (realWidth > 0) this.itemWidth = realWidth + this.gap;
        }
    }

    buildDOM(count) {
        this.track.innerHTML = ''; // Clear before rebuild so card-count changes (image count driven) never duplicate DOM nodes
        this.cards = [];
        for(let i = 0; i < count; i++) {
            let card = document.createElement('div');
            card.className = 'carousel-card';
            card.innerHTML = this.fallbackIconSVG();
            this.track.appendChild(card);
            this.cards.push({ el: card });
        }
        // Re-measure one frame later: guards against reading a stale/zero width in the
        // rare case the browser hasn't finished a layout pass in this same tick.
        requestAnimationFrame(() => this.measure());
    }

    fallbackIconSVG() {
        return `<svg viewBox="0 0 24 24" style="width:40%;height:40%;fill:rgba(255,255,255,0.15);"><path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>`;
    }

    // Live Grand Prizes sync — accepts however many images the Admin Panel has uploaded and
    // renders the correct infinite-loop pattern for that exact count:
    //   0 images  -> fallback placeholder icon on every slot
    //   1 image   -> every slot shows the same image (seamless endless drift, unchanged from before)
    //   2 images  -> strict alternation [0,1,0,1,...] with an EVEN slot count so the wrap-around
    //                never places the same image back-to-back (this was the duplicate-loop bug)
    //   3+ images -> strict sequential order [0,1,2,...] using a slot count that is an exact
    //                multiple of the image count, so the loop wraps cleanly with zero repeats
    setImages(urls) {
        const list = Array.isArray(urls) ? urls.filter(Boolean) : [];
        const changed = JSON.stringify(list) !== JSON.stringify(this.currentImages);
        if (!changed) return; // Avoid needless DOM churn on redundant Firestore snapshot fires

        this.currentImages = list;

        if (list.length === 0) {
            if (this.numCards !== 5) { this.numCards = 5; this.buildDOM(this.numCards); this.measure(); }
            this.cards.forEach(cardObj => { cardObj.el.innerHTML = this.fallbackIconSVG(); });
            return;
        }

        // Pick a slot count that's an exact multiple of the image count (min ~6 slots for a full-feeling loop)
        const desiredNumCards = list.length === 1 ? 5 : list.length * Math.max(2, Math.ceil(6 / list.length));

        if (desiredNumCards !== this.numCards) {
            this.numCards = desiredNumCards;
            this.buildDOM(this.numCards);
            this.measure();
        }

        this.cards.forEach((cardObj, i) => {
            const url = list[i % list.length];
            // UPGRADE (Unified Image Loading Animation): the carousel image now starts with
            // the same ".img-loading" skeleton/shimmer class already used by the Winner and
            // No Prize popup images, and sheds it via the same onload pattern once the asset
            // has fully loaded — so all dynamic images across the site share one animation.
            cardObj.el.innerHTML = `<img src="${url}" alt="Grand Prize" loading="lazy" class="img-loading" onload="this.classList.remove('img-loading')">`;
        });
    }

    // Returns whichever Grand Prizes Carousel image is currently centered/showcased —
    // used by the winner modal so its image is always live-sourced from this carousel
    // instead of the old separate "Latest Prizes" (configuration/livePrize) image.
    getCenterImage() {
        if (!this.currentImages.length) return "";
        const centerIndex = Math.round(this.x / this.itemWidth);
        const cardIndex = ((centerIndex % this.numCards) + this.numCards) % this.numCards;
        return this.currentImages[cardIndex % this.currentImages.length];
    }

    bindEvents() {
        const startDrag = (e) => {
            this.isDragging = true;
            // Collapse the destination onto the carousel's actual current visual
            // position BEFORE isAutoDrifting is cleared below. During ambient
            // auto-drift, this.x is still easing toward this.targetX via a slow
            // lerp, so the two can differ significantly — grabbing the carousel
            // must pick up from where it visually is, not from the stale
            // destination, or the very next loop() frame snaps it into place.
            this.targetX = this.x;
            this.isAutoDrifting = false; // Any manual touch immediately cancels the ambient glide mode
            this.startX = e.type.includes('mouse') ? e.pageX : e.touches[0].pageX;
            this.dragStartX = this.x;
            this.idleTime = 0;
            this.velocity = 0;
            this.lastMoveTime = performance.now();
            this.viewport.style.cursor = 'grabbing';
        };

        const moveDrag = (e) => {
            if(!this.isDragging) return;
            const now = performance.now();
            const currentX = e.type.includes('mouse') ? e.pageX : e.touches[0].pageX;
            const diff = currentX - this.startX;
            const prevTarget = this.targetX;
            this.targetX = this.dragStartX - diff;

            // Time-normalized velocity (px/ms) — decouples momentum from event firing rate,
            // so a 120Hz touch stream feels identical in weight to a 60Hz one.
            const dt = Math.max(now - this.lastMoveTime, 1);
            this.velocity = (this.targetX - prevTarget) / dt;
            this.lastMoveTime = now;
        };

        const endDrag = () => {
            if(!this.isDragging) return;
            this.isDragging = false;
            this.viewport.style.cursor = 'grab';

            // Apply inertial release — velocity is px/ms, projected forward like native momentum scrolling
            this.targetX += this.velocity * 140;

            // Snap to nearest item slot
            const index = Math.round(this.targetX / this.itemWidth);
            this.targetX = index * this.itemWidth;
            this.idleTime = 0;
        };

        this.viewport.addEventListener('mousedown', startDrag, {passive: true});
        window.addEventListener('mousemove', moveDrag, {passive: true});
        window.addEventListener('mouseup', endDrag, {passive: true});

        this.viewport.addEventListener('touchstart', startDrag, {passive: true});
        window.addEventListener('touchmove', moveDrag, {passive: true});
        window.addEventListener('touchend', endDrag, {passive: true});
        window.addEventListener('touchcancel', endDrag, {passive: true});

        // ACCESSIBILITY: keyboard-accessible carousel navigation (Left/Right arrows) as a
        // supplement to touch/drag — the viewport carries tabindex="0" in index.html so it
        // can receive focus and these key events.
        this.viewport.addEventListener('keydown', (e) => {
            if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
            e.preventDefault();
            this.isAutoDrifting = false; // A manual step cancels ambient drift, same as a touch grab
            this.idleTime = 0;
            const index = Math.round(this.targetX / this.itemWidth);
            this.targetX = (index + (e.key === 'ArrowRight' ? 1 : -1)) * this.itemWidth;
        });
    }

    loop(time) {
        const dt = Math.min((time - this.lastTime) / 1000, 0.05);
        this.lastTime = time;

        /* PERF: this loop previously wrote three style properties to every card on every
           single frame, forever — including while the tab was in the background and while
           the login overlay was covering the whole screen. Two guards fix that:

           1. If the carousel is not actually visible, skip all DOM writes entirely. The
              rAF is still requested so the loop resumes instantly the moment it is shown
              (browsers already throttle rAF to ~0Hz in a hidden tab, so this costs nothing
              there, and it stops the wasted work while the auth gate is up).
           2. Below, cards are only written when their transform has actually changed. Once
              the carousel settles between its 1-second drift steps, the frame becomes a
              pure no-op instead of ~36 redundant style writes. */
        if (document.hidden || this.viewport.offsetParent === null) {
            requestAnimationFrame((t) => this.loop(t));
            return;
        }

        // ADAPTIVE FRAME GOVERNOR: on a device the PerfGovernor has classified as
        // struggling ('low'), the visual math below still runs every rAF tick (so the
        // lerp stays perfectly time-correct — see dt usage throughout), but the actual
        // DOM writes are thinned to every other frame. Halving style writes is the
        // single biggest lever on constrained GPUs/CPUs, and because the smoothing is
        // time-based (not frame-count-based) the motion itself never looks choppier —
        // it just updates at ~30-45fps instead of 60+, which reads as smooth while
        // costing roughly half the compositor work.
        this._frameParity = (this._frameParity + 1) | 0;
        const skipWrite = PerfGovernor.tier === PerfGovernor.TIERS.LOW && (this._frameParity % 2 === 0);

        // Automatic Traversal Snap Engine
        if(!this.isDragging) {
            if(Math.abs(this.targetX - this.x) < 0.5) {
                this.idleTime += dt;
                if(this.idleTime >= CAROUSEL_PAUSE_DURATION) {
                    this.idleTime = 0;
                    const index = Math.round(this.targetX / this.itemWidth);
                    // Accumulating offset (not an instantaneous multiplier reset) — the next
                    // target builds directly on the current settled position.
                    this.targetX = (index + 1) * this.itemWidth;
                    this.isAutoDrifting = true; // Enter the slow, continuous ambient glide mode
                }
            }
        }

        if (this.isDragging) {
            // Manual interaction: track the finger/cursor with zero lag — no smoothing,
            // no deceleration — so fast flicks feel identical to native momentum scrolling.
            this.x = this.targetX;
        } else {
            // Frame-rate-independent exponential smoothing (identical feel at 60/90/120Hz).
            // Ambient auto-drift uses a much lower rate for a slow, continuous, seamless
            // sweep into place; manual release/snap settling uses the fast rate so the
            // carousel still feels immediately responsive right after a flick.
            const smoothingRate = this.isAutoDrifting ? this.ambientSmoothing : this.manualSmoothing;
            const lerpFactor = 1 - Math.exp(-smoothingRate * dt);
            this.x += (this.targetX - this.x) * lerpFactor;
        }

        const totalWidth = this.numCards * this.itemWidth;

        this.cards.forEach((cardObj, i) => {
            let pos = i * this.itemWidth - this.x;

            // Absolute Structural Infinity Loop Math
            let wrapPos = ((pos + totalWidth/2) % totalWidth + totalWidth) % totalWidth - totalWidth/2;

            const absDist = Math.abs(wrapPos);
            const maxDist = this.itemWidth * 1.2;
            const normalizedDist = Math.min(absDist / maxDist, 1);

            // Core Focus Transitions (Scale & Opacity)
            const scale = 1 - (normalizedDist * 0.25); // Drops to 75% on sides
            const opacity = 1 - (normalizedDist * 0.6); // Drops down outer opacity
            const zIndex = Math.round(100 - absDist);

            // GPU-composited transform (translate3d) for maximum smoothness on high-refresh
            // displays. Values are rounded to a sub-pixel step and compared against what was
            // last written: assigning an identical style string still marks the element dirty
            // for the style/paint pipeline, so skipping unchanged cards turns every settled
            // frame into a genuine no-op instead of ~3 wasted writes per card per frame.
            const tx = Math.round(wrapPos * 100) / 100;
            const sc = Math.round(scale * 1000) / 1000;
            const op = Math.round(opacity * 1000) / 1000;

            if (skipWrite) return; // Governor-thinned frame: math stayed current, DOM write deferred to the next tick

            if (cardObj._tx !== tx || cardObj._sc !== sc) {
                cardObj.el.style.transform = `translate3d(${tx}px, 0, 0) scale(${sc})`;
                cardObj._tx = tx;
                cardObj._sc = sc;
            }
            if (cardObj._op !== op) {
                cardObj.el.style.opacity = op;
                cardObj._op = op;
            }
            if (cardObj._z !== zIndex) {
                cardObj.el.style.zIndex = zIndex;
                cardObj._z = zIndex;
            }
        });

        requestAnimationFrame((t) => this.loop(t));
    }
}

let carouselInstance = null;
window.addEventListener('DOMContentLoaded', () => {
    carouselInstance = new HighEndCarousel('infinite-carousel');
});

// ==========================================
// SYSTEM CHROME / PHYSICAL NAV BAR COLOR SYNC
// ==========================================
// <meta name="theme-color"> (set in index.html) is what actually paints the phone's
// physical navigation area — the Android 3-button/gesture bar strip, and the Chrome
// address bar — to match the site instead of showing a default white/grey system bar.
// A single static color is a good baseline, but this screen isn't always one flat
// color: the login gate, the winner modal, and the base layout are each a slightly
// different dark shade. This keeps the meta tag synced to whichever one is actually
// on screen so the nav bar is a true pixel match at every moment, not just close.
const SYSTEM_CHROME_COLORS = {
    base: "#1A1A2E",   // Bottom stop of the page's own background gradient
    auth: "#0F0F1A",   // .auth-glass-cover's solid login-gate background
    modal: "#0C0C12"   // .full-page-modal's rgba(10,10,15,0.9) blur, flattened over the page
};
let themeColorMetaEl = document.querySelector('meta[name="theme-color"]');
function syncSystemChromeColor(hex) {
    if (!themeColorMetaEl) {
        themeColorMetaEl = document.createElement('meta');
        themeColorMetaEl.name = 'theme-color';
        document.head.appendChild(themeColorMetaEl);
    }
    themeColorMetaEl.setAttribute('content', hex);
}
syncSystemChromeColor(SYSTEM_CHROME_COLORS.base);


// ==========================================
// OFFLINE ASSET CACHING (SERVICE WORKER)
// ==========================================
// Registers sw.js, which caches the Poppins font, the confetti library, and the app
// shell cache-first (rarely change, so repeat visits/venue Wi-Fi loads feel instant),
// while Firestore-driven prize images stay network-first (falling back to cache only
// when offline) so a freshly synced Admin Panel image is never served stale.
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('sw.js').catch(() => {
            // Non-fatal: the app works identically without the SW, just without the
            // offline/instant-repeat-load benefit.
        });
    });
}


// ==========================================
// PRESERVED ORIGINAL FUNCTIONAL SYSTEM STATE
// ==========================================

let activeFirestoreSubmissionsSnapshot = [];
let activeFirestoreParticipantsSnapshot = [];
let slotMachineAnimationTimer = null;
let currentSelectedLotteryWinnerObj = null;
let isSpinning = false; // Spin State Guard — blocks duplicate execution triggered by rapid Firestore signal fires
let isStopping = false;  // Re-entrancy guard for STOP — isSpinning stays true for 500ms after a stop, so a second stop_triggered snapshot must not draw a second winner in that window

// Live prize state (synced from configuration/livePrize) — used to stamp the winner
// record with a unified prizeImage/prizeCaption schema shared across all three apps.
let livePrizeImageUrl = "";
let livePrizeCaption = "";

// Live-synced Prize Pool state (Admin Panel driven).
//   "grand_prizes"  -> { id, imageUrl, createdAt, dropRate }        (finite — archived when won)
//   "custom_prizes" -> { id, imageUrl, createdAt, dropRate, outcomeType } (permanent — "Prize" | "No Prize")
// Used exclusively by resolvePrizeForDraw() below to decide the exact asset + outcome
// shown in the post-draw modal, replacing the old "whatever the carousel happens to be
// centered on" placeholder logic.
let grandPrizesLiveDocs = [];
let customPrizesLiveDocs = [];
let grandPrizeArchiveInFlight = new Set(); // Guards against double-archiving the same doc id if two snapshots race
let customPrizeArchiveInFlight = new Set(); // Same guard, scoped to custom_prizes stock transactions

// PRIZES REMAINING HEADER COUNTER — un-filtered mirror of every live "grand_prizes" doc
// (Admin Panel driven), kept separate from grandPrizesLiveDocs above because that
// array is already stripped down to "currently drawable" items only. This raw list
// is the single source used to compute the aggregate stock total shown in the
// header's "Prizes Remaining: N" box.
let grandPrizesRawItems = [];
let currentPrizeListTotal = 0;

// END PRIZE FALLBACK GALLERY — live mirror of the Admin Panel's "end_prizes"
// collection (Prize Gallery > END PRIZE). These images take over the carousel
// automatically the moment every Grand Prize has been won/archived, so the
// screen never goes blank between seasons. They are display-only: end prizes
// never enter the draw pool and are never archived/decremented.
let endPrizesLiveUrls = [];
let grandPrizesCarouselUrls = [];

// Single source of truth for what the carousel shows: Grand Prizes while any
// exist, otherwise the permanent End Prize fallback gallery.
function refreshCarouselImages() {
    if (!carouselInstance) return;
    const urls = grandPrizesCarouselUrls.length > 0 ? grandPrizesCarouselUrls : endPrizesLiveUrls;
    updatePrizeHeaderPill(); // Pill/text state isn't image-dependent, so it updates immediately
    // Swap the actual carousel images in only once they're warmed in the browser cache
    // (or the timeout guard elapses), so a new Grand Prize image never pops in mid-drift.
    preloadCarouselImages(urls).then(() => {
        carouselInstance.setImages(urls);
    });
}

// NO PRIZES State Lock: tracks whether the live "grand_prizes" pool is currently empty.
// Re-evaluated on every Firestore snapshot via updatePrizeHeaderPill() below (init,
// mid-session depletion, and Admin Panel restores all flow through that one function),
// then applied to the START button by applyStartButtonLockState().
let isPrizePoolEmpty = false;

// Dynamic Header Pill: reflects the live "grand_prizes" pool (same source that drives
// the carousel above) — GRAND PRIZES while active items exist, NO PRIZES (red glow)
// the instant every Grand Prize has been won/archived.
function updatePrizeHeaderPill() {
    const pillEl = document.getElementById("grand-prizes-pill");
    const pillTextEl = document.getElementById("grand-prizes-pill-text");
    if (!pillEl || !pillTextEl) return;

    if (grandPrizesCarouselUrls.length > 0) {
        pillEl.classList.remove("no-prizes-state");
        pillTextEl.innerText = "GRAND PRIZES";
        isPrizePoolEmpty = false;
    } else {
        pillEl.classList.add("no-prizes-state");
        pillTextEl.innerText = "NO PRIZES";
        isPrizePoolEmpty = true;
    }
    applyStartButtonLockState();
}

// PRIZES REMAINING HEADER COUNTER
// Grand Prize Aggregation: sums the admin-defined `quantity` stock across every real
// (non-mirror) "grand_prizes" doc into one cumulative total — combining multiple
// identical or different Grand Prize items into a single number, exactly like the
// "GRAND PRIZES" pill/carousel already excludes Custom-Prize mirror docs
// (syncedFromCustomPrize) from Grand Prize accounting.
function computePrizeListTotal(items) {
    return items
        .filter(it => it.imageUrl && !it.syncedFromCustomPrize)
        .reduce((sum, it) => sum + (typeof it.quantity === 'number' ? it.quantity : 1), 0);
}

// Renders the aggregate total into the header's "Prizes Remaining: N" status box.
// Called on every live Firestore snapshot (initialization + Admin Panel restores) and
// again optimistically the instant a Grand Prize win is resolved, so the on-screen
// number never lags behind the underlying stock.
function updatePrizeListDisplay(total) {
    currentPrizeListTotal = Math.max(0, total);
    const textEl = document.getElementById("prize-list-status-text");
    if (!textEl) return;
    const padded = currentPrizeListTotal < 10 ? `0${currentPrizeListTotal}` : `${currentPrizeListTotal}`;
    textEl.innerText = `PR: ${padded}`;
}

// START Button Lock/Restore: keeps #lottery-play-btn's disabled state in sync with the
// NO PRIZES pill on every snapshot update, on initialization, and whenever a spin hands
// control back to idle. Never stomps the button while a spin is actively in progress
// (isSpinning) — that state is still owned by startLotteryAlgorithm/stopLotteryAlgorithm.
function applyStartButtonLockState() {
    const playBtn = document.getElementById("lottery-play-btn");
    if (!playBtn) return;
    if (isPrizePoolEmpty) {
        playBtn.disabled = true;
    } else if (!isSpinning) {
        playBtn.disabled = false;
    }
}

// NOTE: This pool only drives the cosmetic "slot machine" name-rolling marquee shown
// WHILE the draw is spinning — it has no bearing on which entrant actually wins. It's
// varied purely so the visual roll doesn't look mechanically repetitive at 120fps.
// The actual winner is decided exclusively by the CSPRNG-based weightedRandomPick()
// further below, once STOP is pressed.
const shuffleAlgorithms = [
    (arr) => [...arr].sort(() => Math.random() - 0.5),
    (arr) => { let a = [...arr]; for(let i=a.length-1; i>0; i--) { const j=Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; } return a; },
    (arr) => [...arr].reverse(),
    (arr) => { let a=[...arr], shift=Math.floor(Math.random()*a.length); return a.slice(shift).concat(a.slice(0, shift)); },
    (arr) => { let a=[...arr]; return a.filter((_,i)=>i%2===0).concat(a.filter((_,i)=>i%2!==0)); },
    (arr) => [...arr].sort(() => window.crypto.getRandomValues(new Uint32Array(1))[0] % 3 - 1),
    (arr) => { let a=[...arr]; for(let i=0; i<a.length; i+=2){ if(a[i+1]){ [a[i], a[i+1]] = [a[i+1], a[i]]; } } return a; },
    (arr) => { let a=[...arr], b=[]; while(a.length) { b.push(a.splice(Math.floor(Math.random() * a.length), 1)[0]); } return b; },
    (arr) => [...arr].sort((a,b) => a.gameId.localeCompare(b.gameId)*(Math.random()>0.5?1:-1)),
    (arr) => { let a=[...arr], step=3; let b=[]; for(let i=0; i<a.length; i=(i+step)%a.length){ b.push(a[i]); a.splice(i,1); if(a.length===0) break; } return b; },
    (arr) => { let a=[...arr], mid=Math.floor(a.length/2); return a.slice(mid).concat(a.slice(0,mid)).reverse(); },
    (arr) => { let a=[...arr], odds=a.filter((_,i)=>i%2!==0), evens=a.filter((_,i)=>i%2===0); return odds.concat(evens); },
    (arr) => { let a=[...arr], mid=Math.ceil(a.length/2), left=a.slice(0,mid), right=a.slice(mid), b=[]; while(left.length||right.length){ if(left.length) b.push(left.shift()); if(right.length) b.push(right.shift()); } return b; },
    /* Collision-safe scatter: when (i*7+3) targets collide (pool size divisible by 7),
       fall forward to the next free slot instead of overwriting — the old version
       silently DROPPED the collided entries via filter(Boolean), permanently shrinking
       the rolling marquee pool since each tick reassigns pool from this output. */
    (arr) => { let a=[...arr], b=new Array(a.length); for(let i=0;i<a.length;i++){ let t=(i*7+3)%a.length; while(b[t]!==undefined){ t=(t+1)%a.length; } b[t]=a[i]; } return b; },
    (arr) => { let a=[...arr], blocks=4, size=Math.ceil(a.length/blocks), chunks=[]; for(let i=0;i<a.length;i+=size){ chunks.push(a.slice(i,i+size)); } for(let i=chunks.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [chunks[i],chunks[j]]=[chunks[j],chunks[i]]; } return [].concat(...chunks); },
    (arr) => { let a=[...arr]; for(let i=a.length-1;i>0;i--){ const j=window.crypto.getRandomValues(new Uint32Array(1))[0] % (i+1); [a[i],a[j]]=[a[j],a[i]]; } return a; },
    (arr) => { let a=[...arr], primeStep=5, b=[], used=new Set(), idx=0; while(b.length<a.length){ idx=(idx+primeStep)%a.length; while(used.has(idx)){ idx=(idx+1)%a.length; } used.add(idx); b.push(a[idx]); } return b; },
    (arr) => { let a=[...arr]; a.forEach((_,i)=>{ const j=Math.floor(Math.random()*a.length); [a[i],a[j]]=[a[j],a[i]]; }); return a; },
    (arr) => { let a=[...arr], third=Math.floor(a.length/3); return a.slice(third*2).concat(a.slice(third,third*2), a.slice(0,third)); },
    (arr) => { let a=[...arr]; for(let pass=0; pass<2; pass++){ for(let i=a.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; } } return a; }
];

window.customAlert = function(title, message, type = 'info') {
    return new Promise(resolve => {
        const overlay = document.getElementById("custom-alert-overlay");
        const titleEl = document.getElementById("custom-alert-title");
        const msgEl = document.getElementById("custom-alert-message");
        const btnContainer = document.getElementById("custom-alert-buttons");
        const iconEl = document.getElementById("custom-alert-icon");
        const boxEl = document.getElementById("custom-alert-box");

        boxEl.className = `modal-box-card custom-popup-card popup-${type}`;
        titleEl.innerText = title;
        msgEl.innerText = message;

        let iconSvg = '';
        if(type === 'error') iconSvg = `<svg viewBox="0 0 24 24" width="48" height="48" fill="#FF3B30"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>`;
        else iconSvg = `<svg viewBox="0 0 24 24" width="48" height="48" fill="#00A8FF"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>`;
        iconEl.innerHTML = iconSvg;

        btnContainer.innerHTML = `<button class="btn btn-secondary-soft btn-sm" id="popup-ok-btn" style="width:100%">UNDERSTOOD</button>`;
        overlay.classList.remove("hidden");

        document.getElementById("popup-ok-btn").onclick = () => {
            overlay.classList.add("hidden");
            resolve();
        };
    });
};

window.togglePasswordVisibility = function() {
    const pwd = document.getElementById("auth-password");
    const iconOpen = document.getElementById("eye-icon-open");
    const iconClosed = document.getElementById("eye-icon-closed");
    if(pwd.type === "password") {
        pwd.type = "text";
        iconClosed.classList.add("hidden");
        iconOpen.classList.remove("hidden");
    } else {
        pwd.type = "password";
        iconOpen.classList.add("hidden");
        iconClosed.classList.remove("hidden");
    }
}

let isVerifyingAdminGateway = false; // Re-entrancy guard — mirrors the isSpinning/isStopping pattern used
                                      // elsewhere so a fast double-tap on LOGIN can't fire two overlapping
                                      // signInWithEmailAndPassword requests at once.
window.verifyAdminGatewayCredentials = async function() {
    if (isVerifyingAdminGateway) return;

    const email = document.getElementById("auth-email").value.trim();
    const pass = document.getElementById("auth-password").value;

    if (!window.FirebaseBridge || !window.FirebaseBridge.auth) return;

    isVerifyingAdminGateway = true;
    try {
        await window.FirebaseBridge.setPersistence(window.FirebaseBridge.auth, window.FirebaseBridge.browserSessionPersistence);
        await window.FirebaseBridge.signInWithEmailAndPassword(window.FirebaseBridge.auth, email, pass);
        /* The onAuthStateChanged session gate below picks up the freshly-signed-in
           user, reveals the controls, and boots the live streams — same pattern as
           the Admin Panel, so a page refresh mid-session no longer strands a
           still-authenticated admin back at the login screen. */
    } catch (error) {
        await customAlert("ACCESS DENIED", "INVALID GATEWAY AUTHORIZATION SIGNATURE.", "error");
    } finally {
        isVerifyingAdminGateway = false;
    }
}

/* =====================================================================
   SESSION GATE (mirrors Admin Panel 1)
   Firebase's persisted session (browserSessionPersistence) is checked the
   instant this page loads: if a valid admin session already exists, the
   login overlay is skipped, the START/STOP controls reveal instantly, and
   the realtime streams boot — no re-login flash on refresh. If no session
   exists, the login overlay stays up exactly as before.
===================================================================== */
if (window.FirebaseBridge && window.FirebaseBridge.auth && window.FirebaseBridge.onAuthStateChanged) {
    window.FirebaseBridge.onAuthStateChanged(window.FirebaseBridge.auth, (user) => {
        if (user) {
            document.getElementById("admin-auth-overlay").classList.add("hidden");
            document.getElementById("admin-panel-view").classList.remove("hidden");
            syncSystemChromeColor(SYSTEM_CHROME_COLORS.base);
            initializeLiveStreams();
        } else {
            document.getElementById("admin-panel-view").classList.add("hidden");
            document.getElementById("admin-auth-overlay").classList.remove("hidden");
            syncSystemChromeColor(SYSTEM_CHROME_COLORS.auth);
        }
    });
}

let liveStreamsInitialized = false; // Prevents duplicate/leaked onSnapshot listeners if this is ever invoked more than once
function initializeLiveStreams() {
    if (!window.FirebaseBridge || liveStreamsInitialized) return;
    liveStreamsInitialized = true;
    const { db, doc, collection, query, onSnapshot } = window.FirebaseBridge;

    onSnapshot(doc(db, "configuration", "livePrize"), (docSnapshot) => {
        // NOTE: this doc only feeds the winner-celebration image (#home-prize-image).
        // Carousel content is owned exclusively by the "grand_prizes" listener below —
        // this handler used to also push into the carousel via updateImage(), which
        // fought with the grand_prizes sync and made the carousel flicker/swap between
        // a single image and the full gallery every time either collection updated.
        //
        // The live prize image + caption are also cached into module-level state so
        // that the winnerHistory record written on STOP carries a unified
        // prizeImage/prizeCaption schema — identical to what the Admin Panel writes —
        // which the Main Website's public Winners popup then renders directly.
        if (docSnapshot.exists()) {
            const d = docSnapshot.data();
            /* A removed/reset image is saved as "" (or, from older panel builds, a blank
               1x1 data URI). Both must CLEAR the cached value — keeping the previous
               image here would stamp a stale prizeImage onto future winner records. */
            const isRealImage = d.imageUrl && d.imageUrl.indexOf("data:image/gif;base64") === -1;
            livePrizeImageUrl = isRealImage ? d.imageUrl : "";
            const holderImg = document.getElementById("home-prize-image");
            if (isRealImage) holderImg.src = d.imageUrl;
            else holderImg.removeAttribute("src");
            livePrizeCaption = d.caption || "";
        }
    });

    // Grand Prizes Carousel Sync — mirrors the Admin Panel's "grand_prizes" collection
    // (Collection: "grand_prizes", each doc: { imageUrl, createdAt }) directly into the
    // carousel, which auto-adapts its loop pattern to however many images exist.
    onSnapshot(query(collection(db, "grand_prizes")), (querySnapshot) => {
        let items = [];
        querySnapshot.forEach(d => items.push({ id: d.id, ...d.data() }));
        items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        grandPrizesCarouselUrls = items.map(it => it.imageUrl).filter(Boolean);
        refreshCarouselImages();

        // Prize List Header Counter — recomputed from this same live snapshot (the
        // authoritative source of truth), so Admin Panel additions/restores and any
        // background quantity changes always resolve to the correct aggregate total.
        grandPrizesRawItems = items;
        updatePrizeListDisplay(computePrizeListTotal(grandPrizesRawItems));
        // Keep the full doc list (id + dropRate + quantity) in sync for resolvePrizeForDraw() —
        // filters out any doc already mid-archive on this client to avoid a re-pick race, and
        // filters out any doc whose admin-defined stock (`quantity`) has already hit 0 so it's
        // instantly suppressed from the lottery even a moment before Firestore deletes it.
        //
        // DOUBLE-COUNT FIX: Custom Prizes saved with the "Prize" outcome get auto-mirrored
        // into "grand_prizes" by the Admin Panel (tagged syncedFromCustomPrize) purely so
        // they show in this carousel. Those mirror docs must NOT also enter the draw pool —
        // the same prize would otherwise be weighted twice (once via custom_prizes with its
        // real dropRate, once here at default weight). Mirrors stay carousel-only; the
        // custom_prizes listener below owns their draw odds/stock.
        grandPrizesLiveDocs = items.filter(it =>
            it.imageUrl &&
            !it.syncedFromCustomPrize &&
            !grandPrizeArchiveInFlight.has(it.id) &&
            (typeof it.quantity !== 'number' || it.quantity > 0)
        );
    });

    // Custom Prizes Sync — mirrors the Admin Panel's "custom_prizes" collection.
    // (Collection: "custom_prizes", each doc: { imageUrl, createdAt, dropRate, outcomeType })
    // These are permanent/infinite: they are never deleted or archived by the draw pipeline.
    onSnapshot(query(collection(db, "custom_prizes")), (querySnapshot) => {
        let items = [];
        querySnapshot.forEach(d => items.push({ id: d.id, ...d.data() }));
        // STOCK FIX: a "Prize"-type Custom Prize whose admin-defined quantity has hit 0
        // is instantly suppressed from the draw pool (mirrors the grand_prizes filter).
        // "No Prize" entries are permanent by design and carry no stock restriction.
        customPrizesLiveDocs = items.filter(it =>
            it.imageUrl &&
            !customPrizeArchiveInFlight.has(it.id) &&
            (it.outcomeType === "No Prize" || typeof it.quantity !== 'number' || it.quantity > 0)
        );
    });

    // END PRIZE FALLBACK SYNC — mirrors the Admin Panel's "end_prizes" collection.
    // The instant the last Grand Prize is archived (grand_prizes empties), the
    // carousel seamlessly switches to this permanent fallback gallery; the moment
    // a new Grand Prize is added, it switches right back. Display-only.
    onSnapshot(query(collection(db, "end_prizes")), (querySnapshot) => {
        let items = [];
        querySnapshot.forEach(d => items.push({ id: d.id, ...d.data() }));
        items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        endPrizesLiveUrls = items.map(it => it.imageUrl).filter(Boolean);
        refreshCarouselImages();
    });

    // Real-Time Participant Pool — legacy "submissions" collection (data model unchanged)
    onSnapshot(query(collection(db, "submissions")), (querySnapshot) => {
        activeFirestoreSubmissionsSnapshot = [];
        querySnapshot.forEach(d => {
            if(d.data().status !== "archived") activeFirestoreSubmissionsSnapshot.push({ id: d.id, source: "submissions", ...d.data() });
        });
    });

    // Private contact half of every Main Website entry (admin-read only). Streamed live so
    // the winner modal can show the phone/age instantly on STOP without waiting on a
    // network fetch mid-celebration.
    onSnapshot(query(collection(db, "submission_contacts")), (querySnapshot) => {
        const next = Object.create(null);
        querySnapshot.forEach(d => { next[d.id] = d.data(); });
        submissionContactsMap = next;
    }, (error) => {
        console.error("submission_contacts stream error:", error);
    });

    // Real-Time Participant Pool — dedicated "participants" collection, pushed live by Admin console
    onSnapshot(query(collection(db, "participants")), (querySnapshot) => {
        activeFirestoreParticipantsSnapshot = [];
        querySnapshot.forEach(d => {
            const status = d.data().status;
            if (status !== "archived" && status !== "removed" && status !== "disqualified") {
                activeFirestoreParticipantsSnapshot.push({ id: d.id, source: "participants", ...d.data() });
            }
        });
    });
}

// Merges every live-approved source into a single weighted entrant pool
function getCombinedParticipantPool() {
    const approvedSubmissions = activeFirestoreSubmissionsSnapshot.filter(u => u.status === "approved");
    const approvedParticipants = activeFirestoreParticipantsSnapshot.filter(u => u.status === "approved" || !u.status);
    return [...approvedSubmissions, ...approvedParticipants];
}

/* PRIVATE CONTACT JOIN (see the matching block in the Admin Panel)
   Entries created by the Main Website no longer carry phoneNumber/age on the submissions
   document, because that document must stay publicly readable for the public dashboard and
   Firestore cannot hide individual fields from a permitted reader. Contact details live in
   submission_contacts/{id} under the same document id, readable only by an allowlisted
   admin — which this console is. This map is the live join. */
let submissionContactsMap = Object.create(null);

// Resolves the winner's contact details from the private contact record first, then falls
// back to every historical inline field name ("phone", "phoneNumber", "mobile", ...) so
// legacy submissions and manually-added `participants` records still resolve correctly
// instead of showing "undefined".
function resolvePhoneNumber(record) {
    if (!record) return "N/A";
    const priv = submissionContactsMap[record.id];
    if (priv && priv.phoneNumber && String(priv.phoneNumber).trim() !== "") return priv.phoneNumber;

    const candidates = [
        record.phone, record.phoneNumber, record.phone_number,
        record.mobile, record.mobileNumber, record.mobile_number,
        record.contact, record.contactNumber, record.contact_number,
        record.whatsapp, record.whatsappNumber, record.tel, record.telephone
    ];
    const found = candidates.find(v => v !== undefined && v !== null && String(v).trim() !== "");
    return found !== undefined ? found : "N/A";
}

// Same private-first, legacy-fallback resolution for the winner's age.
function resolveEntrantAge(record) {
    if (!record) return null;
    const priv = submissionContactsMap[record.id];
    if (priv && priv.age !== undefined && priv.age !== null) return priv.age;
    return (record.age !== undefined && record.age !== null) ? record.age : null;
}

// True CSPRNG uniform float in [0,1) — sourced from window.crypto instead of Math.random(),
// which is what actually matters for unpredictability/fraud-resistance (Math.random() is not
// cryptographically secure and its output can in principle be modeled/predicted).
function secureRandomFloat() {
    const buf = new Uint32Array(1);
    window.crypto.getRandomValues(buf);
    return buf[0] / 4294967296; // 2^32 — uniform distribution across the full range
}

// Textbook Fisher-Yates shuffle, driven by the CSPRNG above — mathematically proven to
// produce every permutation with equal probability (unlike naive `sort(() => random - 0.5)`
// shuffles, which are provably biased).
function secureFisherYatesShuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(secureRandomFloat() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

// Weighted distribution winner selection — reads optional "weight" field pushed from Firestore
// per entrant (entrants without a custom weight default to 1, so unless an admin has explicitly
// weighted specific entrants, every player already has an exactly equal chance of winning).
// The pool is first passed through a real CSPRNG Fisher-Yates shuffle to remove any possible
// positional/array-order bias, then the weighted draw itself is also made with the CSPRNG.
function weightedRandomPick(pool) {
    const shuffledPool = secureFisherYatesShuffle(pool);
    const normalizedWeight = (p) => (Number(p.weight) > 0 ? Number(p.weight) : 1);
    const totalWeight = shuffledPool.reduce((sum, p) => sum + normalizedWeight(p), 0);
    let threshold = secureRandomFloat() * totalWeight;
    for (const entrant of shuffledPool) {
        threshold -= normalizedWeight(entrant);
        if (threshold <= 0) return entrant;
    }
    return shuffledPool[shuffledPool.length - 1];
}

// ==========================================
// PRIZE POOL RESOLUTION ENGINE (Grand Prizes Archive Pipeline / Custom Prizes / Prize vs No Prize)
// ==========================================

/* =====================================================================================
   TRUE-PERCENTAGE DROP-RATE ENGINE
   -------------------------------------------------------------------------------------
   What was wrong before: this function treated each item's admin-configured `dropRate`
   as a RELATIVE WEIGHT, then normalised by the sum of all weights. That means the number
   typed in the Admin Panel was not the actual chance. Setting three items to 50 / 50 / 90
   produced 26% / 26% / 47%, not 50% / 50% / 90%. The panel said one thing and the draw
   did another, which is precisely the "drop rate doesn't work" problem.

   What it does now: `dropRate` is a LITERAL PERCENTAGE of a single 0-100 roll.

     • Each configured item occupies a contiguous slice of the 0-100 range equal to its
       own percentage. An item set to 10 wins on exactly 10% of spins.
     • If the configured rates total UNDER 100, the leftover range is a genuine miss —
       resolved as a "No Prize" outcome — so the admin can deliberately run, say, a 5%
       prize and a 95% chance of nothing without having to create a filler entry.
     • If they total OVER 100 (an over-committed board), every rate is scaled down by the
       same factor so their proportions are preserved and the roll stays valid. The Admin
       Panel shows a live TOTAL readout and warns before this happens.

   The roll itself still comes from the CSPRNG (window.crypto), and the pool is still
   Fisher-Yates shuffled first so that array order — which is just Firestore document
   order — can never bias which item claims the low end of the range.
===================================================================================== */

// Single source of truth for reading a configured rate, shared by the engine below and by
// the Admin Panel's total readout, so the two can never disagree about what counts.
function normalizedDropRate(item) {
    const raw = Number(item && item.dropRate);
    if (!isFinite(raw) || raw <= 0) return 0;
    return Math.min(100, raw);
}

function resolvePrizeForDraw() {
    const pool = [
        ...grandPrizesLiveDocs.map(it => ({ ...it, __source: "grand" })),
        ...customPrizesLiveDocs.map(it => ({ ...it, __source: "custom" }))
    ];

    if (pool.length === 0) return null; // No prizes configured yet — caller falls back to legacy image resolution

    // Items with no usable rate are excluded rather than silently defaulting to 1%, which
    // is what the old fallback did: a prize saved from the Prize Gallery tab (that tab has
    // no percentage field at all) would quietly enter the draw at a rate nobody chose.
    const rated = secureFisherYatesShuffle(pool)
        .map(it => ({ item: it, rate: normalizedDropRate(it) }))
        .filter(entry => entry.rate > 0);

    if (rated.length === 0) return null;

    const configuredTotal = rated.reduce((sum, entry) => sum + entry.rate, 0);

    // Over-committed board: preserve the admin's intended proportions by scaling to 100.
    // Under-committed board: scale factor stays 1 and the shortfall becomes a real miss.
    const scale = configuredTotal > 100 ? (100 / configuredTotal) : 1;

    const roll = secureRandomFloat() * 100;
    let cursor = 0;
    for (const entry of rated) {
        cursor += entry.rate * scale;
        if (roll < cursor) {
            const picked = entry.item;
            const outcomeType = picked.__source === "grand"
                ? "Prize"
                : (picked.outcomeType === "No Prize" ? "No Prize" : "Prize");
            return {
                id: picked.id,
                source: picked.__source,     // "grand" | "custom"
                imageUrl: picked.imageUrl || "",
                outcomeType,                 // "Prize" | "No Prize"
                dropRate: entry.rate,
                effectiveChance: entry.rate * scale
            };
        }
    }

    /* The roll landed in the unallocated remainder (rates totalled under 100). This is an
       intentional miss, not an error — report it as a No Prize outcome with no item id, so
       nothing is archived and no stock is decremented. If the admin has configured a
       "No Prize" image, reuse it so the outcome still looks designed rather than blank. */
    const noPrizeVisual = customPrizesLiveDocs.find(it => it.outcomeType === "No Prize" && it.imageUrl);
    return {
        id: null,
        source: "unallocated",
        imageUrl: noPrizeVisual ? noPrizeVisual.imageUrl : "",
        outcomeType: "No Prize",
        dropRate: Math.max(0, 100 - configuredTotal),
        effectiveChance: Math.max(0, 100 - configuredTotal)
    };
}

// Atomic Grand Prize Stock Transaction: the instant a Grand Prize is resolved as the
// draw outcome, this transactionally decrements its admin-defined `quantity` stock by 1
// directly on the live "grand_prizes" doc — no manual admin authorization required, it
// happens completely under-the-hood the moment a winning draw completes (matches the
// `quantity` field the Admin Panel's Prize module already reads/writes). The same
// transaction checks the resulting stock: the instant it hits exactly 0, the item is
// transferred into the permanent "prize_archive" collection and removed from
// "grand_prizes" in that same atomic step, so it's suppressed from the lottery instantly
// and a Grand Prize can never be awarded past its configured stock.
async function archiveGrandPrizeAtomically(prizeItemId) {
    if (!window.FirebaseBridge || !window.FirebaseBridge.runTransaction) return;
    const { db, doc, collection, runTransaction } = window.FirebaseBridge;

    grandPrizeArchiveInFlight.add(prizeItemId);
    // Optimistic UI: reflect the stock deduction in the local active pool/carousel
    // immediately, rather than waiting on the round-trip — mirrors the existing
    // "INSTANT MODAL" pattern used for the winner celebration below. Items whose stock
    // is optimistically depleted to 0 are dropped from the pool right away too.
    grandPrizesLiveDocs = grandPrizesLiveDocs
        .map(it => it.id === prizeItemId ? { ...it, quantity: (typeof it.quantity === 'number' ? it.quantity : 1) - 1 } : it)
        .filter(it => typeof it.quantity !== 'number' || it.quantity > 0);
    // Route the optimistic carousel refresh through the shared End-Prize-aware
    // helper: if this deduction just emptied the Grand Prizes pool, the carousel
    // flips to the permanent End Prize fallback gallery immediately.
    grandPrizesCarouselUrls = grandPrizesLiveDocs.map(it => it.imageUrl).filter(Boolean);
    refreshCarouselImages();

    // Prize List Header Counter: -1 the instant a Grand Prize win is resolved,
    // mirrored on the same raw list the live snapshot listener maintains, so the
    // header number updates in real time without waiting on the Firestore
    // round-trip below. The subsequent snapshot fire (once the transaction commits)
    // recomputes the authoritative total and simply confirms this value.
    grandPrizesRawItems = grandPrizesRawItems
        .map(it => it.id === prizeItemId ? { ...it, quantity: (typeof it.quantity === 'number' ? it.quantity : 1) - 1 } : it);
    updatePrizeListDisplay(computePrizeListTotal(grandPrizesRawItems));

    try {
        const activeRef = doc(db, "grand_prizes", prizeItemId);
        const archiveRef = doc(collection(db, "prize_archive"));
        await runTransaction(db, async (transaction) => {
            const snap = await transaction.get(activeRef);
            if (!snap.exists()) return; // Already claimed/archived by a concurrent draw — nothing left to do
            const data = snap.data();
            const currentQuantity = typeof data.quantity === 'number' ? data.quantity : 1;
            const remainingQuantity = currentQuantity - 1;

            if (remainingQuantity <= 0) {
                // Stock exactly exhausted — transfer to the permanent Archive and remove it
                // from the live pool so it can never be double-awarded.
                transaction.set(archiveRef, {
                    ...data,
                    quantity: 0,
                    originalId: prizeItemId,
                    outcomeType: "Prize",
                    archivedAt: new Date().getTime()
                });
                transaction.delete(activeRef);
            } else {
                // Stock remains — persist the decremented quantity, item stays live for
                // future draws.
                transaction.update(activeRef, { quantity: remainingQuantity });
            }
        });
    } catch (err) {
        console.error("Grand Prize stock transaction failed:", err);
    } finally {
        grandPrizeArchiveInFlight.delete(prizeItemId);
    }
}

// Custom Prize stock transaction — the counterpart to archiveGrandPrizeAtomically()
// for "Prize"-type Custom Prizes. The Admin Panel's Prize page gives Custom Prizes the
// same QTY stock field and auto-archives them at 0 (processExhaustedCustomPrizes), but
// nothing here ever decremented that stock on a win — so a QTY of 3 was effectively
// infinite. This decrements quantity by 1 atomically on each winning draw; when it hits
// 0 the doc is transferred to "prize_archive" (with its Admin-Panel-compatible shape,
// origin: "custom_prizes") and the doc + its synced carousel mirror are removed.
// "No Prize" entries never route here — they are permanent by design.
async function decrementCustomPrizeStockAtomically(prizeItemId) {
    if (!window.FirebaseBridge || !window.FirebaseBridge.runTransaction) return;
    const { db, doc, collection, runTransaction } = window.FirebaseBridge;

    customPrizeArchiveInFlight.add(prizeItemId);
    // Optimistic local mirror — same pattern as the Grand Prize path above.
    customPrizesLiveDocs = customPrizesLiveDocs
        .map(it => it.id === prizeItemId ? { ...it, quantity: (typeof it.quantity === 'number' ? it.quantity : 1) - 1 } : it)
        .filter(it => it.outcomeType === "No Prize" || typeof it.quantity !== 'number' || it.quantity > 0);

    try {
        const activeRef = doc(db, "custom_prizes", prizeItemId);
        const archiveRef = doc(collection(db, "prize_archive"));
        let syncedGrandPrizeId = null;
        await runTransaction(db, async (transaction) => {
            const snap = await transaction.get(activeRef);
            if (!snap.exists()) return; // Already claimed/archived by a concurrent draw
            const data = snap.data();
            if (data.outcomeType === "No Prize") return; // Permanent slot — never decremented
            const currentQuantity = typeof data.quantity === 'number' ? data.quantity : 1;
            const remainingQuantity = currentQuantity - 1;

            if (remainingQuantity <= 0) {
                syncedGrandPrizeId = data.syncedGrandPrizeId || null;
                transaction.set(archiveRef, {
                    name: "Custom Prize",
                    imageUrl: data.imageUrl || "",
                    dropRate: typeof data.dropRate === 'number' ? data.dropRate : null,
                    quantity: 1,
                    outcomeType: data.outcomeType || "Prize",
                    origin: "custom_prizes",
                    originalId: prizeItemId,
                    archivedAt: new Date().getTime()
                });
                transaction.delete(activeRef);
            } else {
                transaction.update(activeRef, { quantity: remainingQuantity });
            }
        });
        // Remove the carousel mirror doc (grand_prizes) once the source is fully exhausted,
        // so the retired prize disappears from the live carousel too.
        if (syncedGrandPrizeId && window.FirebaseBridge.deleteDoc) {
            try { await window.FirebaseBridge.deleteDoc(doc(db, "grand_prizes", syncedGrandPrizeId)); } catch (e) { /* already gone */ }
        }
    } catch (err) {
        console.error("Custom Prize stock transaction failed:", err);
    } finally {
        customPrizeArchiveInFlight.delete(prizeItemId);
    }
}

window.startLotteryAlgorithm = function() {
    if (isSpinning) return; // Spin State Guard — prevents duplicate execution from overlapping triggers
    if (isPrizePoolEmpty) return; // NO PRIZES Guard — blocks execution even if triggered outside the disabled button (e.g. stray key/click events)

    const approvedPool = getCombinedParticipantPool();

    if (approvedPool.length === 0) {
        customAlert("Operation Halted", "No approved players found in database records.", "error");
        return;
    }

    isSpinning = true;

    document.getElementById("lottery-play-btn").disabled = true;
    document.getElementById("lottery-stop-btn").disabled = false;

    const displayNode = document.getElementById("slot-id-rolling-box");
    displayNode.classList.add("motion-blur");

    let pool = [...approvedPool];
    let algoIndex = 0;

    // rAF-driven tick loop (instead of setInterval) — stays in sync with the browser's paint
    // cycle so the spin never causes layout thrashing or drifts out of sync under load, while
    // still updating the displayed name every ~40ms regardless of the display's refresh rate.
    const SLOT_TICK_MS = 40;
    let lastTick = performance.now();

    const slotAnimationTick = (now) => {
        if (!isSpinning) return; // Loop self-terminates the instant stopLotteryAlgorithm() flips the guard
        if (now - lastTick >= SLOT_TICK_MS) {
            lastTick = now;
            algoIndex = (algoIndex + 1) % shuffleAlgorithms.length;
            pool = shuffleAlgorithms[algoIndex](pool);
            const dummyIndex = Math.floor(Math.random() * pool.length);
            displayNode.innerText = pool[dummyIndex].gameId;
        }
        slotMachineAnimationTimer = requestAnimationFrame(slotAnimationTick);
    };

    slotMachineAnimationTimer = requestAnimationFrame(slotAnimationTick);
}

window.stopLotteryAlgorithm = async function() {
    if (!isSpinning || isStopping) return;
    isStopping = true;
    cancelAnimationFrame(slotMachineAnimationTimer); // Reliably halts the rAF loop (mirrors the old clearInterval call)
    
    const displayNode = document.getElementById("slot-id-rolling-box");
    displayNode.classList.remove("motion-blur");

    const approvedPool = getCombinedParticipantPool();
    let definitiveWinnerRecord = weightedRandomPick(approvedPool);

    // Empty-pool guard: if every approved player was removed between START and STOP,
    // weightedRandomPick has nothing to return. Recover gracefully instead of crashing
    // on definitiveWinnerRecord.gameId below.
    if (!definitiveWinnerRecord) {
        displayNode.innerText = "READY TO SPIN";
        document.getElementById("lottery-stop-btn").disabled = true;
        isSpinning = false;
        isStopping = false;
        applyStartButtonLockState(); // Restores START unless the NO PRIZES lock is active
        await customAlert("No Players", "No approved players remain in the pool to pick a winner from.", "error");
        return;
    }

    currentSelectedLotteryWinnerObj = definitiveWinnerRecord;

    // SAFETY NET (added): everything from prize resolution through launching the
    // celebration/no-prize overlay is synchronous and was previously unguarded. If any
    // of it threw (e.g. resolvePrizeForDraw(), launchWinnerCelebrationDisplayOverlay(),
    // or launchNoPrizeDisplayOverlay() hitting a null DOM lookup or unexpected data
    // shape), the function would throw with isSpinning/isStopping already true and both
    // buttons already disabled — permanently locking the controls until a page refresh.
    // This try/catch is a separate safety net around that earlier synchronous section
    // only; it does not touch the existing Firestore-persistence try/catch below, and
    // the happy-path behavior/timing inside is unchanged.
    let resolvedPrizeResult, resolvedCarouselPrizeImage, resolvedOutcomeType;
    try {
        // Resolved once here so the celebration UI and every Firestore write below stay consistent
        const resolvedWinnerPhone = resolvePhoneNumber(definitiveWinnerRecord);

        // Data-Driven Asset Display: resolve the exact prize item (and its Prize / No Prize
        // outcome) from the live Admin-Panel-configured Grand Prizes + Custom Prizes pools,
        // via a weighted (dropRate) selection — replacing the old "whatever image happens to
        // be centered in the carousel" placeholder logic. Falls back to the legacy carousel
        // center image only if no prize pool has been configured yet in the Admin Panel.
        resolvedPrizeResult = resolvePrizeForDraw();
        resolvedCarouselPrizeImage = resolvedPrizeResult
            ? resolvedPrizeResult.imageUrl
            : (carouselInstance ? carouselInstance.getCenterImage() : "");
        resolvedOutcomeType = resolvedPrizeResult ? resolvedPrizeResult.outcomeType : "Prize";

        displayNode.innerText = definitiveWinnerRecord.gameId;

        document.getElementById("lottery-play-btn").disabled = true;
        document.getElementById("lottery-stop-btn").disabled = true;

        // INSTANT MODAL: the celebration (or No Prize notice) now fires on the very next
        // animation frame, the moment the winner + prize are resolved — it no longer waits on
        // the Firestore writes below, which are network round-trips and were the actual source
        // of the STOP -> modal lag.
        requestAnimationFrame(() => {
            if (resolvedOutcomeType === "No Prize") {
                launchNoPrizeDisplayOverlay(definitiveWinnerRecord, resolvedCarouselPrizeImage);
            } else {
                launchWinnerCelebrationDisplayOverlay(definitiveWinnerRecord, resolvedCarouselPrizeImage);
            }
            displayNode.innerText = "READY TO SPIN";
        });

        // State Migration (Grand Prize Archive Pipeline): if the resolved item came from the
        // finite "Grand Prizes" pool, atomically strip it out of the active drawing node and
        // push its full record into the permanent "Prize Archive" — run in the background so
        // it never blocks the celebration UI above. Custom Prizes are intentionally skipped:
        // they persist permanently as drawing variables regardless of outcomeType.
        if (resolvedPrizeResult && resolvedPrizeResult.source === "grand") {
            archiveGrandPrizeAtomically(resolvedPrizeResult.id);
        } else if (resolvedPrizeResult && resolvedPrizeResult.source === "custom" && resolvedOutcomeType !== "No Prize") {
            // Custom "Prize"-type items carry the same QTY stock system — decrement it on a
            // win (and auto-archive at 0), exactly like Grand Prizes. "No Prize" items are
            // permanent and are never decremented or archived.
            decrementCustomPrizeStockAtomically(resolvedPrizeResult.id);
        }
    } catch (winnerResolutionErr) {
        console.error("stopLotteryAlgorithm: winner resolution/display failed", winnerResolutionErr);
        displayNode.innerText = "READY TO SPIN";
        document.getElementById("lottery-play-btn").disabled = false;
        document.getElementById("lottery-stop-btn").disabled = true;
        isSpinning = false;
        isStopping = false;
        applyStartButtonLockState(); // Restores START unless the NO PRIZES lock is active
        await customAlert("Error", "Something went wrong while resolving the winner. Please try again.", "error");
        return;
    }

    // Controls stay locked (play-btn disabled, isSpinning/isStopping true) until the
    // user closes the result modal — reactivateLotteryControlsAfterDelay() then applies
    // the required 500ms cooldown. See closeWinnerCelebrationModal / closeNoPrizeCelebrationModal.

    // Firestore persistence below is untouched (same calls, same schema, same order) — it just
    // runs in the background now instead of blocking the celebration UI from appearing.
    if (window.FirebaseBridge) {
        const { db, doc, updateDoc, addDoc, collection } = window.FirebaseBridge;
        try {
            // Winner Archive Rule vs Non-Winner Retention Rule: a participant's ID is only
            // ever moved to the Archive when they land on an actual Prize outcome. A
            // "No Prize" / Try Again result must NEVER touch active_pool status — the
            // participant stays exactly as-is (still "approved") so they remain instantly
            // eligible for the very next spin instead of being removed from the pool.
            //
            // FIX (Winner History & Data Retention Logic): the winnerHistory / winners_log
            // writes below used to fire unconditionally for every outcome, including
            // "No Prize" / Try Again results — meaning non-winners were incorrectly getting
            // archived and surfaced on the Winner History list / main website winner board.
            // Both writes are now wrapped in the same Prize-only gate as the archive-status
            // update above, so ONLY an actual winning outcome is ever logged as a winner.
            if (resolvedOutcomeType !== "No Prize") {
                if (definitiveWinnerRecord.source === "submissions") {
                    await updateDoc(doc(db, "submissions", definitiveWinnerRecord.id), { status: "archived" });
                } else if (definitiveWinnerRecord.source === "participants") {
                    await updateDoc(doc(db, "participants", definitiveWinnerRecord.id), { status: "archived" });
                }

                // Unified winner schema — byte-for-byte compatible with what the Admin
                // Panel writes and what the Main Website reads:
                //   phoneNumber  -> canonical phone field (resolved from any source field)
                //   prizeImage   -> the exact random Grand Prizes Carousel image shown to the
                //                   winner in their own Congratulations popup (falls back to the
                //                   legacy "Latest Prize" doc, then the home prize image, only if
                //                   the carousel had no images loaded at win-time)
                //   prizeCaption -> current live prize caption text
                /* getAttribute (not .src): the .src property of an <img src=""> resolves to
                   the full page URL, which would get persisted as a broken prizeImage. */
                const resolvedPrizeImage = resolvedCarouselPrizeImage || livePrizeImageUrl ||
                    (document.getElementById("home-prize-image")?.getAttribute("src") || "");
                /* winnerHistory is PUBLIC — the Main Website renders it on its Winners tab,
                   so anyone can read every document in it. It therefore carries ONLY what
                   is safe to display publicly: name, Game ID, prize art and timing. The
                   winner's age and phone number deliberately do NOT appear here (they used
                   to, which published every winner's WhatsApp number to the open internet);
                   they are written to the admin-only winners_log below instead. The
                   Firestore rules enforce this shape, so a regression here fails loudly at
                   write time rather than silently leaking again. */
                await addDoc(collection(db, "winnerHistory"), {
                    name: definitiveWinnerRecord.name,
                    gameId: definitiveWinnerRecord.gameId,
                    prizeImage: resolvedPrizeImage,
                    prizeCaption: livePrizeCaption || "",
                    outcomeType: resolvedOutcomeType,
                    prizeSource: resolvedPrizeResult ? resolvedPrizeResult.source : null,
                    wonAt: new Date().getTime()
                });

                // Secure Winner Processing & Callback — the admin-only record. This is the
                // single place a winner's contact details are stored, and the Admin Panel
                // joins it back onto the Winner History table by Game ID.
                await addDoc(collection(db, "winners_log"), {
                    participantId: definitiveWinnerRecord.id,
                    source: definitiveWinnerRecord.source,
                    name: definitiveWinnerRecord.name,
                    age: resolveEntrantAge(definitiveWinnerRecord),
                    phone: resolvedWinnerPhone !== "N/A" ? resolvedWinnerPhone : null,
                    gameId: definitiveWinnerRecord.gameId,
                    weight: Number(definitiveWinnerRecord.weight) > 0 ? Number(definitiveWinnerRecord.weight) : 1,
                    // Recorded so the draw is auditable after the fact: what the prize's
                    // configured rate was, and its actual chance once the board was scaled.
                    prizeDropRate: resolvedPrizeResult ? (resolvedPrizeResult.dropRate ?? null) : null,
                    prizeEffectiveChance: resolvedPrizeResult ? (resolvedPrizeResult.effectiveChance ?? null) : null,
                    confirmedAt: new Date().getTime()
                });
            }
            // "No Prize" outcomes fall through to here with NO winnerHistory / winners_log
            // write and NO participant status change — they remain untouched, active
            // players in the pool, fully eligible for the next spin.

        } catch(err) { console.error(err); }
    }
}

function launchWinnerCelebrationDisplayOverlay(winnerObj, resolvedCarouselPrizeImage) {
    document.getElementById("win-card-name").innerText = winnerObj.name;
    document.getElementById("win-card-id").innerText = winnerObj.gameId;
    
    const detailsContainer = document.getElementById("winner-admin-sensitive-data");
    detailsContainer.classList.add("hidden");
    document.getElementById("show-more-btn").innerText = "Show More";
    // Age resolves through the same private-contact join as the phone number, so it still
    // displays for entries whose age now lives in submission_contacts rather than inline.
    const resolvedAge = resolveEntrantAge(winnerObj);
    document.getElementById("win-card-real-age").innerText =
        (resolvedAge !== null && resolvedAge !== "") ? resolvedAge : "N/A";
    document.getElementById("win-card-real-phone").innerText = resolvePhoneNumber(winnerObj);
    
    // Winner image sources from the live Grand Prizes Carousel (the prize currently
    // showcased/centered in the carousel) instead of the old "Latest Prizes" (livePrize) doc.
    // The value is passed in from stopLotteryAlgorithm(), resolved at the same instant as the
    // Firestore winnerHistory write, so this popup and the Main Website's winner popup always
    // show byte-for-byte the same image. Falls back to the legacy livePrize image, then a
    // transparent pixel, only if the carousel had no images loaded yet.
    const winImg = document.getElementById("winner-card-prize-image");
    winImg.classList.add('img-loading');
    const carouselPrizeImage = resolvedCarouselPrizeImage || (carouselInstance ? carouselInstance.getCenterImage() : "");
    /* getAttribute (not .src) — an empty src attribute reads back as the page URL via
       the .src property, which would render the whole page as a broken "prize image". */
    winImg.src = carouselPrizeImage || document.getElementById("home-prize-image").getAttribute("src") || "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

    document.getElementById("winner-modal-overlay").classList.remove("hidden");
    syncSystemChromeColor(SYSTEM_CHROME_COLORS.modal);
    triggerPremiumConfettiCascade();
}

window.toggleWinnerDetails = function() {
    const detailsContainer = document.getElementById("winner-admin-sensitive-data");
    const isHidden = detailsContainer.classList.contains("hidden");
    const toggleBtn = document.getElementById("show-more-btn");
    if (isHidden) {
        detailsContainer.classList.remove("hidden");
        toggleBtn.innerText = "Show Less";
    } else {
        detailsContainer.classList.add("hidden");
        toggleBtn.innerText = "Show More";
    }
}

// Button Cooldown & Delay Logic: fired from both result modals' CLOSE handlers.
// Instantly (already) hidden/disabled since STOP disabled the play button — this just
// enforces the required 500ms cooldown before START becomes clickable again, so a
// dismiss-tap can never bleed into an accidental re-trigger of the next spin.
function reactivateLotteryControlsAfterDelay() {
    setTimeout(() => {
        isSpinning = false;
        isStopping = false;
        applyStartButtonLockState(); // Restores START unless the NO PRIZES lock is active
    }, 500);
}

window.closeWinnerCelebrationModal = function() {
    document.getElementById("winner-modal-overlay").classList.add("hidden");
    syncSystemChromeColor(document.getElementById("admin-auth-overlay").classList.contains("hidden") ? SYSTEM_CHROME_COLORS.base : SYSTEM_CHROME_COLORS.auth);
    currentSelectedLotteryWinnerObj = null;
    reactivateLotteryControlsAfterDelay();
}

// No Prize Outcome Condition: intercepts the standard congratulations flow entirely —
// no image, no confetti, no "PRIZE GRANTED" tag — and instead surfaces the required
// empathetic fallback notice in a neutral layout distinct from the winning modal.
function launchNoPrizeDisplayOverlay(winnerObj, resolvedCustomPrizeImage) {
    document.getElementById("no-prize-card-name").innerText = winnerObj.name;
    document.getElementById("no-prize-card-id").innerText = winnerObj.gameId;

    // Dynamic asset binding: whenever the Admin Panel has a "No Prize" tagged Custom
    // Prize image configured, show it in the frame; otherwise fall back to the neutral
    // face icon so the layout never shows a broken/empty image box.
    const visualFrame = document.getElementById("no-prize-visual-frame");
    const fallbackIcon = document.getElementById("no-prize-fallback-icon");
    const cardImg = document.getElementById("no-prize-card-image");
    if (resolvedCustomPrizeImage) {
        cardImg.classList.add('img-loading');
        cardImg.src = resolvedCustomPrizeImage;
        visualFrame.classList.remove("hidden");
        fallbackIcon.classList.add("hidden");
    } else {
        visualFrame.classList.add("hidden");
        fallbackIcon.classList.remove("hidden");
    }

    document.getElementById("no-prize-modal-overlay").classList.remove("hidden");
    syncSystemChromeColor(SYSTEM_CHROME_COLORS.modal);
}

window.closeNoPrizeCelebrationModal = function() {
    document.getElementById("no-prize-modal-overlay").classList.add("hidden");
    syncSystemChromeColor(document.getElementById("admin-auth-overlay").classList.contains("hidden") ? SYSTEM_CHROME_COLORS.base : SYSTEM_CHROME_COLORS.auth);
    currentSelectedLotteryWinnerObj = null;
    reactivateLotteryControlsAfterDelay();
}

window.copyWinnerId = function() { copyToClipboardText(document.getElementById("win-card-id").innerText); }
window.copyWinnerPhone = function() { copyToClipboardText(document.getElementById("win-card-real-phone").innerText); }

window.copyToClipboardText = function(text) {
    if (!text || text === "READY TO SPIN") return;
    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).catch(() => fallbackCopyTextToClipboard(text));
    } else { fallbackCopyTextToClipboard(text); }
}

function fallbackCopyTextToClipboard(text) {
    let textArea = document.createElement("textarea");
    textArea.value = text;
    textArea.style.position = "fixed";
    textArea.style.opacity = "0";
    document.body.appendChild(textArea);
    textArea.select();
    try { document.execCommand('copy'); } catch (err) {}
    textArea.remove();
}

function triggerPremiumConfettiCascade() {
    // ADAPTIVE: confetti-js spawns real DOM/canvas particles every burst — on a 'low'
    // tier device this is one of the heaviest single moments on the whole site (it
    // lands at the exact same instant as the winner modal's pop-in animation and
    // backdrop-filter blur). Shortening the run and thinning particle count/burst
    // frequency keeps the celebration reading as generous confetti without dropping
    // frames on the modal animation that's competing for the same frame budget.
    const tier = PerfGovernor.tier;
    const scale = tier === PerfGovernor.TIERS.LOW ? 0.35 : (tier === PerfGovernor.TIERS.MID ? 0.7 : 1);
    const duration = (tier === PerfGovernor.TIERS.LOW ? 1.6 : 3) * 1000;
    const tickMs = tier === PerfGovernor.TIERS.LOW ? 400 : 250;
    const animationEnd = Date.now() + duration;
    const defaults = { startVelocity: 30, spread: 360, ticks: 60, zIndex: 3000 };
    function randomInRange(min, max) { return Math.random() * (max - min) + min; }
    const interval = setInterval(function() {
      const timeLeft = animationEnd - Date.now();
      if (timeLeft <= 0) return clearInterval(interval);
      const particleCount = 50 * (timeLeft / duration) * scale;
      confetti(Object.assign({}, defaults, { particleCount, origin: { x: randomInRange(0.1, 0.3), y: Math.random() - 0.2 } }));
      confetti(Object.assign({}, defaults, { particleCount, origin: { x: randomInRange(0.7, 0.9), y: Math.random() - 0.2 } }));
    }, tickMs);
}