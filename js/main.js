// ==========================================
// LUCKY DRAW EVENT STUDIO — MAIN ORCHESTRATOR
// ==========================================

import {
    SYSTEM_CHROME_COLORS,
    SLOT_TICK_MS,
    POST_MODAL_COOLDOWN_MS,
    DEFAULT_DRAW_SETTINGS,
    SESSION_SPIN_COUNTER_KEY
} from "./config/constants.js";
import { cryptoRandomInt, secureFisherYatesShuffle } from "./core/rng.js";
import { weightedRandomPick, resolvePrizeForDraw } from "./core/draw-engine.js";
import { buildFairParticipantPool } from "./utils/participant-utils.js";
import { customAlert, syncSystemChromeColor } from "./ui/alerts.js";
import { HighEndCarousel, preloadCarouselImages } from "./ui/carousel.js";
import {
    launchWinnerCelebrationDisplayOverlay,
    launchNoPrizeDisplayOverlay,
    toggleWinnerDetails,
    copyToClipboardText
} from "./ui/modals.js";
import {
    togglePasswordVisibility,
    verifyAdminGatewayCredentials
} from "./ui/auth-ui.js";
import { initializeLiveStreams, teardownLiveStreams } from "./firebase/streams.js";
import {
    archiveGrandPrizeAtomically,
    decrementCustomPrizeStockAtomically,
    persistWinnerOutcome,
    recordDrawAuditLog
} from "./firebase/transactions.js";

// Register Service Worker
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('sw.js').catch(() => {});
    });
}

// Application State
const state = {
    activeFirestoreSubmissionsSnapshot: [],
    activeFirestoreParticipantsSnapshot: [],
    submissionContactsMap: Object.create(null),
    grandPrizesLiveDocs: [],
    customPrizesLiveDocs: [],
    grandPrizesRawItems: [],
    grandPrizesCarouselUrls: [],
    endPrizesLiveUrls: [],
    grandPrizeArchiveInFlight: new Set(),
    customPrizeArchiveInFlight: new Set(),
    archivedInFlightIds: new Set(),
    liveStreamsUnsubscribers: [],
    livePrizeImageUrl: "",
    livePrizeCaption: "",
    drawSettings: { ...DEFAULT_DRAW_SETTINGS },
    spinCount: Number(sessionStorage.getItem(SESSION_SPIN_COUNTER_KEY) || 0) || 0,
    isPrizePoolEmpty: false,
    isSpinning: false,
    isStopping: false,
    pendingPersistencePromise: null,
    carouselUpdateSeq: 0
};

let carouselInstance = null;
let slotMachineAnimationTimer = null;

window.addEventListener('DOMContentLoaded', () => {
    carouselInstance = new HighEndCarousel('infinite-carousel');

    // Allow pressing Enter inside original email/password inputs to log in
    const emailInput = document.getElementById("auth-email");
    const passInput = document.getElementById("auth-password");
    const onEnterKey = (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            verifyAdminGatewayCredentials();
        }
    };
    if (emailInput) emailInput.addEventListener("keydown", onEnterKey);
    if (passInput) passInput.addEventListener("keydown", onEnterKey);
});

function computePrizeListTotal(items) {
    return items
        .filter(it => it.imageUrl && !it.syncedFromCustomPrize)
        .reduce((sum, it) => sum + (typeof it.quantity === 'number' ? it.quantity : 1), 0);
}

function updatePrizeListDisplay(total) {
    const safeTotal = Math.max(0, total);
    const textEl = document.getElementById("prize-list-status-text");
    if (!textEl) return;
    textEl.innerText = `PR: ${safeTotal < 10 ? `0${safeTotal}` : safeTotal}`;
}

function hasDrawablePrizes() {
    const hasGrand = state.grandPrizesLiveDocs.length > 0;
    const hasCustomPrize = state.customPrizesLiveDocs.some(it => it.outcomeType !== "No Prize");
    return hasGrand || hasCustomPrize;
}

function applyStartButtonLockState() {
    const playBtn = document.getElementById("lottery-play-btn");
    if (!playBtn) return;
    if (state.isPrizePoolEmpty) {
        playBtn.disabled = true;
    } else if (!state.isSpinning) {
        playBtn.disabled = false;
    }
}

function updatePrizeHeaderPill() {
    const pillEl = document.getElementById("grand-prizes-pill");
    const pillTextEl = document.getElementById("grand-prizes-pill-text");
    if (!pillEl || !pillTextEl) return;

    if (hasDrawablePrizes()) {
        pillEl.classList.remove("no-prizes-state");
        pillTextEl.innerText = "GRAND PRIZES";
        state.isPrizePoolEmpty = false;
    } else {
        pillEl.classList.add("no-prizes-state");
        pillTextEl.innerText = "NO PRIZES";
        state.isPrizePoolEmpty = true;
    }
    applyStartButtonLockState();
}

