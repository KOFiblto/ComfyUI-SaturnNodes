import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { PreviewManager } from "./js/preview_manager.js";
import { apiUrl, getScreenProfileKey, getSettingValue } from "./js/graph_utils.js";

/**
 * 🪐 SaturnNodes — Floating Live Latent Preview Dock
 *
 * Features:
 * 1. Integrates a crisp vector SVG button directly into the bottom-right floating island (Canvas Toolbar).
 * 2. Dynamic positioning: Dynamically tracks the minimap state.
 *    - Sits at the absolute lowest point possible right above the toolbar when minimap is disabled (~54px).
 *    - Automatically slides up to sit right above the minimap when minimap is enabled (~260px).
 *    - Pinned fully to the right (8px).
 * 3. Takes the exact shape/aspect ratio of the latent being generated.
 * 4. Full pixel-quality rendering on high-DPI canvas without compression or blur.
 * 5. Configurable settings (enable/disable, max size, idle mode: Auto-Hide,
 *    Keep Dock Visible, or View Image).
 */

const STORAGE_KEY_VISIBLE = "SaturnNodes.LivePreview.FloatingDockVisible";

// Idle behaviour for the dock. Replaces the old boolean auto-hide setting.
const DOCK_MODE_KEY = "SaturnNodes.👁️ Live Preview.03_DockModeWhenIdle";
const SHOW_INTERMEDIATE_KEY = "SaturnNodes.👁️ Live Preview.04_ShowIntermediateDecodedImages";
const DOCK_MODE_AUTO_HIDE = "Auto-Hide";
const DOCK_MODE_KEEP = "Keep Dock Visible";
const DOCK_MODE_VIEW_IMAGE = "View Image";

// Absolute dock size bounds ("extreme but not absurd"): 100px .. 2000px
const DOCK_MIN_SIZE = 100;
const DOCK_MAX_SIZE = 2000;

let _dockSyncDepth = 0;

function findCanvasToolbar() {
    const minimapBtn = document.querySelector('[data-testid="toggle-minimap-button"]');
    if (minimapBtn) {
        const toolbar = minimapBtn.closest('[role="toolbar"]') || minimapBtn.parentElement;
        if (toolbar) return { toolbar, minimapBtn };
    }
    const fallbackToolbar = document.querySelector(
        '[role="toolbar"][aria-label*="canvasToolbar" i], [role="toolbar"][aria-label*="Canvas Toolbar" i]'
    );
    if (fallbackToolbar) {
        const fallbackMinimapBtn =
            fallbackToolbar.querySelector('[data-testid="toggle-minimap-button"]') ||
            fallbackToolbar.querySelector('button[aria-label*="minimap" i]');
        return { toolbar: fallbackToolbar, minimapBtn: fallbackMinimapBtn };
    }
    return { toolbar: null, minimapBtn: null };
}

const clampDockSize = (val) => {
    const num = Math.round(Number(val));
    if (!Number.isFinite(num)) return DOCK_MIN_SIZE;
    return Math.max(DOCK_MIN_SIZE, Math.min(DOCK_MAX_SIZE, num));
};

class FloatingLatentDock {
    constructor() {
        this.dockEl = null;
        this.canvasEl = null;
        this.btnEl = null;
        this.aspectBadge = null;
        this.currentImg = null;
        this.isVisible = this.loadInitialVisibility();
        this.isGenerating = false;
        this.latestSamplerId = null;

        // Idle-mode state. `idleHidden` is a transient overlay on top of the
        // user's visibility preference; `runSawLatent` tracks whether the
        // current run has produced a preview yet; `displayedFinalImage` marks
        // that the canvas currently shows a decoded output image.
        this.idleHidden = false;
        this.runSawLatent = false;
        this.displayedFinalImage = false;
        this.pendingFinalImage = false;
        this.finalImageToken = 0;
        this.currentPromptId = null;
        this.runSawFinalImage = false;
        this.runGotSavedOutput = false;
        this.runLoadingFinalImage = false;
        this.runLoadingIsSavedOutput = false;
        this.runLoadingIsIntermediate = false;
        this.historyFetchAttempted = false;
        this.pendingFinalCandidate = null;
        this.pendingFinalAnyCandidate = null;
        this.runSawIntermediateDecoded = false;
        this.runAborted = false;

        // Inspecting Lightbox state (matching ComfyUI core MediaLightbox)
        this.lightboxEl = null;
        this.lightboxImg = null;
        this.lightboxBadge = null;
        this.lightboxPrevActive = null;
        this._lightboxKeyDown = null;

        this.init();
    }

    loadInitialVisibility() {
        if (typeof localStorage !== "undefined") {
            try {
                const stored = localStorage.getItem(STORAGE_KEY_VISIBLE);
                if (stored !== null) return stored === "true";
            } catch (_) {}
        }
        return true; // Default visible
    }

    saveVisibility(val) {
        this.isVisible = val;
        if (typeof localStorage !== "undefined") {
            try {
                localStorage.setItem(STORAGE_KEY_VISIBLE, String(val));
            } catch (_) {}
        }
        // Manually toggling the dock on always reveals it, even when the
        // current idle mode would normally keep it hidden, and immediately
        // repaints the latest available preview/final image so it is never stale.
        if (val) {
            this.idleHidden = false;
            const latest = this.currentImg || PreviewManager.latestImage;
            if (latest) {
                this.currentImg = latest;
                this.renderImageToDock(latest);
            }
        }
        this.updateVisibility();
        if (val) this.requestPositionUpdate();
    }

    getSetting(id, defaultVal) {
        return getSettingValue(app, id, defaultVal);
    }

    getDockMode() {
        const raw = this.getSetting(DOCK_MODE_KEY, DOCK_MODE_AUTO_HIDE);
        const value = String(raw || "").trim().toLowerCase();
        if (value === DOCK_MODE_KEEP.toLowerCase() || value === "keep dock visible") return DOCK_MODE_KEEP;
        if (value === DOCK_MODE_VIEW_IMAGE.toLowerCase() || value === "view image") return DOCK_MODE_VIEW_IMAGE;
        return DOCK_MODE_AUTO_HIDE;
    }

    getShowIntermediateDecoded() {
        return Boolean(this.getSetting(SHOW_INTERMEDIATE_KEY, false));
    }

    getScreenProfileKey() {
        return getScreenProfileKey();
    }

    getMaxWidth() {
        if (this._dragOverrideMaxW) return this._dragOverrideMaxW;
        const maxAllowedW = (typeof window !== "undefined" && window.innerWidth)
            ? Math.max(DOCK_MIN_SIZE, window.innerWidth - 32)
            : DOCK_MAX_SIZE;
        try {
            const saved = localStorage.getItem(`Comfy.SaturnNodes.DockSize.${this.getScreenProfileKey()}`);
            if (saved) {
                const parsed = JSON.parse(saved);
                if (parsed && typeof parsed.maxW === "number") return Math.min(clampDockSize(parsed.maxW), maxAllowedW);
            }
        } catch (_) {}
        const val = this.getSetting("SaturnNodes.👁️ Live Preview.02a_FloatingDockMaxWidth", "280px");
        const parsed = parseInt(String(val), 10);
        return Math.min(isNaN(parsed) ? 280 : clampDockSize(parsed), maxAllowedW);
    }

