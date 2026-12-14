// ==========================================
// UNBIASED LUCKY DRAW & PRIZE RESOLUTION ENGINE
// ==========================================

import { TOTAL_BASIS_POINTS, DEFAULT_DRAW_SETTINGS } from "../config/constants.js";
import { cryptoRandomInt, secureFisherYatesShuffle } from "./rng.js";

/**
 * Picks a winner from `pool` with 100% unbiased CSPRNG.
 * When `strictFairMode` is true (default), every entrant has strictly equal 1:1 probability.
 * Otherwise, uses integer basis-point weights without floating-point drift.
 */
export function weightedRandomPick(pool, strictFairMode = DEFAULT_DRAW_SETTINGS.strictFairMode) {
    if (!Array.isArray(pool) || pool.length === 0) return null;

    const shuffledPool = secureFisherYatesShuffle(pool);

    if (strictFairMode) {
        const idx = cryptoRandomInt(shuffledPool.length);
        return shuffledPool[idx];
    }

    const scale = 1000;
    const weights = shuffledPool.map(p => {
        const raw = Number(p && p.weight);
        return (Number.isFinite(raw) && raw > 0) ? Math.max(1, Math.round(raw * scale)) : scale;
    });
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);
    if (totalWeight <= 0) return shuffledPool[cryptoRandomInt(shuffledPool.length)];

    let threshold = cryptoRandomInt(totalWeight);
    for (let i = 0; i < shuffledPool.length; i++) {
        if (threshold < weights[i]) return shuffledPool[i];
        threshold -= weights[i];
    }
    return shuffledPool[shuffledPool.length - 1];
}

export function normalizedDropRate(item) {
    const raw = Number(item && item.dropRate);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return Math.min(100, raw);
}

/**
 * Resolves the prize outcome using exact integer basis-points (0..10,000) and
 * enforces the Warmup Guard so early spins cannot immediately drop a Prize.
 */
export function resolvePrizeForDraw({
    grandPrizesLiveDocs,
    customPrizesLiveDocs,
    spinNumber = 1,
    warmupSpins = DEFAULT_DRAW_SETTINGS.warmupSpins
}) {
    const pool = [
        ...(grandPrizesLiveDocs || []).map(it => ({ ...it, __source: "grand" })),
        ...(customPrizesLiveDocs || []).map(it => ({ ...it, __source: "custom" }))
    ];

    const noPrizeVisual = (customPrizesLiveDocs || []).find(
        it => it.outcomeType === "No Prize" && it.imageUrl
    );
    const fallbackNoPrizeImage = noPrizeVisual ? noPrizeVisual.imageUrl : "";

    // Warmup Guard: Prevent front-loaded wins on the very first N spins
    if (warmupSpins > 0 && spinNumber <= warmupSpins) {
        return {
            id: noPrizeVisual ? noPrizeVisual.id : null,
            source: "warmup_guard",
            imageUrl: fallbackNoPrizeImage,
            outcomeType: "No Prize",
            dropRate: 0,
            effectiveChance: 0,
            rollBasisPoints: null,
            warmupActive: true
        };
    }

    if (pool.length === 0) {
        return {
            id: null,
            source: "empty_pool",
            imageUrl: fallbackNoPrizeImage,
            outcomeType: "No Prize",
            dropRate: 0,
            effectiveChance: 0,
            rollBasisPoints: null,
            warmupActive: false
        };
    }

    const rated = secureFisherYatesShuffle(pool)
        .map(it => ({ item: it, rate: normalizedDropRate(it) }))
        .filter(entry => entry.rate > 0);

    // Fix: Never default to a 100% "Prize" win when no items have dropRate > 0
    if (rated.length === 0) {
        return {
            id: null,
            source: "unrated_pool",
            imageUrl: fallbackNoPrizeImage,
            outcomeType: "No Prize",
            dropRate: 0,
            effectiveChance: 0,
            rollBasisPoints: null,
            warmupActive: false
        };
    }

    const configuredTotal = rated.reduce((sum, entry) => sum + entry.rate, 0);
    const scale = configuredTotal > 100 ? (100 / configuredTotal) : 1;

    // Exact integer basis points in [0, 10000)
    const rollBps = cryptoRandomInt(TOTAL_BASIS_POINTS);
    let cursorBps = 0;

    for (const entry of rated) {
        const effectivePercent = entry.rate * scale;
        const sliceBps = Math.round(effectivePercent * 100);
        cursorBps += sliceBps;

        if (rollBps < cursorBps) {
            const picked = entry.item;
            const outcomeType = picked.__source === "grand"
                ? "Prize"
                : (picked.outcomeType === "No Prize" ? "No Prize" : "Prize");
            return {
                id: picked.id,
                source: picked.__source,
                imageUrl: picked.imageUrl || (outcomeType === "No Prize" ? fallbackNoPrizeImage : ""),
                outcomeType,
                dropRate: entry.rate,
                effectiveChance: Number(effectivePercent.toFixed(4)),
                rollBasisPoints: rollBps,
                warmupActive: false
            };
        }
    }

    // Unallocated remainder -> genuine No Prize outcome
    return {
        id: null,
        source: "unallocated",
        imageUrl: fallbackNoPrizeImage,
        outcomeType: "No Prize",
        dropRate: Math.max(0, Number((100 - configuredTotal).toFixed(4))),
        effectiveChance: Math.max(0, Number((100 - configuredTotal).toFixed(4))),
        rollBasisPoints: rollBps,
        warmupActive: false
    };
}