function refreshCarouselImages() {
    if (!carouselInstance) return;
    const urls = state.grandPrizesCarouselUrls.length > 0
        ? state.grandPrizesCarouselUrls
        : state.endPrizesLiveUrls;

    updatePrizeHeaderPill();
    updatePrizeListDisplay(computePrizeListTotal(state.grandPrizesRawItems));

    const seq = ++state.carouselUpdateSeq;
    preloadCarouselImages(urls).then(() => {
        if (seq !== state.carouselUpdateSeq) return;
        carouselInstance.setImages(urls);
    });
}

// Auth Session Gate
if (window.FirebaseBridge && window.FirebaseBridge.auth && window.FirebaseBridge.onAuthStateChanged) {
    window.FirebaseBridge.onAuthStateChanged(window.FirebaseBridge.auth, (user) => {
        const authOverlay = document.getElementById("admin-auth-overlay");
        const panelView = document.getElementById("admin-panel-view");

        if (user) {
            authOverlay.classList.add("hidden");
            panelView.classList.remove("hidden");
            syncSystemChromeColor(SYSTEM_CHROME_COLORS.base);
            initializeLiveStreams(state, {
                onPrizePoolUpdated: refreshCarouselImages,
                onCarouselRefreshOnly: refreshCarouselImages
            });
        } else {
            panelView.classList.add("hidden");
            authOverlay.classList.remove("hidden");
            syncSystemChromeColor(SYSTEM_CHROME_COLORS.auth);
            teardownLiveStreams(state);
        }
    });
}

function startLotteryAlgorithm() {
    if (state.isSpinning || state.isStopping) return;
    if (state.isPrizePoolEmpty) return;

    const approvedPool = buildFairParticipantPool(
        state.activeFirestoreSubmissionsSnapshot,
        state.activeFirestoreParticipantsSnapshot,
        state.archivedInFlightIds
    );

    if (approvedPool.length === 0) {
        customAlert("Operation Halted", "No approved players found in database records.", "error");
        return;
    }

    state.isSpinning = true;
    document.getElementById("lottery-play-btn").disabled = true;
    document.getElementById("lottery-stop-btn").disabled = false;

    const displayNode = document.getElementById("slot-id-rolling-box");
    displayNode.classList.add("motion-blur");

    const marqueePool = secureFisherYatesShuffle(approvedPool);
    let lastTick = performance.now();

    const slotAnimationTick = (now) => {
        if (!state.isSpinning) return;
        if (now - lastTick >= SLOT_TICK_MS) {
            lastTick = now;
            const dummyIndex = cryptoRandomInt(marqueePool.length);
            displayNode.textContent = marqueePool[dummyIndex].gameId;
        }
        slotMachineAnimationTimer = requestAnimationFrame(slotAnimationTick);
    };

    slotMachineAnimationTimer = requestAnimationFrame(slotAnimationTick);
}

