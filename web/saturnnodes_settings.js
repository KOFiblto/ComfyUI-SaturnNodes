import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { authenticatedFetch } from "./js/auth_helper.js";
import { updateAllSaturnNodeColors } from "./saturnnodes_colors.js";

async function postSaturnNodesSettings(bodyObj) {
    try {
        return await authenticatedFetch("/saturnnodes/settings", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(bodyObj)
        });
    } catch (e) {
        console.warn("[SaturnNodes Settings] Failed to save setting:", e);
    }
}

let _backendSettings = null;
const BACKEND_SETTING_MAP = {
    "SaturnNodes.🖼️ Visual Loaders.01_CivitaiApiKey": "civitai_api_key",
    "SaturnNodes.🖼️ Visual Loaders.02_EnableCivitaiScraping": "enable_civitai_scraping",
    "SaturnNodes.🖼️ Visual Loaders.03_TMDBApiKey": "tmdb_api_key",
    "SaturnNodes.🖼️ Visual Loaders.04_EnableTMDBScraping": "enable_tmdb_scraping",
    "SaturnNodes.🖼️ Visual Loaders.05_EnableLoraUsage": "enable_lora_usage",
    "SaturnNodes.🖼️ Visual Loaders.05_EnableCharacterUsage": "enable_character_usage",
    "SaturnNodes.🖼️ Visual Loaders.08_ImageMetadataScanLimit": "image_loader_metadata_limit",
    "SaturnNodes.⏸️ Pause Controls.01_DefaultStateOnLaunch": "default_pause_state",
    "SaturnNodes.⏸️ Pause Controls.02_DefaultPauseAction": "default_pause_mode",
    "SaturnNodes.⏸️ Pause Controls.02b_PersistPauseState": "persist_pause_state",
    "SaturnNodes.⏸️ Pause Controls.06_EnableTrayIcon": "enable_tray_icon",
    "SaturnNodes.⏸️ Pause Controls.07_AllowProcessManagement": "enable_process_management",
    "SaturnNodes.🔄 Prompt Iterator.01_ClearOnLaunch": "clear_prompt_iterator_on_launch",
    "SaturnNodes.💾 Persistent Queue.01_EnablePersistentQueue": "enable_persistent_queue",
    "SaturnNodes.💾 Persistent Queue.02_RecoveryLaunchState": "persistent_queue_restored_state",
    "SaturnNodes.💾 Persistent Queue.03_MaxRestoreRetries": "persistent_queue_max_retries",
    "SaturnNodes.🖼️ Assets Restore.01_RestoreAssetsOnLaunch": "enable_assets_restore",
    "SaturnNodes.🖼️ Assets Restore.02_RestoredAssetsCount": "restore_assets_count",
    "SaturnNodes.🖼️ Assets Restore.03_RestoreAssetsRecursive": "restore_assets_recursive",
    "SaturnNodes.🖼️ Assets Restore.04_ShowRestoredGenerationTime": "show_restored_generation_time",
    "SaturnNodes.🛡️ Security.01_AllowLocalFileExecution": "enable_local_file_execution",
    "SaturnNodes.🛡️ Security.02_MonitorRemoteConnections": "enable_remote_access_monitor",
    "SaturnNodes.🛡️ Security.03_NotifyRemoteConnections": "notify_remote_connections"
};

async function fetchBackendSettings() {
    try {
        const res = await authenticatedFetch("/saturnnodes/settings");
        if (res && res.ok) {
            _backendSettings = await res.json();
        }
    } catch (e) {
        console.warn("[SaturnNodes Settings] Failed to load backend .env settings:", e);
    }
}

function getBackendInitialSetting(saturnId) {
    if (!_backendSettings) return undefined;
    const backendKey = BACKEND_SETTING_MAP[saturnId];
    if (!backendKey || !(backendKey in _backendSettings)) return undefined;
    const value = _backendSettings[backendKey];
    if (backendKey === "default_pause_state") {
        return String(value).toLowerCase() === "paused" ? "Paused" : "Running";
    }
    if (backendKey === "default_pause_mode") {
        return String(value).toLowerCase().includes("instant") ? "Instant Resume Node" : "Finish Active Prompt";
    }
    return value;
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
    return new Set();
}

async function updateNodeDisabledState(nodeKey, isEnabled) {
    try {
        if (!_disabledNodesCache) {
            await fetchDisabledNodes();
        }
        if (!_disabledNodesCache) {
            _disabledNodesCache = new Set();
        }
        if (isEnabled) {
            if (!_disabledNodesCache.has(nodeKey)) return;
            _disabledNodesCache.delete(nodeKey);
        } else {
            if (_disabledNodesCache.has(nodeKey)) return;
            _disabledNodesCache.add(nodeKey);
        }
        await authenticatedFetch("/saturnnodes/disabled_nodes", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ disabled_nodes: Array.from(_disabledNodesCache) })
        });
    } catch (e) {
        console.warn(`[SaturnNodes Settings] Failed to update disabled state for ${nodeKey}:`, e);
    }
}

const ALL_SATURN_KEYS_SET = new Set([
    "FolderLoraLoader",
    "FolderLoraLoaderPretty",
    "VisualLoraLoader",
    "VisualImageLoader",
    "LoadImageFromFolder",
    "LoadRecentOutputs",
    "PreviewLatentLive",
    "SaturnDecision",
    "TextAspectRatioFinder",
    "PreviewImageSizeAspectRatio",
    "TextLoraFinder",
    "PromptQueueIterator",
    "PromptCounter",
    "MultiTextReplacer",
    "SaturnTextSplit",
    "RunLocalFileNode",
    "SaturnStereo3D"
]);

function checkLoadedWorkflowForDisabledNodes(graphData) {
    if (!graphData || !Array.isArray(graphData.nodes)) return;
    fetchDisabledNodes().then(disabledSet => {
        if (!disabledSet || disabledSet.size === 0) return;

        const found = [];
        for (const node of graphData.nodes) {
            const nodeType = node?.type;
            if (nodeType && disabledSet.has(nodeType) && ALL_SATURN_KEYS_SET.has(nodeType)) {
                if (!found.includes(nodeType)) {
                    found.push(nodeType);
                }
            }
        }

        if (found.length > 0) {
            const namesList = found.join(", ");
            if (app.extensionManager?.toast?.add) {
                app.extensionManager.toast.add({
                    severity: "warn",
                    summary: "🪐 SaturnNodes: Disabled Nodes in Workflow",
                    detail: `This workflow uses disabled SaturnNodes: ${namesList}. Re-enable them in Settings -> SaturnNodes -> Node Management to run.`,
                    life: 10000
                });
            } else {
                console.warn(`[SaturnNodes] Loaded workflow contains disabled nodes: ${namesList}`);
            }
        }
    });
}

// Hook ComfyUI workflow loading to alert if disabled nodes are present in the workflow
try {
    const origLoadGraphData = app.loadGraphData;
    if (typeof origLoadGraphData === "function") {
        app.loadGraphData = function (graphData, ...args) {
            checkLoadedWorkflowForDisabledNodes(graphData);
            return origLoadGraphData.apply(this, [graphData, ...args]);
        };
    }
} catch (_) {}