    getMaxHeight() {
        if (this._dragOverrideMaxH) return this._dragOverrideMaxH;
        const maxAllowedH = (typeof window !== "undefined" && window.innerHeight)
            ? Math.max(DOCK_MIN_SIZE, window.innerHeight - 96)
            : DOCK_MAX_SIZE;
        try {
            const saved = localStorage.getItem(`Comfy.SaturnNodes.DockSize.${this.getScreenProfileKey()}`);
            if (saved) {
                const parsed = JSON.parse(saved);
                if (parsed && typeof parsed.maxH === "number") return Math.min(clampDockSize(parsed.maxH), maxAllowedH);
            }
        } catch (_) {}
        const val = this.getSetting("SaturnNodes.👁️ Live Preview.02b_FloatingDockMaxHeight", "280px");
        const parsed = parseInt(String(val), 10);
        return Math.min(isNaN(parsed) ? 280 : clampDockSize(parsed), maxAllowedH);
    }

    init() {
        this.injectStyles();
        // Auto-Hide and View Image both start hidden until the first latent
        // of the session arrives; Keep Dock Visible starts shown.
        this.idleHidden = this.getDockMode() !== DOCK_MODE_KEEP;
        this.buildDockElement();
        this.registerWithPreviewManager();
        this.setupExecutionListeners();
        this.setupPositionObserver();
        this.injectToolbarButtonLoop();
        this.setupScreenProfileWatcher();
        this.applyDockMode();
        // The SaturnNodes settings extension may register after this one on
        // some frontend builds. Re-apply once the persisted setting is loaded.
        setTimeout(() => {
            if (this.dockEl) this.applyDockMode();
        }, 1000);
    }

    // Recompute the transient idle visibility from the current mode.
    applyDockMode() {
        const mode = this.getDockMode();
        if (mode === DOCK_MODE_KEEP) {
            this.idleHidden = false;
        } else if (this.isGenerating && this.runSawLatent) {
            this.idleHidden = false;
        } else if (mode === DOCK_MODE_VIEW_IMAGE && this.displayedFinalImage && !this.isGenerating) {
            this.idleHidden = false;
        } else {
            this.idleHidden = true;
        }
        this.updateVisibility();
        if (!this.idleHidden) this.requestPositionUpdate();
    }

    setupScreenProfileWatcher() {
        let lastScreenKey = this.getScreenProfileKey();
        window.addEventListener("saturnnodes:dock-mode-change", () => this.applyDockMode());
        window.addEventListener("saturnnodes:dock-size-change", () => {
            if (this.currentImg) {
                this.renderImageToDock(this.currentImg);
            } else if (this.placeholderEl && this.dockEl) {
                const mw = this.getMaxWidth();
                const mh = this.getMaxHeight();
                const pw = Math.max(140, Math.min(mw, 320));
                const ph = Math.max(100, Math.min(mh, 220));
                this.dockEl.style.minWidth = "";
                this.dockEl.style.maxWidth = "";
                this.dockEl.style.minHeight = "";
                this.dockEl.style.maxHeight = "";
                this.dockEl.style.width = `${pw}px`;
                this.dockEl.style.height = `${ph}px`;
            }
            this.requestPositionUpdate();
        });
        window.addEventListener("resize", () => {
            const currentKey = this.getScreenProfileKey();
            if (currentKey !== lastScreenKey) {
                lastScreenKey = currentKey;
                if (this.currentImg) {
                    this.renderImageToDock(this.currentImg);
                } else if (this.placeholderEl && this.dockEl) {
                    const mw = this.getMaxWidth();
                    const mh = this.getMaxHeight();
                    const pw = Math.max(140, Math.min(mw, 320));
                    const ph = Math.max(100, Math.min(mh, 220));
                    this.dockEl.style.minWidth = "";
                    this.dockEl.style.maxWidth = "";
                    this.dockEl.style.minHeight = "";
                    this.dockEl.style.maxHeight = "";
                    this.dockEl.style.width = `${pw}px`;
                    this.dockEl.style.height = `${ph}px`;
                }
            }
            this.requestPositionUpdate();
        }, { passive: true });
    }

    injectStyles() {
        if (document.getElementById("saturn-floating-dock-styles")) return;
        const style = document.createElement("style");
        style.id = "saturn-floating-dock-styles";
        style.textContent = `
            #saturn-latent-floating-dock {
                position: fixed;
                right: 8px;
                bottom: 54px;
                z-index: 1050;
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                box-sizing: border-box;
                background: #09090b;
                border: 1px solid rgba(255, 255, 255, 0.16);
                border-radius: 8px;
                box-shadow: 0 10px 30px rgba(0, 0, 0, 0.65), 0 0 1px rgba(255, 255, 255, 0.2);
                overflow: hidden;
                pointer-events: auto;
                user-select: none;
                transition: bottom 0.2s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s ease, transform 0.2s ease;
                transform-origin: bottom right;
            }

            #saturn-latent-floating-dock.saturn-dock-hidden {
                opacity: 0;
                pointer-events: none;
                transform: scale(0.92);
                visibility: hidden;
            }

            .saturn-dock-resize-handle {
                position: absolute;
                top: 0;
                left: 0;
                width: 18px;
                height: 18px;
                cursor: nwse-resize;
                z-index: 50;
                display: flex;
                align-items: center;
                justify-content: center;
                color: rgba(255, 255, 255, 0.4);
                background: rgba(0, 0, 0, 0.45);
                border-bottom-right-radius: 6px;
                border-top-left-radius: 7px;
                transition: color 0.15s ease, background 0.15s ease, transform 0.15s ease;
                user-select: none;
                touch-action: none;
                pointer-events: auto;
            }

            .saturn-dock-resize-handle:hover,
            .saturn-dock-resize-handle.active {
                color: #f59e0b;
                background: rgba(245, 158, 11, 0.3);
                transform: scale(1.1);
            }

            .saturn-dock-header {
                position: absolute;
                top: 0;
                left: 0;
                right: 0;
                box-sizing: border-box;
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 4px 6px 4px 22px;
                background: linear-gradient(180deg, rgba(0, 0, 0, 0.75) 0%, rgba(0, 0, 0, 0) 100%);
                gap: 4px;
                font-family: Inter, system-ui, -apple-system, sans-serif;
                font-size: 10px;
                color: #decbb2;
                font-weight: 500;
                line-height: 1;
                overflow: hidden;
                z-index: 10;
                pointer-events: none;
                opacity: 0.85;
                transition: opacity 0.15s ease;
            }

            #saturn-latent-floating-dock:hover .saturn-dock-header {
                opacity: 1;
            }

            .saturn-dock-title-group {
                display: flex;
                align-items: center;
                gap: 4px;
                overflow: hidden;
                min-width: 0;
            }

            .saturn-dock-icon {
                color: #f59e0b;
                display: flex;
                align-items: center;
                flex-shrink: 0;
            }

            .saturn-dock-badge {
                font-size: 9px;
                padding: 1px 4px;
                border-radius: 3px;
                background: rgba(0, 0, 0, 0.55);
                border: 1px solid rgba(255, 255, 255, 0.15);
                color: #e4e4e7;
                font-variant-numeric: tabular-nums;
                white-space: nowrap;
                flex-shrink: 0;
            }

            .saturn-dock-badge.generating {
                background: rgba(245, 158, 11, 0.3);
                color: #fcd34d;
                border: 1px solid rgba(245, 158, 11, 0.45);
            }

            .saturn-dock-btn {
                pointer-events: auto;
                background: rgba(0, 0, 0, 0.5);
                border: 1px solid rgba(255, 255, 255, 0.15);
                color: #a1a1aa;
                cursor: pointer;
                padding: 2px;
                border-radius: 4px;
                display: flex;
                align-items: center;
                justify-content: center;
                flex-shrink: 0;
                transition: color 0.15s, background 0.15s;
            }

            .saturn-dock-inspect-btn:hover {
                color: #38bdf8;
                background: rgba(56, 189, 248, 0.25);
            }

            .saturn-dock-close-btn:hover {
                color: #f43f5e;
                background: rgba(244, 63, 94, 0.25);
            }

            .saturn-dock-body {
                position: relative;
                flex: 1 1 0%;
                width: 100%;
                height: 100%;
                min-width: 0;
                min-height: 0;
                box-sizing: border-box;
                display: flex;
                align-items: flex-end;
                justify-content: flex-end;
                background: #09090b;
                overflow: hidden;
            }

            .saturn-dock-canvas {
                display: block;
                width: 100%;
                height: 100%;
                object-fit: contain;
                image-rendering: -webkit-optimize-contrast;
                image-rendering: crisp-edges;
                cursor: pointer;
                transition: filter 0.15s ease;
            }

            .saturn-dock-canvas:hover {
                filter: brightness(1.08);
            }

            .saturn-dock-placeholder {
                position: absolute;
                inset: 0;
                width: 100%;
                height: 100%;
                box-sizing: border-box;
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                gap: 6px;
                padding: 16px;
                color: #52525b;
                font-family: Inter, system-ui, sans-serif;
                font-size: 11px;
                text-align: center;
                cursor: pointer;
            }

            @keyframes saturn-lightbox-fade-in {
                from { opacity: 0; }
                to { opacity: 1; }
            }

            #saturn-latent-lightbox {
                animation: saturn-lightbox-fade-in 0.15s ease-out;
            }

            /* Toolbar toggle button (semantic dark/light theme styling) */
            .saturn-floating-dock-btn {
                width: 32px;
                height: 32px;
                padding: 0;
                border-radius: 6px;
                border: 1px solid transparent;
                background: var(--secondary, transparent);
                color: var(--foreground, #e4e4e7);
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
            }

            .saturn-floating-dock-btn:hover {
                background: var(--accent, rgba(255, 255, 255, 0.1));
                color: var(--foreground, #ffffff);
            }

            .saturn-floating-dock-btn:focus-visible {
                outline: 2px solid var(--ring, #f59e0b);
                outline-offset: 1px;
            }

            /* Toolbar button active highlight */
            .saturn-floating-dock-btn.saturn-dock-btn-active {
                color: #f59e0b !important;
                background: rgba(245, 158, 11, 0.15) !important;
                border-color: rgba(245, 158, 11, 0.35) !important;
            }
        `;
        document.head.appendChild(style);
    }