async function stopLotteryAlgorithm() {
    if (!state.isSpinning || state.isStopping) return;
    state.isStopping = true;
    cancelAnimationFrame(slotMachineAnimationTimer);

    const displayNode = document.getElementById("slot-id-rolling-box");
    displayNode.classList.remove("motion-blur");

    const approvedPool = buildFairParticipantPool(
        state.activeFirestoreSubmissionsSnapshot,
        state.activeFirestoreParticipantsSnapshot,
        state.archivedInFlightIds
    );

    const definitiveWinnerRecord = weightedRandomPick(
        approvedPool,
        state.drawSettings.strictFairMode
    );

    if (!definitiveWinnerRecord) {
        displayNode.innerText = "READY TO SPIN";
        document.getElementById("lottery-stop-btn").disabled = true;
        state.isSpinning = false;
        state.isStopping = false;
        applyStartButtonLockState();
        await customAlert("No Players", "No approved players remain in the pool to pick a winner from.", "error");
        return;
    }

    state.spinCount += 1;
    sessionStorage.setItem(SESSION_SPIN_COUNTER_KEY, String(state.spinCount));

    let resolvedPrizeResult, resolvedCarouselPrizeImage, resolvedOutcomeType;
    try {
        resolvedPrizeResult = resolvePrizeForDraw({
            grandPrizesLiveDocs: state.grandPrizesLiveDocs,
            customPrizesLiveDocs: state.customPrizesLiveDocs,
            spinNumber: state.spinCount,
            warmupSpins: state.drawSettings.warmupSpins
        });

        resolvedOutcomeType = resolvedPrizeResult ? resolvedPrizeResult.outcomeType : "No Prize";
        resolvedCarouselPrizeImage = (resolvedPrizeResult && resolvedPrizeResult.imageUrl)
            ? resolvedPrizeResult.imageUrl
            : (resolvedOutcomeType === "Prize" && carouselInstance ? carouselInstance.getCenterImage() : "");

        displayNode.innerText = definitiveWinnerRecord.gameId;
        document.getElementById("lottery-play-btn").disabled = true;
        document.getElementById("lottery-stop-btn").disabled = true;

        if (resolvedOutcomeType !== "No Prize") {
            state.archivedInFlightIds.add(definitiveWinnerRecord.id);
        }

        requestAnimationFrame(() => {
            if (resolvedOutcomeType === "No Prize") {
                launchNoPrizeDisplayOverlay(definitiveWinnerRecord, resolvedCarouselPrizeImage);
            } else {
                const fallbackImg = carouselInstance ? carouselInstance.getCenterImage() : "";
                launchWinnerCelebrationDisplayOverlay(
                    definitiveWinnerRecord,
                    resolvedCarouselPrizeImage,
                    state.submissionContactsMap,
                    fallbackImg
                );
            }
            displayNode.innerText = "READY TO SPIN";
        });
    } catch (err) {
        console.error("stopLotteryAlgorithm failed:", err);
        displayNode.innerText = "READY TO SPIN";
        document.getElementById("lottery-stop-btn").disabled = true;
        state.isSpinning = false;
        state.isStopping = false;
        applyStartButtonLockState();
        await customAlert("Error", "Something went wrong while resolving the winner. Please try again.", "error");
        return;
    }

    const persistenceTasks = [];

    if (resolvedPrizeResult && resolvedPrizeResult.source === "grand") {
        persistenceTasks.push(archiveGrandPrizeAtomically(resolvedPrizeResult.id, state, refreshCarouselImages));
    } else if (resolvedPrizeResult && resolvedPrizeResult.source === "custom" && resolvedOutcomeType !== "No Prize") {
        persistenceTasks.push(decrementCustomPrizeStockAtomically(resolvedPrizeResult.id, state));
    }

    if (resolvedOutcomeType !== "No Prize") {
        persistenceTasks.push(persistWinnerOutcome({
            winnerRecord: definitiveWinnerRecord,
            resolvedOutcomeType,
            resolvedPrizeResult,
            resolvedCarouselPrizeImage,
            livePrizeImageUrl: state.livePrizeImageUrl,
            livePrizeCaption: state.livePrizeCaption,
            submissionContactsMap: state.submissionContactsMap
        }));
    }

    persistenceTasks.push(recordDrawAuditLog({
        spinNumber: state.spinCount,
        poolSize: approvedPool.length,
        winnerRecord: definitiveWinnerRecord,
        resolvedPrizeResult,
        strictFairMode: state.drawSettings.strictFairMode
    }));

    state.pendingPersistencePromise = Promise.allSettled(persistenceTasks);
}

async function reactivateLotteryControlsAfterDelay() {
    if (state.pendingPersistencePromise) {
        await state.pendingPersistencePromise;
        state.pendingPersistencePromise = null;
    }
    setTimeout(() => {
        state.isSpinning = false;
        state.isStopping = false;
        applyStartButtonLockState();
    }, POST_MODAL_COOLDOWN_MS);
}

function closeWinnerCelebrationModal() {
    document.getElementById("winner-modal-overlay").classList.add("hidden");
    const isAuthHidden = document.getElementById("admin-auth-overlay").classList.contains("hidden");
    syncSystemChromeColor(isAuthHidden ? SYSTEM_CHROME_COLORS.base : SYSTEM_CHROME_COLORS.auth);
    reactivateLotteryControlsAfterDelay();
}

function closeNoPrizeCelebrationModal() {
    document.getElementById("no-prize-modal-overlay").classList.add("hidden");
    const isAuthHidden = document.getElementById("admin-auth-overlay").classList.contains("hidden");
    syncSystemChromeColor(isAuthHidden ? SYSTEM_CHROME_COLORS.base : SYSTEM_CHROME_COLORS.auth);
    reactivateLotteryControlsAfterDelay();
}

window.customAlert = customAlert;
window.togglePasswordVisibility = togglePasswordVisibility;
window.verifyAdminGatewayCredentials = verifyAdminGatewayCredentials;
window.startLotteryAlgorithm = startLotteryAlgorithm;
window.stopLotteryAlgorithm = stopLotteryAlgorithm;
window.toggleWinnerDetails = toggleWinnerDetails;
window.closeWinnerCelebrationModal = closeWinnerCelebrationModal;
window.closeNoPrizeCelebrationModal = closeNoPrizeCelebrationModal;
window.copyWinnerId = () => copyToClipboardText(document.getElementById("win-card-id").innerText);
window.copyWinnerPhone = () => copyToClipboardText(document.getElementById("win-card-real-phone").innerText);
