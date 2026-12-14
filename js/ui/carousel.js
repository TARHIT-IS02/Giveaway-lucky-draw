// ==========================================
// SUPER-SMOOTH INFINITE CAROUSEL ENGINE (120FPS GPU-COMPOSITED, ZERO-JANK)
// ==========================================

import { CAROUSEL_PAUSE_DURATION } from "../config/constants.js";

const _preloadedCarouselImages = new Set();

export function preloadCarouselImages(urls, timeoutMs = 2500) {
    const toLoad = (Array.isArray(urls) ? urls : []).filter(u => u && !_preloadedCarouselImages.has(u));
    if (toLoad.length === 0) return Promise.resolve();

    const loaders = toLoad.map(url => new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
            _preloadedCarouselImages.add(url);
            if (typeof img.decode === 'function') {
                img.decode().catch(() => {}).finally(resolve);
            } else {
                resolve();
            }
        };
        img.onerror = () => resolve();
        img.src = url;
    }));
    const timeoutGuard = new Promise((resolve) => setTimeout(resolve, timeoutMs));
    return Promise.race([Promise.all(loaders), timeoutGuard]);
}

export class HighEndCarousel {
    constructor(id) {
        this.viewport = document.getElementById(id);
        if (!this.viewport) return;
        this.track = this.viewport.querySelector('.carousel-track');
        this.cards = [];
        this.numCards = 5;
        this.gap = 38;
        this.itemWidth = 170;
        this.currentImages = [];

        this.x = 0;
        this.targetX = 0;
        this.isDragging = false;
        this.startX = 0;
        this.dragStartX = 0;
        this.velocity = 0;
        this.lastMoveTime = 0;
        this.idleTime = 0;
        this.lastTime = performance.now();
        this.isVisible = true;
        this._rafLoop = (t) => this.loop(t);

        this.isAutoDrifting = false;
        this.ambientSmoothing = 6.5;
        this.manualSmoothing = 9.5;

        this.buildDOM(this.numCards);
        this.measure();
        this.bindEvents();

        // Track visibility without reading layout-forcing offsetParent inside rAF
        if (window.IntersectionObserver) {
            this.intersectionObserver = new IntersectionObserver((entries) => {
                if (entries[0]) this.isVisible = entries[0].isIntersecting;
            }, { threshold: 0 });
            this.intersectionObserver.observe(this.viewport);
        }

        window.addEventListener('resize', () => this.measure(), { passive: true });
        if (window.ResizeObserver) {
            this.resizeObserver = new ResizeObserver(() => this.measure());
            this.resizeObserver.observe(this.viewport);
        }

        requestAnimationFrame(this._rafLoop);
    }

    measure() {
        if (!this.viewport) return;
        const probe = document.createElement('div');
        probe.style.cssText = 'position:absolute;visibility:hidden;height:0;width:var(--carousel-gap);pointer-events:none;';
        this.viewport.appendChild(probe);
        const cssGap = probe.getBoundingClientRect().width;
        probe.remove();
        if (cssGap > 0) this.gap = cssGap;

        const firstCard = this.cards[0] && this.cards[0].el;
        if (firstCard) {
            const realWidth = firstCard.getBoundingClientRect().width;
            if (realWidth > 0) this.itemWidth = realWidth + this.gap;
        }
    }

    buildDOM(count) {
        this.track.innerHTML = '';
        this.cards = [];
        const frag = document.createDocumentFragment();
        for (let i = 0; i < count; i++) {
            const card = document.createElement('div');
            card.className = 'carousel-card';
            card.innerHTML = this.fallbackIconSVG();
            frag.appendChild(card);
            this.cards.push({ el: card, _tx: null, _sc: null, _op: null, _z: null });
        }
        this.track.appendChild(frag);
        requestAnimationFrame(() => this.measure());
    }

    fallbackIconSVG() {
        return `<svg viewBox="0 0 24 24" style="width:40%;height:40%;fill:rgba(255,255,255,0.15);"><path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>`;
    }

    setImages(urls) {
        const list = Array.isArray(urls) ? urls.filter(Boolean) : [];
        if (JSON.stringify(list) === JSON.stringify(this.currentImages)) return;

        this.currentImages = list;

        if (list.length === 0) {
            if (this.numCards !== 5) { this.numCards = 5; this.buildDOM(this.numCards); this.measure(); }
            for (let i = 0; i < this.cards.length; i++) {
                this.cards[i].el.innerHTML = this.fallbackIconSVG();
            }
            return;
        }

        const desiredNumCards = list.length === 1 ? 5 : list.length * Math.max(2, Math.ceil(6 / list.length));
        if (desiredNumCards !== this.numCards) {
            this.numCards = desiredNumCards;
            this.buildDOM(this.numCards);
            this.measure();
        }

        for (let i = 0; i < this.cards.length; i++) {
            const cardObj = this.cards[i];
            const url = list[i % list.length];
            const img = document.createElement('img');
            img.alt = 'Grand Prize';
            img.decoding = 'async';
            img.className = 'img-loading';
            img.addEventListener('load', () => img.classList.remove('img-loading'), { once: true });
            img.addEventListener('error', () => img.classList.remove('img-loading'), { once: true });
            img.src = url;
            cardObj.el.replaceChildren(img);
        }
    }

