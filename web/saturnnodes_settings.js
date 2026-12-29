import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { authenticatedFetch } from "./js/auth_helper.js";
import { updateAllSaturnNodeColors, SATURN_NODE_TYPES } from "./saturnnodes_colors.js";
import { getScreenProfileKey } from "./js/graph_utils.js";

const HEX6_COLOR_RE = /^#?([0-9a-fA-F]{6})$/;

function normalizeHexColor(value, fallback) {
    if (typeof value !== "string") return fallback;
    const match = value.trim().match(HEX6_COLOR_RE);
    return match ? `#${match[1].toLowerCase()}` : fallback;
}

function showToast(severity, summary, detail, life = 5000) {
    if (app.extensionManager?.toast?.add) {
        app.extensionManager.toast.add({ severity, summary, detail, life });
    } else {
        console.warn(`[SaturnNodes] ${summary}: ${detail}`);
    }
}

function readComfySetting(id) {
    try {
        if (typeof app.extensionManager?.setting?.get === "function") {
            const val = app.extensionManager.setting.get(id);
            if (val !== undefined) return val;
        }
    } catch (_) {}
    try {
        if (typeof app.ui?.settings?.getSettingValue === "function") {
            const val = app.ui.settings.getSettingValue(id);
            if (val !== undefined) return val;
        }
    } catch (_) {}
    try {
        if (typeof app.ui?.settings?.get === "function") {
            const val = app.ui.settings.get(id);
            if (val !== undefined) return val;
        }
    } catch (_) {}
    return undefined;
}

async function writeComfySetting(id, value) {
    try {
        if (typeof app.ui?.settings?.setSettingValue === "function") {
            await app.ui.settings.setSettingValue(id, value);
            return;
        }
    } catch (_) {}
    try {
        if (typeof app.extensionManager?.setting?.set === "function") {
            await app.extensionManager.setting.set(id, value);
            return;
        }
    } catch (_) {}
    try {
        if (typeof app.ui?.settings?.set === "function") {
            await app.ui.settings.set(id, value);
        }
    } catch (_) {}
}

let _settingsSaveChain = null;

function postSaturnNodesSettings(bodyObj) {
    const task = async () => {
        try {
            const res = await authenticatedFetch("/saturnnodes/settings", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(bodyObj)
            });
            if (!res || !res.ok) {
                console.warn("[SaturnNodes Settings] Server rejected settings update:", res?.status);
            }
            return res;
        } catch (e) {
            console.warn("[SaturnNodes Settings] Failed to save setting:", e);
            return null;
        }
    };
    const next = _settingsSaveChain ? _settingsSaveChain.then(task, task) : task();
    const tracked = next.catch(() => {});
    _settingsSaveChain = tracked;
    tracked.finally(() => {
        if (_settingsSaveChain === tracked) _settingsSaveChain = null;
    });
    return next;
}

let isHydratingBackend = false;
let _backendSettings = null;
let _backendVersion = "2.8.1";
let _nativeAssetsEnabled = false;

const _secretKeyState = {
    civitai_api_key: { configured: false, hint: "" },
    tmdb_api_key: { configured: false, hint: "" }
};

function computeKeyHint(rawKey) {
    if (!rawKey) return "";
    const tail = rawKey.length > 4 ? rawKey.slice(-4) : rawKey;
    return `••••${tail}`;
}

const SECRET_SETTING_IDS = [
    "SaturnNodes.🖼️ Visual Loaders.01_CivitaiApiKey",
    "SaturnNodes.🖼️ Visual Loaders.03_TMDBApiKey"
];

const BACKEND_SETTING_MAP = {
    "SaturnNodes.🖼️ Visual Loaders.02_EnableCivitaiScraping": "enable_civitai_scraping",
    "SaturnNodes.🖼️ Visual Loaders.04_EnableTMDBScraping": "enable_tmdb_scraping",
    "SaturnNodes.🖼️ Visual Loaders.05_EnableLoraUsage": "enable_lora_usage",
    "SaturnNodes.🖼️ Visual Loaders.05_EnableCharacterUsage": "enable_character_usage",
    "SaturnNodes.⏸️ Pause Controls.01_DefaultStateOnLaunch": "default_pause_state",
    "SaturnNodes.⏸️ Pause Controls.02_DefaultPauseAction": "default_pause_mode",
    "SaturnNodes.⏸️ Pause Controls.02b_PersistPauseState": "persist_pause_state",
    "SaturnNodes.⏸️ Pause Controls.04_ToolbarButtonUnpausedColor": "pause_button_unpaused_color",
    "SaturnNodes.⏸️ Pause Controls.05_ToolbarButtonPausedColor": "pause_button_paused_color",
    "SaturnNodes.⏸️ Pause Controls.06_EnableTrayIcon": "enable_tray_icon",
    "SaturnNodes.⏸️ Pause Controls.06b_EnableQueueCounterTray": "enable_queue_counter_tray",
    "SaturnNodes.⏸️ Pause Controls.07_AllowProcessManagement": "enable_process_management",
    "SaturnNodes.🔄 Prompt Iterator.01_ClearOnLaunch": "clear_prompt_iterator_on_launch",
    "SaturnNodes.📋 Prompt Actions.03_CheckParametersMetadata": "copy_prompt_check_parameters",
    "SaturnNodes.📋 Prompt Actions.04_CheckWorkflowPromptGraph": "copy_prompt_check_graph",
    "SaturnNodes.💾 Persistent Queue.01_EnablePersistentQueue": "enable_persistent_queue",
    "SaturnNodes.💾 Persistent Queue.02_RecoveryLaunchState": "persistent_queue_restored_state",
    "SaturnNodes.💾 Persistent Queue.03_MaxRestoreRetries": "persistent_queue_max_retries",
    "SaturnNodes.🖼️ Assets Restore.01_RestoreAssetsOnLaunch": "enable_assets_restore",
    "SaturnNodes.🖼️ Assets Restore.02_RestoredAssetsCount": "restore_assets_count",
    "SaturnNodes.🖼️ Assets Restore.03_RestoreAssetsRecursive": "restore_assets_recursive",
    "SaturnNodes.🖼️ Assets Restore.04_ShowRestoredGenerationTime": "show_restored_generation_time",
    "SaturnNodes.📱 Mobile Gallery.01_EnableMobileGallery": "enable_mobile_gallery",
    "SaturnNodes.🛡️ Security.01_AllowLocalFileExecution": "enable_local_file_execution",
    "SaturnNodes.🛡️ Security.02_MonitorRemoteConnections": "enable_remote_access_monitor",
    "SaturnNodes.🛡️ Security.03_NotifyRemoteConnections": "notify_remote_connections"
};

function normalizeBackendSettingValue(backendKey, rawValue) {
    if (backendKey === "default_pause_state") {
        return String(rawValue).toLowerCase() === "paused" ? "Paused" : "Running";
    }
    if (backendKey === "default_pause_mode") {
        return String(rawValue).toLowerCase().includes("instant") ? "Instant Resume Node" : "Finish Active Prompt";
    }
    if (backendKey === "pause_button_unpaused_color") {
        return normalizeHexColor(rawValue, "#16a34a");
    }
    if (backendKey === "pause_button_paused_color") {
        return normalizeHexColor(rawValue, "#ea580c");
    }
    if (backendKey === "persistent_queue_max_retries") {
        const parsed = parseInt(rawValue, 10);
        return Number.isFinite(parsed) ? Math.max(0, Math.min(10, parsed)) : 0;
    }
    if (backendKey === "restore_assets_count") {
        const parsed = parseInt(rawValue, 10);
        return Number.isFinite(parsed) ? Math.max(1, Math.min(1000, parsed)) : 64;
    }
    return rawValue;
}

function backendSettingValuesEqual(backendKey, currentVal, nextVal) {
    if (backendKey === "pause_button_unpaused_color" || backendKey === "pause_button_paused_color") {
        return normalizeHexColor(currentVal, "") === normalizeHexColor(nextVal, "");
    }
    return currentVal === nextVal;
}

async function fetchBackendSettings() {
    try {
        const res = await authenticatedFetch("/saturnnodes/settings");
        if (res && res.ok) {
            const data = await res.json();
            _backendSettings = data;
            if (typeof data?.version === "string" && data.version.trim()) {
                _backendVersion = data.version.trim();
            }
            _nativeAssetsEnabled = Boolean(data?.native_assets_enabled);
            _secretKeyState.civitai_api_key = {
                configured: Boolean(data?.civitai_api_key_configured),
                hint: typeof data?.civitai_api_key_hint === "string" ? data.civitai_api_key_hint : ""
            };
            _secretKeyState.tmdb_api_key = {
                configured: Boolean(data?.tmdb_api_key_configured),
                hint: typeof data?.tmdb_api_key_hint === "string" ? data.tmdb_api_key_hint : ""
            };
        }
    } catch (e) {
        console.warn("[SaturnNodes Settings] Failed to load backend .env settings:", e);
    }
}

let _disabledNodesCache = null;
let _nodesInfoCache = null;

async function fetchDisabledNodes() {
    try {
        const res = await authenticatedFetch("/saturnnodes/disabled_nodes");
        if (res && res.ok) {
            const data = await res.json();
            _disabledNodesCache = new Set(data.disabled_nodes || []);
            if (Array.isArray(data.nodes_info) && data.nodes_info.length > 0) {
                _nodesInfoCache = data.nodes_info;
            }
            return _disabledNodesCache;
        }
    } catch (e) {
        console.warn("[SaturnNodes Settings] Failed to fetch disabled nodes:", e);
    }
    return null;
}

async function updateNodeDisabledState(nodeKey, isEnabled) {
    const enabled = Boolean(isEnabled);
    try {
        const res = await authenticatedFetch("/saturnnodes/disabled_nodes", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ node: nodeKey, enabled })
        });
        if (!res || !res.ok) {
            throw new Error(`HTTP ${res?.status || "?"}`);
        }
        const data = await res.json();
        if (Array.isArray(data?.disabled_nodes)) {
            _disabledNodesCache = new Set(data.disabled_nodes);
        } else {
            if (!_disabledNodesCache) _disabledNodesCache = new Set();
            if (enabled) _disabledNodesCache.delete(nodeKey);
            else _disabledNodesCache.add(nodeKey);
        }
    } catch (e) {
        console.warn(`[SaturnNodes Settings] Failed to update disabled state for ${nodeKey}:`, e);
        showToast("error", "🪐 SaturnNodes", `Failed to update ${nodeKey}: ${e?.message || e}`);
    }
}

async function hydrateBackendSettings(saturnNodeDefinitions) {
    isHydratingBackend = true;
    try {
        // 1. Scrub any legacy plaintext API keys lingering in comfy.settings.json
        for (const secretId of SECRET_SETTING_IDS) {
            const stored = readComfySetting(secretId);
            if (typeof stored === "string" && stored.length > 0) {
                await writeComfySetting(secretId, "");
            }
        }

        // 2. Sync authoritative backend .env settings into ComfyUI store only when different
        if (_backendSettings) {
            for (const [settingId, backendKey] of Object.entries(BACKEND_SETTING_MAP)) {
                if (!(backendKey in _backendSettings)) continue;
                const nextVal = normalizeBackendSettingValue(backendKey, _backendSettings[backendKey]);
                if (nextVal === undefined || nextVal === null) continue;
                const currentVal = readComfySetting(settingId);
                if (!backendSettingValuesEqual(backendKey, currentVal, nextVal)) {
                    await writeComfySetting(settingId, nextVal);
                }
            }
        }

        // 3. Sync authoritative disabled nodes into ComfyUI store only when different
        if (_disabledNodesCache && Array.isArray(saturnNodeDefinitions)) {
            for (const node of saturnNodeDefinitions) {
                const settingId = `SaturnNodes.🧩 Node Management.${node.key}`;
                const desiredEnabled = !_disabledNodesCache.has(node.key);
                const currentVal = readComfySetting(settingId);
                if (currentVal === undefined || Boolean(currentVal) !== desiredEnabled) {
                    await writeComfySetting(settingId, desiredEnabled);
                }
            }
        }
    } finally {
        isHydratingBackend = false;
    }
}

