// ==========================================
// CRYPTOGRAPHICALLY SECURE UNBIASED RNG
// Uses Web Crypto API + Rejection Sampling (zero modulo bias, zero float drift)
// ==========================================

const UINT32_MAX_PLUS_ONE = 4294967296; // 2^32

/**
 * Returns a uniformly distributed random integer in [0, maxExclusive).
 * Uses rejection sampling over Uint32Array to eliminate modulo bias completely.
 */
export function cryptoRandomInt(maxExclusive) {
    const max = Math.floor(Number(maxExclusive));
    if (!Number.isFinite(max) || max <= 0) {
        throw new RangeError(`cryptoRandomInt: maxExclusive must be > 0, got ${maxExclusive}`);
    }
    if (max === 1) return 0;

    if (max > UINT32_MAX_PLUS_ONE) {
        throw new RangeError(`cryptoRandomInt: maxExclusive exceeds 2^32 (${max})`);
    }

    const limit = Math.floor(UINT32_MAX_PLUS_ONE / max) * max;
    const buf = new Uint32Array(1);
    while (true) {
        window.crypto.getRandomValues(buf);
        if (buf[0] < limit) {
            return buf[0] % max;
        }
    }
}

/**
 * Cryptographically unbiased Fisher-Yates shuffle.
 */
export function secureFisherYatesShuffle(arr) {
    const a = Array.isArray(arr) ? [...arr] : [];
    for (let i = a.length - 1; i > 0; i--) {
        const j = cryptoRandomInt(i + 1);
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}
