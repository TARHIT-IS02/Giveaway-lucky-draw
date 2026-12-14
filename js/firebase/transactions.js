// ==========================================
// FIRESTORE ATOMIC TRANSACTIONS & PERSISTENCE
// ==========================================

import { resolveEntrantAge, resolvePhoneNumber } from "../utils/participant-utils.js";

export async function archiveGrandPrizeAtomically(prizeItemId, state, onLocalRefresh) {
    if (!window.FirebaseBridge || !window.FirebaseBridge.runTransaction || !prizeItemId) return;
    const { db, doc, collection, runTransaction } = window.FirebaseBridge;

    state.grandPrizeArchiveInFlight.add(prizeItemId);

    // Optimistic local mirror update
    state.grandPrizesLiveDocs = state.grandPrizesLiveDocs
        .map(it => it.id === prizeItemId ? { ...it, quantity: (typeof it.quantity === 'number' ? it.quantity : 1) - 1 } : it)
        .filter(it => typeof it.quantity !== 'number' || it.quantity > 0);
    state.grandPrizesCarouselUrls = state.grandPrizesLiveDocs.map(it => it.imageUrl).filter(Boolean);
    state.grandPrizesRawItems = state.grandPrizesRawItems
        .map(it => it.id === prizeItemId ? { ...it, quantity: (typeof it.quantity === 'number' ? it.quantity : 1) - 1 } : it);

    if (onLocalRefresh) onLocalRefresh();

    try {
        const activeRef = doc(db, "grand_prizes", prizeItemId);
        const archiveRef = doc(collection(db, "prize_archive"));
        await runTransaction(db, async (transaction) => {
            const snap = await transaction.get(activeRef);
            if (!snap.exists()) return;
            const data = snap.data();
            const currentQuantity = typeof data.quantity === 'number' ? data.quantity : 1;
            const remainingQuantity = currentQuantity - 1;

            if (remainingQuantity <= 0) {
                transaction.set(archiveRef, {
                    ...data,
                    quantity: 0,
                    originalId: prizeItemId,
                    outcomeType: "Prize",
                    archivedAt: Date.now()
                });
                transaction.delete(activeRef);
            } else {
                transaction.update(activeRef, { quantity: remainingQuantity });
            }
        });
    } catch (err) {
        console.error("Grand Prize stock transaction failed:", err);
    } finally {
        state.grandPrizeArchiveInFlight.delete(prizeItemId);
    }
}

export async function decrementCustomPrizeStockAtomically(prizeItemId, state) {
    if (!window.FirebaseBridge || !window.FirebaseBridge.runTransaction || !prizeItemId) return;
    const { db, doc, collection, runTransaction } = window.FirebaseBridge;

    state.customPrizeArchiveInFlight.add(prizeItemId);

    state.customPrizesLiveDocs = state.customPrizesLiveDocs
        .map(it => it.id === prizeItemId ? { ...it, quantity: (typeof it.quantity === 'number' ? it.quantity : 1) - 1 } : it)
        .filter(it => it.outcomeType === "No Prize" || typeof it.quantity !== 'number' || it.quantity > 0);

    try {
        const activeRef = doc(db, "custom_prizes", prizeItemId);
        const archiveRef = doc(collection(db, "prize_archive"));

        await runTransaction(db, async (transaction) => {
            const snap = await transaction.get(activeRef);
            if (!snap.exists()) return;
            const data = snap.data();
            if (data.outcomeType === "No Prize") return;
            const currentQuantity = typeof data.quantity === 'number' ? data.quantity : 1;
            const remainingQuantity = currentQuantity - 1;

            if (remainingQuantity <= 0) {
                // Delete carousel mirror inside the same atomic transaction
                if (data.syncedGrandPrizeId) {
                    const mirrorRef = doc(db, "grand_prizes", data.syncedGrandPrizeId);
                    transaction.delete(mirrorRef);
                }
                transaction.set(archiveRef, {
                    name: data.name || "Custom Prize",
                    imageUrl: data.imageUrl || "",
                    dropRate: typeof data.dropRate === 'number' ? data.dropRate : null,
                    quantity: 0,
                    outcomeType: data.outcomeType || "Prize",
                    origin: "custom_prizes",
                    originalId: prizeItemId,
                    archivedAt: Date.now()
                });
                transaction.delete(activeRef);
            } else {
                transaction.update(activeRef, { quantity: remainingQuantity });
            }
        });
    } catch (err) {
        console.error("Custom Prize stock transaction failed:", err);
    } finally {
        state.customPrizeArchiveInFlight.delete(prizeItemId);
    }
}