    getCenterImage() {
        if (!this.currentImages.length || this.itemWidth <= 0) return "";
        const centerIndex = Math.round(this.x / this.itemWidth);
        const cardIndex = ((centerIndex % this.numCards) + this.numCards) % this.numCards;
        return this.currentImages[cardIndex % this.currentImages.length];
    }

    bindEvents() {
        const getPointerX = (e) => {
            if (e.type.includes('mouse')) return e.pageX;
            return (e.touches && e.touches.length > 0) ? e.touches[0].pageX : null;
        };

        const startDrag = (e) => {
            const pointerX = getPointerX(e);
            if (pointerX === null) return;
            this.isDragging = true;
            this.targetX = this.x;
            this.isAutoDrifting = false;
            this.startX = pointerX;
            this.dragStartX = this.x;
            this.idleTime = 0;
            this.velocity = 0;
            this.lastMoveTime = performance.now();
            this.viewport.style.cursor = 'grabbing';
        };

        const moveDrag = (e) => {
            if (!this.isDragging) return;
            const currentX = getPointerX(e);
            if (currentX === null) return;
            const now = performance.now();
            const diff = currentX - this.startX;
            const prevTarget = this.targetX;
            this.targetX = this.dragStartX - diff;

            const dt = Math.max(now - this.lastMoveTime, 1);
            this.velocity = (this.targetX - prevTarget) / dt;
            this.lastMoveTime = now;
        };

        const endDrag = () => {
            if (!this.isDragging) return;
            this.isDragging = false;
            this.viewport.style.cursor = 'grab';
            this.targetX += this.velocity * 140;

            const safeWidth = this.itemWidth > 0 ? this.itemWidth : 170;
            const index = Math.round(this.targetX / safeWidth);
            this.targetX = index * safeWidth;
            this.idleTime = 0;
        };

        this.viewport.addEventListener('mousedown', startDrag, { passive: true });
        window.addEventListener('mousemove', moveDrag, { passive: true });
        window.addEventListener('mouseup', endDrag, { passive: true });

        this.viewport.addEventListener('touchstart', startDrag, { passive: true });
        window.addEventListener('touchmove', moveDrag, { passive: true });
        window.addEventListener('touchend', endDrag, { passive: true });
        window.addEventListener('touchcancel', endDrag, { passive: true });

        this.viewport.addEventListener('keydown', (e) => {
            if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
            e.preventDefault();
            this.isAutoDrifting = false;
            this.idleTime = 0;
            const safeWidth = this.itemWidth > 0 ? this.itemWidth : 170;
            const index = Math.round(this.targetX / safeWidth);
            this.targetX = (index + (e.key === 'ArrowRight' ? 1 : -1)) * safeWidth;
        });
    }

    loop(time) {
        const dt = Math.min((time - this.lastTime) / 1000, 0.05);
        this.lastTime = time;

        if (document.hidden || !this.isVisible || this.itemWidth <= 0) {
            requestAnimationFrame(this._rafLoop);
            return;
        }

        if (!this.isDragging && Math.abs(this.targetX - this.x) < 0.5) {
            this.idleTime += dt;
            if (this.idleTime >= CAROUSEL_PAUSE_DURATION) {
                this.idleTime = 0;
                const index = Math.round(this.targetX / this.itemWidth);
                this.targetX = (index + 1) * this.itemWidth;
                this.isAutoDrifting = true;
            }
        }

        if (this.isDragging) {
            this.x = this.targetX;
        } else {
            const smoothingRate = this.isAutoDrifting ? this.ambientSmoothing : this.manualSmoothing;
            const lerpFactor = 1 - Math.exp(-smoothingRate * dt);
            this.x += (this.targetX - this.x) * lerpFactor;
        }

        const totalWidth = this.numCards * this.itemWidth;
        const halfTotal = totalWidth * 0.5;
        const maxDist = this.itemWidth * 1.2;
        const invMaxDist = 1 / maxDist;
        const len = this.cards.length;

        for (let i = 0; i < len; i++) {
            const cardObj = this.cards[i];
            const pos = i * this.itemWidth - this.x;
            const wrapPos = ((pos + halfTotal) % totalWidth + totalWidth) % totalWidth - halfTotal;

            const absDist = wrapPos < 0 ? -wrapPos : wrapPos;
            const normalizedDist = absDist * invMaxDist > 1 ? 1 : absDist * invMaxDist;

            const scale = 1 - (normalizedDist * 0.25);
            const opacity = 1 - (normalizedDist * 0.6);
            const zIndex = Math.round(100 - absDist);

            const tx = Math.round(wrapPos * 100) / 100;
            const sc = Math.round(scale * 1000) / 1000;
            const op = Math.round(opacity * 1000) / 1000;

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
        }

        requestAnimationFrame(this._rafLoop);
    }
}
