import { app } from "/scripts/app.js";
import { getScreenProfileKey } from "./graph_utils.js";

/**
 * 🪐 SaturnNodes — Assets Pane Per-Screen Size Multiplier Slider
 *
 * Places a compact, ComfyUI-native smooth size slider on the right side of the
 * "Generated / Imported" row inside the Assets sidebar pane.
 *
 * Works as a smooth multiplier (0.5x – 3.0x) on ComfyUI's native
 * `repeat(auto-fill, minmax(...px, 1fr))` grid — just like resizing the Assets
 * sidebar, cards grow smoothly until the next column threshold without changing
 * the sidebar width. Remembered per screen resolution.
 */

const STORAGE_PREFIX = "Comfy.SaturnNodes.AssetsScale.";
const SLIDER_SETTING_ID = "SaturnNodes.🎨 UI Tweaks.03a_EnableAssetsSizeSlider";
const ADAPTIVE_AR_SETTING_ID = "SaturnNodes.🎨 UI Tweaks.03_AdaptiveAssetsAspectRatio";
const STYLE_ID = "saturnnodes-assets-scale-style";
const UI_STYLE_ID = "saturnnodes-assets-scale-ui-style";
const BAR_ID = "saturnnodes-assets-scale-control";
const GRID_ATTR = "data-saturnnodes-assets-grid";

const MIN_SCALE = 0.5;
const MAX_SCALE = 3.0;
const DEFAULT_SCALE = 1.0;

const MIN_ASPECT_RATIO = 0.45;
const MAX_ASPECT_RATIO = 3.6;

function readBoolSetting(id, fallback = false) {
    try {
        const val = app?.extensionManager?.setting?.get?.(id);
        if (val !== undefined && val !== null) return Boolean(val);
    } catch (_) {}
    try {
        const val = app?.ui?.settings?.getSettingValue?.(id);
        if (val !== undefined && val !== null) return Boolean(val);
    } catch (_) {}
    try {
        const val = app?.ui?.settings?.get?.(id);
        if (val !== undefined && val !== null) return Boolean(val);
    } catch (_) {}
    return Boolean(fallback);
}

function isSizeSliderEnabled() {
    return readBoolSetting(SLIDER_SETTING_ID, false);
}

function isAdaptiveAspectEnabled() {
    return readBoolSetting(ADAPTIVE_AR_SETTING_ID, false);
}

function clampScale(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return DEFAULT_SCALE;
    const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, n));
    return Math.round(clamped * 20) / 20; // 0.05 steps
}

function loadSavedScale() {
    try {
        const raw = localStorage.getItem(STORAGE_PREFIX + getScreenProfileKey());
        if (raw !== null) return clampScale(raw);
    } catch (_) {}
    return DEFAULT_SCALE;
}

function saveScale(scale) {
    try {
        localStorage.setItem(STORAGE_PREFIX + getScreenProfileKey(), clampScale(scale).toFixed(2));
    } catch (_) {}
}