    buildDockElement() {
        if (document.getElementById("saturn-latent-floating-dock")) return;

        this.dockEl = document.createElement("div");
        this.dockEl.id = "saturn-latent-floating-dock";

        // Header
        const header = document.createElement("div");
        header.className = "saturn-dock-header";

        const titleGroup = document.createElement("div");
        titleGroup.className = "saturn-dock-title-group";

        const iconSpan = document.createElement("span");
        iconSpan.className = "saturn-dock-icon";
        iconSpan.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <rect width="18" height="18" x="3" y="3" rx="2" ry="2"/>
                <circle cx="12" cy="12" r="3"/>
                <path d="M7 12h.01M17 12h.01"/>
            </svg>
        `;

        const titleText = document.createElement("span");
        titleText.textContent = "Live Latent";
        this.titleTextEl = titleText;

        this.aspectBadge = document.createElement("span");
        this.aspectBadge.className = "saturn-dock-badge";
        this.aspectBadge.textContent = "--";

        titleGroup.appendChild(iconSpan);
        titleGroup.appendChild(titleText);
        titleGroup.appendChild(this.aspectBadge);

        const actionsGroup = document.createElement("div");
        actionsGroup.className = "saturn-dock-actions-group";
        actionsGroup.style.cssText = "display: flex; align-items: center; gap: 4px; pointer-events: auto;";

        const inspectBtn = document.createElement("button");
        inspectBtn.className = "saturn-dock-inspect-btn saturn-dock-btn";
        inspectBtn.title = "Inspect Latent in Lightbox";
        inspectBtn.type = "button";
        inspectBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="11" cy="11" r="8"/>
                <line x1="21" y1="21" x2="16.65" y2="16.65"/>
                <line x1="11" y1="8" x2="11" y2="14"/>
                <line x1="8" y1="11" x2="14" y2="11"/>
            </svg>
        `;
        inspectBtn.onclick = (e) => {
            e.stopPropagation();
            this.openLightbox();
        };

        const closeBtn = document.createElement("button");
        closeBtn.className = "saturn-dock-close-btn saturn-dock-btn";
        closeBtn.title = "Hide Floating Latent Dock";
        closeBtn.type = "button";
        closeBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M18 6 6 18M6 6l12 12"/>
            </svg>
        `;
        closeBtn.onclick = (e) => {
            e.stopPropagation();
            this.saveVisibility(false);
        };

        actionsGroup.appendChild(inspectBtn);
        actionsGroup.appendChild(closeBtn);

        header.appendChild(titleGroup);
        header.appendChild(actionsGroup);

        // Body with canvas
        const body = document.createElement("div");
        body.className = "saturn-dock-body";

        this.canvasEl = document.createElement("canvas");
        this.canvasEl.className = "saturn-dock-canvas";
        this.canvasEl.style.display = "none";
        this.canvasEl.title = "Click to inspect in Lightbox";
        this.canvasEl.onclick = (e) => {
            e.stopPropagation();
            this.openLightbox();
        };

        this.placeholderEl = document.createElement("div");
        this.placeholderEl.className = "saturn-dock-placeholder";
        this.placeholderEl.title = "Click to inspect in Lightbox";
        this.placeholderEl.onclick = (e) => {
            e.stopPropagation();
            this.openLightbox();
        };
        this.placeholderEl.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="opacity: 0.5;">
                <rect width="18" height="18" x="3" y="3" rx="2" ry="2"/>
                <circle cx="9" cy="9" r="2"/>
                <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>
            </svg>
            <span>Live Latent Preview</span>
        `;

        body.appendChild(this.canvasEl);
        body.appendChild(this.placeholderEl);

        this.dockEl.appendChild(header);
        this.dockEl.appendChild(body);

        // Top-left resize handle
        const resizeHandle = document.createElement("div");
        resizeHandle.className = "saturn-dock-resize-handle";
        resizeHandle.title = "Drag to resize Live Preview dock (remembers size per monitor)";
        resizeHandle.innerHTML = `
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round">
                <path d="M1 9L9 1M1 5L5 1M5 9L9 5"/>
            </svg>
        `;
        this.setupDockResizeHandle(resizeHandle);
        this.dockEl.appendChild(resizeHandle);

        // Set initial placeholder dimensions so the dock never collapses to 2px×2px before first image (AUD-061)
        const initW = Math.max(140, Math.min(this.getMaxWidth(), 320));
        const initH = Math.max(100, Math.min(this.getMaxHeight(), 220));
        this.dockEl.style.width = `${initW}px`;
        this.dockEl.style.height = `${initH}px`;

        document.body.appendChild(this.dockEl);
        this.updateVisibility();
        this.updatePosition();
    }