/**
 * Persists winner archive status (moving them out of active pool until manually
 * re-approved in Admin Panel), public winnerHistory, and private winners_log.
 * Only runs when resolvedOutcomeType !== "No Prize".
 */
export async function persistWinnerOutcome({
    winnerRecord,
    resolvedOutcomeType,
    resolvedPrizeResult,
    resolvedCarouselPrizeImage,
    livePrizeImageUrl,
    livePrizeCaption,
    submissionContactsMap
}) {
    if (!window.FirebaseBridge || resolvedOutcomeType === "No Prize") return;
    const { db, doc, updateDoc, addDoc, collection } = window.FirebaseBridge;

    try {
        if (winnerRecord.source === "submissions") {
            await updateDoc(doc(db, "submissions", winnerRecord.id), { status: "archived" });
        } else if (winnerRecord.source === "participants") {
            await updateDoc(doc(db, "participants", winnerRecord.id), { status: "archived" });
        }

        const resolvedPrizeImage = resolvedCarouselPrizeImage || livePrizeImageUrl ||
            (document.getElementById("home-prize-image")?.getAttribute("src") || "");

        await addDoc(collection(db, "winnerHistory"), {
            name: winnerRecord.name || "Player",
            gameId: winnerRecord.gameId,
            prizeImage: resolvedPrizeImage,
            prizeCaption: livePrizeCaption || "",
            outcomeType: resolvedOutcomeType,
            prizeSource: resolvedPrizeResult ? resolvedPrizeResult.source : null,
            wonAt: Date.now()
        });

        const resolvedPhone = resolvePhoneNumber(winnerRecord, submissionContactsMap);
        await addDoc(collection(db, "winners_log"), {
            participantId: winnerRecord.id,
            source: winnerRecord.source,
            name: winnerRecord.name || "Player",
            age: resolveEntrantAge(winnerRecord, submissionContactsMap),
            phone: resolvedPhone !== "N/A" ? resolvedPhone : null,
            gameId: winnerRecord.gameId,
            weight: Number(winnerRecord.weight) > 0 ? Number(winnerRecord.weight) : 1,
            prizeDropRate: resolvedPrizeResult ? (resolvedPrizeResult.dropRate ?? null) : null,
            prizeEffectiveChance: resolvedPrizeResult ? (resolvedPrizeResult.effectiveChance ?? null) : null,
            confirmedAt: Date.now()
        });
    } catch (err) {
        console.error("Failed to persist winner outcome:", err);
    }
}

/**
 * Writes an auditable draw record for every spin (both Prize and No Prize) so
 * fairness and 10%/90% distribution can be verified after the event.
 */
export async function recordDrawAuditLog({
    spinNumber,
    poolSize,
    winnerRecord,
    resolvedPrizeResult,
    strictFairMode
}) {
    if (!window.FirebaseBridge || !window.FirebaseBridge.addDoc) return;
    const { db, collection, addDoc } = window.FirebaseBridge;
    try {
        await addDoc(collection(db, "draw_audit_log"), {
            spinNumber,
            poolSize,
            selectedGameId: winnerRecord ? winnerRecord.gameId : null,
            selectedParticipantId: winnerRecord ? winnerRecord.id : null,
            strictFairMode: !!strictFairMode,
            outcomeType: resolvedPrizeResult ? resolvedPrizeResult.outcomeType : "No Prize",
            prizeSource: resolvedPrizeResult ? resolvedPrizeResult.source : null,
            configuredDropRate: resolvedPrizeResult ? (resolvedPrizeResult.dropRate ?? 0) : 0,
            effectiveChance: resolvedPrizeResult ? (resolvedPrizeResult.effectiveChance ?? 0) : 0,
            rollBasisPoints: resolvedPrizeResult ? (resolvedPrizeResult.rollBasisPoints ?? null) : null,
            warmupActive: !!(resolvedPrizeResult && resolvedPrizeResult.warmupActive),
            timestamp: Date.now()
        });
    } catch (err) {
        // Non-fatal: Firestore rules might not yet include draw_audit_log
    }
}