function checkLoadedWorkflowForDisabledNodes(graph) {
    const nodes = graph?._nodes || graph?.nodes || [];
    if (!Array.isArray(nodes) || nodes.length === 0) return;
    fetchDisabledNodes().then(disabledSet => {
        if (!disabledSet || disabledSet.size === 0) return;

        const found = [];
        for (const node of nodes) {
            const nodeType = node?.comfyClass || node?.type;
            if (nodeType && disabledSet.has(nodeType) && SATURN_NODE_TYPES.has(nodeType)) {
                if (!found.includes(nodeType)) {
                    found.push(nodeType);
                }
            }
        }

        if (found.length > 0) {
            const namesList = found.join(", ");
            showToast(
                "warn",
                "🪐 SaturnNodes: Disabled Nodes in Workflow",
                `This workflow uses disabled SaturnNodes: ${namesList}. Re-enable them in Settings -> SaturnNodes -> Node Management and restart ComfyUI to run.`,
                10000
            );
        }
    });
}

// Inject semantic Light/Dark-compatible styles for custom Settings controls & footer
if (typeof document !== "undefined") {
    const styleId = "saturnnodes-settings-button-styles";
    if (!document.getElementById(styleId)) {
        const style = document.createElement("style");
        style.id = styleId;
        style.textContent = `
            /* Action button styling using ComfyUI semantic theme tokens */
            button.saturnnodes-settings-btn {
                background: var(--secondary, #27272a);
                border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
                color: var(--foreground, #f4f4f5);
                font-weight: 500;
                font-size: 13px;
                padding: 6px 14px;
                min-height: 36px;
                border-radius: 8px;
                width: auto;
                min-width: max-content;
                max-width: none;
                white-space: nowrap;
                overflow: visible;
                text-overflow: clip;
                cursor: pointer;
                text-align: center;
                transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease, opacity 0.15s ease;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                user-select: none;
                box-sizing: border-box;
                line-height: 1.4;
            }

            button.saturnnodes-settings-btn:hover:not(:disabled) {
                background: var(--accent, rgba(255, 255, 255, 0.1));
                border-color: var(--border, rgba(255, 255, 255, 0.24));
            }

            button.saturnnodes-settings-btn:focus-visible {
                outline: 2px solid var(--ring, #3b82f6);
                outline-offset: 1px;
            }

            button.saturnnodes-settings-btn.is-working {
                opacity: 0.7;
                cursor: wait;
            }

            button.saturnnodes-settings-btn.is-success {
                background: var(--success, #16a34a);
                border-color: var(--success, #16a34a);
                color: #ffffff;
                opacity: 1;
                cursor: default;
            }

            button.saturnnodes-settings-btn.is-error {
                background: var(--destructive, #dc2626);
                border-color: var(--destructive, #dc2626);
                color: #ffffff;
                opacity: 1;
                cursor: default;
            }

            /* Secret API key / token input with inline reveal & clear controls */
            .saturnnodes-secret-control {
                display: inline-flex;
                align-items: center;
                gap: 6px;
                max-width: 100%;
            }
            .saturnnodes-secret-input-wrap {
                position: relative;
                display: inline-flex;
                align-items: center;
                width: 260px;
                max-width: 100%;
            }
            .saturnnodes-secret-input {
                width: 100%;
                height: 36px;
                padding: 6px 36px 6px 12px;
                font-size: 13px;
                border-radius: 8px;
                background: var(--secondary, #27272a);
                border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
                color: var(--foreground, #f4f4f5);
                box-sizing: border-box;
                transition: border-color 0.15s ease, background-color 0.15s ease;
            }
            .saturnnodes-secret-input::placeholder {
                color: var(--muted-foreground, #a1a1aa);
            }
            .saturnnodes-secret-input:focus-visible {
                outline: 2px solid var(--ring, #3b82f6);
                outline-offset: 1px;
                border-color: var(--ring, #3b82f6);
            }
            .saturnnodes-secret-eye-btn {
                position: absolute;
                right: 4px;
                top: 50%;
                transform: translateY(-50%);
                width: 28px;
                height: 28px;
                padding: 0;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                background: transparent;
                border: none;
                border-radius: 6px;
                color: var(--muted-foreground, #a1a1aa);
                cursor: pointer;
                transition: color 0.15s ease, background-color 0.15s ease;
            }
            .saturnnodes-secret-eye-btn:hover:not(:disabled) {
                color: var(--foreground, #f4f4f5);
                background: var(--accent, rgba(255, 255, 255, 0.08));
            }
            .saturnnodes-secret-eye-btn:focus-visible {
                outline: 2px solid var(--ring, #3b82f6);
                outline-offset: 1px;
            }
            .saturnnodes-secret-clear-btn {
                height: 36px;
                padding: 0 10px;
                border-radius: 8px;
                background: var(--secondary, #27272a);
                border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
                color: var(--muted-foreground, #a1a1aa);
                font-size: 12px;
                font-weight: 500;
                cursor: pointer;
                white-space: nowrap;
                transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
            }
            .saturnnodes-secret-clear-btn:hover:not(:disabled) {
                background: var(--accent, rgba(255, 255, 255, 0.1));
                color: var(--foreground, #f4f4f5);
            }
            .saturnnodes-secret-clear-btn:focus-visible {
                outline: 2px solid var(--ring, #3b82f6);
                outline-offset: 1px;
            }

            /* Settings footer (Dark & Light theme aware) */
            .saturnnodes-settings-footer {
                margin-top: 32px;
                padding: 18px 8px 12px;
                border-top: 1px solid var(--border, rgba(255, 255, 255, 0.12));
                display: flex;
                align-items: center;
                justify-content: space-between;
                flex-wrap: wrap;
                gap: 12px;
                font-size: 12px;
                color: var(--muted-foreground, #a1a1aa);
                width: 100%;
                box-sizing: border-box;
            }
            .saturnnodes-footer-brand {
                display: flex;
                align-items: center;
                gap: 8px;
            }
            .saturnnodes-footer-title {
                font-weight: 600;
                color: var(--foreground, #e4e4e7);
            }
            .saturnnodes-footer-version {
                font-size: 11px;
                padding: 2px 7px;
                border-radius: 4px;
                background: var(--secondary, rgba(180, 140, 95, 0.16));
                color: var(--foreground, #e4e4e7);
                border: 1px solid var(--border, rgba(180, 140, 95, 0.35));
            }
            .saturnnodes-footer-links {
                display: flex;
                align-items: center;
                gap: 8px;
                flex-wrap: wrap;
            }
            a.saturnnodes-footer-link {
                color: var(--foreground, #e4e4e7);
                text-decoration: none;
                font-weight: 500;
                font-size: 12px;
                display: inline-flex;
                align-items: center;
                gap: 4px;
                padding: 4px 10px;
                border-radius: 6px;
                background: var(--secondary, rgba(255, 255, 255, 0.05));
                border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
                transition: color 0.15s ease, background-color 0.15s ease, border-color 0.15s ease;
            }
            a.saturnnodes-footer-link:hover {
                background: var(--accent, rgba(255, 255, 255, 0.12));
                border-color: var(--border, rgba(255, 255, 255, 0.25));
            }
            a.saturnnodes-footer-link:focus-visible {
                outline: 2px solid var(--ring, #3b82f6);
                outline-offset: 1px;
            }

            /* Fixed 24px height badge styling for PromptCounter and VisualLoraLoader */
            div[data-widget-name="prompt_count_preview"],
            div[data-widget-name="lora_count_preview"] {
                height: 24px !important;
                min-height: 24px !important;
                max-height: 24px !important;
                flex-grow: 0 !important;
                flex-shrink: 0 !important;
                align-self: center !important;
                box-sizing: border-box !important;
            }

            .lg-node-widget:has(> div[data-widget-name="prompt_count_preview"]),
            .lg-node-widget:has(> div[data-widget-name="lora_count_preview"]),
            .lg-node-widget:has([data-widget-name="prompt_count_preview"]),
            .lg-node-widget:has([data-widget-name="lora_count_preview"]) {
                align-self: center !important;
                min-height: 24px !important;
                max-height: 28px !important;
                height: auto !important;
                flex-grow: 0 !important;
            }
        `;
        document.head.appendChild(style);
    }
}

// Global Non-Fatal Warning & Native Node Error Highlighter
try {
    const handleNodeError = (e) => {
        const { node_id, title, message, fallback } = e.detail || {};
        if (node_id && app.graph) {
            const targetNode = app.graph.getNodeById(Number(node_id)) || app.graph.getNodeById(String(node_id));
            if (targetNode) {
                targetNode.has_errors = true;
                targetNode.bgcolor = "#7f1d1d";
                targetNode.color = "#ef4444";
                targetNode.setDirtyCanvas?.(true, true);
                if (typeof targetNode.onExecutionError === "function") {
                    targetNode.onExecutionError(message);
                }
            }
        }
        const detail = fallback ? `${message} (Auto-resolved with ${fallback})` : (message || "Node error");
        showToast("warn", `🪐 ${title || "SaturnNodes"}`, detail, 6000);
    };

    const handleToast = (e) => {
        const data = e.detail || {};
        const title = data.title || "SaturnNodes Notice";
        const message = data.message || "";
        const type = data.type || "warn";
        showToast(type === "error" ? "error" : "warn", `🪐 ${title}`, message, 6000);
    };

    api.addEventListener("saturnnodes_node_error_state", handleNodeError);
    api.addEventListener("saturnnodes_toast", handleToast);
} catch (_) {}

/**
 * Custom renderer for backend-only API keys / tokens.
 * Secrets are never stored in ComfyUI's settings store or rendered in hidden DOM attributes;
 * clicking the eye icon fetches the plaintext key on demand via POST /saturnnodes/settings/reveal_key.
 */
