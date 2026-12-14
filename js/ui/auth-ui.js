// ==========================================
// ADMIN AUTHENTICATION GATEWAY UI
// ==========================================

import { customAlert } from "./alerts.js";

let isVerifyingAdminGateway = false;

export function togglePasswordVisibility() {
    const pwd = document.getElementById("auth-password");
    const iconOpen = document.getElementById("eye-icon-open");
    const iconClosed = document.getElementById("eye-icon-closed");
    if (pwd.type === "password") {
        pwd.type = "text";
        iconClosed.classList.add("hidden");
        iconOpen.classList.remove("hidden");
    } else {
        pwd.type = "password";
        iconOpen.classList.add("hidden");
        iconClosed.classList.remove("hidden");
    }
}

export async function verifyAdminGatewayCredentials() {
    if (isVerifyingAdminGateway) return;
    const email = document.getElementById("auth-email").value.trim();
    const pass = document.getElementById("auth-password").value;

    if (!window.FirebaseBridge || !window.FirebaseBridge.auth) return;

    const submitBtn = document.getElementById("auth-login-submit-btn");
    isVerifyingAdminGateway = true;
    if (submitBtn) submitBtn.disabled = true;

    try {
        await window.FirebaseBridge.setPersistence(
            window.FirebaseBridge.auth,
            window.FirebaseBridge.browserSessionPersistence
        );
        await window.FirebaseBridge.signInWithEmailAndPassword(
            window.FirebaseBridge.auth,
            email,
            pass
        );
    } catch (error) {
        const code = error && error.code ? error.code : "";
        let msg = "INVALID GATEWAY AUTHORIZATION SIGNATURE.";
        if (code === "auth/too-many-requests") {
            msg = "TOO MANY ATTEMPTS. PLEASE WAIT A MOMENT AND TRY AGAIN.";
        } else if (code === "auth/network-request-failed") {
            msg = "NETWORK ERROR. CHECK YOUR INTERNET CONNECTION.";
        }
        await customAlert("ACCESS DENIED", msg, "error");
    } finally {
        isVerifyingAdminGateway = false;
        if (submitBtn) submitBtn.disabled = false;
    }
}

export async function logoutAdminGateway() {
    if (!window.FirebaseBridge || !window.FirebaseBridge.auth || !window.FirebaseBridge.signOut) return;
    try {
        await window.FirebaseBridge.signOut(window.FirebaseBridge.auth);
    } catch (err) {
        console.error("Sign out error:", err);
    }
}
