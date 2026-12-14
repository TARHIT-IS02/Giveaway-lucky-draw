// ==========================================
// WINNER & NO-PRIZE CELEBRATION MODALS + CLIPBOARD
// ==========================================

import { SYSTEM_CHROME_COLORS } from "../config/constants.js";
import { PerfGovernor } from "../core/perf-governor.js";
import { resolveEntrantAge, resolvePhoneNumber } from "../utils/participant-utils.js";
import { syncSystemChromeColor } from "./alerts.js";

const TRANSPARENT_PIXEL = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

export function launchWinnerCelebrationDisplayOverlay(winnerObj, resolvedCarouselPrizeImage, submissionContactsMap, fallbackCarouselImg) {
    document.getElementById("win-card-name").innerText = winnerObj.name || "Player";
    document.getElementById("win-card-id").innerText = winnerObj.gameId || "N/A";

    const detailsContainer = document.getElementById("winner-admin-sensitive-data");
    detailsContainer.classList.add("hidden");
    document.getElementById("show-more-btn").innerText = "Show More";

    const resolvedAge = resolveEntrantAge(winnerObj, submissionContactsMap);
    document.getElementById("win-card-real-age").innerText =
        (resolvedAge !== null && resolvedAge !== "") ? resolvedAge : "N/A";
    document.getElementById("win-card-real-phone").innerText = resolvePhoneNumber(winnerObj, submissionContactsMap);

    const winImg = document.getElementById("winner-card-prize-image");
    winImg.classList.add('img-loading');
    const carouselPrizeImage = resolvedCarouselPrizeImage || fallbackCarouselImg || "";
    const homePrizeAttr = document.getElementById("home-prize-image")?.getAttribute("src") || "";
    winImg.src = carouselPrizeImage || homePrizeAttr || TRANSPARENT_PIXEL;

    document.getElementById("winner-modal-overlay").classList.remove("hidden");
    syncSystemChromeColor(SYSTEM_CHROME_COLORS.modal);
    triggerPremiumConfettiCascade();
}

export function launchNoPrizeDisplayOverlay(winnerObj, resolvedCustomPrizeImage) {
    document.getElementById("no-prize-card-name").innerText = winnerObj.name || "Player";
    document.getElementById("no-prize-card-id").innerText = winnerObj.gameId || "N/A";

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

export function toggleWinnerDetails() {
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

export function copyToClipboardText(text) {
    if (!text || text === "READY TO SPIN") return;
    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).catch(() => fallbackCopyTextToClipboard(text));
    } else {
        fallbackCopyTextToClipboard(text);
    }
}

function fallbackCopyTextToClipboard(text) {
    const textArea = document.createElement("textarea");
    textArea.value = text;
    textArea.style.position = "fixed";
    textArea.style.opacity = "0";
    document.body.appendChild(textArea);
    textArea.select();
    try { document.execCommand('copy'); } catch (err) {}
    textArea.remove();
}

export function triggerPremiumConfettiCascade() {
    if (typeof window.confetti !== 'function') return; // Safe guard when offline/blocked
    const tier = PerfGovernor.tier;
    const scale = tier === PerfGovernor.TIERS.LOW ? 0.35 : (tier === PerfGovernor.TIERS.MID ? 0.7 : 1);
    const duration = (tier === PerfGovernor.TIERS.LOW ? 1.6 : 3) * 1000;
    const tickMs = tier === PerfGovernor.TIERS.LOW ? 400 : 250;
    const animationEnd = Date.now() + duration;
    const defaults = { startVelocity: 30, spread: 360, ticks: 60, zIndex: 3000 };

    function randomInRange(min, max) { return Math.random() * (max - min) + min; }

    const interval = setInterval(() => {
        const timeLeft = animationEnd - Date.now();
        if (timeLeft <= 0) return clearInterval(interval);
        const particleCount = 50 * (timeLeft / duration) * scale;
        window.confetti(Object.assign({}, defaults, { particleCount, origin: { x: randomInRange(0.1, 0.3), y: Math.random() - 0.2 } }));
        window.confetti(Object.assign({}, defaults, { particleCount, origin: { x: randomInRange(0.7, 0.9), y: Math.random() - 0.2 } }));
    }, tickMs);
}