// Inject CSS to ensure settings buttons look distinct and dropdown menus retain proper styling
if (typeof document !== "undefined") {
    const styleId = "saturnnodes-settings-button-styles";
    if (!document.getElementById(styleId)) {
        const style = document.createElement("style");
        style.id = styleId;
        style.textContent = `
            /* ComfyUI V2 Vue Toggle Switches Protection: NEVER apply button background or borders to switches */
            [data-setting-id*="SaturnNodes"] button[role="switch"],
            [data-setting-id*="saturnnodes"] button[role="switch"],
            [data-setting-id*="SaturnNodes"] [role="switch"],
            [data-setting-id*="saturnnodes"] [role="switch"],
            button[role="switch"].saturnnodes-settings-btn {
                background: transparent !important;
                border: 0 !important;
                box-shadow: none !important;
                padding: 0 !important;
                margin: 0 !important;
                transform: none !important;
            }

            /* Ensure wrapper divs created specifically for action buttons do not render borders */
            div.saturnnodes-settings-btn-wrap {
                background: transparent !important;
                border: none !important;
                box-shadow: none !important;
                padding: 0 !important;
            }

            /* SaturnNodes Settings Action Buttons ONLY (never hijack ComfyUI native dropdowns/steppers/switches).
               Uses ComfyUI's native dark palette variables. */
            button.saturnnodes-settings-btn {
                background: var(--secondary-background, #27272a) !important;
                border: 1px solid var(--border-color, rgba(255, 255, 255, 0.14)) !important;
                color: var(--foreground, #f4f4f5) !important;
                font-weight: 500 !important;
                font-size: 13px !important;
                padding: 6px 14px !important;
                min-height: 32px !important;
                border-radius: 6px !important;
                width: auto !important;
                min-width: max-content !important;
                max-width: none !important;
                white-space: nowrap !important;
                overflow: visible !important;
                text-overflow: clip !important;
                cursor: pointer !important;
                text-align: center !important;
                box-shadow: none !important;
                transition: background-color 0.15s ease, border-color 0.15s ease !important;
                display: inline-flex !important;
                align-items: center !important;
                justify-content: center !important;
                user-select: none !important;
                box-sizing: border-box !important;
                line-height: 1.4 !important;
            }

            button.saturnnodes-settings-btn:hover {
                background: var(--secondary-background-hover, #3f3f46) !important;
                border-color: rgba(255, 255, 255, 0.24) !important;
                color: var(--foreground, #ffffff) !important;
            }

            button.saturnnodes-settings-btn:active {
                background: var(--comfy-menu-bg, #1f1f23) !important;
            }

            /* Secret API key / token input with inline show/hide eye toggle */
            .saturnnodes-secret-input-wrap {
                position: relative;
                display: inline-flex;
                align-items: center;
                width: 240px;
                max-width: 100%;
            }
            .saturnnodes-secret-input {
                width: 100%;
                height: 32px;
                padding: 4px 32px 4px 10px;
                font-size: 13px;
                border-radius: 6px;
                background: var(--comfy-input-bg, #18181b);
                border: 1px solid var(--border-color, rgba(255, 255, 255, 0.14));
                color: var(--input-text, var(--foreground, #f4f4f5));
                outline: none;
                box-sizing: border-box;
                transition: border-color 0.15s ease;
            }
            .saturnnodes-secret-input:focus {
                border-color: rgba(255, 255, 255, 0.32);
            }
            .saturnnodes-secret-eye-btn {
                position: absolute;
                right: 4px;
                top: 50%;
                transform: translateY(-50%);
                width: 24px;
                height: 24px;
                padding: 0;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                background: transparent;
                border: none;
                border-radius: 4px;
                color: var(--muted-foreground, #a1a1aa);
                cursor: pointer;
                transition: color 0.15s ease, background-color 0.15s ease;
            }
            .saturnnodes-secret-eye-btn:hover {
                color: var(--foreground, #ffffff);
                background: rgba(255, 255, 255, 0.08);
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
                targetNode.setDirtyCanvas(true, true);
                if (typeof targetNode.onExecutionError === "function") {
                    targetNode.onExecutionError(message);
                }
            }
        }
        if (app.extensionManager?.toast?.add) {
            app.extensionManager.toast.add({
                severity: "warn",
                summary: `🪐 ${title || "SaturnNodes"}`,
                detail: `${message} (Auto-resolved with ${fallback})`,
                life: 6000
            });
        }
    };

    const handleToast = (e) => {
        const data = e.detail || {};
        const title = data.title || "SaturnNodes Notice";
        const message = data.message || "";
        const type = data.type || "warn";
        if (app.extensionManager?.toast?.add) {
            app.extensionManager.toast.add({
                severity: type === "error" ? "error" : "warn",
                summary: `🪐 ${title}`,
                detail: message,
                life: 6000
            });
        } else if (app.ui?.dialog) {
            console.warn(`[SaturnNodes] ${title}: ${message}`);
        }
    };

    api.addEventListener("saturnnodes_node_error_state", handleNodeError);
    api.addEventListener("saturnnodes_toast", handleToast);
} catch (_) {}

/**
 * Sketch-style Color Picker for Settings (integrated from kikotools)
 */
class SketchColorPicker {
    constructor(initialColor = '#ff9966', onChange = () => {}) {
        this.color = this.hexToHsv(initialColor);
        this.hex = initialColor;
        this.onChange = onChange;
        this.isOpen = false;

        this.presetColors = [
            '#D0021B', '#F5A623', '#F8E71C', '#8B572A', '#7ED321',
            '#417505', '#BD10E0', '#9013FE', '#4A90D9', '#50E3C2',
            '#B8E986', '#000000', '#4A4A4A', '#9B9B9B', '#FFFFFF',
        ];

        this.createElements();
    }

    createElements() {
        // Swatch button
        this.swatch = document.createElement('div');
        this.swatch.style.cssText = `
            width: 50px; height: 28px; border-radius: 4px;
            background: ${this.hex}; cursor: pointer;
            box-shadow: 0 0 0 1px rgba(0,0,0,.2), inset 0 0 0 1px rgba(0,0,0,.1);
            display: inline-block;
        `;
        this.swatch.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggle();
        });

        // Popup container
        this.popup = document.createElement('div');
        this.popup.style.cssText = `
            position: absolute; z-index: 10000;
            background: #2a2a2a; border-radius: 6px;
            box-shadow: 0 0 0 1px rgba(255,255,255,.1), 0 8px 24px rgba(0,0,0,.4);
            padding: 12px; display: none; width: 220px;
            bottom: 100%; margin-bottom: 8px; right: 0;
        `;

        // Saturation/Brightness picker
        this.satBright = document.createElement('div');
        this.satBright.style.cssText = `
            width: 196px; height: 140px; position: relative;
            border-radius: 4px; cursor: crosshair; margin-bottom: 12px;
        `;
        this.updateSatBrightBackground();

        this.satBrightPointer = document.createElement('div');
        this.satBrightPointer.style.cssText = `
            width: 14px; height: 14px; border-radius: 50%;
            border: 2px solid #fff; box-shadow: 0 0 0 1px rgba(0,0,0,.3), 0 2px 4px rgba(0,0,0,.3);
            position: absolute; transform: translate(-50%, -50%);
            pointer-events: none;
        `;
        this.satBright.appendChild(this.satBrightPointer);

        // Hue slider
        this.hueSlider = document.createElement('div');
        this.hueSlider.style.cssText = `
            width: 196px; height: 14px; border-radius: 4px;
            background: linear-gradient(to right, #f00 0%, #ff0 17%, #0f0 33%, #0ff 50%, #00f 67%, #f0f 83%, #f00 100%);
            position: relative; cursor: pointer; margin-bottom: 12px;
        `;
        this.huePointer = document.createElement('div');
        this.huePointer.style.cssText = `
            width: 8px; height: 18px; border-radius: 3px;
            background: #fff; border: 1px solid rgba(0,0,0,.3);
            position: absolute; top: -2px; transform: translateX(-50%);
            pointer-events: none; box-shadow: 0 1px 3px rgba(0,0,0,.3);
        `;
        this.hueSlider.appendChild(this.huePointer);

        // Hex input row
        this.hexRow = document.createElement('div');
        this.hexRow.style.cssText = 'display: flex; align-items: center; margin-bottom: 12px; gap: 8px;';

        this.hexInput = document.createElement('input');
        this.hexInput.type = 'text';
        this.hexInput.value = this.hex;
        this.hexInput.style.cssText = `
            flex: 1; padding: 6px 8px; border: 1px solid #444;
            border-radius: 4px; font-size: 13px; font-family: monospace;
            text-transform: uppercase; background: #1a1a1a; color: #eee;
        `;
        this.hexInput.addEventListener('change', () => this.setHex(this.hexInput.value));

        const hexLabel = document.createElement('span');
        hexLabel.textContent = 'Hex';
        hexLabel.style.cssText = 'font-size: 12px; color: #888; min-width: 28px;';

        this.hexRow.appendChild(this.hexInput);
        this.hexRow.appendChild(hexLabel);

        // Preset swatches
        this.presetsContainer = document.createElement('div');
        this.presetsContainer.style.cssText = `
            display: flex; flex-wrap: wrap; gap: 6px;
            border-top: 1px solid #444; padding-top: 12px;
        `;

        this.presetColors.forEach(color => {
            const preset = document.createElement('div');
            preset.style.cssText = `
                width: 18px; height: 18px; border-radius: 3px;
                background: ${color}; cursor: pointer;
                box-shadow: inset 0 0 0 1px rgba(0,0,0,.2);
                transition: transform 0.1s;
            `;
            preset.addEventListener('mouseenter', () => preset.style.transform = 'scale(1.15)');
            preset.addEventListener('mouseleave', () => preset.style.transform = 'scale(1)');
            preset.addEventListener('click', () => this.setHex(color));
            this.presetsContainer.appendChild(preset);
        });

        // Assemble popup
        this.popup.appendChild(this.satBright);
        this.popup.appendChild(this.hueSlider);
        this.popup.appendChild(this.hexRow);
        this.popup.appendChild(this.presetsContainer);

        // Event handlers
        this.setupDrag(this.satBright, this.handleSatBrightChange.bind(this));
        this.setupDrag(this.hueSlider, this.handleHueChange.bind(this));

        // Close on outside click
        this.closeHandler = (e) => {
            if (!this.popup.contains(e.target) && e.target !== this.swatch) {
                this.close();
            }
        };
    }

    setupDrag(element, handler) {
        const onMove = (e) => {
            e.preventDefault();
            const rect = element.getBoundingClientRect();
            const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
            handler(x, y);
        };

        const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
        };

        element.addEventListener('mousedown', (e) => {
            e.preventDefault();
            onMove(e);
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });

        element.addEventListener('mousemove', (e) => {
            if (e.buttons === 0) {
                const rect = element.getBoundingClientRect();
                const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
                handler(x, y);
            }
        });
    }

    handleSatBrightChange(x, y) {
        this.color.s = x * 100;
        this.color.v = (1 - y) * 100;
        this.updateFromHsv();
    }

    handleHueChange(x) {
        this.color.h = x * 360;
        this.updateFromHsv();
    }

    updateFromHsv() {
        this.hex = this.hsvToHex(this.color.h, this.color.s, this.color.v);
        this.updateUI();
        this.onChange(this.hex);
    }

    updateUI() {
        this.swatch.style.background = this.hex;
        this.updateSatBrightBackground();
        this.satBrightPointer.style.left = `${this.color.s}%`;
        this.satBrightPointer.style.top = `${100 - this.color.v}%`;
        this.huePointer.style.left = `${(this.color.h / 360) * 100}%`;
        this.hexInput.value = this.hex.toUpperCase();
    }

    updateSatBrightBackground() {
        const hueColor = this.hsvToHex(this.color.h, 100, 100);
        this.satBright.style.background = `
            linear-gradient(to top, #000, transparent),
            linear-gradient(to right, #fff, ${hueColor})
        `;
    }

    setHex(hex) {
        if (!/^#?[0-9A-Fa-f]{6}$/.test(hex)) return;
        if (!hex.startsWith('#')) hex = '#' + hex;
        this.hex = hex;
        this.color = this.hexToHsv(hex);
        this.updateUI();
        this.onChange(this.hex);
    }

    toggle() { this.isOpen ? this.close() : this.open(); }

    open() {
        this.isOpen = true;
        this.popup.style.display = 'block';
        const rect = this.swatch.getBoundingClientRect();
        if (rect.top < 240) {
            this.popup.style.bottom = 'auto';
            this.popup.style.top = '100%';
            this.popup.style.marginTop = '8px';
            this.popup.style.marginBottom = '0';
        } else {
            this.popup.style.top = 'auto';
            this.popup.style.bottom = '100%';
            this.popup.style.marginBottom = '8px';
            this.popup.style.marginTop = '0';
        }
        this.updateUI();
        setTimeout(() => document.addEventListener('click', this.closeHandler), 0);
    }

    close() {
        this.isOpen = false;
        this.popup.style.display = 'none';
        document.removeEventListener('click', this.closeHandler);
    }

    getElement() {
        const container = document.createElement('div');
        container.style.cssText = 'position: relative; display: inline-block;';
        container.appendChild(this.swatch);
        container.appendChild(this.popup);
        return container;
    }

    hexToHsv(hex) {
        const r = parseInt(hex.slice(1, 3), 16) / 255;
        const g = parseInt(hex.slice(3, 5), 16) / 255;
        const b = parseInt(hex.slice(5, 7), 16) / 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        const v = max * 100, d = max - min;
        const s = max === 0 ? 0 : (d / max) * 100;
        let h = 0;
        if (d !== 0) {
            switch (max) {
                case r: h = ((g - b) / d + (g < b ? 6 : 0)) * 60; break;
                case g: h = ((b - r) / d + 2) * 60; break;
                case b: h = ((r - g) / d + 4) * 60; break;
            }
        }
        return { h, s, v };
    }

    hsvToHex(h, s, v) {
        s /= 100; v /= 100;
        const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
        let r = 0, g = 0, b = 0;
        if (h < 60) { r = c; g = x; }
        else if (h < 120) { r = x; g = c; }
        else if (h < 180) { g = c; b = x; }
        else if (h < 240) { g = x; b = c; }
        else if (h < 300) { r = x; b = c; }
        else { r = c; b = x; }
        const toHex = (n) => Math.round((n + m) * 255).toString(16).padStart(2, '0');
        return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
    }
}

/**
 * Custom renderer for Kikotools-style Sketch Color Picker
 */
function renderSecretInputSetting(settingId, placeholder) {
    const EYE_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
    const EYE_OFF_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`;

    return (name, setter, value) => {
        const wrap = document.createElement("div");
        wrap.className = "saturnnodes-secret-input-wrap";
        wrap.id = settingId;

        const input = document.createElement("input");
        input.type = "password";
        input.className = "saturnnodes-secret-input";
        input.autocomplete = "off";
        input.spellcheck = false;
        input.placeholder = placeholder || "Enter token...";
        input.value = typeof value === "string" ? value : "";

        const commit = () => {
            const clean = (input.value || "").trim();
            if (clean !== input.value) input.value = clean;
            setter(clean);
        };
        input.addEventListener("change", commit);
        input.addEventListener("blur", commit);

        const eyeBtn = document.createElement("button");
        eyeBtn.type = "button";
        eyeBtn.className = "saturnnodes-secret-eye-btn";
        eyeBtn.title = "Show token";
        eyeBtn.setAttribute("aria-label", "Show token");
        eyeBtn.innerHTML = EYE_SVG;

        let revealed = false;
        eyeBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            revealed = !revealed;
            input.type = revealed ? "text" : "password";
            eyeBtn.innerHTML = revealed ? EYE_OFF_SVG : EYE_SVG;
            eyeBtn.title = revealed ? "Hide token" : "Show token";
            eyeBtn.setAttribute("aria-label", revealed ? "Hide token" : "Show token");
        });

        wrap.appendChild(input);
        wrap.appendChild(eyeBtn);
        return wrap;
    };
}

function renderSketchColorSetting(settingId, defaultColor) {
    return (name, setter, value) => {
        let currentColor = value;
        if (!currentColor || currentColor === "default") {
            currentColor = defaultColor;
        }

        const container = document.createElement("div");
        container.id = settingId;
        container.setAttribute("model-value", currentColor);
        container.setAttribute("aria-labelledby", `${settingId}-label`);
        container.style.cssText = "display: flex; align-items: center; justify-content: flex-end; gap: 10px; width: 100%; box-sizing: border-box;";

        const hexText = document.createElement("span");
        hexText.style.cssText = "color: #888888; font-family: monospace; font-size: 12px; text-transform: uppercase;";
        hexText.textContent = currentColor;

        const picker = new SketchColorPicker(currentColor, (newHex) => {
            hexText.textContent = newHex.toUpperCase();
            container.setAttribute("model-value", newHex);
            if (typeof setter === "function") {
                setter(newHex);
            }
            if (typeof app.ui?.settings?.setSettingValue === "function") {
                try { app.ui.settings.setSettingValue(settingId, newHex); } catch (_) {}
            }
            if (typeof app.ui?.settings?.set === "function") {
                try { app.ui.settings.set(settingId, newHex); } catch (_) {}
            }
            if (typeof localStorage !== "undefined") {
                try {
                    localStorage.setItem(`Comfy.Settings.${settingId}`, JSON.stringify(newHex));
                } catch (_) {}
            }
            updateAllSaturnNodeColors();
        });

        container.appendChild(picker.getElement());
        container.appendChild(hexText);
        return container;
    };
}

/**
 * Custom renderer for styled action buttons in ComfyUI Settings Modal.
 */
function renderSettingButton(label, workingText, successText, onClickHandler) {
    return (name, setter, value) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = label;
        btn.className = "saturnnodes-settings-btn";
        btn.style.cssText = `
            padding: 6px 16px !important;
            min-height: 32px !important;
            background: #8b7355 !important;
            color: #ffffff !important;
            border: 1px solid #a68a67 !important;
            border-radius: 4px !important;
            font-weight: 500 !important;
            font-size: 13px !important;
            cursor: pointer !important;
            transition: all 0.15s ease !important;
            outline: none !important;
            min-width: max-content !important;
            width: auto !important;
            white-space: nowrap !important;
            text-align: center !important;
            box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25) !important;
            line-height: 1.4 !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            box-sizing: border-box !important;
        `;

        btn.onmouseover = () => {
            if (!btn.disabled) {
                btn.style.background = "#9e8565";
                btn.style.borderColor = "#c4a780";
                btn.style.transform = "translateY(-1px)";
                btn.style.boxShadow = "0 0 8px rgba(180, 140, 95, 0.35)";
            }
        };
        btn.onmouseout = () => {
            if (!btn.disabled) {
                btn.style.background = "#8b7355";
                btn.style.borderColor = "#a68a67";
                btn.style.transform = "translateY(0)";
                btn.style.boxShadow = "0 1px 2px rgba(0, 0, 0, 0.25)";
            }
        };

        btn.onclick = async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (btn.disabled) return;

            const originalText = btn.textContent;
            btn.disabled = true;
            btn.textContent = workingText;
            btn.style.opacity = "0.75";
            btn.style.cursor = "wait";

            try {
                await onClickHandler();
                btn.textContent = successText;
                btn.style.background = "#059669";
                btn.style.borderColor = "#34d399";
                setTimeout(() => {
                    btn.textContent = originalText;
                    btn.disabled = false;
                    btn.style.opacity = "1";
                    btn.style.cursor = "pointer";
                    btn.style.background = "#8b7355";
                    btn.style.borderColor = "#a68a67";
                }, 2000);
            } catch (err) {
                console.error("[SaturnNodes Settings] Action failed:", err);
                btn.textContent = "❌ Failed";
                btn.style.background = "#dc2626";
                btn.style.borderColor = "#f87171";
                setTimeout(() => {
                    btn.textContent = originalText;
                    btn.disabled = false;
                    btn.style.opacity = "1";
                    btn.style.cursor = "pointer";
                    btn.style.background = "#8b7355";
                    btn.style.borderColor = "#a68a67";
                }, 3000);
            }
        };

        return btn;
    };
}

