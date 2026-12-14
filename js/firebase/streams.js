// ==========================================
// FIRESTORE REALTIME STREAMS MANAGER
// ==========================================

import { DEFAULT_DRAW_SETTINGS } from "../config/constants.js";

export function initializeLiveStreams(state, callbacks) {
    if (!window.FirebaseBridge || state.liveStreamsUnsubscribers.length > 0) return;

    const { db, doc, collection, query, onSnapshot } = window.FirebaseBridge;
    const unsubs = [];

    // 1. Live Prize Caption / Fallback Image
    unsubs.push(onSnapshot(doc(db, "configuration", "livePrize"), (docSnapshot) => {
        if (docSnapshot.exists()) {
            const d = docSnapshot.data();
            const isRealImage = d.imageUrl && d.imageUrl.indexOf("data:image/gif;base64") === -1;
            state.livePrizeImageUrl = isRealImage ? d.imageUrl : "";
            const holderImg = document.getElementById("home-prize-image");
            if (holderImg) {
                if (isRealImage) holderImg.src = d.imageUrl;
                else holderImg.removeAttribute("src");
            }
            state.livePrizeCaption = d.caption || "";
        }
    }, (err) => console.error("livePrize stream error:", err)));

    // 2. Optional Admin Draw Settings (warmupSpins, strictFairMode)
    unsubs.push(onSnapshot(doc(db, "configuration", "drawSettings"), (docSnapshot) => {
        if (docSnapshot.exists()) {
            const d = docSnapshot.data();
            state.drawSettings = {
                warmupSpins: (typeof d.warmupSpins === "number" && d.warmupSpins >= 0)
                    ? Math.floor(d.warmupSpins)
                    : DEFAULT_DRAW_SETTINGS.warmupSpins,
                strictFairMode: typeof d.strictFairMode === "boolean"
                    ? d.strictFairMode
                    : DEFAULT_DRAW_SETTINGS.strictFairMode
            };
        }
    }, () => {
        // Optional doc; ignore permission/missing errors silently
    }));

    // 3. Grand Prizes Collection
    unsubs.push(onSnapshot(query(collection(db, "grand_prizes")), (querySnapshot) => {
        const items = [];
        querySnapshot.forEach(d => items.push({ id: d.id, ...d.data() }));
        items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

        state.grandPrizesRawItems = items;
        state.grandPrizesLiveDocs = items.filter(it =>
            it.imageUrl &&
            !it.syncedFromCustomPrize &&
            !state.grandPrizeArchiveInFlight.has(it.id) &&
            (typeof it.quantity !== 'number' || it.quantity > 0)
        );
        state.grandPrizesCarouselUrls = items
            .filter(it => it.imageUrl && (typeof it.quantity !== 'number' || it.quantity > 0))
            .map(it => it.imageUrl);

        callbacks.onPrizePoolUpdated();
    }, (err) => console.error("grand_prizes stream error:", err)));

    // 4. Custom Prizes Collection
    unsubs.push(onSnapshot(query(collection(db, "custom_prizes")), (querySnapshot) => {
        const items = [];
        querySnapshot.forEach(d => items.push({ id: d.id, ...d.data() }));

        state.customPrizesLiveDocs = items.filter(it =>
            it.imageUrl &&
            !state.customPrizeArchiveInFlight.has(it.id) &&
            (it.outcomeType === "No Prize" || typeof it.quantity !== 'number' || it.quantity > 0)
        );
        callbacks.onPrizePoolUpdated();
    }, (err) => console.error("custom_prizes stream error:", err)));

    // 5. End Prizes Fallback Gallery
    unsubs.push(onSnapshot(query(collection(db, "end_prizes")), (querySnapshot) => {
        const items = [];
        querySnapshot.forEach(d => items.push({ id: d.id, ...d.data() }));
        items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        state.endPrizesLiveUrls = items.map(it => it.imageUrl).filter(Boolean);
        callbacks.onCarouselRefreshOnly();
    }, (err) => console.error("end_prizes stream error:", err)));

    // 6. Submissions Pool
    unsubs.push(onSnapshot(query(collection(db, "submissions")), (querySnapshot) => {
        const list = [];
        querySnapshot.forEach(d => {
            const data = d.data();
            // If Admin manually re-approved this player, clear any in-flight archive lock
            if (data.status === "approved") {
                state.archivedInFlightIds.delete(d.id);
            }
            if (data.status !== "archived") {
                list.push({ id: d.id, source: "submissions", ...data });
            }
        });
        state.activeFirestoreSubmissionsSnapshot = list;
    }, (err) => console.error("submissions stream error:", err)));

    // 7. Private Submission Contacts
    unsubs.push(onSnapshot(query(collection(db, "submission_contacts")), (querySnapshot) => {
        const next = Object.create(null);
        querySnapshot.forEach(d => { next[d.id] = d.data(); });
        state.submissionContactsMap = next;
    }, (err) => console.error("submission_contacts stream error:", err)));

    // 8. Dedicated Participants Pool
    unsubs.push(onSnapshot(query(collection(db, "participants")), (querySnapshot) => {
        const list = [];
        querySnapshot.forEach(d => {
            const data = d.data();
            const status = data.status;
            if (status === "approved" || !status) {
                state.archivedInFlightIds.delete(d.id);
            }
            if (status !== "archived" && status !== "removed" && status !== "disqualified") {
                list.push({ id: d.id, source: "participants", ...data });
            }
        });
        state.activeFirestoreParticipantsSnapshot = list;
    }, (err) => console.error("participants stream error:", err)));

    state.liveStreamsUnsubscribers = unsubs;
}

export function teardownLiveStreams(state) {
    if (!Array.isArray(state.liveStreamsUnsubscribers)) return;
    state.liveStreamsUnsubscribers.forEach(unsub => {
        try { if (typeof unsub === "function") unsub(); } catch (e) {}
    });
    state.liveStreamsUnsubscribers = [];
}