function injectControlStyles() {
    if (document.getElementById(UI_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = UI_STYLE_ID;
    style.textContent = `
        #${BAR_ID} {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            margin-left: auto;
            flex-shrink: 0;
            user-select: none;
            color: var(--muted-foreground, var(--descrip-text, #a1a1aa));
        }
        #${BAR_ID} .saturn-assets-scale-slider {
            -webkit-appearance: none;
            appearance: none;
            width: 64px;
            height: 4px;
            border-radius: 999px;
            background: var(--border, rgba(255, 255, 255, 0.16));
            outline: none;
            cursor: pointer;
            transition: background 0.15s ease;
        }
        #${BAR_ID} .saturn-assets-scale-slider:hover {
            background: var(--muted-foreground, rgba(255, 255, 255, 0.28));
        }
        #${BAR_ID} .saturn-assets-scale-slider:focus-visible {
            outline: 2px solid var(--ring, #3b82f6);
            outline-offset: 2px;
        }
        #${BAR_ID} .saturn-assets-scale-slider::-webkit-slider-thumb {
            -webkit-appearance: none;
            appearance: none;
            width: 11px;
            height: 11px;
            border-radius: 50%;
            background: var(--foreground, #e4e4e7);
            border: 1px solid rgba(0, 0, 0, 0.35);
            box-shadow: 0 1px 2px rgba(0, 0, 0, 0.4);
            cursor: pointer;
            transition: transform 0.12s ease;
        }
        #${BAR_ID} .saturn-assets-scale-slider::-webkit-slider-thumb:hover {
            transform: scale(1.15);
        }
        #${BAR_ID} .saturn-assets-scale-slider::-moz-range-thumb {
            width: 11px;
            height: 11px;
            border-radius: 50%;
            background: var(--foreground, #e4e4e7);
            border: 1px solid rgba(0, 0, 0, 0.35);
            cursor: pointer;
        }
        #${BAR_ID} .saturn-assets-scale-value {
            min-width: 28px;
            text-align: right;
            font-size: 11px;
            font-variant-numeric: tabular-nums;
            cursor: pointer;
            opacity: 0.85;
            transition: opacity 0.12s ease, color 0.12s ease;
        }
        #${BAR_ID} .saturn-assets-scale-value:hover {
            opacity: 1;
            color: var(--foreground, #fff);
        }
        [${GRID_ATTR}="1"] .aspect-square[data-saturn-ar="1"] {
            aspect-ratio: var(--saturn-row-aspect, 1 / 1) !important;
        }
        [${GRID_ATTR}="1"] .aspect-square[data-saturn-ar="1"] img,
        [${GRID_ATTR}="1"] .aspect-square[data-saturn-ar="1"] video {
            width: 100%;
            height: 100%;
            object-fit: contain;
        }
    `;
    (document.head || document.documentElement).appendChild(style);
}

let currentScale = loadSavedScale();
let detectedBasePx = 240;

function detectBasePx(gridEl) {
    if (!gridEl) return detectedBasePx;
    const inlineCols = gridEl.style?.gridTemplateColumns || "";
    const match = inlineCols.match(/(\d+(?:\.\d+)?)px/);
    if (match) {
        const px = parseFloat(match[1]);
        if (Number.isFinite(px) && px >= 64 && px <= 400) {
            detectedBasePx = px;
        }
    }
    return detectedBasePx;
}

function cleanupSizeSlider() {
    const bar = document.getElementById(BAR_ID);
    if (bar) bar.remove();
    const style = document.getElementById(STYLE_ID);
    if (style) style.remove();
}

function applyScaleStyle(scale) {
    if (!isSizeSliderEnabled()) {
        const existing = document.getElementById(STYLE_ID);
        if (existing) existing.remove();
        return;
    }
    const s = clampScale(scale);
    let style = document.getElementById(STYLE_ID);
    if (Math.abs(s - DEFAULT_SCALE) < 0.001) {
        if (style) style.remove();
    } else {
        if (!style) {
            style = document.createElement("style");
            style.id = STYLE_ID;
            (document.head || document.documentElement).appendChild(style);
        }
        const minPx = Math.max(64, Math.round(detectedBasePx * s));
        const nextCss = `
            [${GRID_ATTR}="1"] {
                grid-template-columns: repeat(auto-fill, minmax(min(${minPx}px, 100%), 1fr)) !important;
            }
        `;
        if (style.textContent !== nextCss) {
            style.textContent = nextCss;
        }
    }
}

function isInsideDialog(el) {
    return !!el.closest('.p-dialog, [role="dialog"], .comfy-modal');
}

function findAssetsSidebarAndGrid() {
    // 1. Prefer the explicit ComfyUI 1.61+ Assets scroller attribute
    const scroller = document.querySelector("[data-asset-grid-scroller]");
    if (scroller && !isInsideDialog(scroller)) {
        const item = scroller.querySelector("div[data-virtual-grid-item]");
        const gridEl = item?.parentElement || scroller.querySelector('[style*="grid-template-columns"]');
        const sidebar =
            scroller.closest('.sidebar-content-container, .comfyui-body-left, .side-bar-panel, aside') ||
            scroller.parentElement?.parentElement;
        if (gridEl && sidebar) return { sidebar, gridEl };
    }

    // 2. Fallback: find virtual grid items outside dialogs
    const gridItems = document.querySelectorAll("div[data-virtual-grid-item]");
    for (const item of gridItems) {
        if (isInsideDialog(item)) continue;
        const gridEl = item.parentElement;
        if (!gridEl) continue;
        if (window.getComputedStyle(gridEl).display !== "grid") continue;
        const sidebar =
            gridEl.closest('.sidebar-content-container, .comfyui-body-left, [data-testid*="asset" i], .side-bar-panel, aside') ||
            gridEl.parentElement?.parentElement;
        if (sidebar) return { sidebar, gridEl };
    }
    return null;
}

function findGeneratedImportedRow(sidebar) {
    if (!sidebar) return null;
    const scroller = sidebar.querySelector("[data-asset-grid-scroller]");
    const isOutsideScroller = (el) => !scroller || !scroller.contains(el);

    const resolveRow = (groupEl) => {
        if (!groupEl || groupEl === sidebar) return null;
        return groupEl.parentElement && groupEl.parentElement !== sidebar
            ? groupEl.parentElement
            : groupEl;
    };

    // 1. Locale-independent structural lookup: tablist / radiogroup / segmented toggle outside the grid scroller
    const tablists = Array.from(
        sidebar.querySelectorAll('[role="tablist"], [role="radiogroup"], .p-selectbutton')
    ).filter((el) => {
        if (!isOutsideScroller(el)) return false;
        const items = el.querySelectorAll('button, [role="tab"], [role="radio"]');
        return items.length >= 2;
    });
    if (tablists.length > 0) {
        return resolveRow(tablists[0]);
    }

    // 2. Locale-independent structural lookup: sibling toggle buttons (aria-pressed / aria-selected / active state)
    const toggleButtons = Array.from(
        sidebar.querySelectorAll(
            'button[aria-pressed], button[aria-selected], [role="tab"], button[data-state="active"], button[data-state="inactive"], button[data-state="on"], button[data-state="off"]'
        )
    ).filter((el) => isOutsideScroller(el) && !el.closest(`#${BAR_ID}`));
    if (toggleButtons.length >= 2) {
        for (let i = 0; i < toggleButtons.length - 1; i++) {
            const first = toggleButtons[i];
            const second = toggleButtons[i + 1];
            let lca = first.parentElement;
            while (lca && lca !== sidebar && !lca.contains(second)) {
                lca = lca.parentElement;
            }
            if (lca && lca !== sidebar && isOutsideScroller(lca)) {
                return resolveRow(lca);
            }
        }
    }

    // 3. Final fallback: English tab labels ("Generated" / "Imported")
    const buttons = Array.from(sidebar.querySelectorAll("button, [role='tab']")).filter(isOutsideScroller);
    const genBtn = buttons.find((b) => /^generated$/i.test((b.textContent || "").trim()));
    const impBtn = buttons.find((b) => /^imported$/i.test((b.textContent || "").trim()));
    if (!genBtn || !impBtn) return null;

    let lca = genBtn.parentElement;
    while (lca && lca !== sidebar && !lca.contains(impBtn)) {
        lca = lca.parentElement;
    }
    if (!lca || lca === sidebar) return null;
    return resolveRow(lca);
}

function updateBarUI(bar, scale) {
    if (!bar) return;
    const slider = bar.querySelector("input[type='range']");
    const label = bar.querySelector(".saturn-assets-scale-value");
    if (slider && Math.abs(Number(slider.value) - scale) > 0.001) {
        slider.value = String(scale);
    }
    if (label) {
        label.textContent = `${scale % 1 === 0 ? scale.toFixed(1) : scale.toFixed(2).replace(/0$/, "")}x`;
    }
}

function createSliderControl() {
    const wrap = document.createElement("div");
    wrap.id = BAR_ID;

    const slider = document.createElement("input");
    slider.type = "range";
    slider.className = "saturn-assets-scale-slider";
    slider.min = String(MIN_SCALE);
    slider.max = String(MAX_SCALE);
    slider.step = "0.05";
    slider.value = String(currentScale);
    slider.title = "Asset card size multiplier (saved per screen). Click value to reset to 1.0x.";

    const valueEl = document.createElement("span");
    valueEl.className = "saturn-assets-scale-value";
    valueEl.title = "Click to reset to 1.0x";

    slider.addEventListener("input", () => {
        currentScale = clampScale(slider.value);
        saveScale(currentScale);
        updateBarUI(wrap, currentScale);
        applyScaleStyle(currentScale);
    });

    valueEl.addEventListener("click", () => {
        currentScale = DEFAULT_SCALE;
        saveScale(DEFAULT_SCALE);
        updateBarUI(wrap, DEFAULT_SCALE);
        applyScaleStyle(DEFAULT_SCALE);
    });

    wrap.appendChild(slider);
    wrap.appendChild(valueEl);
    updateBarUI(wrap, currentScale);
    return wrap;
}

let adaptiveRaf = null;
function scheduleAdaptiveSync(gridEl) {
    if (adaptiveRaf) return;
    adaptiveRaf = requestAnimationFrame(() => {
        adaptiveRaf = null;
        const target = gridEl && gridEl.isConnected
            ? gridEl
            : document.querySelector(`[${GRID_ATTR}="1"]`);
        if (target) updateAdaptiveRowAspects(target);
    });
}

function getCardMediaRatio(card) {
    const img = card.querySelector(".aspect-square img, img");
    if (img) {
        if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
            return img.naturalWidth / img.naturalHeight;
        }
        const srcKey = img.currentSrc || img.src || "";
        if (img.dataset.saturnArSrc !== srcKey) {
            img.dataset.saturnArSrc = srcKey;
            img.addEventListener("load", () => scheduleAdaptiveSync(), { once: true });
        }
        return null;
    }
    const vid = card.querySelector(".aspect-square video, video");
    if (vid) {
        if (vid.videoWidth > 0 && vid.videoHeight > 0) {
            return vid.videoWidth / vid.videoHeight;
        }
        const srcKey = vid.currentSrc || vid.src || "";
        if (vid.dataset.saturnArSrc !== srcKey) {
            vid.dataset.saturnArSrc = srcKey;
            vid.addEventListener("loadedmetadata", () => scheduleAdaptiveSync(), { once: true });
        }
    }
    return null;
}

function clearAdaptiveRowAspects(gridEl) {
    if (!gridEl) return;
    gridEl.querySelectorAll('.aspect-square[data-saturn-ar="1"]').forEach((box) => {
        box.removeAttribute("data-saturn-ar");
        box.style.removeProperty("--saturn-row-aspect");
    });
}

function updateAdaptiveRowAspects(gridEl) {
    if (!gridEl) return;
    if (!isAdaptiveAspectEnabled()) {
        clearAdaptiveRowAspects(gridEl);
        return;
    }

    const cards = Array.from(gridEl.querySelectorAll(":scope > div[data-virtual-grid-item]"));
    if (!cards.length) return;

    // Determine column count from computed CSS grid tracks
    const computedCols = (window.getComputedStyle(gridEl).gridTemplateColumns || "")
        .trim()
        .split(/\s+/)
        .filter((t) => t && t !== "none").length;
    const cols = Math.max(1, computedCols);

    for (let i = 0; i < cards.length; i += cols) {
        const row = cards.slice(i, i + cols);
        const ratios = [];
        for (const card of row) {
            const r = getCardMediaRatio(card);
            if (r && Number.isFinite(r) && r > 0) {
                ratios.push(r);
            }
        }
        if (!ratios.length) continue;

        // Use the row's smallest width/height ratio (i.e. the tallest card in the
        // row). Since every card in a row has the same column width, this lets
        // EVERY image in the row render at 100% full width with zero horizontal
        // shrinking — e.g. 32:9 + 16:9 reduces cleanly to 16:9 height, and
        // identical ratios (e.g. all 9:16 or all 32:9) have zero banners.
        const minRatio = Math.min(...ratios);
        const targetRatio = Math.min(MAX_ASPECT_RATIO, Math.max(MIN_ASPECT_RATIO, minRatio));
        const ratioStr = targetRatio.toFixed(4);

        for (const card of row) {
            const box = card.querySelector(".aspect-square");
            if (!box) continue;
            if (box.getAttribute("data-saturn-ar") !== "1" || box.style.getPropertyValue("--saturn-row-aspect") !== ratioStr) {
                box.setAttribute("data-saturn-ar", "1");
                box.style.setProperty("--saturn-row-aspect", ratioStr);
            }
        }
    }
}

function syncAssetsPane() {
    const sliderEnabled = isSizeSliderEnabled();
    const adaptiveEnabled = isAdaptiveAspectEnabled();

    if (!sliderEnabled) {
        cleanupSizeSlider();
    }

    const found = findAssetsSidebarAndGrid();
    if (!found) {
        if (!sliderEnabled && !adaptiveEnabled) {
            document.querySelectorAll(`[${GRID_ATTR}="1"]`).forEach((g) => {
                clearAdaptiveRowAspects(g);
                g.removeAttribute(GRID_ATTR);
            });
        }
        return;
    }
    const { sidebar, gridEl } = found;

    if (!sliderEnabled && !adaptiveEnabled) {
        clearAdaptiveRowAspects(gridEl);
        gridEl.removeAttribute(GRID_ATTR);
        return;
    }

    injectControlStyles();

    const prevBase = detectedBasePx;
    detectBasePx(gridEl);
    if (gridEl.getAttribute(GRID_ATTR) !== "1") {
        gridEl.setAttribute(GRID_ATTR, "1");
    }

    if (sliderEnabled) {
        if (detectedBasePx !== prevBase || !document.getElementById(STYLE_ID)) {
            applyScaleStyle(currentScale);
        }

        let bar = document.getElementById(BAR_ID);
        if (!bar) {
            bar = createSliderControl();
        }

        const tabRow = findGeneratedImportedRow(sidebar);
        if (tabRow) {
            if (window.getComputedStyle(tabRow).display !== "flex") {
                tabRow.style.display = "flex";
                tabRow.style.alignItems = "center";
                tabRow.style.gap = "8px";
            }
            if (bar.parentElement !== tabRow) {
                tabRow.appendChild(bar);
            }
        }
        updateBarUI(bar, currentScale);
    }

    if (adaptiveEnabled) {
        scheduleAdaptiveSync(gridEl);
    } else {
        clearAdaptiveRowAspects(gridEl);
    }
}

app.registerExtension({
    name: "ComfyUI.SaturnNodes.AssetsColumns",
    setup() {
        currentScale = loadSavedScale();
        if (isSizeSliderEnabled()) {
            injectControlStyles();
            applyScaleStyle(currentScale);
        } else {
            cleanupSizeSlider();
        }

        let lastScreenKey = getScreenProfileKey();
        window.addEventListener("saturnnodes:assets-slider-change", (e) => {
            const enabled = typeof e?.detail?.enabled === "boolean" ? e.detail.enabled : isSizeSliderEnabled();
            if (!enabled) {
                cleanupSizeSlider();
            }
            syncAssetsPane();
        });
        window.addEventListener("saturnnodes:assets-ar-change", (e) => {
            const enabled = typeof e?.detail?.enabled === "boolean" ? e.detail.enabled : isAdaptiveAspectEnabled();
            if (!enabled) {
                document.querySelectorAll(`[${GRID_ATTR}="1"]`).forEach((g) => clearAdaptiveRowAspects(g));
            }
            syncAssetsPane();
        });

        window.addEventListener("resize", () => {
            if (!isSizeSliderEnabled() && !isAdaptiveAspectEnabled()) return;
            const key = getScreenProfileKey();
            if (key !== lastScreenKey) {
                lastScreenKey = key;
                currentScale = loadSavedScale();
                if (isSizeSliderEnabled()) {
                    applyScaleStyle(currentScale);
                    updateBarUI(document.getElementById(BAR_ID), currentScale);
                }
            }
            if (isAdaptiveAspectEnabled()) {
                scheduleAdaptiveSync();
            }
        });

        let syncTimer = null;
        const scheduleSync = () => {
            if (syncTimer) return;
            syncTimer = setTimeout(() => {
                syncTimer = null;
                syncAssetsPane();
            }, 150);
        };

        const ASSETS_SELECTOR = "[data-asset-grid-scroller], div[data-virtual-grid-item]";
        const mutationTouchesAssets = (mutations) => {
            for (const m of mutations) {
                if (m.type !== "childList") continue;
                if (m.target?.nodeType === 1 && (m.target.matches?.(ASSETS_SELECTOR) || m.target.closest?.(ASSETS_SELECTOR))) {
                    return true;
                }
                for (const node of m.addedNodes || []) {
                    if (node.nodeType === 1 && (node.matches?.(ASSETS_SELECTOR) || node.querySelector?.(ASSETS_SELECTOR))) {
                        return true;
                    }
                }
            }
            return false;
        };

        const observer = new MutationObserver((mutations) => {
            if (!isSizeSliderEnabled() && !isAdaptiveAspectEnabled()) return;
            if (mutationTouchesAssets(mutations)) {
                scheduleSync();
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });

        setTimeout(syncAssetsPane, 500);
    }
});
