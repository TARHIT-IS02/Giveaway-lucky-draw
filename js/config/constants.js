// ==========================================
// APPLICATION CONFIGURATION & CONSTANTS
// ==========================================

export const SYSTEM_CHROME_COLORS = {
    base: "#1A1A2E",
    auth: "#0F0F1A",
    modal: "#0C0C12"
};

export const CAROUSEL_PAUSE_DURATION = 1.0; // Seconds
export const SLOT_TICK_MS = 40; // ~25fps text roll inside rAF loop
export const POST_MODAL_COOLDOWN_MS = 500;

// Fairness & Anti-Early-Win Configuration
// Basis points: 100.00% = 10,000 bps (1% = 100 bps)
export const TOTAL_BASIS_POINTS = 10000;

// Default warmup spins before a Prize can drop ("প্রথমেই যাতে কেউ প্রাইজ না পায়").
// Can be overridden dynamically via Firestore `configuration/drawSettings` ({ warmupSpins, strictFairMode }).
export const DEFAULT_DRAW_SETTINGS = {
    warmupSpins: 3,       // First 3 spins are guaranteed "No Prize" warmup rounds
    strictFairMode: true  // Enforces 1:1 equal weight for every unique player in pool
};

export const SESSION_SPIN_COUNTER_KEY = "lds_session_spin_count";
