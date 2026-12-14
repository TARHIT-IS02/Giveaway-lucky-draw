// ==========================================
// PARTICIPANT POOL & CONTACT RESOLUTION UTILS
// ==========================================

/**
 * Merges approved submissions and participants, deduplicating by normalized gameId
 * and excluding any IDs currently in archivedInFlightIds.
 */
export function buildFairParticipantPool(submissionsSnapshot, participantsSnapshot, archivedInFlightIds) {
    const approvedSubmissions = (submissionsSnapshot || []).filter(
        u => u && u.status === "approved" && u.gameId
    );
    const approvedParticipants = (participantsSnapshot || []).filter(
        u => u && (u.status === "approved" || u.status === undefined || u.status === null) && u.gameId
    );

    const combined = [...approvedSubmissions, ...approvedParticipants];
    const seenGameIds = new Set();
    const deduped = [];

    for (const entrant of combined) {
        if (archivedInFlightIds && archivedInFlightIds.has(entrant.id)) continue;
        const normId = String(entrant.gameId).trim().toLowerCase();
        if (!normId || seenGameIds.has(normId)) continue;
        seenGameIds.add(normId);
        deduped.push(entrant);
    }

    return deduped;
}

export function resolvePhoneNumber(record, submissionContactsMap) {
    if (!record) return "N/A";
    const priv = submissionContactsMap ? submissionContactsMap[record.id] : null;
    if (priv && priv.phoneNumber && String(priv.phoneNumber).trim() !== "") return priv.phoneNumber;

    const candidates = [
        record.phone, record.phoneNumber, record.phone_number,
        record.mobile, record.mobileNumber, record.mobile_number,
        record.contact, record.contactNumber, record.contact_number,
        record.whatsapp, record.whatsappNumber, record.tel, record.telephone
    ];
    const found = candidates.find(v => v !== undefined && v !== null && String(v).trim() !== "");
    return found !== undefined ? found : "N/A";
}

export function resolveEntrantAge(record, submissionContactsMap) {
    if (!record) return null;
    const priv = submissionContactsMap ? submissionContactsMap[record.id] : null;
    if (priv && priv.age !== undefined && priv.age !== null) return priv.age;
    return (record.age !== undefined && record.age !== null) ? record.age : null;
}