function renderSecretInputSetting(settingId, backendKey, emptyPlaceholder, labelForToast) {
    const EYE_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
    const EYE_OFF_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`;

    return () => {
        const outer = document.createElement("div");
        outer.className = "saturnnodes-secret-control";
        outer.id = settingId;

        const wrap = document.createElement("div");
        wrap.className = "saturnnodes-secret-input-wrap";

        const input = document.createElement("input");
        input.type = "password";
        input.className = "saturnnodes-secret-input";
        input.autocomplete = "off";
        input.spellcheck = false;
        input.value = "";

        const eyeBtn = document.createElement("button");
        eyeBtn.type = "button";
        eyeBtn.className = "saturnnodes-secret-eye-btn";
        eyeBtn.title = "Show token";
        eyeBtn.setAttribute("aria-label", "Show token");
        eyeBtn.innerHTML = EYE_SVG;

        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "saturnnodes-secret-clear-btn";
        clearBtn.textContent = "Clear";
        clearBtn.title = `Clear saved ${labelForToast}`;

        let revealed = false;
        let revealedValue = null;
        let busy = false;

        const getState = () => _secretKeyState[backendKey] || { configured: false, hint: "" };

        const syncUI = () => {
            const state = getState();
            if (!revealed) {
                input.type = "password";
                eyeBtn.innerHTML = EYE_SVG;
                eyeBtn.title = "Show token";
                eyeBtn.setAttribute("aria-label", "Show token");
                if (state.configured) {
                    const hintPart = state.hint ? ` (${state.hint})` : "";
                    input.placeholder = `Configured${hintPart} — paste new key to replace`;
                } else {
                    input.placeholder = emptyPlaceholder || "Enter token...";
                }
            } else {
                input.type = "text";
                eyeBtn.innerHTML = EYE_OFF_SVG;
                eyeBtn.title = "Hide token";
                eyeBtn.setAttribute("aria-label", "Hide token");
                input.placeholder = emptyPlaceholder || "Enter token...";
            }
            clearBtn.style.display = state.configured ? "" : "none";
        };

        const saveValue = async (cleanVal) => {
            busy = true;
            input.disabled = true;
            eyeBtn.disabled = true;
            clearBtn.disabled = true;
            try {
                const res = await postSaturnNodesSettings({ [backendKey]: cleanVal });
                if (!res || !res.ok) {
                    throw new Error(`HTTP ${res?.status || "?"}`);
                }
                if (cleanVal) {
                    _secretKeyState[backendKey] = {
                        configured: true,
                        hint: computeKeyHint(cleanVal)
                    };
                    if (revealed) {
                        revealedValue = cleanVal;
                    } else {
                        input.value = "";
                    }
                    showToast("success", "🪐 SaturnNodes", `${labelForToast} saved to backend .env.`, 3500);
                } else {
                    _secretKeyState[backendKey] = { configured: false, hint: "" };
                    revealedValue = revealed ? "" : null;
                    input.value = "";
                    showToast("info", "🪐 SaturnNodes", `${labelForToast} cleared.`, 3500);
                }
            } catch (err) {
                showToast("error", "🪐 SaturnNodes", `Failed to save ${labelForToast}: ${err?.message || err}`);
            } finally {
                busy = false;
                input.disabled = false;
                eyeBtn.disabled = false;
                clearBtn.disabled = false;
                syncUI();
            }
        };

        const commit = async () => {
            if (busy) return;
            const clean = (input.value || "").trim();
            if (clean !== input.value) input.value = clean;

            if (!revealed) {
                // Hidden mode: empty box means user did not enter a replacement key
                if (!clean) return;
                await saveValue(clean);
            } else {
                const baseline = revealedValue ?? "";
                if (clean === baseline) return;
                await saveValue(clean);
            }
        };

        input.addEventListener("change", () => { commit(); });
        input.addEventListener("blur", () => { commit(); });
        input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                commit();
            }
        });

        // Prevent input blur from firing before clicking eye/clear buttons
        eyeBtn.addEventListener("mousedown", (e) => e.preventDefault());
        clearBtn.addEventListener("mousedown", (e) => e.preventDefault());

        eyeBtn.addEventListener("click", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (busy) return;

            if (!revealed) {
                const typed = (input.value || "").trim();
                const state = getState();
                if (typed) {
                    revealed = true;
                    revealedValue = null;
                    syncUI();
                    return;
                }
                if (!state.configured) {
                    revealed = true;
                    revealedValue = "";
                    syncUI();
                    return;
                }
                busy = true;
                eyeBtn.disabled = true;
                try {
                    const res = await authenticatedFetch("/saturnnodes/settings/reveal_key", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ key: backendKey })
                    });
                    if (!res || !res.ok) {
                        throw new Error(`HTTP ${res?.status || "?"}`);
                    }
                    const data = await res.json();
                    const rawVal = typeof data?.value === "string" ? data.value : "";
                    revealed = true;
                    revealedValue = rawVal;
                    input.value = rawVal;
                } catch (err) {
                    showToast("error", "🪐 SaturnNodes", `Failed to reveal ${labelForToast}: ${err?.message || err}`);
                } finally {
                    busy = false;
                    eyeBtn.disabled = false;
                    syncUI();
                }
            } else {
                // Commit any pending edits while revealed, then wipe plaintext from DOM
                await commit();
                revealed = false;
                revealedValue = null;
                input.value = "";
                syncUI();
            }
        });

        clearBtn.addEventListener("click", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (busy) return;
            revealed = false;
            revealedValue = null;
            await saveValue("");
        });

        wrap.appendChild(input);
        wrap.appendChild(eyeBtn);
        outer.appendChild(wrap);
        outer.appendChild(clearBtn);
        syncUI();
        return outer;
    };
}

/**
 * Custom renderer for styled action buttons in ComfyUI Settings Modal.
 * Returning `false` or `null` from `onClickHandler` treats the action as cancelled
 * and silently restores the button without showing a success badge.
 */
function renderSettingButton(label, workingText, successText, onClickHandler) {
    return () => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = label;
        btn.className = "saturnnodes-settings-btn";

        btn.onclick = async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (btn.disabled) return;

            const originalText = btn.textContent;
            btn.disabled = true;
            if (workingText) btn.textContent = workingText;
            btn.classList.remove("is-success", "is-error");
            btn.classList.add("is-working");

            try {
                const result = await onClickHandler();
                if (result === false || result === null || !successText) {
                    btn.textContent = originalText;
                    btn.disabled = false;
                    btn.classList.remove("is-success", "is-error", "is-working");
                    return;
                }
                btn.classList.remove("is-working");
                btn.classList.add("is-success");
                btn.textContent = successText;
                setTimeout(() => {
                    btn.textContent = originalText;
                    btn.disabled = false;
                    btn.classList.remove("is-success", "is-error", "is-working");
                }, 2000);
            } catch (err) {
                console.error("[SaturnNodes Settings] Action failed:", err);
                btn.classList.remove("is-working");
                btn.classList.add("is-error");
                btn.textContent = "❌ Failed";
                showToast("error", "🪐 SaturnNodes", err?.message || "Action failed.");
                setTimeout(() => {
                    btn.textContent = originalText;
                    btn.disabled = false;
                    btn.classList.remove("is-success", "is-error", "is-working");
                }, 3000);
            }
        };

        return btn;
    };
}

const QUEUE_HEIGHT_MIN = 120;
const QUEUE_HEIGHT_MAX = 1200;

/**
 * Clamp a queue overlay height to a sane range and to the space available in
 * the current viewport. `availableHeight` is the usable viewport limit; pass 0
 * when the viewport is unknown (then only the absolute range applies).
 */
function clampQueueHeight(value, availableHeight = 0) {
    let parsed = NaN;
    if (typeof value === "number") {
        parsed = value;
    } else if (value !== null && value !== undefined && value !== "Native") {
        const match = String(value).match(/\d+/);
        if (match) parsed = parseInt(match[0], 10);
    }
    if (!Number.isFinite(parsed) || parsed <= 0) return 0;

    const viewport = Number(availableHeight) || 0;
    const ceiling = viewport > 0
        ? Math.max(QUEUE_HEIGHT_MIN, Math.min(QUEUE_HEIGHT_MAX, Math.round(viewport)))
        : QUEUE_HEIGHT_MAX;
    return Math.max(QUEUE_HEIGHT_MIN, Math.min(ceiling, Math.round(parsed)));
}

/**
 * Largest queue height that still fits the viewport. When the overlay's top is
 * known, the free space below it is used so the panel never runs off screen.
 */
function getQueueHeightViewportLimit(viewportHeight, overlayTop = null) {
    const viewport = Number(viewportHeight) || 0;
    if (viewport <= 0) return QUEUE_HEIGHT_MAX;

    // Leave room for browser chrome / the ComfyUI toolbar when the overlay
    // top is not measurable yet (for example during extension setup).
    let available = viewport - 120;
    if (Number.isFinite(overlayTop) && overlayTop > 0 && overlayTop < viewport) {
        available = viewport - overlayTop - 16;
    }
    return Math.max(QUEUE_HEIGHT_MIN, Math.min(QUEUE_HEIGHT_MAX, Math.round(available)));
}

app.registerExtension({
    name: "ComfyUI.SaturnNodes.Settings",
    afterConfigureGraph() {
        checkLoadedWorkflowForDisabledNodes(app.graph);
    },
    async setup() {
        // Fetch backend settings & disabled node metadata before registering so
        // secret hints, version badge, and node list are ready without altering
        // static factory defaults in addSetting().
        await Promise.all([fetchBackendSettings(), fetchDisabledNodes()]);

        const WORKFLOW_TABS_STYLE_ID = "saturnnodes-full-width-workflow-tabs";
        const WORKFLOW_TABS_COLOR_STYLE_ID = "saturnnodes-colored-workflow-tabs";

        function applyFullWidthWorkflowTabs(enabled) {
            if (typeof document === "undefined") return;
            const existing = document.getElementById(WORKFLOW_TABS_STYLE_ID);
            if (!enabled) {
                if (existing) existing.remove();
                return;
            }
            const style = existing || document.createElement("style");
            style.id = WORKFLOW_TABS_STYLE_ID;
            style.textContent = `
                .workflow-tabs-container .workflow-tabs,
                [data-testid="workflow-tabs-list"] {
                    min-width: 0;
                    max-width: 100%;
                }
                .workflow-tabs-container [role="tab"],
                [data-testid="workflow-tabs-list"] [role="tab"] {
                    flex: 0 1 auto !important;
                    max-width: none !important;
                    min-width: 0;
                }
                .workflow-tabs-container .workflow-tab {
                    max-width: 100% !important;
                    min-width: 0;
                }
                .workflow-tabs-container .workflow-label {
                    max-width: none !important;
                    min-width: 0;
                    flex: 0 1 auto;
                }
            `;
            if (!existing) (document.head || document.documentElement).appendChild(style);
        }

        function applyColoredWorkflowTabs(enabled) {
            if (typeof document === "undefined") return;
            const existing = document.getElementById(WORKFLOW_TABS_COLOR_STYLE_ID);
            if (!enabled) {
                if (existing) existing.remove();
                return;
            }
            const style = existing || document.createElement("style");
            style.id = WORKFLOW_TABS_COLOR_STYLE_ID;
            // 10 well-separated hues mixed against semantic --secondary/--border so
            // tabs stay muted and high-contrast in both Dark and Light themes.
            const hues = [215, 145, 38, 270, 350, 180, 88, 16, 242, 312];
            const rules = hues.map((h, i) => {
                const n = i + 1;
                const count = hues.length;
                const baseSels = [
                    `[data-testid="workflow-tabs-list"] > :nth-child(${count}n+${n}) [role="tab"]`,
                    `[data-testid="workflow-tabs-list"] > [role="tab"]:nth-child(${count}n+${n})`,
                    `.workflow-tabs-container .workflow-tabs > :nth-child(${count}n+${n}) [role="tab"]`
                ];
                const hoverSels = baseSels.map((s) => `${s}:hover`).join(",\n                    ");
                const activeSels = baseSels.flatMap((s) => [
                    `${s}[data-state="active"]`,
                    `${s}[aria-selected="true"]`
                ]).join(",\n                    ");
                return `
                    ${baseSels.join(",\n                    ")} {
                        background: color-mix(in srgb, hsl(${h}, 48%, 52%) 15%, var(--secondary, transparent)) !important;
                        border-color: color-mix(in srgb, hsl(${h}, 48%, 52%) 30%, var(--border, transparent)) !important;
                    }
                    ${hoverSels} {
                        background: color-mix(in srgb, hsl(${h}, 48%, 52%) 22%, var(--secondary, transparent)) !important;
                        border-color: color-mix(in srgb, hsl(${h}, 48%, 52%) 44%, var(--border, transparent)) !important;
                    }
                    ${activeSels} {
                        background: color-mix(in srgb, hsl(${h}, 48%, 52%) 26%, var(--secondary, transparent)) !important;
                        border-color: color-mix(in srgb, hsl(${h}, 48%, 52%) 56%, var(--border, transparent)) !important;
                        box-shadow: inset 0 2px 0 hsl(${h}, 55%, 52%);
                    }
                `;
            }).join("\n");
            style.textContent = rules;
            if (!existing) (document.head || document.documentElement).appendChild(style);
        }

        // Queue overlay height helpers
        const getEffectiveQueueHeight = () => {
            try {
                const saved = localStorage.getItem(`Comfy.SaturnNodes.QueueHeight.${getScreenProfileKey()}`);
                if (saved) {
                    const parsed = parseInt(saved, 10);
                    if (!isNaN(parsed) && parsed > 0) return parsed;
                }
            } catch (_) {}
            const rawQueueHeight = readComfySetting("SaturnNodes.⏸️ Pause Controls.08_QueueOverlayMaxHeight");
            if (typeof rawQueueHeight === "number") return rawQueueHeight;
            if (rawQueueHeight && rawQueueHeight !== "Native") {
                const match = String(rawQueueHeight).match(/\d+/);
                if (match) return parseInt(match[0], 10);
            }
            return 0;
        };

        const getAvailableQueueHeight = (overlay) => {
            let top = null;
            try {
                const rect = overlay?.getBoundingClientRect?.();
                if (rect && Number.isFinite(rect.top)) top = rect.top;
            } catch (_) {}
            return getQueueHeightViewportLimit(
                (typeof window !== "undefined" ? window.innerHeight : 0),
                top
            );
        };

        let saturnQueueHeightPx = getEffectiveQueueHeight();

        const ensureQueueHandleStyles = () => {
            if (document.getElementById("saturn-queue-overlay-height")) return;
            const style = document.createElement("style");
            style.id = "saturn-queue-overlay-height";
            style.textContent = `
                .saturn-queue-resize-handle {
                    width: 100%;
                    height: 12px;
                    cursor: ns-resize;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    flex-shrink: 0;
                    margin-top: auto;
                    background: transparent;
                    transition: background 0.15s ease;
                    user-select: none;
                    touch-action: none;
                    z-index: 25;
                }
                .saturn-queue-resize-handle:hover,
                .saturn-queue-resize-handle.active {
                    background: rgba(245, 158, 11, 0.2);
                }
                .saturn-queue-resize-bar {
                    width: 36px;
                    height: 3px;
                    border-radius: 2px;
                    background: color-mix(in srgb, var(--muted-foreground, #a1a1aa) 45%, var(--border, transparent));
                    transition: background 0.15s ease, width 0.15s ease;
                }
                .saturn-queue-resize-handle:hover .saturn-queue-resize-bar,
                .saturn-queue-resize-handle.active .saturn-queue-resize-bar {
                    background: #f59e0b;
                    width: 52px;
                }
            `;
            document.head.appendChild(style);
        };

        const applyQueueOverlayHeight = (val) => {
            const overlay = document.querySelector('[data-testid="queue-progress-overlay"]');
            if (!overlay) return;
            saturnQueueHeightPx = clampQueueHeight(val, getAvailableQueueHeight(overlay));
            if (saturnQueueHeightPx > 0) {
                overlay.style.setProperty("max-height", `${saturnQueueHeightPx}px`, "important");
            } else {
                overlay.style.removeProperty("max-height");
            }
        };

        const attachQueueResizeHandle = (overlay) => {
            if (!overlay || overlay.querySelector(".saturn-queue-resize-handle")) return;

            ensureQueueHandleStyles();

            const handle = document.createElement("div");
            handle.className = "saturn-queue-resize-handle";
            handle.title = "Drag to resize queue overlay (remembers size per monitor)";
            handle.innerHTML = `<div class="saturn-queue-resize-bar"></div>`;

            handle.addEventListener("pointerdown", (e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                e.stopPropagation();

                const startY = e.clientY;
                const startH = clampQueueHeight(
                    overlay.offsetHeight || saturnQueueHeightPx || getEffectiveQueueHeight() || 360,
                    getAvailableQueueHeight(overlay)
                ) || 360;
                handle.classList.add("active");
                document.body.style.cursor = "ns-resize";

                let currentH = startH;
                let rafPending = false;
                let rafId = 0;
                let finished = false;

                try {
                    if (handle.setPointerCapture) handle.setPointerCapture(e.pointerId);
                } catch (_) {}

                const applyFrame = () => {
                    rafPending = false;
                    rafId = 0;
                    applyQueueOverlayHeight(currentH);
                };

                const onPointerMove = (me) => {
                    const dy = me.clientY - startY;
                    currentH = Math.max(
                        QUEUE_HEIGHT_MIN,
                        Math.min(
                            getAvailableQueueHeight(overlay),
                            Math.round(startH + dy)
                        )
                    );
                    if (!rafPending) {
                        rafPending = true;
                        rafId = requestAnimationFrame(applyFrame);
                    }
                };

                const finishDrag = () => {
                    if (finished) return;
                    finished = true;

                    if (rafId) {
                        cancelAnimationFrame(rafId);
                        rafId = 0;
                    }

                    window.removeEventListener("pointermove", onPointerMove);
                    window.removeEventListener("pointerup", finishDrag);
                    window.removeEventListener("pointercancel", finishDrag);
                    window.removeEventListener("blur", finishDrag);
                    try {
                        if (handle.releasePointerCapture) handle.releasePointerCapture(e.pointerId);
                    } catch (_) {}

                    handle.classList.remove("active");
                    document.body.style.cursor = "";

                    currentH = clampQueueHeight(currentH, getAvailableQueueHeight(overlay));
                    applyQueueOverlayHeight(currentH);

                    const screenKey = getScreenProfileKey();
                    try {
                        localStorage.setItem(`Comfy.SaturnNodes.QueueHeight.${screenKey}`, String(currentH));
                    } catch (_) {}

                    writeComfySetting("SaturnNodes.⏸️ Pause Controls.08_QueueOverlayMaxHeight", currentH);
                };

                window.addEventListener("pointermove", onPointerMove);
                window.addEventListener("pointerup", finishDrag);
                window.addEventListener("pointercancel", finishDrag);
                window.addEventListener("blur", finishDrag);
            });

            overlay.appendChild(handle);
            if (!saturnQueueHeightPx) {
                saturnQueueHeightPx = getEffectiveQueueHeight();
            }
            applyQueueOverlayHeight(saturnQueueHeightPx);
        };

        const QUEUE_OVERLAY_SELECTOR = '[data-testid="queue-progress-overlay"]';
        const existingQueueOverlay = document.querySelector(QUEUE_OVERLAY_SELECTOR);
        if (existingQueueOverlay) attachQueueResizeHandle(existingQueueOverlay);

        const mutationTouchesQueueOverlay = (mutations) => {
            for (const m of mutations) {
                if (m.type !== "childList") continue;
                if (m.target?.nodeType === 1 && (m.target.matches?.(QUEUE_OVERLAY_SELECTOR) || m.target.closest?.(QUEUE_OVERLAY_SELECTOR))) {
                    return true;
                }
                for (const node of m.addedNodes || []) {
                    if (node.nodeType === 1 && (node.matches?.(QUEUE_OVERLAY_SELECTOR) || node.querySelector?.(QUEUE_OVERLAY_SELECTOR))) {
                        return true;
                    }
                }
            }
            return false;
        };

        const queueOverlayObserver = new MutationObserver((mutations) => {
            if (!mutationTouchesQueueOverlay(mutations)) return;
            const overlay = document.querySelector(QUEUE_OVERLAY_SELECTOR);
            if (overlay) {
                attachQueueResizeHandle(overlay);
            }
        });
        queueOverlayObserver.observe(document.body, { childList: true, subtree: true });

        let queueResizeFrame = 0;
        const scheduleQueueHeightReapply = () => {
            if (queueResizeFrame) return;
            const run = () => {
                queueResizeFrame = 0;
                applyQueueOverlayHeight(getEffectiveQueueHeight());
            };
            queueResizeFrame = (typeof requestAnimationFrame === "function")
                ? requestAnimationFrame(run)
                : setTimeout(run, 16);
        };
        window.addEventListener("resize", scheduleQueueHeightReapply);

        // =========================================================================
        // 1. GROUP: 🎨 UI Tweaks (sortOrder 12000..11900)
        // =========================================================================

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 UI Tweaks.01_FullWidthWorkflowTabs",
            category: ["SaturnNodes", "🎨 UI Tweaks", "Full-Width Workflow Tabs"],
            sortOrder: 12000,
            name: "Full-Width Workflow Tabs",
            type: "boolean",
            defaultValue: true,
            tooltip: "Removes the 150px filename cap on top workflow tabs so full workflow names stay visible when space permits.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                applyFullWidthWorkflowTabs(Boolean(value));
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 UI Tweaks.02_ColoredWorkflowTabs",
            category: ["SaturnNodes", "🎨 UI Tweaks", "Muted Pastel Workflow Tab Colors"],
            sortOrder: 11990,
            name: "Muted Pastel Workflow Tab Colors",
            type: "boolean",
            defaultValue: true,
            tooltip: "Gives each open workflow tab a subtle, theme-aware pastel tint so tabs are easy to tell apart in both Dark and Light themes.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                applyColoredWorkflowTabs(Boolean(value));
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.00_EnableCustomColors",
            category: ["SaturnNodes", "🎨 UI Tweaks", "Enable Custom SaturnNodes Colors"],
            sortOrder: 11980,
            name: "Enable Custom SaturnNodes Colors",
            type: "boolean",
            defaultValue: false,
            tooltip: "Applies custom amber colors to SaturnNodes on the canvas. When disabled (default), nodes use default ComfyUI colors.",
            onChange(_value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                updateAllSaturnNodeColors();
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.00_CustomNodeHeaderColor",
            category: ["SaturnNodes", "🎨 UI Tweaks", "Custom Node Title Color"],
            sortOrder: 11970,
            name: "Custom Node Title Color",
            type: "color",
            defaultValue: "#6a3f20",
            tooltip: "Title / header bar color for SaturnNodes on canvas when custom colors are enabled.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                normalizeHexColor(value, "#6a3f20");
                updateAllSaturnNodeColors();
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.00_CustomNodeBgColor",
            category: ["SaturnNodes", "🎨 UI Tweaks", "Custom Node Body Color"],
            sortOrder: 11960,
            name: "Custom Node Body Color",
            type: "color",
            defaultValue: "#472a15",
            tooltip: "Body background color for SaturnNodes on canvas when custom colors are enabled.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                normalizeHexColor(value, "#472a15");
                updateAllSaturnNodeColors();
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.08_QueueOverlayMaxHeight",
            category: ["SaturnNodes", "🎨 UI Tweaks", "Visible Queue Items (Height)"],
            sortOrder: 11950,
            name: "Visible Queue Items (Height)",
            type: "slider",
            attrs: { min: 0, max: 1200, step: 1 },
            defaultValue: 0,
            tooltip: "Limits the visible height of the queue overlay panel in pixels (e.g. 360 ≈ 10 items, 500 ≈ 15 items) with a scrollbar. You can also drag the bottom edge of the queue overlay directly on screen (remembers size per monitor). Set to 0 for Native.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                const num = parseInt(value, 10) || 0;
                const screenKey = getScreenProfileKey();
                if (typeof localStorage !== "undefined") {
                    try {
                        if (num > 0) {
                            localStorage.setItem(`Comfy.SaturnNodes.QueueHeight.${screenKey}`, String(num));
                        } else {
                            localStorage.removeItem(`Comfy.SaturnNodes.QueueHeight.${screenKey}`);
                        }
                    } catch (_) {}
                }
                applyQueueOverlayHeight(num);
            }
        });
        // Re-apply persisted queue height after setting registration (ComfyUI may
        // hydrate the slider value asynchronously from comfy.settings.json).
        saturnQueueHeightPx = getEffectiveQueueHeight();
        if (saturnQueueHeightPx > 0) {
            applyQueueOverlayHeight(saturnQueueHeightPx);
        }

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 UI Tweaks.03a_EnableAssetsSizeSlider",
            category: ["SaturnNodes", "🎨 UI Tweaks", "Enable Assets Size Slider"],
            sortOrder: 11940,
            name: "Enable Assets Size Slider",
            type: "boolean",
            defaultValue: false,
            tooltip: "Opt-in (disabled by default). Adds a per-screen thumbnail size multiplier slider to the Assets sidebar. Warning: overriding grid columns breaks ComfyUI's VirtualGrid uniform-height scroll math and can cause scroll jumps or blank gaps in long asset lists.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                window.dispatchEvent(new CustomEvent("saturnnodes:assets-slider-change", { detail: { enabled: Boolean(value) } }));
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 UI Tweaks.03_AdaptiveAssetsAspectRatio",
            category: ["SaturnNodes", "🎨 UI Tweaks", "Adaptive Assets Row Aspect Ratio"],
            sortOrder: 11930,
            name: "Adaptive Assets Row Aspect Ratio",
            type: "boolean",
            defaultValue: false,
            tooltip: "Opt-in (disabled by default). Adapts each Assets grid row's thumbnail aspect ratio to match the images in that row (e.g. 9:16 or 16:9) instead of 1:1 squares. Warning: overriding per-row aspect ratios breaks ComfyUI's VirtualGrid uniform-height scroll math and can cause scroll jumps or blank gaps in long asset lists.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                window.dispatchEvent(new CustomEvent("saturnnodes:assets-ar-change", { detail: { enabled: Boolean(value) } }));
            }
        });

        // =========================================================================
        // 2. GROUP: 🖼️ Visual Loaders (sortOrder 11000..10900)
        // =========================================================================

        const renderCivitaiKey = renderSecretInputSetting(
            "SaturnNodes.🖼️ Visual Loaders.01_CivitaiApiKey",
            "civitai_api_key",
            "Civitai API Key",
            "Civitai API Key"
        );
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.01_CivitaiApiKey",
            category: ["SaturnNodes", "🖼️ Visual Loaders", "Civitai API Key"],
            sortOrder: 11000,
            name: "Civitai API Key",
            type: renderCivitaiKey,
            defaultValue: "",
            tooltip: "Optional. Civitai SHA256 search works publicly without a key for normal models. Only needed for NSFW/private models or higher rate limits. Saved exclusively in SaturnNodes' backend .env file. Whitespace is automatically stripped."
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.02_EnableCivitaiScraping",
            category: ["SaturnNodes", "🖼️ Visual Loaders", "Enable Civitai Auto-Scraping"],
            sortOrder: 10990,
            name: "Enable Civitai Auto-Scraping",
            type: "boolean",
            defaultValue: false,
            tooltip: "Toggles automated downloading of preview thumbnails for new LoRAs from Civitai via SHA256 file hashes. Note: SHA256 hash searching will always work regardless of this setting when matching local models.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ enable_civitai_scraping: value ? "true" : "false" });
            }
        });

        const renderTmdbKey = renderSecretInputSetting(
            "SaturnNodes.🖼️ Visual Loaders.03_TMDBApiKey",
            "tmdb_api_key",
            "TMDB Access Token",
            "TMDB Access Token"
        );
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.03_TMDBApiKey",
            category: ["SaturnNodes", "🖼️ Visual Loaders", "TMDB Access Token"],
            sortOrder: 10980,
            name: "TMDB Access Token",
            type: renderTmdbKey,
            defaultValue: "",
            tooltip: "Optional. Accepts TMDB v3 API keys or TMDB v4 Read Access Tokens (eyJ...). Saved exclusively in SaturnNodes' backend .env file. Used for actor and media preview image lookup. Whitespace is automatically stripped."
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.04_EnableTMDBScraping",
            category: ["SaturnNodes", "🖼️ Visual Loaders", "Enable TMDB Auto-Scraping"],
            sortOrder: 10970,
            name: "Enable TMDB Auto-Scraping",
            type: "boolean",
            defaultValue: false,
            tooltip: "Toggles automated downloading of media preview thumbnails from TMDB. Default is disabled.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ enable_tmdb_scraping: value ? "true" : "false" });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.05_EnableLoraUsage",
            category: ["SaturnNodes", "🖼️ Visual Loaders", "Enable LoRA Usage Tracking"],
            sortOrder: 10960,
            name: "Enable LoRA Usage Tracking",
            type: "boolean",
            defaultValue: true,
            tooltip: "Toggles tracking and displaying LoRA usage counts & visual rank badges (🔥, Gold, Silver, Bronze) in the LoRA picker. Existing usage history is preserved when disabled.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ enable_lora_usage: value ? "true" : "false" });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.05_EnableCharacterUsage",
            category: ["SaturnNodes", "🖼️ Visual Loaders", "Enable Character Preset Usage Tracking"],
            sortOrder: 10950,
            name: "Enable Character Preset Usage Tracking",
            type: "boolean",
            defaultValue: true,
            tooltip: "Toggles tracking and displaying Character Preset Picker usage counts, badges and 'Usage' sorting. Existing usage history is preserved when disabled.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ enable_character_usage: value ? "true" : "false" });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.05b_CharacterRankBorders",
            category: ["SaturnNodes", "🖼️ Visual Loaders", "Enable Character Preset Rank Borders"],
            sortOrder: 10940,
            name: "Enable Character Preset Rank Borders",
            type: "boolean",
            defaultValue: true,
            tooltip: "Adds gold/silver/bronze rank borders for the 3 most-used Character Preset Picker cards and an animated RGB border at 1,000+ uses alongside the always-visible usage badges. Turn off to remove the colored rank borders while keeping usage count badges.",
            onChange(_value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                const nodes = app.graph?._nodes || app.graph?.nodes || [];
                nodes.forEach((node) => {
                    const picker = node?._saturnCharacterPicker;
                    if (picker && typeof picker.refreshRankBorders === "function") {
                        picker.refreshRankBorders();
                    }
                });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.07_BypassThumbnailDownscaling",
            category: ["SaturnNodes", "🖼️ Visual Loaders", "Disable Thumbnail Downscaling (Serve Raw)"],
            sortOrder: 10930,
            name: "Disable Thumbnail Downscaling (Serve Raw)",
            type: "boolean",
            defaultValue: false,
            tooltip: "Applies to Visual LoRA Loader and Character Preset Picker. When enabled, serves full-resolution original preview images directly without generating downscaled WebP thumbnails. Default is disabled (downscaled WebP thumbnails enabled for faster UI rendering)."
        });

        const renderScrapesCacheBtn = renderSettingButton("🗑️ Clear Scrapes Cache", "⏳ Clearing...", "✅ Cache Reset!", async () => {
            const resp = await authenticatedFetch("/saturnnodes/scrapes/clear", { method: "POST" });
            if (!resp || !resp.ok) {
                throw new Error(`HTTP ${resp?.status || "?"}: Failed to reset scrapes cache`);
            }
            const data = await resp.json();
            if (data && data.status === "ok") {
                showToast("success", "🪐 SaturnNodes", "Failed scrapes cache successfully reset.");
                return data;
            }
            throw new Error((data && data.message) || "Failed to reset scrapes cache");
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.06_ResetScrapesCache",
            category: ["SaturnNodes", "🖼️ Visual Loaders", "Reset Failed Scrapes Cache"],
            sortOrder: 10920,
            name: "Reset Failed Scrapes Cache",
            type: renderScrapesCacheBtn,
            defaultValue: "",
            tooltip: "Immediately clears failed_scrapes.json so Civitai and TMDB can retry downloading missing preview thumbnails on the next folder scan."
        });

        // =========================================================================
        // 3. GROUP: 👁️ Live Preview (sortOrder 10000..9900)
        // =========================================================================

        app.ui.settings.addSetting({
            id: "SaturnNodes.👁️ Live Preview.01_EnableFloatingDock",
            category: ["SaturnNodes", "👁️ Live Preview", "Enable Floating Latent Dock"],
            sortOrder: 10000,
            name: "Enable Floating Latent Dock",
            type: "boolean",
            defaultValue: true,
            tooltip: "Adds a floating picture-in-picture Live Latent preview dock to the bottom-right corner and a toggle button to the canvas toolbar.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                try {
                    window.dispatchEvent(new CustomEvent("saturnnodes:dock-mode-change", { detail: { enabled: Boolean(value) } }));
                } catch (_) {}
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.👁️ Live Preview.02a_FloatingDockMaxWidth",
            category: ["SaturnNodes", "👁️ Live Preview", "Floating Dock Max Width"],
            sortOrder: 9990,
            name: "Floating Dock Max Width",
            type: "slider",
            attrs: { min: 100, max: 2000, step: 1 },
            defaultValue: 280,
            tooltip: "Maximum width limit (in pixels) for the floating live preview dock (100px to 2000px, 1px steps). Drag the dock's top-left corner to set any box size; the dock itself always matches the exact latent aspect ratio without distortion.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                const parsed = parseInt(value, 10);
                if (!Number.isFinite(parsed)) return;
                const num = Math.max(100, Math.min(2000, parsed));
                if (!(typeof window !== "undefined" && window.__saturnDockSyncingSize)) {
                    try {
                        localStorage.removeItem(`Comfy.SaturnNodes.DockSize.${getScreenProfileKey()}`);
                    } catch (_) {}
                }
                try {
                    window.dispatchEvent(new CustomEvent("saturnnodes:dock-size-change", { detail: { maxW: num } }));
                } catch (_) {}
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.👁️ Live Preview.02b_FloatingDockMaxHeight",
            category: ["SaturnNodes", "👁️ Live Preview", "Floating Dock Max Height"],
            sortOrder: 9980,
            name: "Floating Dock Max Height",
            type: "slider",
            attrs: { min: 100, max: 2000, step: 1 },
            defaultValue: 280,
            tooltip: "Maximum height limit (in pixels) for the floating live preview dock (100px to 2000px, 1px steps). Drag the dock's top-left corner to set any box size; the dock itself always matches the exact latent aspect ratio without distortion.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                const parsed = parseInt(value, 10);
                if (!Number.isFinite(parsed)) return;
                const num = Math.max(100, Math.min(2000, parsed));
                if (!(typeof window !== "undefined" && window.__saturnDockSyncingSize)) {
                    try {
                        localStorage.removeItem(`Comfy.SaturnNodes.DockSize.${getScreenProfileKey()}`);
                    } catch (_) {}
                }
                try {
                    window.dispatchEvent(new CustomEvent("saturnnodes:dock-size-change", { detail: { maxH: num } }));
                } catch (_) {}
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.👁️ Live Preview.03_DockModeWhenIdle",
            category: ["SaturnNodes", "👁️ Live Preview", "Dock Mode when Idle"],
            sortOrder: 9970,
            name: "Dock Mode when Idle",
            type: "combo",
            options: ["Auto-Hide", "Keep Dock Visible", "View Image"],
            defaultValue: "Auto-Hide",
            tooltip:
                "Auto-Hide: hide the dock when idle and show it when sampling. " +
                "Keep Dock Visible: always show the dock. " +
                "View Image: after a run finishes, show the decoded final output image until the next run's first latent.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                try {
                    window.dispatchEvent(new CustomEvent("saturnnodes:dock-mode-change", { detail: { mode: value } }));
                } catch (_) {}
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.👁️ Live Preview.04_ShowIntermediateDecodedImages",
            category: ["SaturnNodes", "👁️ Live Preview", "Show Intermediate Decoded Images"],
            sortOrder: 9960,
            name: "Show Intermediate Decoded Images",
            type: "boolean",
            defaultValue: false,
            tooltip: "Off (default): only display the final saved output image (matching the Assets pane) after the run completes, keeping live latents visible during multi-stage workflows and ignoring temporary PreviewImage nodes. On: also display intermediate decoded images on the dock as each stage finishes."
        });

        // =========================================================================
        // 4. GROUP: ⏸️ Pause Controls (sortOrder 9000..8900)
        // =========================================================================

        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.01_DefaultStateOnLaunch",
            category: ["SaturnNodes", "⏸️ Pause Controls", "Default State on Launch"],
            sortOrder: 9000,
            name: "Default State on Launch",
            type: "combo",
            options: ["Running", "Paused"],
            defaultValue: "Running",
            tooltip: "Choose whether execution starts in Paused state or Running state on ComfyUI startup (default: Running).",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ default_pause_state: value });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.02_DefaultPauseAction",
            category: ["SaturnNodes", "⏸️ Pause Controls", "Default Pause Action"],
            sortOrder: 8990,
            name: "Default Pause Action",
            type: "combo",
            options: [
                { text: "Pause (Finish)", value: "Finish Active Prompt" },
                { text: "Pause (Instant)", value: "Instant Resume Node" }
            ],
            defaultValue: "Finish Active Prompt",
            tooltip: "Default pause mode on startup: 'Pause (Finish)' finishes the current workflow and pauses before the next; 'Pause (Instant)' pauses immediately at the current step and resumes later.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                const modeKey = (value === "Instant Resume Node" || value === "Pause (Instant)") ? "instantly" : "after_finish";
                postSaturnNodesSettings({ default_pause_mode: modeKey });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.02b_PersistPauseState",
            category: ["SaturnNodes", "⏸️ Pause Controls", "Persist Pause State Across Restarts"],
            sortOrder: 8980,
            name: "Persist Pause State Across Restarts",
            type: "boolean",
            defaultValue: false,
            tooltip: "When enabled, the last manual Pause/Continue state and pause mode are restored on the next ComfyUI start (overrides the launch defaults above).",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ persist_pause_state: value ? "true" : "false" });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.03_EnableToolbarButton",
            category: ["SaturnNodes", "⏸️ Pause Controls", "Enable Top Toolbar Button"],
            sortOrder: 8970,
            name: "Enable Top Toolbar Button",
            type: "boolean",
            defaultValue: true,
            tooltip: "Displays the Pause & Continue button group in the top action bar.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                const group = document.querySelector(".pq-button-group");
                if (group) {
                    group.style.display = value ? "inline-flex" : "none";
                }
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.04_ToolbarButtonUnpausedColor",
            category: ["SaturnNodes", "⏸️ Pause Controls", "Toolbar Button Unpaused Color"],
            sortOrder: 8960,
            name: "Toolbar Button Unpaused Color",
            type: "color",
            defaultValue: "#16a34a",
            tooltip: "Color for the Pause toolbar button when execution is unpaused/running (default: #16a34a).",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                const hex = normalizeHexColor(value, "#16a34a");
                document.documentElement.style.setProperty("--pq-unpaused-color", hex);
                postSaturnNodesSettings({ pause_button_unpaused_color: hex });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.05_ToolbarButtonPausedColor",
            category: ["SaturnNodes", "⏸️ Pause Controls", "Toolbar Button Paused Color"],
            sortOrder: 8950,
            name: "Toolbar Button Paused Color",
            type: "color",
            defaultValue: "#ea580c",
            tooltip: "Color for the Pause toolbar button when execution is paused (default: #ea580c).",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                const hex = normalizeHexColor(value, "#ea580c");
                document.documentElement.style.setProperty("--pq-paused-color", hex);
                postSaturnNodesSettings({ pause_button_paused_color: hex });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.06_EnableTrayIcon",
            category: ["SaturnNodes", "⏸️ Pause Controls", "Enable System Tray Icon (Pause Controls)"],
            sortOrder: 8940,
            name: "Enable System Tray Icon (Pause Controls)",
            type: "boolean",
            defaultValue: false,
            tooltip: "Displays an OS system tray icon with real-time queue status colors and outside-browser Pause/Continue controls. Independent from the Stealth Queue Counter tray icon.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ enable_tray_icon: value ? "true" : "false" });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.06b_EnableQueueCounterTray",
            category: ["SaturnNodes", "⏸️ Pause Controls", "Enable Stealth Queue Counter Tray Icon"],
            sortOrder: 8935,
            name: "Enable Stealth Queue Counter Tray Icon",
            type: "boolean",
            defaultValue: false,
            tooltip: "Displays a separate, minimal OS system tray icon showing only the remaining task count (running + queued) on a transparent background. Clicking opens nothing and no tooltip or menu is shown. Independent from the Pause Controls tray icon.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ enable_queue_counter_tray: value ? "true" : "false" });
            }
        });

        // =========================================================================
        // 5. GROUP: 💾 Persistent Queue (sortOrder 8000..7900)
        // =========================================================================

        app.ui.settings.addSetting({
            id: "SaturnNodes.💾 Persistent Queue.01_EnablePersistentQueue",
            category: ["SaturnNodes", "💾 Persistent Queue", "Enable Persistent Queue (Auto-Recovery)"],
            sortOrder: 8000,
            name: "Enable Persistent Queue (Auto-Recovery)",
            type: "boolean",
            defaultValue: true,
            tooltip: "Automatically persists unfinished batch queue items to disk and restores them after server or browser crashes.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ enable_persistent_queue: value ? "true" : "false" });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.💾 Persistent Queue.02_RecoveryLaunchState",
            category: ["SaturnNodes", "💾 Persistent Queue", "Recovery Launch State"],
            sortOrder: 7990,
            name: "Recovery Launch State",
            type: "combo",
            options: ["Match Default", "Force Paused", "Force Running"],
            defaultValue: "Match Default",
            tooltip: "Override launch state when unfinished queue items are recovered on startup.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ persistent_queue_restored_state: value });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.💾 Persistent Queue.03_MaxRestoreRetries",
            category: ["SaturnNodes", "💾 Persistent Queue", "Max Restore Retries"],
            sortOrder: 7980,
            name: "Max Restore Retries",
            type: "number",
            attrs: { min: 0, max: 10, step: 1 },
            defaultValue: 0,
            tooltip: "How many times a queue item that fails to restore may be retried on later launches before it is dropped (0 = drop immediately, max 10).",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                const retries = Math.max(0, Math.min(10, parseInt(value, 10) || 0));
                postSaturnNodesSettings({ persistent_queue_max_retries: retries });
            }
        });

        // =========================================================================
        // 6. GROUP: 🧬 Batch Queue (sortOrder 7000..6900)
        // =========================================================================

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 Batch Queue.01_QueueBatchStyle",
            category: ["SaturnNodes", "🧬 Batch Queue", "Queue History Batch Visualization"],
            sortOrder: 7000,
            name: "Queue History Batch Visualization",
            type: "combo",
            options: [
                { text: "Vertical Line", value: "line" },
                { text: "Colored Background", value: "colored" },
                { text: "None", value: "none" }
            ],
            defaultValue: "line",
            tooltip: "Choose how batches are highlighted in the Queue History list: 1D vertical git-graph line, subtle tinted card background (matching Colored Workflow Tabs), or none.",
            onChange() {
                window.dispatchEvent(new CustomEvent("saturnnodes_batch_settings_changed"));
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 Batch Queue.01a_AssetPaneBatchStyle",
            category: ["SaturnNodes", "🧬 Batch Queue", "Asset Pane Batch Visualization"],
            sortOrder: 6998,
            name: "Asset Pane Batch Visualization",
            type: "combo",
            options: [
                { text: "Vertical Line", value: "line" },
                { text: "Colored Background", value: "colored" },
                { text: "None", value: "none" }
            ],
            defaultValue: "colored",
            tooltip: "Choose how batches are highlighted on cards in the Media Assets sidebar: left vertical accent line, full tinted card background (including thumbnail background), or none.",
            onChange() {
                window.dispatchEvent(new CustomEvent("saturnnodes_batch_settings_changed"));
            }
        });

        const applyBatchColorIntensity = (rawVal) => {
            const pct = Math.max(5, Math.min(100, Number(rawVal) || 50));
            const scale = pct / 50; // 50% = baseline (14% bg), 25% = half as intense (7% bg), 100% = 2x (28% bg)
            const root = document.documentElement?.style;
            if (!root) return;
            root.setProperty("--saturn-batch-bg-pct", `${Math.round(14 * scale)}%`);
            root.setProperty("--saturn-batch-bg-hover-pct", `${Math.round(20 * scale)}%`);
            root.setProperty("--saturn-batch-border-pct", `${Math.min(100, Math.round(34 * scale))}%`);
            root.setProperty("--saturn-batch-border-hover-pct", `${Math.min(100, Math.round(48 * scale))}%`);
            root.setProperty("--saturn-batch-bar-pct", `${Math.min(100, Math.round(72 * Math.max(0.45, scale)))}%`);
            root.setProperty("--saturn-batch-media-pct", `${Math.round(12 * scale)}%`);
            root.setProperty("--saturn-batch-media-hover-pct", `${Math.round(16 * scale)}%`);
        };

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 Batch Queue.01c_BatchColorIntensity",
            category: ["SaturnNodes", "🧬 Batch Queue", "Batch Color Intensity (%)"],
            sortOrder: 6994,
            name: "Batch Color Intensity (%)",
            type: "slider",
            attrs: { min: 5, max: 100, step: 5 },
            defaultValue: 50,
            tooltip: "Controls how strong the Colored Background tint is in Queue History and Media Assets (5% = very subtle, 50% = default, 100% = vivid).",
            onChange(value) {
                applyBatchColorIntensity(value);
            }
        });
        applyBatchColorIntensity(readComfySetting("SaturnNodes.🎨 Batch Queue.01c_BatchColorIntensity") ?? 50);

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 Batch Queue.01b_BatchCounterLocation",
            category: ["SaturnNodes", "🧬 Batch Queue", "Batch Item Counter (● i/N)"],
            sortOrder: 6995,
            name: "Batch Item Counter (● i/N)",
            type: "combo",
            options: [
                { text: "Both (Queue History & Asset Pane)", value: "both" },
                { text: "Queue History Only", value: "queue" },
                { text: "Asset Pane Only", value: "assets" },
                { text: "Off", value: "none" }
            ],
            defaultValue: "both",
            tooltip: "Where to display the compact batch position counter (e.g. ● 10/12) for multi-item batches: Queue History, Asset Pane, both, or off.",
            onChange() {
                window.dispatchEvent(new CustomEvent("saturnnodes_batch_settings_changed"));
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 Batch Queue.02_SnapshotGuard",
            category: ["SaturnNodes", "🧬 Batch Queue", "Batch Graph Snapshot Guard"],
            sortOrder: 6990,
            name: "Batch Graph Snapshot Guard",
            type: "boolean",
            defaultValue: true,
            tooltip: "Snapshots prompt text, LoRA selections and node inputs when you click Queue (or when a batch is queued behind an in-flight submission), so edits made while ComfyUI is still loading cannot corrupt already queued prompts. Random seeds continue to randomize."
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 Batch Queue.03_TabSafeBatchSubmission",
            category: ["SaturnNodes", "🧬 Batch Queue", "Tab-Safe Click-Time Batch Submission"],
            sortOrder: 6980,
            name: "Tab-Safe Click-Time Batch Submission",
            type: "boolean",
            defaultValue: false,
            tooltip: "Snapshots the workflow once the instant you click Run for multi-item batches (x10, x100) and submits all items directly from that frozen snapshot (stepping randomize/increment/decrement seeds per item, including inside subgraphs). Lets you switch workflow tabs or edit the canvas immediately without ComfyUI aborting the remaining items."
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 Batch Queue.04_LockWorkflowSwitchDuringBatch",
            category: ["SaturnNodes", "🧬 Batch Queue", "Block Tab Switch While Queuing Non-Tab-Safe Batch"],
            sortOrder: 6970,
            name: "Block Tab Switch While Queuing Non-Tab-Safe Batch",
            type: "boolean",
            defaultValue: false,
            tooltip: "When Tab-Safe Click-Time Batch Submission is disabled and a multi-item batch is actively being queued, blocks clicks on workflow tabs and shows a warning toast until submission completes so ComfyUI cannot abort the remaining items."
        });

        // =========================================================================
        // 7. GROUP: 📋 Prompt Actions (sortOrder 6000..5900)
        // =========================================================================

        app.ui.settings.addSetting({
            id: "SaturnNodes.📋 Prompt Actions.01_EnableAssetsCopyPromptButton",
            category: ["SaturnNodes", "📋 Prompt Actions", "Show \"Copy Prompt\" Button on Images"],
            sortOrder: 6000,
            name: "Show \"Copy Prompt\" Button on Images",
            type: "boolean",
            defaultValue: true,
            tooltip: "Shows the 📋 'Copy Prompt' overlay action button when hovering over generated images in the Assets / History pane and preview nodes."
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.📋 Prompt Actions.02_EnableContextMenuCopyPrompt",
            category: ["SaturnNodes", "📋 Prompt Actions", "Show Right-Click \"Copy Prompt\" Menu Action"],
            sortOrder: 5990,
            name: "Show Right-Click \"Copy Prompt\" Menu Action",
            type: "boolean",
            defaultValue: true,
            tooltip: "Adds '📋 Copy Prompt' to node right-click context menus."
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.📋 Prompt Actions.03_CheckParametersMetadata",
            category: ["SaturnNodes", "📋 Prompt Actions", "Read Image Parameters Metadata"],
            sortOrder: 5980,
            name: "Read Image Parameters Metadata",
            type: "boolean",
            defaultValue: true,
            tooltip: "When enabled, Copy Prompt checks runtime A1111 / Image Saver 'parameters' (and EXIF UserComment) metadata first. Recommended for batch/iterator workflows where Image Saver stores the exact prompt used.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ copy_prompt_check_parameters: value ? "true" : "false" });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.📋 Prompt Actions.04_CheckWorkflowPromptGraph",
            category: ["SaturnNodes", "📋 Prompt Actions", "Read Workflow Prompt Graph"],
            sortOrder: 5970,
            name: "Read Workflow Prompt Graph",
            type: "boolean",
            defaultValue: true,
            tooltip: "When enabled, Copy Prompt falls back to tracing the embedded ComfyUI API prompt graph if no parameters metadata was found (or if reading parameters is disabled).",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ copy_prompt_check_graph: value ? "true" : "false" });
            }
        });

        // =========================================================================
        // 8. GROUP: 🔄 Prompt Iterator (sortOrder 5000..4900)
        // =========================================================================

        app.ui.settings.addSetting({
            id: "SaturnNodes.🔄 Prompt Iterator.01_ClearOnLaunch",
            category: ["SaturnNodes", "🔄 Prompt Iterator", "Clear State on Launch"],
            sortOrder: 5000,
            name: "Clear State on Launch",
            type: "boolean",
            defaultValue: false,
            tooltip: "Privacy setting. When enabled, prompt_iterator_state.json will be emptied automatically every time ComfyUI starts up.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ clear_prompt_iterator_on_launch: value ? "true" : "false" });
            }
        });

        const renderResetQueuesBtn = renderSettingButton("🔄 Reset All Queues", "⏳ Resetting...", "✅ State Reset!", async () => {
            const approved = confirm("🪐 Reset all active Prompt Iterator queues?\n\nThis immediately empties all active prompt queues and resets iterator state across all workflows.");
            if (!approved) return false;

            const resp = await authenticatedFetch("/saturnnodes/prompt_iterator/clear", { method: "POST" });
            if (!resp || !resp.ok) {
                throw new Error(`HTTP ${resp?.status || "?"}: Failed to clear prompt iterator state`);
            }
            const data = await resp.json();
            if (data && data.status === "ok") {
                showToast("success", "🪐 SaturnNodes", "Prompt Iterator queues successfully reset.");
                return data;
            }
            throw new Error((data && data.message) || "Failed to clear prompt iterator state");
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🔄 Prompt Iterator.02_ResetActiveQueues",
            category: ["SaturnNodes", "🔄 Prompt Iterator", "Reset Active Queues State"],
            sortOrder: 4990,
            name: "Reset Active Queues State",
            type: renderResetQueuesBtn,
            defaultValue: "",
            tooltip: "Immediately empties all active prompt queues and resets iterator state across all workflows."
        });

        // =========================================================================
        // 9. GROUP: 🗂️ Assets Restore (sortOrder 4000..3900)
        // =========================================================================

        const nativeAssetsNote = _nativeAssetsEnabled
            ? " (Currently bypassed on startup because ComfyUI's native SQLite Assets DB is active.)"
            : "";
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Assets Restore.01_RestoreAssetsOnLaunch",
            category: ["SaturnNodes", "🗂️ Assets Restore", "Restore Assets on Launch"],
            sortOrder: 4000,
            name: "Restore Assets on Launch",
            type: "boolean",
            defaultValue: true,
            tooltip: `Automatically populates the Assets / History pane upon ComfyUI launch with your latest generated images. Automatically skips the startup scan when ComfyUI's native SQLite Assets DB is active.${nativeAssetsNote}`,
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ enable_assets_restore: value ? "true" : "false" });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Assets Restore.02_RestoredAssetsCount",
            category: ["SaturnNodes", "🗂️ Assets Restore", "Restored Assets Count"],
            sortOrder: 3990,
            name: "Restored Assets Count",
            type: "number",
            attrs: { min: 1, max: 1000, step: 1 },
            defaultValue: 64,
            tooltip: "Number of newest images from the output folder to restore into the Assets / History pane on launch (1–1000, default: 64).",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                const parsed = parseInt(value, 10);
                const count = Number.isFinite(parsed) ? Math.max(1, Math.min(1000, parsed)) : 64;
                postSaturnNodesSettings({ restore_assets_count: count });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Assets Restore.03_RestoreAssetsRecursive",
            category: ["SaturnNodes", "🗂️ Assets Restore", "Scan Output Subfolders Recursively"],
            sortOrder: 3980,
            name: "Scan Output Subfolders Recursively",
            type: "boolean",
            defaultValue: true,
            tooltip: "When enabled, restored assets include images in nested output subfolders, not just the top-level output folder.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ restore_assets_recursive: value ? "true" : "false" });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Assets Restore.04_ShowRestoredGenerationTime",
            category: ["SaturnNodes", "🗂️ Assets Restore", "Show Generation Time on Restored Assets"],
            sortOrder: 3970,
            name: "Show Generation Time on Restored Assets",
            type: "boolean",
            defaultValue: true,
            tooltip: "Uses SaturnNodes' generation-time records to show real execution times on restored history entries. Older images keep their file mtime for ordering but show no duration when none was recorded.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ show_restored_generation_time: value ? "true" : "false" });
            }
        });

        const renderRestoreAssetsNowBtn = renderSettingButton("🖼️ Restore Now", "⏳ Restoring...", "✅ Restored!", async () => {
            const approved = confirm("🪐 Restore assets now?\n\nThis scans the output folder and adds the newest images to the Assets / History pane without restarting ComfyUI.");
            if (!approved) return null;

            const resp = await authenticatedFetch("/saturnnodes/assets/restore", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ force: true })
            });
            if (!resp || !resp.ok) {
                throw new Error(`HTTP ${resp?.status || "?"}: Restore request failed`);
            }
            const result = await resp.json();
            const debug = result.debug || {};
            showToast(
                "success",
                "🪐 Assets Restored",
                `Restored ${result.restored || 0} asset(s) (scanned ${debug.total_scanned_images ?? 0} in ${debug.elapsed_ms ?? 0} ms).`
            );
            return result;
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Assets Restore.05_RestoreNow",
            category: ["SaturnNodes", "🗂️ Assets Restore", "Restore Assets Now"],
            sortOrder: 3960,
            name: "Restore Assets Now",
            type: renderRestoreAssetsNowBtn,
            defaultValue: "",
            tooltip: "Immediately scan the output folder and restore the newest images into the Assets / History pane."
        });

        // =========================================================================
        // 10. GROUP: 📱 Mobile Gallery (sortOrder 3500..3400)
        // =========================================================================

        app.ui.settings.addSetting({
            id: "SaturnNodes.📱 Mobile Gallery.01_EnableMobileGallery",
            category: ["SaturnNodes", "📱 Mobile Gallery", "Enable Mobile Gallery"],
            sortOrder: 3500,
            name: "Enable Mobile Gallery",
            type: "boolean",
            defaultValue: false,
            tooltip: "Enables the self-contained Mobile Output Gallery & Queue Status PWA at /saturnnodes/mobile (disabled by default for security). Requires pairing via QR code or token link on non-localhost devices.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ enable_mobile_gallery: value ? "true" : "false" });
            }
        });

        const renderMobilePairingBtn = renderSettingButton("📱 Pair Phone (QR / Link)", "Opening...", null, () => {
            window.dispatchEvent(new CustomEvent("saturnnodes:open-mobile-pairing"));
            return false;
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.📱 Mobile Gallery.02_MobilePairingModal",
            category: ["SaturnNodes", "📱 Mobile Gallery", "Pair Phone (QR / Link)"],
            sortOrder: 3490,
            name: "Pair Phone (QR / Link)",
            type: renderMobilePairingBtn,
            defaultValue: "",
            tooltip: "Opens the local-only QR code pairing modal with LAN exposure status, copyable pairing link, local preview, and token regeneration."
        });

        // =========================================================================
        // 11. GROUP: 🛡️ Security (sortOrder 3000..2900)
        // =========================================================================

        app.ui.settings.addSetting({
            id: "SaturnNodes.🛡️ Security.01_AllowLocalFileExecution",
            category: ["SaturnNodes", "🛡️ Security", "Allow Local File Execution"],
            sortOrder: 3000,
            name: "Allow Local File Execution",
            type: "boolean",
            defaultValue: false,
            tooltip: "Controls whether the '🪐 ⚡ Run Local File' node is permitted to run executable files (.bat, .ps1, .exe, .sh). Disabled by default for operator security. When enabled, scripts are strictly confined to the 'ComfyUI/scripts/' directory. Execution is blocked if this setting is disabled or if the node is not interactively authorized.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ enable_local_file_execution: value ? "true" : "false" });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.07_AllowProcessManagement",
            category: ["SaturnNodes", "🛡️ Security", "Allow Process Management (Restart / Shutdown)"],
            sortOrder: 2990,
            name: "Allow Process Management (Restart / Shutdown)",
            type: "boolean",
            defaultValue: false,
            tooltip: "Enables server restart and shutdown actions from the SaturnNodes power controls. Disabled by default for security.",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ enable_process_management: value ? "true" : "false" });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🛡️ Security.02_MonitorRemoteConnections",
            category: ["SaturnNodes", "🛡️ Security", "Log Remote (Non-Localhost) Connections"],
            sortOrder: 2980,
            name: "Log Remote (Non-Localhost) Connections",
            type: "boolean",
            defaultValue: true,
            tooltip: "Logs any HTTP or WebSocket connection originating from a non-localhost IP address to ComfyUI/user/default/SaturnNodes/remote_connections.jsonl (observation only; does not block).",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ enable_remote_access_monitor: value ? "true" : "false" });
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🛡️ Security.03_NotifyRemoteConnections",
            category: ["SaturnNodes", "🛡️ Security", "Notify on Remote Connections"],
            sortOrder: 2970,
            name: "Notify on Remote Connections",
            type: "boolean",
            defaultValue: true,
            tooltip: "Shows a warning toast in local ComfyUI tabs and an OS system tray notification (when tray icon is active) whenever a non-localhost IP connects (rate-limited per IP).",
            onChange(value, oldValue) {
                if (oldValue === undefined || isHydratingBackend) return;
                postSaturnNodesSettings({ notify_remote_connections: value ? "true" : "false" });
            }
        });

        const renderViewRemoteLogBtn = renderSettingButton("📜 View Remote Connections Log", "Opening...", null, () => {
            window.dispatchEvent(new CustomEvent("saturnnodes:open-remote-connections"));
            return false;
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🛡️ Security.04_ViewRemoteConnections",
            category: ["SaturnNodes", "🛡️ Security", "Remote Connections Log"],
            sortOrder: 2960,
            name: "Remote Connections Log",
            type: renderViewRemoteLogBtn,
            defaultValue: "",
            tooltip: "Opens a local-only viewer listing every non-localhost IP, hostname, browser/device, and recent request recorded."
        });

        // =========================================================================
        // 11. GROUP: 🩺 Diagnostics (sortOrder 2000..1900)
        // =========================================================================

        const renderExportProfileBtn = renderSettingButton("📥 Export Debug Profile", "⏳ Exporting...", "✅ Exported!", async () => {
            const approved = confirm("🪐 ComfyUI-SaturnNodes Diagnostics Export\n\nExport system diagnostics for troubleshooting?\n\nNOTE: Sensitive API keys, tokens, file paths, and private prompt texts are automatically stripped and NEVER exported.");
            if (!approved) return false;

            const resp = await authenticatedFetch("/saturnnodes/debug/export");
            if (!resp || !resp.ok) {
                throw new Error(`HTTP ${resp?.status || "?"}: Failed to export debug profile`);
            }
            const data = await resp.json();
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `saturnnodes_debug_profile_${new Date().toISOString().slice(0, 10)}.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            showToast("success", "🪐 Diagnostics Exported", "Debug profile downloaded as JSON.");
            return true;
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🩺 Diagnostics.01_ExportDebugProfile",
            category: ["SaturnNodes", "🩺 Diagnostics", "Export Debug Profile"],
            sortOrder: 2000,
            name: "Export Debug Profile",
            type: renderExportProfileBtn,
            defaultValue: "",
            tooltip: "Exports non-sensitive environment diagnostics (OS, Python, PyTorch, SaturnNodes settings, local counts) as a JSON file to share when troubleshooting issues."
        });

        // =========================================================================
        // 12. GROUP: 🧩 Node Management (sortOrder 1000..900)
        // =========================================================================

        const defaultNodeMetadata = {
            FolderLoraLoader: { name: "Loaders / LoRA Loader (Folder)", desc: "🪐 📁 LoRA Loader (Folder)" },
            FolderLoraLoaderPretty: { name: "Loaders / LoRA Loader (Pretty)", desc: "🪐 ✨ LoRA Loader (Pretty)" },
            LoadRecentOutputs: { name: "Loaders / Recent Outputs", desc: "🪐 ⏱️ Recent Outputs" },
            TextLoraFinder: { name: "Loaders / Text LoRA Finder & Loader", desc: "🪐 🔎 Text LoRA Finder & Loader" },
            VisualLoraLoader: { name: "Loaders / Visual LoRA Loader", desc: "🪐 🖼️ Visual LoRA Loader" },
            CharacterPresetPicker: { name: "Loaders / Character Preset Picker", desc: "🪐 🧑‍🎤 Character Preset Picker" },
            ApplyCharacterLoRAs: { name: "Loaders / Apply Character LoRAs", desc: "🪐 🧬 Apply Character LoRAs" },
            LoadImageFromFolder: { name: "Automation / Load Image From Folder", desc: "🪐 📂 Load Image From Folder" },
            RunLocalFileNode: { name: "Automation / Run Local File", desc: "🪐 ⚡ Run Local File" },
            PreviewLatentLive: { name: "Previews / Live Latent Preview", desc: "🪐 👁️ Live Latent Preview" },
            SaturnStereo3D: { name: "3D & Previews / Stereoscopic 3D Generator", desc: "🪐 👓 Stereoscopic 3D Generator" },
            MultiTextReplacer: { name: "Utils / Multi Text Replacer", desc: "🪐 🔤 Multi Text Replacer" },
            PreviewImageSizeAspectRatio: { name: "Utils / Preview Image Size & Aspect Ratio", desc: "🪐 📐 Preview Image Size & Aspect Ratio" },
            PromptCounter: { name: "Utils / Prompt Counter", desc: "🪐 📝 Prompt Counter" },
            PromptQueueIterator: { name: "Utils / Prompt Queue Iterator", desc: "🪐 🔄 Prompt Queue Iterator" },
            SaturnDecision: { name: "Utils / Saturn Decision", desc: "🪐 ⏸️ Saturn Decision" },
            TextAspectRatioFinder: { name: "Utils / Text Aspect Ratio Finder", desc: "🪐 📐 Text Aspect Ratio Finder" },
            SaturnTextSplit: { name: "Utils / Text Split", desc: "🪐 ✂️ Text Split" }
        };

        const defaultSaturnNodeDefinitions = Array.from(SATURN_NODE_TYPES).map((key) => ({
            key,
            name: defaultNodeMetadata[key]?.name || key,
            desc: defaultNodeMetadata[key]?.desc || `🪐 ${key}`
        }));

        const rawNodeDefinitions = (_nodesInfoCache && Array.isArray(_nodesInfoCache) && _nodesInfoCache.length > 0)
            ? _nodesInfoCache.filter((n) => n && SATURN_NODE_TYPES.has(n.key))
            : defaultSaturnNodeDefinitions;

        const saturnNodeDefinitions = [...rawNodeDefinitions].sort((a, b) =>
            String(a.name || a.key).localeCompare(String(b.name || b.key))
        );

        saturnNodeDefinitions.forEach((node, index) => {
            const settingId = `SaturnNodes.🧩 Node Management.${node.key}`;
            app.ui.settings.addSetting({
                id: settingId,
                category: ["SaturnNodes", "🧩 Node Management", node.name],
                sortOrder: 1000 - index,
                name: node.name,
                type: "boolean",
                defaultValue: true,
                tooltip: `Enables or disables ${node.desc}. When disabled, the node is unregistered on server restart — existing workflows using it will fail to execute until re-enabled.`,
                onChange(value, oldValue) {
                    if (oldValue === undefined || isHydratingBackend) return;
                    updateNodeDisabledState(node.key, Boolean(value));
                }
            });
        });

        // Hydrate authoritative backend values into ComfyUI store with zero POSTs back
        await hydrateBackendSettings(saturnNodeDefinitions);

        // Apply initial visual & CSS state from resolved settings once
        const resolvedFullWidthTabs = readComfySetting("SaturnNodes.🎨 UI Tweaks.01_FullWidthWorkflowTabs");
        applyFullWidthWorkflowTabs(resolvedFullWidthTabs !== undefined ? Boolean(resolvedFullWidthTabs) : true);

        const resolvedColoredTabs = readComfySetting("SaturnNodes.🎨 UI Tweaks.02_ColoredWorkflowTabs");
        applyColoredWorkflowTabs(resolvedColoredTabs !== undefined ? Boolean(resolvedColoredTabs) : true);

        const resolvedUnpausedColor = normalizeHexColor(
            readComfySetting("SaturnNodes.⏸️ Pause Controls.04_ToolbarButtonUnpausedColor"),
            "#16a34a"
        );
        const resolvedPausedColor = normalizeHexColor(
            readComfySetting("SaturnNodes.⏸️ Pause Controls.05_ToolbarButtonPausedColor"),
            "#ea580c"
        );
        document.documentElement.style.setProperty("--pq-unpaused-color", resolvedUnpausedColor);
        document.documentElement.style.setProperty("--pq-paused-color", resolvedPausedColor);

        const resolvedToolbarBtn = readComfySetting("SaturnNodes.⏸️ Pause Controls.03_EnableToolbarButton");
        const pauseGroup = document.querySelector(".pq-button-group");
        if (pauseGroup) {
            pauseGroup.style.display = (resolvedToolbarBtn !== undefined ? Boolean(resolvedToolbarBtn) : true) ? "inline-flex" : "none";
        }

        applyQueueOverlayHeight(getEffectiveQueueHeight());
        updateAllSaturnNodeColors();

        // Automatically inject footer linking to GitHub, author profile, and README guide
        setupSettingsFooterObserver();
    }
});

/**
 * Injects a clean, theme-aware footer linking to GitHub, author profile, and settings reference
 * strictly at the bottom of the SaturnNodes settings panel, hidden during search or other categories.
 */
function setupSettingsFooterObserver() {
    let activeDialog = null;
    let contentObserver = null;
    let boundSearchInput = null;

    function findSettingsSearchInput(dialog) {
        if (!dialog) return null;
        const explicit = dialog.querySelector('input[type="search"]');
        if (explicit && !explicit.closest("[data-setting-id]")) return explicit;
        const inputs = Array.from(dialog.querySelectorAll('input[type="text"], input:not([type])'));
        for (const inp of inputs) {
            if (inp.closest("[data-setting-id]")) continue;
            if (inp.closest(".saturnnodes-secret-input-wrap")) continue;
            return inp;
        }
        return null;
    }

    function getSearchTerm(dialog) {
        const searchInput = boundSearchInput && boundSearchInput.isConnected
            ? boundSearchInput
            : findSettingsSearchInput(dialog);
        return searchInput ? String(searchInput.value || "").trim() : "";
    }

    function createSettingsFooter() {
        const githubSvg = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" style="display:inline-block; vertical-align:text-bottom; margin-right:4px;"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"></path></svg>`;

        const footer = document.createElement("div");
        footer.className = "saturnnodes-settings-footer";

        const brand = document.createElement("div");
        brand.className = "saturnnodes-footer-brand";

        const iconSpan = document.createElement("span");
        iconSpan.style.fontSize = "16px";
        iconSpan.textContent = "🪐";

        const titleSpan = document.createElement("span");
        titleSpan.className = "saturnnodes-footer-title";
        titleSpan.textContent = "ComfyUI-SaturnNodes";

        const versionSpan = document.createElement("span");
        versionSpan.className = "saturnnodes-footer-version";
        versionSpan.textContent = `v${_backendVersion}`;

        brand.appendChild(iconSpan);
        brand.appendChild(titleSpan);
        brand.appendChild(versionSpan);

        const links = document.createElement("div");
        links.className = "saturnnodes-footer-links";
        links.innerHTML = `
            <a class="saturnnodes-footer-link" href="https://github.com/KOFiblto/ComfyUI-SaturnNodes" target="_blank" rel="noopener noreferrer">
                ${githubSvg} Repository
            </a>
            <a class="saturnnodes-footer-link" href="https://github.com/KOFiblto" target="_blank" rel="noopener noreferrer">
                ${githubSvg} Author (@KOFiblto)
            </a>
            <a class="saturnnodes-footer-link" href="https://github.com/KOFiblto/ComfyUI-SaturnNodes#%EF%B8%8F-comfyui-settings-menu-reference" target="_blank" rel="noopener noreferrer">
                <span>📖</span> Settings Guide
            </a>
        `;

        footer.appendChild(brand);
        footer.appendChild(links);
        return footer;
    }

    function bindSearchInput(dialog) {
        const searchInput = findSettingsSearchInput(dialog);
        if (searchInput === boundSearchInput) return;
        if (boundSearchInput) {
            boundSearchInput.removeEventListener("input", updateFooter);
            boundSearchInput = null;
        }
        if (searchInput) {
            boundSearchInput = searchInput;
            boundSearchInput.addEventListener("input", updateFooter);
        }
    }

    function detachDialogListeners() {
        if (contentObserver) {
            contentObserver.disconnect();
            contentObserver = null;
        }
        if (boundSearchInput) {
            boundSearchInput.removeEventListener("input", updateFooter);
            boundSearchInput = null;
        }
        activeDialog = null;
    }

    function attachDialogListeners(dialog) {
        if (activeDialog === dialog) {
            bindSearchInput(dialog);
            return;
        }
        detachDialogListeners();
        activeDialog = dialog;

        const contentTarget = dialog.querySelector('[data-testid="base-modal-content"]') || dialog;
        contentObserver = new MutationObserver(() => {
            bindSearchInput(dialog);
            updateFooter();
        });
        contentObserver.observe(contentTarget, { childList: true, subtree: true });
        bindSearchInput(dialog);
    }

    function updateFooter() {
        const dialog = document.querySelector('[data-testid="settings-dialog"]');
        const existingFooter = document.querySelector(".saturnnodes-settings-footer");

        if (!dialog) {
            detachDialogListeners();
            if (existingFooter) existingFooter.remove();
            return;
        }

        attachDialogListeners(dialog);

        // Hide footer whenever search text is non-empty
        if (getSearchTerm(dialog).length > 0) {
            if (existingFooter) existingFooter.remove();
            return;
        }

        const allGroups = Array.from(dialog.querySelectorAll(".setting-group"));
        const saturnGroups = allGroups.filter(g => g.querySelector('[data-setting-id^="SaturnNodes."]'));
        const otherGroups = allGroups.filter(g => g.querySelector('[data-setting-id]:not([data-setting-id^="SaturnNodes."])'));

        // Hide footer if not exclusively showing SaturnNodes groups
        if (saturnGroups.length === 0 || otherGroups.length > 0) {
            if (existingFooter) existingFooter.remove();
            return;
        }

        const lastGroup = saturnGroups[saturnGroups.length - 1];
        if (!lastGroup || !lastGroup.parentElement) return;

        const footer = existingFooter || createSettingsFooter();
        const versionBadge = footer.querySelector(".saturnnodes-footer-version");
        if (versionBadge && versionBadge.textContent !== `v${_backendVersion}`) {
            versionBadge.textContent = `v${_backendVersion}`;
        }

        if (lastGroup.nextElementSibling !== footer) {
            lastGroup.after(footer);
        }
    }

    try {
        // Watch document.body shallowly ONLY for settings dialog mount/unmount
        const bodyObserver = new MutationObserver(() => {
            const dialog = document.querySelector('[data-testid="settings-dialog"]');
            if (dialog) {
                attachDialogListeners(dialog);
                updateFooter();
            } else if (activeDialog || document.querySelector(".saturnnodes-settings-footer")) {
                detachDialogListeners();
                const existingFooter = document.querySelector(".saturnnodes-settings-footer");
                if (existingFooter) existingFooter.remove();
            }
        });
        bodyObserver.observe(document.body, { childList: true, subtree: false });

        const initialDialog = document.querySelector('[data-testid="settings-dialog"]');
        if (initialDialog) {
            attachDialogListeners(initialDialog);
            updateFooter();
        }
    } catch (_) {}
}