function getInitialSetting(saturnId, defaultVal) {
    // 1. The backend .env is the source of truth when it defines the value;
    //    this keeps the settings UI and the server in sync after manual edits.
    const backendValue = getBackendInitialSetting(saturnId);
    if (backendValue !== undefined && backendValue !== null) return backendValue;

    // 2. Check ComfyUI settings API (getSettingValue / get)
    if (typeof app.ui?.settings?.getSettingValue === "function") {
        try {
            const val = app.ui.settings.getSettingValue(saturnId);
            if (val !== undefined && val !== null) return val;
        } catch (_) {}
    }
    if (typeof app.ui?.settings?.get === "function") {
        try {
            const val = app.ui.settings.get(saturnId);
            if (val !== undefined && val !== null) return val;
        } catch (_) {}
    }

    // 3. Check localStorage
    if (typeof localStorage !== "undefined") {
        const val = localStorage.getItem(`Comfy.Settings.${saturnId}`);
        if (val !== null && val !== undefined) {
            try { return JSON.parse(val); } catch (_) { return val; }
        }
    }
    return defaultVal;
}

/**
 * Re-apply the saved queue height to lists that mounted after setup.
 *
 * The legacy v1 queue can mount or recreate its `.comfy-list` independently
 * of the overlay, so `attachQueueResizeHandle()` (which early-returns once the
 * handle exists) is not enough to keep the height budget applied.
 *
 * @returns {boolean} true when the apply callback ran for a fresh list.
 */
