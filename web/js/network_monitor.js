import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { authenticatedFetch } from "./auth_helper.js";

/**
 * 🪐 SaturnNodes — Remote Connection Alerts & Log Viewer
 *
 * Listens for 'saturnnodes_remote_connection' WebSocket events emitted when a
 * non-localhost IP connects to ComfyUI. Alerts are only shown on local browser
 * tabs (localhost / 127.0.0.1 / ::1) so remote visitors never see operator alerts.
 */

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MODAL_ID = "saturnnodes-remote-connections-modal";

function isLocalBrowserTab() {
    if (typeof window === "undefined" || !window.location) return false;
    return LOCAL_HOSTNAMES.has(String(window.location.hostname || "").toLowerCase());
}

function summarizeUserAgent(ua) {
    const s = String(ua || "");
    if (!s) return "Unknown client";
    let os = "";
    if (/iPhone|iPad/i.test(s)) os = "iOS";
    else if (/Android/i.test(s)) os = "Android";
    else if (/Windows/i.test(s)) os = "Windows";
    else if (/Mac OS X|Macintosh/i.test(s)) os = "macOS";
    else if (/Linux/i.test(s)) os = "Linux";

    let browser = "";
    if (/Edg\//i.test(s)) browser = "Edge";
    else if (/Chrome\//i.test(s)) browser = "Chrome";
    else if (/Firefox\//i.test(s)) browser = "Firefox";
    else if (/Safari\//i.test(s)) browser = "Safari";
    else if (/curl\//i.test(s)) browser = "curl";
    else if (/python/i.test(s)) browser = "Python";

    if (browser && os) return `${browser} on ${os}`;
    return browser || os || s.slice(0, 48);
}

function escapeHtml(str) {
    return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

let activeModalClose = null;
let fallbackBannerContainer = null;

function showRemoteConnectionToast(entry) {
    if (!isLocalBrowserTab()) return;
    if (!entry || !entry.ip) return;

    const hostPart = entry.hostname ? ` (${entry.hostname})` : "";
    const clientPart = summarizeUserAgent(entry.user_agent);
    const detail = `${entry.ip}${hostPart} [${clientPart}] -> ${entry.method || "GET"} ${entry.path || "/"}`;

    if (app?.extensionManager?.toast?.add) {
        try {
            app.extensionManager.toast.add({
                severity: "warn",
                summary: "🪐 Remote Network Connection",
                detail,
                life: 8000,
            });
            return;
        } catch (_) {}
    }

    // Fallback stacked banners if PrimeVue/Reka toast API is unavailable
    if (!fallbackBannerContainer || !fallbackBannerContainer.isConnected) {
        fallbackBannerContainer = document.createElement("div");
        fallbackBannerContainer.style.cssText = `
            position: fixed; top: 16px; right: 16px; z-index: 99999;
            display: flex; flex-direction: column; gap: 8px;
            max-width: 420px; pointer-events: none;
        `;
        document.body.appendChild(fallbackBannerContainer);
    }

    const banner = document.createElement("div");
    banner.setAttribute("role", "alert");
    banner.style.cssText = `
        padding: 10px 14px; border-radius: 8px; pointer-events: auto;
        background: #27272a; border: 1px solid #f59e0b; color: #f4f4f5;
        font-family: Inter, system-ui, sans-serif; font-size: 12px;
        box-shadow: 0 10px 25px rgba(0,0,0,0.6);
        display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
    `;
    const textWrap = document.createElement("div");
    textWrap.innerHTML = `<div style="font-weight:600;color:#fbbf24;margin-bottom:3px;">Remote Network Connection</div><div>${escapeHtml(detail)}</div>`;
    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.textContent = "×";
    dismissBtn.setAttribute("aria-label", "Dismiss alert");
    dismissBtn.style.cssText = `
        background: transparent; border: none; color: #a1a1aa;
        cursor: pointer; font-size: 16px; line-height: 1; padding: 0 2px;
    `;
    const removeBanner = () => {
        banner.remove();
        if (fallbackBannerContainer && fallbackBannerContainer.children.length === 0) {
            fallbackBannerContainer.remove();
            fallbackBannerContainer = null;
        }
    };
    dismissBtn.onclick = removeBanner;
    banner.append(textWrap, dismissBtn);
    fallbackBannerContainer.appendChild(banner);
    setTimeout(removeBanner, 8000);
}

export async function openRemoteConnectionsModal() {
    if (typeof document === "undefined") return;
    if (activeModalClose) {
        activeModalClose();
    } else {
        const existing = document.getElementById(MODAL_ID);
        if (existing) existing.remove();
    }

    const overlay = document.createElement("div");
    overlay.id = MODAL_ID;
    overlay.style.cssText = `
        position: fixed; inset: 0; z-index: 100000;
        background: rgba(0, 0, 0, 0.65); backdrop-filter: blur(4px);
        display: flex; align-items: center; justify-content: center;
        padding: 20px; box-sizing: border-box;
    `;

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", "Remote Network Connections");
    modal.style.cssText = `
        width: min(860px, 95vw); max-height: 82vh;
        display: flex; flex-direction: column;
        background: var(--comfy-menu-bg, #18181b);
        border: 1px solid var(--border-color, rgba(255,255,255,0.14));
        border-radius: 10px; color: var(--foreground, #f4f4f5);
        font-family: Inter, system-ui, sans-serif; font-size: 13px;
        box-shadow: 0 20px 50px rgba(0,0,0,0.75); overflow: hidden;
    `;

    const header = document.createElement("div");
    header.style.cssText = `
        display: flex; align-items: center; justify-content: space-between;
        padding: 12px 16px; border-bottom: 1px solid rgba(255,255,255,0.1);
    `;
    header.innerHTML = `
        <div>
            <div style="font-weight:600;font-size:14px;">Remote Network Connections</div>
            <div style="font-size:11px;opacity:0.7;margin-top:2px;">Non-localhost IPs that connected to ComfyUI (observation log only)</div>
        </div>
    `;

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;gap:8px;align-items:center;";

    const makeBtn = (label, danger = false) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        b.style.cssText = `
            padding: 5px 11px; border-radius: 6px; font-size: 12px; cursor: pointer;
            background: ${danger ? "rgba(239,68,68,0.16)" : "var(--secondary-background, #27272a)"};
            border: 1px solid ${danger ? "rgba(239,68,68,0.4)" : "rgba(255,255,255,0.14)"};
            color: ${danger ? "#fca5a5" : "var(--foreground, #f4f4f5)"};
        `;
        return b;
    };

    const refreshBtn = makeBtn("Refresh");
    const clearBtn = makeBtn("Clear Log", true);
    const closeBtn = makeBtn("Close");
    actions.append(refreshBtn, clearBtn, closeBtn);
    header.appendChild(actions);

    const body = document.createElement("div");
    body.style.cssText = "padding: 14px 16px; overflow-y: auto; flex: 1 1 auto;";
    body.innerHTML = `<div style="opacity:0.7;">Loading...</div>`;

    const closeModal = () => {
        document.removeEventListener("keydown", onKey);
        if (activeModalClose === closeModal) activeModalClose = null;
        overlay.remove();
    };
    activeModalClose = closeModal;
    const onKey = (e) => {
        if (e.key === "Escape") closeModal();
    };
    document.addEventListener("keydown", onKey);
    closeBtn.onclick = closeModal;
    overlay.addEventListener("click", (e) => {
        if (e.target === overlay) closeModal();
    });

    let requestToken = 0;
    const loadData = async () => {
        const myToken = ++requestToken;
        body.innerHTML = `<div style="opacity:0.7;">Loading...</div>`;
        try {
            const res = await authenticatedFetch("/saturnnodes/network/connections?limit=150");
            if (myToken !== requestToken) return;
            if (!res || !res.ok) {
                body.innerHTML = `<div style="color:#f87171;">Failed to load remote connections (HTTP ${res?.status || "?"}). Only accessible from localhost.</div>`;
                return;
            }
            const data = await res.json();
            if (myToken !== requestToken) return;
            const unique = Array.isArray(data.unique_ips) ? data.unique_ips : [];
            const recent = Array.isArray(data.recent) ? data.recent : [];

            if (!unique.length && !recent.length) {
                body.innerHTML = `
                    <div style="padding:28px 12px;text-align:center;opacity:0.75;">
                        No remote (non-localhost) connections recorded yet.<br/>
                        <span style="font-size:11px;opacity:0.7;">Log file: ${escapeHtml(data.log_file || "")}</span>
                    </div>
                `;
                return;
            }

            const summaryRows = unique.map((u) => `
                <tr style="border-bottom:1px solid rgba(255,255,255,0.06);">
                    <td style="padding:6px 8px;font-family:monospace;color:#fbbf24;">${escapeHtml(u.ip)}</td>
                    <td style="padding:6px 8px;">${escapeHtml(u.hostname || "—")}</td>
                    <td style="padding:6px 8px;">${escapeHtml(summarizeUserAgent(u.user_agent))}</td>
                    <td style="padding:6px 8px;text-align:right;font-variant-numeric:tabular-nums;">${escapeHtml(u.request_count)}</td>
                    <td style="padding:6px 8px;font-size:11px;opacity:0.8;">${escapeHtml(u.last_seen)}</td>
                </tr>
            `).join("");

            const recentRows = recent.slice(0, 60).map((r) => `
                <tr style="border-bottom:1px solid rgba(255,255,255,0.05);">
                    <td style="padding:5px 8px;font-size:11px;opacity:0.75;white-space:nowrap;">${escapeHtml(r.timestamp)}</td>
                    <td style="padding:5px 8px;font-family:monospace;">${escapeHtml(r.ip)}</td>
                    <td style="padding:5px 8px;font-family:monospace;font-size:11px;">${escapeHtml(r.method)} ${escapeHtml(r.path)}</td>
                    <td style="padding:5px 8px;font-size:11px;opacity:0.8;">${escapeHtml(summarizeUserAgent(r.user_agent))}</td>
                </tr>
            `).join("");

            body.innerHTML = `
                <div style="font-size:11px;opacity:0.65;margin-bottom:10px;">Log file: <code>${escapeHtml(data.log_file || "")}</code></div>
                <div style="font-weight:600;margin-bottom:6px;">Unique Remote Devices (${unique.length})</div>
                <table style="width:100%;border-collapse:collapse;margin-bottom:18px;font-size:12px;">
                    <thead>
                        <tr style="text-align:left;border-bottom:1px solid rgba(255,255,255,0.14);opacity:0.75;">
                            <th style="padding:6px 8px;">IP Address</th>
                            <th style="padding:6px 8px;">Hostname</th>
                            <th style="padding:6px 8px;">Client</th>
                            <th style="padding:6px 8px;text-align:right;">Hits</th>
                            <th style="padding:6px 8px;">Last Seen</th>
                        </tr>
                    </thead>
                    <tbody>${summaryRows}</tbody>
                </table>
                <div style="font-weight:600;margin-bottom:6px;">Recent Activity (newest ${Math.min(recent.length, 60)})</div>
                <table style="width:100%;border-collapse:collapse;font-size:12px;">
                    <thead>
                        <tr style="text-align:left;border-bottom:1px solid rgba(255,255,255,0.14);opacity:0.75;">
                            <th style="padding:5px 8px;">Time</th>
                            <th style="padding:5px 8px;">IP</th>
                            <th style="padding:5px 8px;">Request</th>
                            <th style="padding:5px 8px;">Client</th>
                        </tr>
                    </thead>
                    <tbody>${recentRows}</tbody>
                </table>
            `;
        } catch (err) {
            body.innerHTML = `<div style="color:#f87171;">Error loading connections: ${escapeHtml(err?.message || err)}</div>`;
        }
    };

    refreshBtn.onclick = loadData;
    clearBtn.onclick = async () => {
        if (!window.confirm("Clear the recorded remote connections log?")) return;
        try {
            const res = await authenticatedFetch("/saturnnodes/network/clear", { method: "POST" });
            if (!res || !res.ok) {
                body.innerHTML = `<div style="color:#f87171;">Failed to clear remote connections log (HTTP ${res?.status || "?"}).</div>`;
                return;
            }
            await loadData();
        } catch (err) {
            body.innerHTML = `<div style="color:#f87171;">Error clearing connections log: ${escapeHtml(err?.message || err)}</div>`;
        }
    };

    modal.append(header, body);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    await loadData();
}

app.registerExtension({
    name: "ComfyUI.SaturnNodes.NetworkMonitor",
    setup() {
        if (api && typeof api.addEventListener === "function") {
            api.addEventListener("saturnnodes_remote_connection", (event) => {
                showRemoteConnectionToast(event?.detail);
            });
        }
        window.addEventListener("saturnnodes:open-remote-connections", () => {
            openRemoteConnectionsModal();
        });
    },
});
