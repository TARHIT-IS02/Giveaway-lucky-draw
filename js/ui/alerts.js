// ==========================================
// CUSTOM ALERT MODAL & SYSTEM CHROME SYNC
// ==========================================

import { SYSTEM_CHROME_COLORS } from "../config/constants.js";

let themeColorMetaEl = document.querySelector('meta[name="theme-color"]');

export function syncSystemChromeColor(hex) {
    if (!themeColorMetaEl) {
        themeColorMetaEl = document.createElement('meta');
        themeColorMetaEl.name = 'theme-color';
        document.head.appendChild(themeColorMetaEl);
    }
    themeColorMetaEl.setAttribute('content', hex);
}

syncSystemChromeColor(SYSTEM_CHROME_COLORS.base);

export function customAlert(title, message, type = 'info') {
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

        const fill = type === 'error' ? '#FF3B30' : '#00A8FF';
        iconEl.innerHTML = `<svg viewBox="0 0 24 24" width="48" height="48" fill="${fill}"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>`;

        btnContainer.innerHTML = `<button type="button" class="btn btn-secondary-soft btn-sm" id="popup-ok-btn" style="width:100%">UNDERSTOOD</button>`;
        overlay.classList.remove("hidden");

        document.getElementById("popup-ok-btn").onclick = () => {
            overlay.classList.add("hidden");
            resolve();
        };
    });
}