    persistMaxSize(maxW, maxH) {
        const widthSettingId = "SaturnNodes.👁️ Live Preview.02a_FloatingDockMaxWidth";
        const heightSettingId = "SaturnNodes.👁️ Live Preview.02b_FloatingDockMaxHeight";
        try {
            localStorage.setItem(`Comfy.SaturnNodes.DockSize.${this.getScreenProfileKey()}`, JSON.stringify({
                maxW: maxW,
                maxH: maxH
            }));
        } catch (_) {}
        try {
            if (app?.ui?.settings?.setSettingValue) {
                const win = typeof window !== "undefined" ? window : globalThis;
                _dockSyncDepth += 1;
                win.__saturnDockSyncingSize = true;
                let pending = null;
                const finishSync = () => {
                    _dockSyncDepth = Math.max(0, _dockSyncDepth - 1);
                    win.__saturnDockSyncingSize = _dockSyncDepth > 0;
                };
                try {
                    const p1 = app.ui.settings.setSettingValue(widthSettingId, maxW);
                    const p2 = app.ui.settings.setSettingValue(heightSettingId, maxH);
                    if ((p1 && typeof p1.then === "function") || (p2 && typeof p2.then === "function")) {
                        pending = Promise.allSettled([Promise.resolve(p1), Promise.resolve(p2)]);
                    }
                } finally {
                    if (pending) {
                        pending.finally(finishSync);
                    } else {
                        finishSync();
                    }
                }
            }
        } catch (_) {}
    }

    applyDragPreview(maxW, maxH) {
        if (!this.dockEl) return;
        // Show the free-form drag box (any size / aspect ratio); the latent is fitted & centered inside
        this.dockEl.style.width = `${maxW}px`;
        this.dockEl.style.height = `${maxH}px`;
        this.dockEl.style.minWidth = `${maxW}px`;
        this.dockEl.style.maxWidth = `${maxW}px`;
        this.dockEl.style.minHeight = `${maxH}px`;
        this.dockEl.style.maxHeight = `${maxH}px`;

        if (!this.canvasEl || !this.currentImg) return;
        const nw = this.currentImg.naturalWidth || this.currentImg.width;
        const nh = this.currentImg.naturalHeight || this.currentImg.height;
        if (!nw || !nh) return;

        const scale = Math.min(maxW / nw, maxH / nh);
        const tw = Math.max(1, Math.round(nw * scale));
        const th = Math.max(1, Math.round(nh * scale));

        // Cheap path: only CSS display sizes change. No canvas backing-store resize,
        // no drawImage, no layout reads - keeps dragging at 60fps even on 4K latents.
        this.canvasEl.style.width = `${tw}px`;
        this.canvasEl.style.height = `${th}px`;
        if (this.titleTextEl) this.titleTextEl.style.display = tw < 140 ? "none" : "inline";
    }