function reapplyQueueHeightToMountedLists(overlay, heightPx, applyFn) {
    if (!overlay || !heightPx || heightPx <= 0 || typeof applyFn !== "function") return false;
    const lists = overlay.querySelectorAll?.(".comfy-list") || [];
    const marker = String(heightPx);
    for (const listEl of lists) {
        if (listEl.dataset?.saturnQueueHeight === marker) continue;
        applyFn(heightPx);
        return true;
    }
    return false;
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
    async setup() {
        // Load .env-backed settings before registering defaults so the UI and
        // backend never disagree about effective values.
        await fetchBackendSettings();

        // =========================================================================
        // GROUP: 🖼️ Visual Loaders
        // =========================================================================

        // 0.1 Full-Width Workflow Tabs & Chrome-Style Muted Pastel Tabs (Default: true)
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
                .workflow-tabs-container .workflow-tabs {
                    min-width: 0;
                    max-width: 100%;
                    gap: 3px !important;
                    align-items: flex-end !important;
                    padding-top: 3px;
                }
                .workflow-tabs-container [role="tab"],
                .workflow-tabs-container .p-togglebutton {
                    flex: 0 1 auto !important;
                    min-width: 90px;
                    max-width: none !important;
                    overflow: hidden;
                    border-radius: 8px 8px 0 0 !important;
                    border: 1px solid rgba(255, 255, 255, 0.09) !important;
                    border-bottom: none !important;
                    background: rgba(255, 255, 255, 0.035) !important;
                    transition: background-color 0.15s ease, border-color 0.15s ease;
                }
                .workflow-tabs-container [role="tab"]:hover,
                .workflow-tabs-container .p-togglebutton:hover {
                    background: rgba(255, 255, 255, 0.075) !important;
                    border-color: rgba(255, 255, 255, 0.16) !important;
                }
                .workflow-tabs-container [role="tab"][data-state="active"],
                .workflow-tabs-container [role="tab"][aria-selected="true"],
                .workflow-tabs-container .p-togglebutton.p-togglebutton-checked,
                .workflow-tabs-container .p-togglebutton[data-p-checked="true"],
                .workflow-tabs-container .p-togglebutton[aria-pressed="true"] {
                    background: rgba(255, 255, 255, 0.11) !important;
                    border-color: rgba(255, 255, 255, 0.24) !important;
                }
                .workflow-tabs-container .p-togglebutton > .p-togglebutton-content,
                .workflow-tabs-container .workflow-tab {
                    max-width: 100% !important;
                    min-width: 0;
                    background: transparent !important;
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
            // 10 well-separated muted pastel-gray hues across the full color wheel
            // (Blue, Sage Green, Warm Amber, Lavender, Dusty Rose, Teal, Olive, Terracotta, Indigo, Plum)
            const hues = [215, 145, 38, 270, 350, 180, 88, 16, 242, 312];
            const rules = hues.map((h, i) => {
                const n = i + 1;
                const count = hues.length;
                // In Reka UI (1.61+), each tab is wrapped inside its own child of [data-testid="workflow-tabs-list"]
                // or .workflow-tabs; match both wrapped children and direct children + legacy PrimeVue buttons.
                const baseSels = [
                    `[data-testid="workflow-tabs-list"] > :nth-child(${count}n+${n}) [role="tab"]`,
                    `[data-testid="workflow-tabs-list"] > [role="tab"]:nth-child(${count}n+${n})`,
                    `.workflow-tabs-container .workflow-tabs > :nth-child(${count}n+${n}) [role="tab"]`,
                    `.workflow-tabs-container .p-togglebutton:nth-child(${count}n+${n})`
                ];
                const hoverSels = baseSels.map((s) => `${s}:hover`).join(",\n                    ");
                const activeSels = baseSels.flatMap((s) => [
                    `${s}[data-state="active"]`,
                    `${s}[aria-selected="true"]`,
                    `${s}.p-togglebutton-checked`,
                    `${s}[data-p-checked="true"]`,
                    `${s}[aria-pressed="true"]`
                ]).join(",\n                    ");
                return `
                    ${baseSels.join(",\n                    ")} {
                        background: hsl(${h}, 22%, 18%) !important;
                        border-color: hsl(${h}, 24%, 29%) !important;
                    }
                    ${hoverSels} {
                        background: hsl(${h}, 25%, 22%) !important;
                        border-color: hsl(${h}, 28%, 37%) !important;
                    }
                    ${activeSels} {
                        background: hsl(${h}, 28%, 25%) !important;
                        border-color: hsl(${h}, 34%, 44%) !important;
                        box-shadow: inset 0 2px 0 hsl(${h}, 42%, 58%);
                    }
                `;
            }).join("\n");
            style.textContent = rules;
            if (!existing) (document.head || document.documentElement).appendChild(style);
        }

        const initialFullWidthTabs = getInitialSetting("SaturnNodes.🎨 UI Tweaks.01_FullWidthWorkflowTabs", true);
        applyFullWidthWorkflowTabs(Boolean(initialFullWidthTabs));

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 UI Tweaks.01_FullWidthWorkflowTabs",
            name: "Full-Width Workflow Tabs",
            type: "boolean",
            defaultValue: initialFullWidthTabs,
            tooltip: "Styles top workflow tabs like browser tabs and expands them to show the full workflow name when space permits, shrinking smoothly when many tabs are open.",
            onChange(value) {
                const enabled = Boolean(value);
                if (typeof localStorage !== "undefined") {
                    try {
                        localStorage.setItem("Comfy.Settings.SaturnNodes.🎨 UI Tweaks.01_FullWidthWorkflowTabs", JSON.stringify(enabled));
                    } catch (_) {}
                }
                applyFullWidthWorkflowTabs(enabled);
            }
        });

        const initialColoredTabs = getInitialSetting("SaturnNodes.🎨 UI Tweaks.02_ColoredWorkflowTabs", true);
        applyColoredWorkflowTabs(Boolean(initialColoredTabs));

        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 UI Tweaks.02_ColoredWorkflowTabs",
            name: "Muted Pastel Workflow Tab Colors",
            type: "boolean",
            defaultValue: initialColoredTabs,
            tooltip: "Gives each open workflow tab its own subtle, desaturated pastel-gray tint so tabs are easy to tell apart without being distracting.",
            onChange(value) {
                const enabled = Boolean(value);
                if (typeof localStorage !== "undefined") {
                    try {
                        localStorage.setItem("Comfy.Settings.SaturnNodes.🎨 UI Tweaks.02_ColoredWorkflowTabs", JSON.stringify(enabled));
                    } catch (_) {}
                }
                applyColoredWorkflowTabs(enabled);
            }
        });

        const initialAdaptiveAssetsAr = getInitialSetting("SaturnNodes.🎨 UI Tweaks.03_AdaptiveAssetsAspectRatio", true);
        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 UI Tweaks.03_AdaptiveAssetsAspectRatio",
            name: "Adaptive Assets Row Aspect Ratio",
            type: "boolean",
            defaultValue: initialAdaptiveAssetsAr,
            tooltip: "Adapts each Assets grid row's thumbnail aspect ratio to match the images in that row (e.g. 9:16 or 16:9) instead of forcing 1:1 squares with empty letterbox bars.",
            onChange(value) {
                const enabled = Boolean(value);
                if (typeof localStorage !== "undefined") {
                    try {
                        localStorage.setItem("Comfy.Settings.SaturnNodes.🎨 UI Tweaks.03_AdaptiveAssetsAspectRatio", JSON.stringify(enabled));
                    } catch (_) {}
                }
                window.dispatchEvent(new CustomEvent("saturnnodes:assets-ar-change", { detail: { enabled } }));
            }
        });

        // 1.0 Custom Node Colors Toggle (Default: false)
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.00_EnableCustomColors",
            name: "Enable Custom SaturnNodes Colors",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Visual Loaders.00_EnableCustomColors", false),
            tooltip: "Applies custom amber colors to SaturnNodes on the canvas. When disabled (default), nodes use default ComfyUI colors.",
            onChange(value) {
                if (typeof localStorage !== "undefined") {
                    try {
                        localStorage.setItem("Comfy.Settings.SaturnNodes.🖼️ Visual Loaders.00_EnableCustomColors", JSON.stringify(Boolean(value)));
                    } catch (_) {}
                }
                updateAllSaturnNodeColors();
            }
        });

        // 1.0b Custom Node Title Color (Kikotools-style Sketch Color Picker)
        const renderTitleColor = renderSketchColorSetting("SaturnNodes.🖼️ Visual Loaders.00_CustomNodeHeaderColor", "#6a3f20");
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.00_CustomNodeHeaderColor",
            name: "Custom Node Title Color",
            type: renderTitleColor,
            render: renderTitleColor,
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Visual Loaders.00_CustomNodeHeaderColor", "#6a3f20"),
            tooltip: "Title / header bar color for SaturnNodes on canvas when custom colors are enabled.",
            onChange(value) {
                if (typeof localStorage !== "undefined") {
                    try {
                        localStorage.setItem("Comfy.Settings.SaturnNodes.🖼️ Visual Loaders.00_CustomNodeHeaderColor", JSON.stringify(value));
                    } catch (_) {}
                }
                updateAllSaturnNodeColors();
            }
        });

        // 1.0c Custom Node Body Color (Kikotools-style Sketch Color Picker)
        const renderBgColor = renderSketchColorSetting("SaturnNodes.🖼️ Visual Loaders.00_CustomNodeBgColor", "#472a15");
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.00_CustomNodeBgColor",
            name: "Custom Node Body Color",
            type: renderBgColor,
            render: renderBgColor,
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Visual Loaders.00_CustomNodeBgColor", "#472a15"),
            tooltip: "Body background color for SaturnNodes on canvas when custom colors are enabled.",
            onChange(value) {
                if (typeof localStorage !== "undefined") {
                    try {
                        localStorage.setItem("Comfy.Settings.SaturnNodes.🖼️ Visual Loaders.00_CustomNodeBgColor", JSON.stringify(value));
                    } catch (_) {}
                }
                updateAllSaturnNodeColors();
            }
        });

        // 1.1 Civitai API Key (masked by default with eye toggle)
        const renderCivitaiKey = renderSecretInputSetting("SaturnNodes.🖼️ Visual Loaders.01_CivitaiApiKey", "Civitai API Key");
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.01_CivitaiApiKey",
            name: "Civitai API Key",
            type: renderCivitaiKey,
            render: renderCivitaiKey,
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Visual Loaders.01_CivitaiApiKey", ""),
            tooltip: "Optional. Civitai SHA256 search works publicly without a key for normal models. Only needed for NSFW/private models or higher rate limits. Whitespace is automatically stripped.",
            onChange(value) {
                const cleanKey = (value || "").trim();
                postSaturnNodesSettings({ civitai_api_key: cleanKey });
            }
        });

        // 1.2 Enable Civitai Auto-Scraping Toggle (default: true)
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.02_EnableCivitaiScraping",
            name: "Enable Civitai Auto-Scraping",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Visual Loaders.02_EnableCivitaiScraping", false),
            tooltip: "Toggles automated downloading of preview thumbnails for new LoRAs from Civitai via SHA256 file hashes. Note: SHA256 hash searching will always work regardless of this setting when matching local models.",
            onChange(value) {
                postSaturnNodesSettings({ enable_civitai_scraping: value ? "true" : "false" });
            }
        });

        // 1.3 TMDB Access Token (masked by default with eye toggle)
        const renderTmdbKey = renderSecretInputSetting("SaturnNodes.🖼️ Visual Loaders.03_TMDBApiKey", "TMDB Access Token");
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.03_TMDBApiKey",
            name: "TMDB Access Token",
            type: renderTmdbKey,
            render: renderTmdbKey,
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Visual Loaders.03_TMDBApiKey", ""),
            tooltip: "Optional. Accepts TMDB v3 API keys or TMDB v4 Read Access Tokens (eyJ...). Used for actor and media preview image lookup. Whitespace is automatically stripped.",
            onChange(value) {
                const cleanKey = (value || "").trim();
                postSaturnNodesSettings({ tmdb_api_key: cleanKey });
            }
        });

        // 1.4 Enable TMDB Auto-Scraping Toggle (default: false)
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.04_EnableTMDBScraping",
            name: "Enable TMDB Auto-Scraping",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Visual Loaders.04_EnableTMDBScraping", false),
            tooltip: "Toggles automated downloading of media preview thumbnails from TMDB. Default is disabled.",
            onChange(value) {
                postSaturnNodesSettings({ enable_tmdb_scraping: value ? "true" : "false" });
            }
        });

        // 1.5 Enable LoRA Usage Tracking (default: true)
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.05_EnableLoraUsage",
            name: "Enable LoRA Usage Tracking",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Visual Loaders.05_EnableLoraUsage", true),
            tooltip: "Toggles tracking and displaying LoRA usage counts & visual rank badges (🔥, Gold, Silver, Bronze) in the LoRA picker. Existing usage history is preserved when disabled.",
            onChange(value) {
                postSaturnNodesSettings({ enable_lora_usage: value ? "true" : "false" });
            }
        });

        // 1.5b Enable Character Preset Usage Tracking (default: true)
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.05_EnableCharacterUsage",
            name: "Enable Character Preset Usage Tracking",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Visual Loaders.05_EnableCharacterUsage", true),
            tooltip: "Toggles tracking and displaying Character Preset Picker usage counts, badges and 'Usage' sorting. Existing usage history is preserved when disabled.",
            onChange(value) {
                postSaturnNodesSettings({ enable_character_usage: value ? "true" : "false" });
            }
        });

        // 1.5c Character Preset Rank Borders (default: true)
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.05b_CharacterRankBorders",
            name: "Enable Character Preset Rank Borders",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Visual Loaders.05b_CharacterRankBorders", true),
            tooltip: "Replaces Character Preset Picker usage badges with gold/silver/bronze borders for the 3 most-used cards and an animated RGB border at 1,000+ uses. Turn off to show plain usage count badges again.",
            onChange() {
                const nodes = app.graph?._nodes || app.graph?.nodes || [];
                nodes.forEach((node) => {
                    const picker = node?._saturnCharacterPicker;
                    if (picker && typeof picker.refreshRankBorders === "function") {
                        picker.render?.();
                    }
                });
            }
        });

        // 1.6 Reset Scrapes Cache Button
        const renderScrapesCacheBtn = renderSettingButton("🗑️ Clear Scrapes Cache", "⏳ Clearing...", "✅ Cache Reset!", async () => {
            const resp = await authenticatedFetch("/saturnnodes/scrapes/clear", { method: "POST" });
            const data = await resp.json();
            if (data && data.status === "ok") {
                return data;
            } else {
                throw new Error((data && data.message) || "Failed to reset scrapes cache");
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.06_ResetScrapesCache",
            name: "Reset Failed Scrapes Cache",
            type: renderScrapesCacheBtn,
            render: renderScrapesCacheBtn,
            defaultValue: "🗑️ Clear Scrapes Cache",
            tooltip: "Immediately clears failed_scrapes.json so Civitai and TMDB can retry downloading missing preview thumbnails on the next folder scan.",
            attrs: {
                readOnly: true,
                style: "display: flex; justify-content: flex-end; width: 100%; border: none !important; background: transparent !important; padding: 0 !important; box-shadow: none !important;",
                onClick: async () => {
                    try {
                        const resp = await authenticatedFetch("/saturnnodes/scrapes/clear", { method: "POST" });
                        const data = await resp.json();
                        if (data && data.status === "ok") {
                            alert("SaturnNodes: Failed scrapes cache successfully reset!");
                        } else {
                            alert("SaturnNodes: Failed to reset cache.");
                        }
                    } catch (err) {
                        alert("SaturnNodes: Error resetting cache: " + err);
                    }
                }
            }
        });

        // 1.7 Bypass Thumbnail Downscaling (default: false)
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.07_BypassThumbnailDownscaling",
            name: "Disable Thumbnail Downscaling (Serve Raw)",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Visual Loaders.07_BypassThumbnailDownscaling", false),
            tooltip: "When enabled, serves full-resolution original preview images directly without generating downscaled WebP thumbnails. Default is disabled (downscaled WebP thumbnails enabled for faster UI rendering).",
            onChange(value) {
                if (typeof localStorage !== "undefined") {
                    try {
                        localStorage.setItem("Comfy.Settings.SaturnNodes.🖼️ Visual Loaders.07_BypassThumbnailDownscaling", JSON.stringify(Boolean(value)));
                    } catch (_) {}
                }
            }
        });

        // 3.8 Visual Image Loader Metadata Scan Limit
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Visual Loaders.08_ImageMetadataScanLimit",
            name: "Image Loader Metadata Scan Limit",
            type: "number",
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Visual Loaders.08_ImageMetadataScanLimit", 128),
            tooltip: "How many of the newest images in a folder are scanned for embedded prompts in the Visual Image Loader (0 disables metadata extraction, max 2000).",
            onChange(value) {
                const limit = Math.max(0, Math.min(2000, parseInt(value, 10) || 0));
                postSaturnNodesSettings({ image_loader_metadata_limit: limit });
            }
        });

        // =========================================================================
        // GROUP: 👁️ Live Preview
        // =========================================================================

        // 10.1 Enable Floating Latent Dock (default: true)
        app.ui.settings.addSetting({
            id: "SaturnNodes.👁️ Live Preview.01_EnableFloatingDock",
            name: "Enable Floating Latent Dock",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.👁️ Live Preview.01_EnableFloatingDock", true),
            tooltip: "Adds a floating picture-in-picture Live Latent preview dock to the bottom-right corner and a toggle button to the canvas toolbar.",
            onChange(value) {
                if (typeof localStorage !== "undefined") {
                    try {
                        localStorage.setItem("Comfy.Settings.SaturnNodes.👁️ Live Preview.01_EnableFloatingDock", JSON.stringify(Boolean(value)));
                    } catch (_) {}
                }
                const btn = document.getElementById("saturn-floating-dock-btn");
                const dock = document.getElementById("saturn-latent-floating-dock");
                if (btn) btn.style.display = value ? "inline-flex" : "none";
                if (dock) {
                    if (value) {
                        dock.classList.remove("saturn-dock-hidden");
                    } else {
                        dock.classList.add("saturn-dock-hidden");
                    }
                }
            }
        });

        // 10.2a Floating Dock Max Width (default: 280)
        const rawMaxWidth = getInitialSetting("SaturnNodes.👁️ Live Preview.02a_FloatingDockMaxWidth", 280);
        const initialMaxWidth = Math.max(100, Math.min(2000, parseInt(String(rawMaxWidth).match(/\d+/)?.[0] || rawMaxWidth, 10) || 280));

        app.ui.settings.addSetting({
            id: "SaturnNodes.👁️ Live Preview.02a_FloatingDockMaxWidth",
            name: "Floating Dock Max Width",
            type: "slider",
            attrs: { min: 100, max: 2000, step: 1 },
            defaultValue: initialMaxWidth,
            tooltip: "Maximum width limit (in pixels) for the floating live preview dock (100px to 2000px, 1px steps). Drag the dock's top-left corner to set any box size; the dock itself always matches the exact latent aspect ratio without distortion.",
            onChange(value) {
                const num = parseInt(value, 10) || 280;
                if (typeof localStorage !== "undefined") {
                    try {
                        localStorage.setItem("Comfy.Settings.SaturnNodes.👁️ Live Preview.02a_FloatingDockMaxWidth", JSON.stringify(num));
                    } catch (_) {}
                }
            }
        });

        // 10.2b Floating Dock Max Height (default: 280)
        const rawMaxHeight = getInitialSetting("SaturnNodes.👁️ Live Preview.02b_FloatingDockMaxHeight", 280);
        const initialMaxHeight = Math.max(100, Math.min(2000, parseInt(String(rawMaxHeight).match(/\d+/)?.[0] || rawMaxHeight, 10) || 280));

        app.ui.settings.addSetting({
            id: "SaturnNodes.👁️ Live Preview.02b_FloatingDockMaxHeight",
            name: "Floating Dock Max Height",
            type: "slider",
            attrs: { min: 100, max: 2000, step: 1 },
            defaultValue: initialMaxHeight,
            tooltip: "Maximum height limit (in pixels) for the floating live preview dock (100px to 2000px, 1px steps). Drag the dock's top-left corner to set any box size; the dock itself always matches the exact latent aspect ratio without distortion.",
            onChange(value) {
                const num = parseInt(value, 10) || 280;
                if (typeof localStorage !== "undefined") {
                    try {
                        localStorage.setItem("Comfy.Settings.SaturnNodes.👁️ Live Preview.02b_FloatingDockMaxHeight", JSON.stringify(num));
                    } catch (_) {}
                }
            }
        });

        // 10.3 Dock Mode when Idle (default: Auto-Hide)
        app.ui.settings.addSetting({
            id: "SaturnNodes.👁️ Live Preview.03_DockModeWhenIdle",
            name: "Dock Mode when Idle",
            type: "combo",
            options: ["Auto-Hide", "Keep Dock Visible", "View Image"],
            defaultValue: getInitialSetting("SaturnNodes.👁️ Live Preview.03_DockModeWhenIdle", "Auto-Hide"),
            tooltip:
                "Auto-Hide: hide the dock when idle and show it when sampling. " +
                "Keep Dock Visible: always show the dock. " +
                "View Image: after a run finishes, show the decoded final output image until the next run's first latent.",
            onChange(value) {
                if (typeof localStorage !== "undefined") {
                    try {
                        localStorage.setItem(
                            "Comfy.Settings.SaturnNodes.👁️ Live Preview.03_DockModeWhenIdle",
                            JSON.stringify(String(value))
                        );
                    } catch (_) {}
                }
                try {
                    window.dispatchEvent(new CustomEvent("saturnnodes:dock-mode-change", { detail: { mode: value } }));
                } catch (_) {}
            }
        });

        // =========================================================================
        // GROUP: 🔄 Prompt Iterator
        // =========================================================================

        // 2.1 Clear Prompt Iterator State on Launch (default: false)
        app.ui.settings.addSetting({
            id: "SaturnNodes.🔄 Prompt Iterator.01_ClearOnLaunch",
            name: "Clear State on Launch",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🔄 Prompt Iterator.01_ClearOnLaunch", false),
            tooltip: "Privacy setting. When enabled, prompt_iterator_state.json will be emptied automatically every time ComfyUI starts up.",
            onChange(value) {
                postSaturnNodesSettings({ clear_prompt_iterator_on_launch: value ? "true" : "false" });
            }
        });

        // 2.2 Reset Prompt Iterator Queues Now
        const renderResetQueuesBtn = renderSettingButton("🔄 Reset All Queues", "⏳ Resetting...", "✅ State Reset!", async () => {
            const resp = await authenticatedFetch("/saturnnodes/prompt_iterator/clear", { method: "POST" });
            const data = await resp.json();
            if (data && data.status === "ok") {
                return data;
            } else {
                throw new Error((data && data.message) || "Failed to clear prompt iterator state");
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🔄 Prompt Iterator.02_ResetActiveQueues",
            name: "Reset Active Queues State",
            type: renderResetQueuesBtn,
            render: renderResetQueuesBtn,
            defaultValue: "🔄 Reset All Queues",
            tooltip: "Immediately empties all active prompt queues and resets iterator state across all workflows.",
            attrs: {
                readOnly: true,
                style: "display: flex; justify-content: flex-end; width: 100%; border: none !important; background: transparent !important; padding: 0 !important; box-shadow: none !important;",
                onClick: async () => {
                    try {
                        const resp = await authenticatedFetch("/saturnnodes/prompt_iterator/clear", { method: "POST" });
                        const data = await resp.json();
                        if (data && data.status === "ok") {
                            alert("SaturnNodes: Prompt Iterator queues successfully reset!");
                        } else {
                            alert("SaturnNodes: Failed to reset queues.");
                        }
                    } catch (err) {
                        alert("SaturnNodes: Error resetting queues: " + err);
                    }
                }
            }
        });

        // =========================================================================
        // GROUP: 📋 Prompt Actions
        // =========================================================================

        // 3.1 Show "Copy Prompt" Button on Image Overlays
        app.ui.settings.addSetting({
            id: "SaturnNodes.📋 Prompt Actions.01_EnableAssetsCopyPromptButton",
            name: "Show \"Copy Prompt\" Button on Images",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.📋 Prompt Actions.01_EnableAssetsCopyPromptButton", true),
            tooltip: "Shows the 📋 'Copy Prompt' overlay action button when hovering over generated images in the Assets / History pane and preview nodes.",
        });

        // 3.2 Show Right-Click "Copy Prompt" Menu Action
        app.ui.settings.addSetting({
            id: "SaturnNodes.📋 Prompt Actions.02_EnableContextMenuCopyPrompt",
            name: "Show Right-Click \"Copy Prompt\" Menu Action",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.📋 Prompt Actions.02_EnableContextMenuCopyPrompt", true),
            tooltip: "Adds '📋 Copy Prompt' to node right-click context menus.",
        });

        // 3.3 Show "Inspect Asset" (Zoom) Button on Image Overlays
        app.ui.settings.addSetting({
            id: "SaturnNodes.📋 Prompt Actions.04_EnableInspectAssetButton",
            name: "Show \"Inspect Asset\" (Zoom) Button on Images",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.📋 Prompt Actions.04_EnableInspectAssetButton", false),
            tooltip: "Restores the 🔍 'Inspect asset' (zoom in) button directly on image cards in the Assets pane next to Download and Copy Prompt (moved behind the 3-dots menu in newer ComfyUI versions).",
        });

        // =========================================================================
        // GROUP: ⏸️ Pause Controls
        // =========================================================================

        // 4.1 Default Pause Queue State on Launch
        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.01_DefaultStateOnLaunch",
            name: "Default State on Launch",
            type: "combo",
            options: ["Running", "Paused"],
            defaultValue: getInitialSetting("SaturnNodes.⏸️ Pause Controls.01_DefaultStateOnLaunch", "Running"),
            tooltip: "Choose whether execution starts in Paused state or Running state on ComfyUI startup (default: Running).",
            onChange(value) {
                postSaturnNodesSettings({ default_pause_state: value });
            }
        });

        // 4.2 Default Pause Queue Mode on Launch
        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.02_DefaultPauseAction",
            name: "Default Pause Action",
            type: "combo",
            options: ["Finish Active Prompt", "Instant Resume Node"],
            defaultValue: getInitialSetting("SaturnNodes.⏸️ Pause Controls.02_DefaultPauseAction", "Finish Active Prompt"),
            tooltip: "Choose default pause behavior when the pause button or hotkey is triggered.",
            onChange(value) {
                const modeKey = (value === "Instant Resume Node" || value === "Pause (Instant)") ? "instantly" : "after_finish";
                postSaturnNodesSettings({ default_pause_mode: modeKey });
            }
        });

        // 4.2b Persist Manual Pause State Across Restarts
        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.02b_PersistPauseState",
            name: "Persist Pause State Across Restarts",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.⏸️ Pause Controls.02b_PersistPauseState", false),
            tooltip: "When enabled, the last manual Pause/Continue state and pause mode are restored on the next ComfyUI start (overrides the launch defaults above).",
            onChange(value) {
                postSaturnNodesSettings({ persist_pause_state: value ? "true" : "false" });
            }
        });

        // 4.3 Enable Pause Queue Toolbar Button
        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.03_EnableToolbarButton",
            name: "Enable Top Toolbar Button",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.⏸️ Pause Controls.03_EnableToolbarButton", true),
            tooltip: "Displays the green/orange Pause & Continue button group in the top action bar.",
            onChange(value) {
                const group = document.querySelector(".pq-button-group");
                if (group) {
                    group.style.display = value ? "inline-flex" : "none";
                }
            }
        });

        // 4.4 Toolbar Button Unpaused Color
        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.04_ToolbarButtonUnpausedColor",
            name: "Toolbar Button Unpaused Color",
            type: "text",
            defaultValue: getInitialSetting("SaturnNodes.⏸️ Pause Controls.04_ToolbarButtonUnpausedColor", "#16a34a"),
            tooltip: "Hex color code for the Pause toolbar button when execution is unpaused/running (default: #16a34a).",
            onChange(value) {
                document.documentElement.style.setProperty("--pq-unpaused-color", value || "#16a34a");
            }
        });

        // 4.5 Toolbar Button Paused Color
        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.05_ToolbarButtonPausedColor",
            name: "Toolbar Button Paused Color",
            type: "text",
            defaultValue: getInitialSetting("SaturnNodes.⏸️ Pause Controls.05_ToolbarButtonPausedColor", "#ea580c"),
            tooltip: "Hex color code for the Pause toolbar button when execution is paused (default: #ea580c).",
            onChange(value) {
                document.documentElement.style.setProperty("--pq-paused-color", value || "#ea580c");
            }
        });

        // 4.6 Enable System Tray Icon
        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.06_EnableTrayIcon",
            name: "Enable System Tray Icon",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.⏸️ Pause Controls.06_EnableTrayIcon", false),
            tooltip: "Displays an OS system tray icon with real-time queue status colors and outside-browser queue controls.",
            onChange(value) {
                postSaturnNodesSettings({ enable_tray_icon: value ? "true" : "false" });
            }
        });

        // 4.7 Allow Process Management (Restart / Shutdown)
        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.07_AllowProcessManagement",
            name: "Allow Process Management (Restart / Shutdown)",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.⏸️ Pause Controls.07_AllowProcessManagement", false),
            tooltip: "Enables server restart and shutdown actions from the SaturnNodes power controls. Disabled by default for security.",
            onChange(value) {
                postSaturnNodesSettings({ enable_process_management: value ? "true" : "false" });
            }
        });

        // 4.8 Visible Queue Items (Height Limit) with Per-Resolution Memory & Direct Resize Handle
        const getScreenProfileKey = () => {
            if (typeof window === "undefined" || !window.screen) return "default";
            return `${window.screen.width}x${window.screen.height}`;
        };

        const getEffectiveQueueHeight = () => {
            try {
                const saved = localStorage.getItem(`Comfy.SaturnNodes.QueueHeight.${getScreenProfileKey()}`);
                if (saved) {
                    const parsed = parseInt(saved, 10);
                    if (!isNaN(parsed) && parsed > 0) return parsed;
                }
            } catch (_) {}
            const rawQueueHeight = getInitialSetting("SaturnNodes.⏸️ Pause Controls.08_QueueOverlayMaxHeight", 0);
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

        let saturnQueueHeightPx = 0;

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
                    background: rgba(255, 255, 255, 0.3);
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

        // Applies the queue height via direct inline styles on the overlay elements.
        // Rewriting a <style> element's text on every pointermove forced a full-document
        // style recalculation and made resizing extremely laggy.
        const applyQueueOverlayHeight = (val) => {
            const overlay = document.querySelector('[data-testid="queue-progress-overlay"]');
            // Never allow a stored height from a larger monitor/window to
            // overflow the current viewport. The available space is measured
            // from the overlay's own top edge when it is already mounted.
            saturnQueueHeightPx = clampQueueHeight(val, getAvailableQueueHeight(overlay));

            const lists = overlay
                ? Array.from(overlay.querySelectorAll(".comfy-list"))
                : Array.from(document.querySelectorAll(".comfy-list"));

            if (overlay) {
                if (saturnQueueHeightPx > 0) {
                    overlay.style.setProperty("max-height", `${saturnQueueHeightPx}px`, "important");
                } else {
                    overlay.style.removeProperty("max-height");
                }
            }
            for (const listEl of lists) {
                listEl.style.setProperty("overflow-y", "auto", "important");
                if (saturnQueueHeightPx > 0) {
                    listEl.style.setProperty("max-height", `${saturnQueueHeightPx}px`, "important");
                } else {
                    listEl.style.removeProperty("max-height");
                }
                // Marker lets the overlay observer detect lists that mounted
                // after this pass without rewriting styles on every mutation.
                if (listEl.dataset) {
                    listEl.dataset.saturnQueueHeight = String(saturnQueueHeightPx);
                }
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

                // Pointer capture guarantees pointerup delivery even outside the window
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

                    // Clamp once more in case the viewport changed mid-drag.
                    currentH = clampQueueHeight(currentH, getAvailableQueueHeight(overlay));
                    applyQueueOverlayHeight(currentH);

                    const screenKey = getScreenProfileKey();
                    try {
                        localStorage.setItem(`Comfy.SaturnNodes.QueueHeight.${screenKey}`, String(currentH));
                    } catch (_) {}

                    try {
                        localStorage.setItem("Comfy.Settings.SaturnNodes.⏸️ Pause Controls.08_QueueOverlayMaxHeight", JSON.stringify(currentH));
                        if (app?.ui?.settings?.setSettingValue) {
                            app.ui.settings.setSettingValue("SaturnNodes.⏸️ Pause Controls.08_QueueOverlayMaxHeight", currentH);
                        }
                    } catch (_) {}
                };

                window.addEventListener("pointermove", onPointerMove);
                window.addEventListener("pointerup", finishDrag);
                window.addEventListener("pointercancel", finishDrag);
                window.addEventListener("blur", finishDrag);
            });

            overlay.appendChild(handle);

            // Re-apply the stored height budget to freshly mounted overlays
            applyQueueOverlayHeight(saturnQueueHeightPx);
        };

        const existingQueueOverlay = document.querySelector('[data-testid="queue-progress-overlay"]');
        if (existingQueueOverlay) attachQueueResizeHandle(existingQueueOverlay);

        const queueOverlayObserver = new MutationObserver(() => {
            const overlay = document.querySelector('[data-testid="queue-progress-overlay"]');
            if (overlay) {
                attachQueueResizeHandle(overlay);
                reapplyQueueHeightToMountedLists(
                    overlay,
                    saturnQueueHeightPx,
                    applyQueueOverlayHeight
                );
            }
        });
        queueOverlayObserver.observe(document.body, { childList: true, subtree: true });

        // Listen for screen/window size changes. The height is clamped to the
        // new available space, and the per-screen value is restored when the
        // window moves to another monitor.
        let lastScreenKey = getScreenProfileKey();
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
        window.addEventListener("resize", () => {
            const currentKey = getScreenProfileKey();
            if (currentKey !== lastScreenKey) {
                lastScreenKey = currentKey;
            }
            scheduleQueueHeightReapply();
        });

        const initialQueueHeight = getEffectiveQueueHeight();
        applyQueueOverlayHeight(initialQueueHeight);

        // ComfyUI may invoke a setting's onChange while registering it. Ignore
        // that initial call so a global value from another monitor cannot
        // overwrite this screen's saved height.
        let queueSettingsReady = false;
        app.ui.settings.addSetting({
            id: "SaturnNodes.⏸️ Pause Controls.08_QueueOverlayMaxHeight",
            name: "Visible Queue Items (Height)",
            type: "slider",
            attrs: { min: 0, max: 1200, step: 1 },
            defaultValue: initialQueueHeight,
            tooltip: "Limits the visible height of the queue overlay panel in pixels (e.g. 360 ≈ 10 items, 500 ≈ 15 items) with a scrollbar. You can also drag the bottom edge of the queue overlay directly on screen (remembers size per monitor). Set to 0 for Native.",
            onChange(value) {
                if (!queueSettingsReady) return;
                const num = parseInt(value, 10) || 0;
                const screenKey = getScreenProfileKey();
                if (typeof localStorage !== "undefined") {
                    try {
                        localStorage.setItem("Comfy.Settings.SaturnNodes.⏸️ Pause Controls.08_QueueOverlayMaxHeight", JSON.stringify(num));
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
        setTimeout(() => {
            queueSettingsReady = true;
        }, 0);

        // =========================================================================
        // GROUP: 💾 Persistent Queue
        // =========================================================================

        // 5.1 Enable Persistent Queue (Auto-Recovery)
        app.ui.settings.addSetting({
            id: "SaturnNodes.💾 Persistent Queue.01_EnablePersistentQueue",
            name: "Enable Persistent Queue (Auto-Recovery)",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.💾 Persistent Queue.01_EnablePersistentQueue", true),
            tooltip: "Automatically persists unfinished batch queue items to disk and restores them after server or browser crashes.",
            onChange(value) {
                postSaturnNodesSettings({ enable_persistent_queue: value ? "true" : "false" });
            }
        });

        // 5.2 Persistent Queue Restored Launch State
        app.ui.settings.addSetting({
            id: "SaturnNodes.💾 Persistent Queue.02_RecoveryLaunchState",
            name: "Recovery Launch State",
            type: "combo",
            options: ["Match Default", "Force Paused", "Force Running"],
            defaultValue: getInitialSetting("SaturnNodes.💾 Persistent Queue.02_RecoveryLaunchState", "Match Default"),
            tooltip: "Override launch state when unfinished queue items are recovered on startup.",
            onChange(value) {
                postSaturnNodesSettings({ persistent_queue_restored_state: value });
            }
        });

        // 5.3 Max Restore Attempts for Failed Queue Items
        app.ui.settings.addSetting({
            id: "SaturnNodes.💾 Persistent Queue.03_MaxRestoreRetries",
            name: "Max Restore Retries",
            type: "number",
            defaultValue: getInitialSetting("SaturnNodes.💾 Persistent Queue.03_MaxRestoreRetries", 0),
            tooltip: "How many times a queue item that fails to restore may be retried on later launches before it is dropped (0 = drop immediately, max 10).",
            onChange(value) {
                const retries = Math.max(0, Math.min(10, parseInt(value, 10) || 0));
                postSaturnNodesSettings({ persistent_queue_max_retries: retries });
            }
        });

        // =========================================================================
        // GROUP: 🖼️ Assets Restore
        // =========================================================================

        // 6.1 Enable Assets / History Restore on Launch
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Assets Restore.01_RestoreAssetsOnLaunch",
            name: "Restore Assets on Launch",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Assets Restore.01_RestoreAssetsOnLaunch", true),
            tooltip: "Automatically populates the Assets / History pane upon ComfyUI launch with your latest generated images.",
            onChange(value) {
                postSaturnNodesSettings({ enable_assets_restore: value ? "true" : "false" });
            }
        });

        // 6.2 Restored Assets Count
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Assets Restore.02_RestoredAssetsCount",
            name: "Restored Assets Count",
            type: "number",
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Assets Restore.02_RestoredAssetsCount", 64),
            tooltip: "Number of newest images from the output folder to restore into the Assets / History pane on launch (default: 64).",
            onChange(value) {
                const count = parseInt(value, 10) || 64;
                postSaturnNodesSettings({ restore_assets_count: count });
            }
        });

        // 6.3 Scan Output Subfolders Recursively
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Assets Restore.03_RestoreAssetsRecursive",
            name: "Scan Output Subfolders Recursively",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Assets Restore.03_RestoreAssetsRecursive", true),
            tooltip: "When enabled, restored assets include images in nested output subfolders, not just the top-level output folder.",
            onChange(value) {
                postSaturnNodesSettings({ restore_assets_recursive: value ? "true" : "false" });
            }
        });

        // 6.4 Show Generation Time on Restored Assets
        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Assets Restore.04_ShowRestoredGenerationTime",
            name: "Show Generation Time on Restored Assets",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🖼️ Assets Restore.04_ShowRestoredGenerationTime", true),
            tooltip: "Uses SaturnNodes' generation-time records to show real execution times on restored history entries. Older images keep their file mtime for ordering but show no duration when none was recorded.",
            onChange(value) {
                postSaturnNodesSettings({ show_restored_generation_time: value ? "true" : "false" });
            }
        });

        // 6.5 Restore Assets Now Button
        const handleRestoreAssetsNow = async () => {
            const approved = confirm("🪐 Restore assets now?\n\nThis scans the output folder and adds the newest images to the Assets / History pane without restarting ComfyUI.");
            if (!approved) return null;
            const resp = await authenticatedFetch("/saturnnodes/assets/restore", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ force: true })
            });
            if (!resp || !resp.ok) throw new Error("Restore request failed");
            return await resp.json();
        };

        const renderRestoreAssetsNowBtn = renderSettingButton("🖼️ Restore Now", "⏳ Restoring...", "✅ Restored!", async () => {
            const result = await handleRestoreAssetsNow();
            if (result) {
                const debug = result.debug || {};
                alert(`✅ Restored ${result.restored || 0} asset(s).\n\nScanned: ${debug.total_scanned_images ?? 0}\nElapsed: ${debug.elapsed_ms ?? 0} ms`);
            }
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🖼️ Assets Restore.05_RestoreNow",
            name: "Restore Assets Now",
            type: renderRestoreAssetsNowBtn,
            render: renderRestoreAssetsNowBtn,
            defaultValue: "🖼️ Restore Now",
            tooltip: "Immediately scan the output folder and restore the newest images into the Assets / History pane.",
            attrs: {
                readOnly: true,
                style: "display: flex; justify-content: flex-end; width: 100%; border: none !important; background: transparent !important; padding: 0 !important; box-shadow: none !important;",
                onClick: handleRestoreAssetsNow
            }
        });

        // =========================================================================
        // GROUP: 🩺 Diagnostics
        // =========================================================================

        // 7.1 Export Debug Profile Button
        const handleExportProfile = async () => {
            const approved = confirm("🪐 ComfyUI-SaturnNodes Diagnostics Export\n\nExport system diagnostics for troubleshooting?\n\nNOTE: Sensitive API keys, tokens, file paths, and private prompt texts are automatically stripped and NEVER exported.");
            if (!approved) return;

            try {
                const resp = await api.fetchApi("/saturnnodes/debug/export");
                const data = await resp.json();
                const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `saturnnodes_debug_profile_${new Date().toISOString().slice(0, 10)}.json`;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
                alert("✅ Diagnostics profile exported successfully! You can attach the downloaded JSON file to your bug report or GitHub issue.");
            } catch (e) {
                console.error("[SaturnNodes] Error exporting debug profile:", e);
                alert("❌ Failed to export debug profile: " + e.message);
            }
        };

        const renderExportProfileBtn = renderSettingButton("📥 Export Debug Profile", "⏳ Exporting...", "✅ Exported!", async () => {
            const resp = await api.fetchApi("/saturnnodes/debug/export");
            const data = await resp.json();
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `saturnnodes_debug_profile_${new Date().toISOString().slice(0, 10)}.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        });

        app.ui.settings.addSetting({
            id: "SaturnNodes.🩺 Diagnostics.01_ExportDebugProfile",
            name: "Export Debug Profile",
            type: renderExportProfileBtn,
            render: renderExportProfileBtn,
            defaultValue: "📥 Export Debug Profile",
            tooltip: "Exports non-sensitive environment diagnostics (OS, Python, PyTorch, SaturnNodes settings, local counts) as a JSON file to share when troubleshooting issues.",
            attrs: {
                readOnly: true,
                style: "display: flex; justify-content: flex-end; width: 100%; border: none !important; background: transparent !important; padding: 0 !important; box-shadow: none !important;",
                onClick: handleExportProfile
            }
        });

        // =========================================================================
        // GROUP: 🎨 Batch Queue
        // =========================================================================

        // 8.1 Enable Batch Queue Grouping Lines
        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 Batch Queue.01_ShowBatchLines",
            name: "Show Batch Queue 1D Lines",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🎨 Batch Queue.01_ShowBatchLines", getInitialSetting("SaturnNodes.BatchQueue.Enabled", true)),
            tooltip: "Renders 1D git-graph style colored lines indicating batch groupings and contiguous segments on queued items."
        });

        // 8.2 Batch Graph Snapshot Guard
        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 Batch Queue.02_SnapshotGuard",
            name: "Batch Graph Snapshot Guard",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🎨 Batch Queue.02_SnapshotGuard", getInitialSetting("SaturnNodes.BatchQueue.SnapshotGuard", true)),
            tooltip: "Snapshots prompt text, LoRA selections and node inputs when you click Queue (or when a batch is queued behind an in-flight submission), so edits made while ComfyUI is still loading cannot corrupt already queued prompts. Random seeds continue to randomize."
        });

        // 8.3 Tab-Safe Click-Time Batch Submission (Default: false)
        app.ui.settings.addSetting({
            id: "SaturnNodes.🎨 Batch Queue.03_TabSafeBatchSubmission",
            name: "Tab-Safe Click-Time Batch Submission",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🎨 Batch Queue.03_TabSafeBatchSubmission", false),
            tooltip: "Snapshots the workflow once the instant you click Run for multi-item batches (x10, x100) and submits all items directly from that frozen snapshot (stepping randomize/increment/decrement seeds per item). Lets you switch workflow tabs or edit the canvas immediately without ComfyUI aborting the remaining items."
        });

        // =========================================================================
        // GROUP: 🛡️ Security
        // =========================================================================

        // 9.1 Allow Local File Execution (Default Disabled)
        app.ui.settings.addSetting({
            id: "SaturnNodes.🛡️ Security.01_AllowLocalFileExecution",
            name: "Allow Local File Execution",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🛡️ Security.01_AllowLocalFileExecution", false),
            tooltip: "Controls whether the '🪐 ⚡ Run Local File' node is permitted to run executable files (.bat, .ps1, .exe, .sh). Disabled by default for operator security. When enabled, scripts are strictly confined to the 'ComfyUI/scripts/' directory. Execution is blocked if this setting is disabled or if the node is not interactively authorized.",
            onChange(value) {
                postSaturnNodesSettings({ enable_local_file_execution: value ? "true" : "false" });
            }
        });

        // 9.2 Monitor Remote (Non-Localhost) Connections (Default Enabled)
        app.ui.settings.addSetting({
            id: "SaturnNodes.🛡️ Security.02_MonitorRemoteConnections",
            name: "Log Remote (Non-Localhost) Connections",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🛡️ Security.02_MonitorRemoteConnections", true),
            tooltip: "Logs any HTTP or WebSocket connection originating from a non-localhost IP address to ComfyUI/user/default/SaturnNodes/remote_connections.jsonl (observation only; does not block).",
            onChange(value) {
                postSaturnNodesSettings({ enable_remote_access_monitor: value ? "true" : "false" });
            }
        });

        // 9.3 Notify on Remote Connections (Default Enabled)
        app.ui.settings.addSetting({
            id: "SaturnNodes.🛡️ Security.03_NotifyRemoteConnections",
            name: "Notify on Remote Connections",
            type: "boolean",
            defaultValue: getInitialSetting("SaturnNodes.🛡️ Security.03_NotifyRemoteConnections", true),
            tooltip: "Shows a warning toast in local ComfyUI tabs and an OS system tray notification (when tray icon is active) whenever a non-localhost IP connects (rate-limited per IP).",
            onChange(value) {
                postSaturnNodesSettings({ notify_remote_connections: value ? "true" : "false" });
            }
        });

        // 9.4 View Remote Connections Log Button
        const renderViewRemoteLogBtn = () => {
            const wrap = document.createElement("div");
            wrap.className = "saturnnodes-settings-btn-wrap";
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "saturnnodes-settings-btn";
            btn.textContent = "View Remote Connections Log";
            btn.onclick = () => {
                window.dispatchEvent(new CustomEvent("saturnnodes:open-remote-connections"));
            };
            wrap.appendChild(btn);
            return wrap;
        };
        app.ui.settings.addSetting({
            id: "SaturnNodes.🛡️ Security.04_ViewRemoteConnections",
            name: "Remote Connections Log",
            type: renderViewRemoteLogBtn,
            render: renderViewRemoteLogBtn,
            defaultValue: "",
            tooltip: "Opens a local-only viewer listing every non-localhost IP, hostname, browser/device, and recent request recorded."
        });

        // =========================================================================
        // GROUP: 🧩 Node Management
        // =========================================================================
        await fetchDisabledNodes();

        const defaultSaturnNodeDefinitions = [
            // Loaders
            { key: "FolderLoraLoader", name: "Loaders / LoRA Loader (Folder)", desc: "🪐 📁 LoRA Loader (Folder)" },
            { key: "FolderLoraLoaderPretty", name: "Loaders / LoRA Loader (Pretty)", desc: "🪐 ✨ LoRA Loader (Pretty)" },
            { key: "LoadRecentOutputs", name: "Loaders / Recent Outputs", desc: "🪐 ⏱️ Recent Outputs" },
            { key: "TextLoraFinder", name: "Loaders / Text LoRA Finder & Loader", desc: "🪐 🔎 Text LoRA Finder & Loader" },
            { key: "VisualImageLoader", name: "Loaders / Visual Image Loader", desc: "🪐 📷 Visual Image Loader" },
            { key: "VisualLoraLoader", name: "Loaders / Visual LoRA Loader", desc: "🪐 🖼️ Visual LoRA Loader" },

            // Automation
            { key: "LoadImageFromFolder", name: "Automation / Load Image From Folder", desc: "🪐 📂 Load Image From Folder" },
            { key: "RunLocalFileNode", name: "Automation / Run Local File", desc: "🪐 ⚡ Run Local File" },

            // Previews
            { key: "PreviewLatentLive", name: "Previews / Live Latent Preview", desc: "🪐 👁️ Live Latent Preview" },

            // 3D & Previews
            { key: "SaturnStereo3D", name: "3D & Previews / Stereoscopic 3D Generator", desc: "🪐 👓 Stereoscopic 3D Generator" },

            // Utils
            { key: "MultiTextReplacer", name: "Utils / Multi Text Replacer", desc: "🪐 🔤 Multi Text Replacer" },
            { key: "PreviewImageSizeAspectRatio", name: "Utils / Preview Image Size & Aspect Ratio", desc: "🪐 📐 Preview Image Size & Aspect Ratio" },
            { key: "PromptCounter", name: "Utils / Prompt Counter", desc: "🪐 📝 Prompt Counter" },
            { key: "PromptQueueIterator", name: "Utils / Prompt Queue Iterator", desc: "🪐 🔄 Prompt Queue Iterator" },
            { key: "SaturnDecision", name: "Utils / Saturn Decision", desc: "🪐 ⏸️ Saturn Decision" },
            { key: "TextAspectRatioFinder", name: "Utils / Text Aspect Ratio Finder", desc: "🪐 📐 Text Aspect Ratio Finder" },
            { key: "SaturnTextSplit", name: "Utils / Text Split", desc: "🪐 ✂️ Text Split" }
        ];

        const saturnNodeDefinitions = (_nodesInfoCache && Array.isArray(_nodesInfoCache) && _nodesInfoCache.length > 0)
            ? _nodesInfoCache
            : defaultSaturnNodeDefinitions;

        saturnNodeDefinitions.forEach((node, index) => {
            const numStr = String(index + 1).padStart(2, "0");
            const settingId = `SaturnNodes.🧩 Node Management.${numStr}_${node.key}`;
            const legacySettingId = `SaturnNodes.🧩 Node Management.${numStr}_Enable_${node.key}`;

            const isInitialDisabled = _disabledNodesCache ? _disabledNodesCache.has(node.key) : false;
            const defaultValue = isInitialDisabled ? false : getInitialSetting(settingId, getInitialSetting(legacySettingId, true));

            app.ui.settings.addSetting({
                id: settingId,
                name: node.name,
                type: "boolean",
                defaultValue: defaultValue,
                tooltip: `Enables or disables ${node.desc}. When disabled, the node is hidden from the node search menu (requires server restart to take effect).`,
                onChange(value) {
                    if (typeof localStorage !== "undefined") {
                        try {
                            localStorage.setItem(`Comfy.Settings.${settingId}`, JSON.stringify(Boolean(value)));
                            localStorage.setItem(`Comfy.Settings.${legacySettingId}`, JSON.stringify(Boolean(value)));
                        } catch (_) {}
                    }
                    updateNodeDisabledState(node.key, Boolean(value));
                }
            });
        });

        // =========================================================================
        // Automatically inject footer linking to GitHub, author profile, and README guide
        setupSettingsFooterObserver();
    }
});

/**
 * Injects a clean footer linking to GitHub, author profile, and settings reference
 * strictly at the bottom of the SaturnNodes settings panel, excluding it from search.
 */
function setupSettingsFooterObserver() {
    function getSearchTerm() {
        const dialog = document.querySelector('.p-dialog[role="dialog"]') ||
                       document.querySelector('.comfy-settings-dialog') ||
                       document.querySelector('[data-testid="settings-dialog"]');
        if (!dialog) return "";
        const searchInput = dialog.querySelector('input[type="search"]') ||
                            dialog.querySelector('input[placeholder*="Search" i]') ||
                            dialog.querySelector('input.p-inputtext');
        return searchInput ? searchInput.value.trim() : "";
    }

    function createSettingsFooter() {
        const githubSvg = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" style="display:inline-block; vertical-align:text-bottom; margin-right:4px;"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"></path></svg>`;

        const footer = document.createElement("div");
        footer.className = "saturnnodes-settings-footer";
        footer.style.cssText = `
            margin-top: 40px !important;
            padding: 20px 10px 12px;
            border-top: 1px solid rgba(255, 255, 255, 0.12);
            display: flex;
            align-items: center;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 14px;
            font-size: 12px;
            color: #a1a1aa;
            width: 100%;
            box-sizing: border-box;
        `;

        footer.innerHTML = `
            <div style="display: flex; align-items: center; gap: 8px;">
                <span style="font-size: 16px;">🪐</span>
                <span style="font-weight: 600; color: #e4e4e7;">ComfyUI-SaturnNodes</span>
                <span style="font-size: 11px; padding: 2px 7px; border-radius: 4px; background: rgba(180, 140, 95, 0.18); color: #decbb2; border: 1px solid rgba(180, 140, 95, 0.35);">v2.6.4-beta.1</span>
            </div>
            <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
                <a href="https://github.com/KOFiblto/ComfyUI-SaturnNodes" target="_blank" rel="noopener noreferrer" style="color: #decbb2; text-decoration: underline; text-decoration-color: rgba(222, 203, 178, 0.4); text-underline-offset: 3px; font-weight: 500; font-size: 12px; display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 6px; background: rgba(255, 255, 255, 0.05); border: 1px solid rgba(255, 255, 255, 0.12); transition: all 0.2s ease;" onmouseover="this.style.color='#ffffff'; this.style.background='rgba(255,255,255,0.12)'; this.style.borderColor='rgba(255,255,255,0.25)';" onmouseout="this.style.color='#decbb2'; this.style.background='rgba(255,255,255,0.05)'; this.style.borderColor='rgba(255,255,255,0.12)';">
                    ${githubSvg} Repository
                </a>
                <a href="https://github.com/KOFiblto" target="_blank" rel="noopener noreferrer" style="color: #decbb2; text-decoration: underline; text-decoration-color: rgba(222, 203, 178, 0.4); text-underline-offset: 3px; font-weight: 500; font-size: 12px; display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 6px; background: rgba(255, 255, 255, 0.05); border: 1px solid rgba(255, 255, 255, 0.12); transition: all 0.2s ease;" onmouseover="this.style.color='#ffffff'; this.style.background='rgba(255,255,255,0.12)'; this.style.borderColor='rgba(255,255,255,0.25)';" onmouseout="this.style.color='#decbb2'; this.style.background='rgba(255,255,255,0.05)'; this.style.borderColor='rgba(255,255,255,0.12)';">
                    ${githubSvg} Author (@KOFiblto)
                </a>
                <a href="https://github.com/KOFiblto/ComfyUI-SaturnNodes#%EF%B8%8F-comfyui-settings-menu-reference" target="_blank" rel="noopener noreferrer" style="color: #decbb2; text-decoration: underline; text-decoration-color: rgba(222, 203, 178, 0.4); text-underline-offset: 3px; font-weight: 500; font-size: 12px; display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 6px; background: rgba(255, 255, 255, 0.05); border: 1px solid rgba(255, 255, 255, 0.12); transition: all 0.2s ease;" onmouseover="this.style.color='#ffffff'; this.style.background='rgba(255,255,255,0.12)'; this.style.borderColor='rgba(255,255,255,0.25)';" onmouseout="this.style.color='#decbb2'; this.style.background='rgba(255,255,255,0.05)'; this.style.borderColor='rgba(255,255,255,0.12)';">
                    <span>📖</span> Settings Guide
                </a>
            </div>
        `;
        return footer;
    }

    function updateFooter() {
        const dialog = document.querySelector('[data-testid="settings-dialog"]') ||
                       document.querySelector('.p-dialog[role="dialog"]') ||
                       document.querySelector('.comfy-settings-dialog') ||
                       document.querySelector('[role="dialog"]');
        const existingFooter = document.querySelector(".saturnnodes-settings-footer");

        if (!dialog) {
            if (existingFooter) existingFooter.remove();
            return;
        }

        const searchTerm = getSearchTerm();
        // Hide footer immediately when searching so it doesn't pollute search results
        if (searchTerm.length > 0) {
            if (existingFooter) existingFooter.remove();
            return;
        }

        // Find all setting groups in the dialog
        const allGroups = Array.from(dialog.querySelectorAll('.setting-group'));
        const saturnGroups = allGroups.filter(g => g.querySelector('[data-setting-id^="SaturnNodes."]'));

        // If no SaturnNodes groups are rendered in the DOM, remove footer
        if (saturnGroups.length === 0) {
            if (existingFooter) existingFooter.remove();
            return;
        }

        // Check if other category groups exist (e.g. Comfy core settings)
        const otherGroups = allGroups.filter(g => g.querySelector('[data-setting-id]:not([data-setting-id^="SaturnNodes."])'));
        // If other non-Saturn groups outnumber Saturn groups, user navigated to another category
        if (otherGroups.length > 0 && otherGroups.length > saturnGroups.length) {
            if (existingFooter) existingFooter.remove();
            return;
        }

        // We are on SaturnNodes page! Locate the last SaturnNodes setting group
        const lastGroup = saturnGroups[saturnGroups.length - 1];
        if (!lastGroup) return;

        let footer = existingFooter;
        if (!footer) {
            footer = createSettingsFooter();
        }

        // Append footer directly after the last SaturnNodes group
        if (lastGroup.parentElement && lastGroup.nextElementSibling !== footer) {
            lastGroup.after(footer);
        }
    }

    try {
        // Shallow body observer (settings dialog mounts/unmounts as a direct child);
        // only run updateFooter when a dialog is open or was just closed — no 500ms poll!
        const observer = new MutationObserver(() => {
            updateFooter();
        });
        observer.observe(document.body, { childList: true, subtree: false });
    } catch (_) {}

    // Lightweight 2s fallback only while a settings dialog is actually mounted
    setInterval(() => {
        if (document.querySelector('[data-testid="settings-dialog"], [role="dialog"]')) {
            updateFooter();
        }
    }, 2000);
}
