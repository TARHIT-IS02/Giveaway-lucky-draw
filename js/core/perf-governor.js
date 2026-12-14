// ==========================================
// ADAPTIVE PERFORMANCE GOVERNOR
// ==========================================

export const PerfGovernor = (() => {
    const TIERS = { HIGH: 'high', MID: 'mid', LOW: 'low' };
    let tier = TIERS.HIGH;
    const listeners = new Set();

    function classifyStatic() {
        const cores = navigator.hardwareConcurrency || 4;
        const mem = navigator.deviceMemory || 4;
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

    function measureRealFrameRate(sampleFrames = 50) {
        const samples = [];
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
            const median = samples[Math.floor(samples.length / 2)] || 16.67;
            const impliedFps = 1000 / median;

            let measured;
            if (impliedFps >= 100) measured = TIERS.HIGH;
            else if (impliedFps >= 50) measured = TIERS.MID;
            else measured = TIERS.LOW;

            const rank = { [TIERS.LOW]: 0, [TIERS.MID]: 1, [TIERS.HIGH]: 2 };
            if (rank[measured] < rank[tier]) setTier(measured);
        }
        requestAnimationFrame(tick);
    }

    function init() {
        setTier(classifyStatic());
        document.documentElement.setAttribute('data-perf', tier);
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