    setupDockResizeHandle(handle) {
        handle.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();

            const startX = e.clientX;
            const startY = e.clientY;

            // Baseline = the dock's CURRENT on-screen size (the latent-fitted box),
            // not the possibly larger saved settings box - so grabbing the corner
            // never makes the dock jump. The final dragged box is written to the
            // settings on release.
            const visualW = this.dockEl ? this.dockEl.offsetWidth : 0;
            const visualH = this.dockEl ? this.dockEl.offsetHeight : 0;
            const startMaxW = visualW > 0 ? visualW : this.getMaxWidth();
            const startMaxH = visualH > 0 ? visualH : this.getMaxHeight();
            const minDragW = Math.min(DOCK_MIN_SIZE, startMaxW);
            const minDragH = Math.min(DOCK_MIN_SIZE, startMaxH);

            handle.classList.add("active");
            if (this.dockEl) this.dockEl.style.transition = "none";
            document.body.style.cursor = "nwse-resize";

            let curMaxW = startMaxW;
            let curMaxH = startMaxH;
            let rafPending = false;
            let rafId = 0;
            let finished = false;

            // Pointer capture guarantees pointerup delivery even when the cursor
            // leaves the window mid-drag (fixes "drag sometimes never stops").
            try {
                if (handle.setPointerCapture) handle.setPointerCapture(e.pointerId);
            } catch (_) {}

            const renderDragFrame = () => {
                rafPending = false;
                rafId = 0;
                this._dragOverrideMaxW = curMaxW;
                this._dragOverrideMaxH = curMaxH;
                this.applyDragPreview(curMaxW, curMaxH);
                if (this.aspectBadge) {
                    this.aspectBadge.textContent = `${curMaxW}×${curMaxH}`;
                    this.aspectBadge.style.display = "inline";
                }
            };

            const onPointerMove = (me) => {
                const dx = startX - me.clientX; // drag left -> expand width
                const dy = startY - me.clientY; // drag up -> expand height
                curMaxW = Math.max(minDragW, Math.min(DOCK_MAX_SIZE, Math.round(startMaxW + dx)));
                curMaxH = Math.max(minDragH, Math.min(DOCK_MAX_SIZE, Math.round(startMaxH + dy)));
                if (!rafPending) {
                    rafPending = true;
                    rafId = requestAnimationFrame(renderDragFrame);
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
                if (this.dockEl) this.dockEl.style.transition = "";
                document.body.style.cursor = "";

                delete this._dragOverrideMaxW;
                delete this._dragOverrideMaxH;

                this.persistMaxSize(clampDockSize(curMaxW), clampDockSize(curMaxH));

                // Snap back to the exact latent fit within the new limits
                if (this.currentImg) {
                    this.renderImageToDock(this.currentImg);
                }
            };

            window.addEventListener("pointermove", onPointerMove);
            window.addEventListener("pointerup", finishDrag);
            window.addEventListener("pointercancel", finishDrag);
            window.addEventListener("blur", finishDrag);
        });
    }

    openLightbox() {
        if (this.lightboxEl) {
            this.updateLightbox();
            return;
        }

        const prevActive = document.activeElement;

        // Container matching ComfyUI core MediaLightbox dialog:
        // role="dialog" aria-modal="true" aria-label="Gallery" data-mask tabindex="-1"
        const overlay = document.createElement("div");
        overlay.id = "saturn-latent-lightbox";
        overlay.setAttribute("role", "dialog");
        overlay.setAttribute("aria-modal", "true");
        overlay.setAttribute("aria-label", "Gallery");
        overlay.setAttribute("data-mask", "");
        overlay.setAttribute("tabindex", "-1");
        overlay.className = "comfy-media-lightbox fixed inset-0 z-9999 flex items-center justify-center bg-black/90 outline-none select-none";
        overlay.style.cssText = `
            position: fixed;
            inset: 0;
            z-index: 99999;
            display: flex;
            align-items: center;
            justify-content: center;
            background-color: rgba(0, 0, 0, 0.9);
            outline: none;
            user-select: none;
        `;

        // Close button: ComfyUI round icon button
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.setAttribute("aria-label", "Close");
        closeBtn.title = "Close Lightbox (Esc)";
        closeBtn.className = "absolute top-4 right-4 z-10 rounded-full cursor-pointer";
        closeBtn.style.cssText = `
            position: absolute;
            top: 16px;
            right: 16px;
            z-index: 10;
            width: 36px;
            height: 36px;
            border-radius: 9999px;
            background: rgba(255, 255, 255, 0.12);
            color: #ffffff;
            border: 1px solid rgba(255, 255, 255, 0.15);
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            transition: background 0.15s ease, transform 0.15s ease;
        `;
        closeBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M18 6 6 18M6 6l12 12"/>
            </svg>
        `;
        closeBtn.onmouseenter = () => {
            closeBtn.style.background = "rgba(255, 255, 255, 0.25)";
            closeBtn.style.transform = "scale(1.05)";
        };
        closeBtn.onmouseleave = () => {
            closeBtn.style.background = "rgba(255, 255, 255, 0.12)";
            closeBtn.style.transform = "scale(1)";
        };
        closeBtn.onclick = (e) => {
            e.stopPropagation();
            this.closeLightbox();
        };

        // Center Image Wrapper
        const imgWrap = document.createElement("div");
        imgWrap.className = "relative flex max-h-[90vh] max-w-[90vw] items-center justify-center";
        imgWrap.style.cssText = `
            position: relative;
            display: flex;
            max-height: 90vh;
            max-width: 90vw;
            align-items: center;
            justify-content: center;
            pointer-events: auto;
        `;

        const lightboxImg = document.createElement("img");
        lightboxImg.className = "size-auto max-h-[90vh] max-w-[90vw] object-contain shadow-2xl rounded-sm pointer-events-auto";
        lightboxImg.alt = "Live Latent Preview";
        lightboxImg.style.cssText = `
            max-height: 90vh;
            max-width: 90vw;
            width: auto;
            height: auto;
            object-fit: contain;
            border-radius: 4px;
            box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.8);
            pointer-events: auto;
        `;

        // Dimensions / Status badge at bottom center matching ComfyUI pill style
        const badge = document.createElement("div");
        badge.className = "absolute bottom-4 left-1/2 -translate-x-1/2 z-10 px-3 py-1 rounded-full text-xs font-mono text-zinc-300 bg-black/60 border border-white/10 backdrop-blur-sm pointer-events-none";
        badge.style.cssText = `
            position: absolute;
            bottom: 16px;
            left: 50%;
            transform: translateX(-50%);
            z-index: 10;
            padding: 4px 12px;
            border-radius: 9999px;
            font-size: 11px;
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
            color: #d4d4d8;
            background: rgba(0, 0, 0, 0.65);
            border: 1px solid rgba(255, 255, 255, 0.12);
            backdrop-filter: blur(8px);
            pointer-events: none;
            display: flex;
            align-items: center;
            gap: 6px;
        `;

        imgWrap.appendChild(lightboxImg);
        overlay.appendChild(closeBtn);
        overlay.appendChild(imgWrap);
        overlay.appendChild(badge);

        this.lightboxEl = overlay;
        this.lightboxImg = lightboxImg;
        this.lightboxBadge = badge;
        this.lightboxPrevActive = prevActive;

        // Mask mousedown/mouseup logic (exact ComfyUI core MediaLightbox behavior)
        let maskTarget = null;
        overlay.onmousedown = (e) => {
            maskTarget = e.target;
        };
        overlay.onmouseup = (e) => {
            if (maskTarget === e.target && e.target.hasAttribute("data-mask")) {
                this.closeLightbox();
            }
        };

        // Keydown listener for Escape
        this._lightboxKeyDown = (e) => {
            if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                this.closeLightbox();
            }
        };
        window.addEventListener("keydown", this._lightboxKeyDown, true);

        document.body.appendChild(overlay);
        overlay.focus();

        this.updateLightbox();
    }

    updateLightbox() {
        if (!this.lightboxEl || !this.lightboxImg) return;

        const img = this.currentImg || PreviewManager.latestImage;
        let nw = 0;
        let nh = 0;

        if (img && (img.src || img.naturalWidth)) {
            if (this.lightboxImg.src !== img.src) {
                this.lightboxImg.src = img.src;
            }
            nw = img.naturalWidth || img.width || 0;
            nh = img.naturalHeight || img.height || 0;
            this.lightboxImg.style.display = "block";
        } else if (this.canvasEl && this.canvasEl.width > 0) {
            try {
                const dataUrl = this.canvasEl.toDataURL("image/png");
                if (this.lightboxImg.src !== dataUrl) {
                    this.lightboxImg.src = dataUrl;
                }
                nw = this.canvasEl.width;
                nh = this.canvasEl.height;
                this.lightboxImg.style.display = "block";
            } catch (_) {}
        } else {
            this.lightboxImg.style.display = "none";
        }

        if (this.lightboxBadge) {
            let statusText = "● Live Latent";
            let statusColor = "#10b981";
            if (this.isGenerating) {
                statusText = "● Sampling";
                statusColor = "#f59e0b";
            } else if (this.pendingFinalImage && !this.displayedFinalImage) {
                statusText = "● Finalizing";
                statusColor = "#f59e0b";
            } else if (this.displayedFinalImage) {
                statusText = "● Final Image";
                statusColor = "#10b981";
            }
            const dimsText = (nw && nh) ? `${nw}×${nh}` : "";
            this.lightboxBadge.innerHTML = `
                <span style="color: ${statusColor}; font-weight: 600;">${statusText}</span>
                ${dimsText ? `<span style="opacity: 0.5;">|</span><span>${dimsText}</span>` : ""}
            `;
        }
    }

    closeLightbox() {
        if (this._lightboxKeyDown) {
            window.removeEventListener("keydown", this._lightboxKeyDown, true);
            this._lightboxKeyDown = null;
        }
        if (this.lightboxEl) {
            this.lightboxEl.remove();
            this.lightboxEl = null;
            this.lightboxImg = null;
            this.lightboxBadge = null;
        }
        if (this.lightboxPrevActive && typeof this.lightboxPrevActive.focus === "function") {
            try {
                this.lightboxPrevActive.focus();
            } catch (_) {}
            this.lightboxPrevActive = null;
        }
    }

    registerWithPreviewManager() {
        const listener = {
            onNewPreview: (img, samplerId) => {
                this.onNewPreview(img, samplerId);
            }
        };
        PreviewManager.registerNode(listener);

        if (PreviewManager.latestImage) {
            this.onNewPreview(PreviewManager.latestImage, PreviewManager.latestSamplerId);
        }
    }

    setupExecutionListeners() {
        if (!api) return;

        api.addEventListener("execution_start", (event) => {
            this.isGenerating = true;
            this.runSawLatent = false;
            this.pendingFinalImage = false;
            this.runSawFinalImage = false;
            this.runGotSavedOutput = false;
            this.runLoadingFinalImage = false;
            this.runLoadingIsSavedOutput = false;
            this.runLoadingIsIntermediate = false;
            this.historyFetchAttempted = false;
            this.pendingFinalCandidate = null;
            this.pendingFinalAnyCandidate = null;
            this.runSawIntermediateDecoded = false;
            this.runAborted = false;
            this.currentPromptId = event?.detail?.prompt_id ? String(event.detail.prompt_id) : null;
            // Cancel any still-pending output load from the previous run, but
            // keep an already displayed final image on screen until this run's
            // first latent replaces it.
            this.finalImageToken += 1;
            // Auto-Hide clears immediately. View Image keeps the previous
            // final image on screen until this run's first latent arrives.
            if (this.getDockMode() === DOCK_MODE_AUTO_HIDE) {
                this.idleHidden = true;
            }
            this.updateVisibility();
            if (this.lightboxEl) {
                this.updateLightbox();
            }
        });

        const handleExecutionEnd = () => {
            const wasGenerating = this.isGenerating;
            this.isGenerating = false;
            const mode = this.getDockMode();
            if (mode === DOCK_MODE_AUTO_HIDE) {
                if (this.runLoadingIsIntermediate) {
                    this.finalImageToken += 1;
                    this.runLoadingIsIntermediate = false;
                }
                this.idleHidden = true;
            } else if (mode === DOCK_MODE_VIEW_IMAGE) {
                if (!this.runAborted && !this.runSawFinalImage && !this.runLoadingFinalImage) {
                    if (this.pendingFinalCandidate) {
                        const candidate = this.pendingFinalCandidate;
                        this.pendingFinalCandidate = null;
                        this.pendingFinalAnyCandidate = null;
                        this._loadFinalImage(candidate, { isSavedOutput: true });
                    } else if (this.pendingFinalAnyCandidate) {
                        const candidate = this.pendingFinalAnyCandidate;
                        this.pendingFinalAnyCandidate = null;
                        this._loadFinalImage(candidate, { isSavedOutput: false });
                    } else if (this.runSawIntermediateDecoded && this.currentImg) {
                        this.displayedFinalImage = true;
                        this.runSawFinalImage = true;
                        this.pendingFinalImage = false;
                        if (this.titleTextEl) this.titleTextEl.textContent = "Final Image";
                    }
                }
                // Stay visible with the last latent until the decoded output
                // image replaces it. Track per-run final image receipt so a
                // second run still waits/fetches its own output even while the
                // previous run's image is still shown.
                this.pendingFinalImage = (this.runSawLatent || wasGenerating || this.runLoadingFinalImage) && !this.runSawFinalImage;
                this.idleHidden = !this.runSawLatent && !this.displayedFinalImage && !this.runLoadingFinalImage;
            }
            this.updateVisibility();
            if (this.lightboxEl) {
                this.updateLightbox();
            }
        };

        api.addEventListener("executed", (event) => this.onExecuted(event));
        api.addEventListener("execution_success", (event) => this.onExecutionSuccess(event));

        api.addEventListener("status", (e) => {
            const queueRemaining = e.detail?.exec_info?.queue_remaining ?? 0;
            if (queueRemaining === 0) {
                handleExecutionEnd();
            }
        });

        api.addEventListener("execution_interrupted", () => {
            this.runAborted = true;
            handleExecutionEnd();
        });
        api.addEventListener("execution_error", () => {
            this.runAborted = true;
            handleExecutionEnd();
        });
    }

    pickBestOutputImage(images, { allowTemp = false } = {}) {
        if (!Array.isArray(images) || !images.length) return null;
        const valid = images.filter((item) => item && typeof item === "object" && item.filename);
        if (!valid.length) return null;
        // Prefer saved output images (matching the Assets pane).
        const saved = [...valid].reverse().find((item) => item.type === "output" || !item.type);
        if (saved) return { image: saved, isSavedOutput: true };
        if (allowTemp) return { image: valid[valid.length - 1], isSavedOutput: false };
        return null;
    }

    extractImagesFromHistoryOutputs(outputs) {
        if (!outputs || typeof outputs !== "object") return [];
        const collected = [];
        // Scan all output nodes regardless of class type or subgraph ID (e.g. "5:34").
        for (const nodeOutput of Object.values(outputs)) {
            if (!nodeOutput || typeof nodeOutput !== "object") continue;
            if (Array.isArray(nodeOutput.images)) {
                for (const item of nodeOutput.images) {
                    if (item && typeof item === "object" && item.filename) {
                        collected.push(item);
                    }
                }
            }
        }
        return collected;
    }

    // View Image mode: once the final output is decoded, swap the dock canvas
    // over to it and keep it there until the next run's first latent.
    onExecuted(event) {
        if (event?.detail?.prompt_id) {
            this.currentPromptId = String(event.detail.prompt_id);
        }
        const showIntermediate = this.getShowIntermediateDecoded();
        const output = event?.detail?.output;
        // Track both the latest saved output (preferred) and the latest image of
        // any type so the final image is always the last image produced by the run.
        const savedPicked = this.pickBestOutputImage(output?.images, { allowTemp: false });
        const anyPicked = this.pickBestOutputImage(output?.images, { allowTemp: true });
        if (savedPicked) {
            this.pendingFinalCandidate = savedPicked.image;
        }
        if (anyPicked) {
            this.pendingFinalAnyCandidate = anyPicked.image;
        }
        if (showIntermediate) {
            if (!anyPicked) return;
            const isIntermediate = this.isGenerating;
            if (isIntermediate || this.getDockMode() === DOCK_MODE_VIEW_IMAGE) {
                this._loadFinalImage(anyPicked.image, {
                    isSavedOutput: anyPicked.isSavedOutput,
                    isIntermediate,
                });
            }
            return;
        }
        // Default mode: keep live latents uninterrupted during generation, then
        // display the last image produced once execution finishes.
        if (this.getDockMode() !== DOCK_MODE_VIEW_IMAGE) return;
        const chosen = savedPicked || anyPicked;
        if (!this.isGenerating && chosen) {
            this.pendingFinalCandidate = null;
            this.pendingFinalAnyCandidate = null;
            this._loadFinalImage(chosen.image, { isSavedOutput: chosen.isSavedOutput });
        }
    }

    onExecutionSuccess(event) {
        const promptId = event?.detail?.prompt_id ? String(event.detail.prompt_id) : this.currentPromptId;
        if (promptId) this.currentPromptId = promptId;
        if (this.getDockMode() !== DOCK_MODE_VIEW_IMAGE) return;
        // Mark run as no longer generating so the final image is titled "Final Image".
        this.isGenerating = false;
        if (this.pendingFinalCandidate) {
            const candidate = this.pendingFinalCandidate;
            this.pendingFinalCandidate = null;
            this.pendingFinalAnyCandidate = null;
            this._loadFinalImage(candidate, { isSavedOutput: true });
            return;
        }
        if (this.pendingFinalAnyCandidate) {
            const candidate = this.pendingFinalAnyCandidate;
            this.pendingFinalAnyCandidate = null;
            this._loadFinalImage(candidate, { isSavedOutput: false });
            return;
        }
        if (this.runSawIntermediateDecoded && this.currentImg && !this.runSawFinalImage) {
            this.displayedFinalImage = true;
            this.runSawFinalImage = true;
            this.pendingFinalImage = false;
            if (this.titleTextEl) this.titleTextEl.textContent = "Final Image";
            this.updateVisibility();
            if (this.lightboxEl) this.updateLightbox();
            return;
        }
        if (this.runSawFinalImage || this.runLoadingFinalImage || this.historyFetchAttempted) return;
        if (!promptId) return;
        this.historyFetchAttempted = true;
        this.fetchFinalImageFromHistory(promptId);
    }

    async fetchFinalImageFromHistory(promptId) {
        if (!promptId) return;
        const token = this.finalImageToken || 0;
        const path = `/history/${encodeURIComponent(String(promptId))}`;
        try {
            const res = (api && typeof api.fetchApi === "function")
                ? await api.fetchApi(path, { cache: "no-store" })
                : (typeof fetch === "function" ? await fetch(apiUrl(api, path), { cache: "no-store" }) : null);
            if (!res || !res.ok) {
                if (token === (this.finalImageToken || 0) && !this.runSawFinalImage && !this.runLoadingFinalImage) {
                    this.pendingFinalImage = false;
                    if (this.lightboxEl) this.updateLightbox();
                }
                return;
            }
            const data = await res.json();
            if (token !== (this.finalImageToken || 0) || this.runSawFinalImage || this.runLoadingFinalImage) return;
            const entry = data?.[promptId] || data;
            const images = this.extractImagesFromHistoryOutputs(entry?.outputs);
            const picked = this.pickBestOutputImage(images, { allowTemp: true });
            if (picked) {
                this._loadFinalImage(picked.image, { isSavedOutput: picked.isSavedOutput });
            } else {
                this.pendingFinalImage = false;
                this.displayedFinalImage = false;
                this.idleHidden = true;
                this.updateVisibility();
                if (this.lightboxEl) this.updateLightbox();
            }
        } catch (_) {
            if (token === (this.finalImageToken || 0) && !this.runSawFinalImage && !this.runLoadingFinalImage) {
                this.pendingFinalImage = false;
                if (this.lightboxEl) this.updateLightbox();
            }
        }
    }

    _loadFinalImage(chosen, { isSavedOutput = false, isIntermediate = false } = {}) {
        if (!chosen || !chosen.filename) return;
        // Never let a temp preview overwrite (or supersede) a saved output
        // image from the same run when loading the final image.
        if (!isIntermediate && !isSavedOutput && (this.runGotSavedOutput || (this.runLoadingFinalImage && this.runLoadingIsSavedOutput))) {
            return;
        }

        const token = (this.finalImageToken = (this.finalImageToken || 0) + 1);
        this.runLoadingFinalImage = !isIntermediate;
        this.runLoadingIsSavedOutput = !isIntermediate && Boolean(isSavedOutput);
        this.runLoadingIsIntermediate = Boolean(isIntermediate);
        if (!isIntermediate) {
            this.pendingFinalImage = true;
        }
        const img = new Image();
        img.onload = () => {
            if (token !== this.finalImageToken) return;
            this.runLoadingFinalImage = false;
            this.runLoadingIsSavedOutput = false;
            this.runLoadingIsIntermediate = false;
            if (isIntermediate) {
                if (!this.isGenerating && this.getDockMode() === DOCK_MODE_AUTO_HIDE) return;
                if (!this.isGenerating && this.runSawFinalImage) return;
                this.currentImg = img;
                this.runSawIntermediateDecoded = true;
                this.idleHidden = false;
                if (!this.isGenerating && this.getDockMode() === DOCK_MODE_VIEW_IMAGE) {
                    this.displayedFinalImage = true;
                    this.runSawFinalImage = true;
                    this.pendingFinalImage = false;
                    if (this.titleTextEl) this.titleTextEl.textContent = "Final Image";
                } else {
                    this.displayedFinalImage = false;
                    if (this.titleTextEl) this.titleTextEl.textContent = "Decoded Preview";
                }
                this.renderImageToDock(img);
                this.updateVisibility();
                this.requestPositionUpdate();
                return;
            }
            this.displayedFinalImage = true;
            this.runSawFinalImage = true;
            this.runGotSavedOutput = Boolean(this.runGotSavedOutput || isSavedOutput);
            this.pendingFinalImage = false;
            this.idleHidden = false;
            this.currentImg = img;
            if (this.titleTextEl) this.titleTextEl.textContent = "Final Image";
            this.renderImageToDock(img);
            this.updateVisibility();
            this.requestPositionUpdate();
        };
        img.onerror = () => {
            if (token !== this.finalImageToken) return;
            this.runLoadingFinalImage = false;
            this.runLoadingIsSavedOutput = false;
            this.runLoadingIsIntermediate = false;
            if (!isIntermediate) {
                this.pendingFinalImage = false;
            }
            if (this.lightboxEl) this.updateLightbox();
        };
        img.src = this.buildViewUrl(chosen);
    }

    buildViewUrl(image) {
        const normalizedSubfolder = String(image.subfolder || "").replace(/\\/g, "/");
        const params = new URLSearchParams({
            filename: image.filename || "",
            subfolder: normalizedSubfolder,
            type: image.type || "output",
        });
        return apiUrl(api, `/view?${params.toString()}`);
    }

    onNewPreview(img, samplerId) {
        if (!img || !this.canvasEl) return;
        // Ignore late-arriving latent preview frames once this run's final
        // decoded output is already displayed in View Image mode.
        if (this.getDockMode() === DOCK_MODE_VIEW_IMAGE && !this.isGenerating && this.runSawFinalImage) {
            return;
        }
        if (this.runLoadingIsIntermediate) {
            this.finalImageToken += 1;
            this.runLoadingIsIntermediate = false;
        }
        this.currentImg = img;
        this.latestSamplerId = samplerId;
        if (!this.renderImageToDock(img)) return;

        this.runSawLatent = true;
        this.displayedFinalImage = false;
        this.pendingFinalImage = false;
        if (this.titleTextEl) this.titleTextEl.textContent = "Live Latent";
        // The dock only appears once this run's first fresh latent is drawn,
        // never on execution_start with the previous run's image on screen.
        this.idleHidden = false;
        this.updateVisibility();
        this.requestPositionUpdate();
    }

    // Shared canvas renderer used by both live latents and the final decoded
    // output image in View Image mode.
    renderImageToDock(img) {
        if (!img || !this.canvasEl) return false;

        const nw = img.naturalWidth || img.width;
        const nh = img.naturalHeight || img.height;
        if (!nw || !nh) return false;

        const maxW = this.getMaxWidth();
        const maxH = this.getMaxHeight();
        const scale = Math.min(maxW / nw, maxH / nh);
        const tw = Math.max(1, Math.round(nw * scale));
        const th = Math.max(1, Math.round(nh * scale));

        // Full pixel quality rendering on native resolution
        this.canvasEl.width = nw;
        this.canvasEl.height = nh;
        this.canvasEl.style.width = `${tw}px`;
        this.canvasEl.style.height = `${th}px`;
        this.canvasEl.style.display = "block";

        if (this.dockEl) {
            this.dockEl.style.width = `${tw}px`;
            this.dockEl.style.height = `${th}px`;
            this.dockEl.style.minWidth = `${tw}px`;
            this.dockEl.style.maxWidth = `${tw}px`;
            this.dockEl.style.minHeight = `${th}px`;
            this.dockEl.style.maxHeight = `${th}px`;
        }
        if (this.titleTextEl) {
            this.titleTextEl.style.display = tw < 140 ? "none" : "inline";
        }
        if (this.aspectBadge) {
            this.aspectBadge.textContent = `${nw}×${nh}`;
            this.aspectBadge.style.display = tw < 100 ? "none" : "inline";
        }

        if (this.placeholderEl) {
            this.placeholderEl.style.display = "none";
        }

        const ctx = this.canvasEl.getContext("2d");
        if (ctx) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = "high";
            ctx.drawImage(img, 0, 0, nw, nh);
        }

        if (this.lightboxEl) {
            this.updateLightbox();
        }
        return true;
    }

    updateVisibility() {
        const isMasterEnabled = this.getSetting("SaturnNodes.👁️ Live Preview.01_EnableFloatingDock", true);
        const shouldShow = isMasterEnabled && this.isVisible && !this.idleHidden;

        if (this.dockEl) {
            if (shouldShow) {
                this.dockEl.classList.remove("saturn-dock-hidden");
                this.updatePosition();
            } else {
                this.dockEl.classList.add("saturn-dock-hidden");
            }
        }

        if (this.btnEl) {
            if (isMasterEnabled) {
                this.btnEl.style.display = "inline-flex";
            } else {
                this.btnEl.style.display = "none";
            }

            if (this.isVisible && isMasterEnabled) {
                this.btnEl.classList.add("saturn-dock-btn-active");
            } else {
                this.btnEl.classList.remove("saturn-dock-btn-active");
            }
        }
    }

    updatePosition() {
        if (!this.dockEl) return;

        // 1. Detect if Minimap is currently present and visible in DOM
        const minimap = document.querySelector(".minimap-main-container, .litegraph-minimap");
        let minimapRect = null;
        let isMinimapVisible = false;
        if (minimap && minimap.offsetParent !== null) {
            const mStyle = window.getComputedStyle(minimap);
            if (mStyle.display !== "none" && mStyle.visibility !== "hidden") {
                const r = minimap.getBoundingClientRect();
                if (r.height > 20) {
                    isMinimapVisible = true;
                    minimapRect = r;
                }
            }
        }

        // 2. Detect Bottom-Right Canvas Toolbar specifically
        let toolbar = null;
        let toolbarRect = null;
        if (this.btnEl && this.btnEl.isConnected && this.btnEl.parentElement) {
            toolbar = this.btnEl.parentElement;
            toolbarRect = toolbar.getBoundingClientRect();
        } else {
            const detected = findCanvasToolbar().toolbar;
            if (detected) {
                const r = detected.getBoundingClientRect();
                if (r.top > window.innerHeight / 2 && r.height > 10) {
                    toolbar = detected;
                    toolbarRect = r;
                }
            }
            if (!toolbar) {
                // Fallback: any toolbar located in the bottom half of viewport
                const candidates = document.querySelectorAll('[role="toolbar"]');
                for (const cand of candidates) {
                    const r = cand.getBoundingClientRect();
                    if (r.top > window.innerHeight / 2 && r.height > 10) {
                        toolbar = cand;
                        toolbarRect = r;
                        break;
                    }
                }
            }
        }

        let bottomGap = 54; // clean fallback above bottom edge

        if (isMinimapVisible && minimapRect) {
            if (minimapRect.top > 0 && minimapRect.top < window.innerHeight) {
                // Place dock flush 8px above the top of the minimap
                bottomGap = Math.round(window.innerHeight - minimapRect.top + 8);
            }
        } else if (toolbarRect) {
            // Ensure toolbar is actually in the bottom half of viewport
            if (toolbarRect.top > window.innerHeight / 2 && toolbarRect.top < window.innerHeight) {
                // Place dock flush 8px above the top of the bottom toolbar
                bottomGap = Math.round(window.innerHeight - toolbarRect.top + 8);
            }
        }

        // Safety clamp: bottomGap must never push dock beyond upper half of screen
        bottomGap = Math.max(54, Math.min(bottomGap, Math.round(window.innerHeight * 0.75)));

        const nextBottom = `${bottomGap}px`;
        if (this.dockEl.style.bottom !== nextBottom) {
            this.dockEl.style.bottom = nextBottom;
        }
        if (this.dockEl.style.right !== "8px") {
            this.dockEl.style.right = "8px";
        }
    }

    requestPositionUpdate() {
        if (!this.dockEl || this.dockEl.classList.contains("saturn-dock-hidden") || !this.isVisible || this.idleHidden) return;
        if (this._posUpdatePending) return;
        this._posUpdatePending = true;
        requestAnimationFrame(() => {
            this._posUpdatePending = false;
            this.updatePosition();
        });
    }

    setupPositionObserver() {
        // The minimap and canvas toolbar mount/unmount deep inside the app
        // shell. A shallow body observer never sees those mutations, so the
        // dock kept a stale bottom offset and could overlap the minimap while
        // idle. Inspect added/removed subtrees for layout-relevant nodes.
        const LAYOUT_SELECTOR =
            ".minimap-main-container, .litegraph-minimap, [data-testid='toggle-minimap-button'], " +
            "[role='toolbar'], .side-bar";
        const isLayoutNode = (node) => {
            if (!node || node.nodeType !== 1) return false;
            if (node.matches?.(LAYOUT_SELECTOR)) return true;
            return !!node.querySelector?.(LAYOUT_SELECTOR);
        };

        const observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
                if (mutation.type !== "childList") continue;
                for (const node of mutation.addedNodes || []) {
                    if (isLayoutNode(node)) {
                        this.requestPositionUpdate();
                        return;
                    }
                }
                for (const node of mutation.removedNodes || []) {
                    if (isLayoutNode(node)) {
                        this.requestPositionUpdate();
                        return;
                    }
                }
            }
        });

        observer.observe(document.body, {
            childList: true,
            subtree: true
        });
    }

    injectToolbarButtonLoop() {
        const tryInject = () => {
            if (!this.btnEl || !document.body.contains(this.btnEl)) {
                const { toolbar, minimapBtn } = findCanvasToolbar();
                if (toolbar) {
                    this.createToolbarButton();

                    // Place alongside the minimap button when inside the same toolbar
                    if (minimapBtn && minimapBtn.parentElement === toolbar) {
                        toolbar.insertBefore(this.btnEl, minimapBtn.nextSibling);
                    } else {
                        toolbar.appendChild(this.btnEl);
                    }

                    this.updateVisibility();
                }
            }

            // Catch layout-only toggles (class/style changes) that produce no
            // childList mutation. rAF-debounced and a no-op while hidden.
            this.requestPositionUpdate();
        };

        tryInject();
        setInterval(tryInject, 1000);
    }

    createToolbarButton() {
        if (this.btnEl) return;

        this.btnEl = document.createElement("button");
        this.btnEl.id = "saturn-floating-dock-btn";
        this.btnEl.type = "button";
        this.btnEl.className = "saturn-floating-dock-btn";
        this.btnEl.title = "Toggle Live Latent Dock (SaturnNodes)";
        this.btnEl.setAttribute("aria-label", "Toggle Live Latent Dock");

        // Crisp vector SVG icon (inherits semantic --foreground color)
        this.btnEl.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect width="18" height="18" x="3" y="3" rx="2" ry="2"/>
                <circle cx="12" cy="12" r="3"/>
                <path d="M7 12h.01M17 12h.01"/>
            </svg>
        `;

        this.btnEl.onclick = (e) => {
            e.stopPropagation();
            this.saveVisibility(!this.isVisible);
        };
    }
}

// Register extension
app.registerExtension({
    name: "ComfyUI.SaturnNodes.FloatingLatentDock",
    afterConfigureGraph() {
        // Snapshot the newly switched workflow's existing blob previews so DOM
        // fallback scraping never hijacks the dock with another tab's old image.
        PreviewManager.markExistingDomPreviewsSeen();
    },
    async setup() {
        // Initialize floating dock on client startup
        new FloatingLatentDock();
    }
});
