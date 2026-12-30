import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { authenticatedFetch } from "./js/auth_helper.js";
import { getBoolSetting, getRootGraph, getSettingValue } from "./js/graph_utils.js";

// 36 Curated Accessible, High-Contrast Cycling Colors for Batch Visual Grouping
const BATCH_COLORS = [
    "#10b981", // 1. Emerald
    "#3b82f6", // 2. Blue
    "#8b5cf6", // 3. Purple
    "#ec4899", // 4. Pink
    "#f59e0b", // 5. Amber
    "#06b6d4", // 6. Cyan
    "#ef4444", // 7. Red
    "#14b8a6", // 8. Teal
    "#6366f1", // 9. Indigo
    "#f97316", // 10. Orange
    "#84cc16", // 11. Lime
    "#d946ef", // 12. Fuchsia
    "#0ea5e9", // 13. Sky
    "#a855f7", // 14. Violet
    "#e11d48", // 15. Rose
    "#22c55e", // 16. Green
    "#eab308", // 17. Yellow
    "#64748b", // 18. Slate
    "#2dd4bf", // 19. Turquoise
    "#fb7185", // 20. Coral
    "#38bdf8", // 21. Light Blue
    "#c084fc", // 22. Lavender
    "#f43f5e", // 23. Ruby
    "#4ade80", // 24. Mint
    "#fbbf24", // 25. Gold
    "#818cf8", // 26. Periwinkle
    "#fb923c", // 27. Tangerine
    "#a3e635", // 28. Chartreuse
    "#f472b6", // 29. Hot Pink
    "#22d3ee", // 30. Aqua
    "#e879f9", // 31. Orchid
    "#a7f3d0", // 32. Seafoam
    "#fde047", // 33. Lemon
    "#fda4af", // 34. Blush
    "#93c5fd", // 35. Cornflower
    "#c4b5fd"  // 36. Lilac
];

const STORAGE_KEY = "saturnnodes_batch_queue_meta";
const BATCH_COUNTER_KEY = "saturnnodes_batch_counter";
const SETTING_QUEUE_BATCH_STYLE = "SaturnNodes.🎨 Batch Queue.01_QueueBatchStyle";
const SETTING_ASSET_BATCH_STYLE = "SaturnNodes.🎨 Batch Queue.01a_AssetPaneBatchStyle";
const SETTING_BATCH_COUNTER_LOCATION = "SaturnNodes.🎨 Batch Queue.01b_BatchCounterLocation";
const SETTING_SNAPSHOT_GUARD = "SaturnNodes.🎨 Batch Queue.02_SnapshotGuard";
const SETTING_TAB_SAFE_BATCH = "SaturnNodes.🎨 Batch Queue.03_TabSafeBatchSubmission";
const SETTING_LOCK_SWITCH_DURING_BATCH = "SaturnNodes.🎨 Batch Queue.04_LockWorkflowSwitchDuringBatch";

// In-memory registry mapping prompt_id -> batch metadata
let batchRegistry = new Map();
// Map of output relative path / bare filename / stem -> prompt_id (for Media Assets pane batch grouping)
let assetFileToPrompt = new Map();
let activeBatchContext = null;
let batchCounter = 0;

function loadStorage() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                for (const item of parsed) {
                    if (item && item.prompt_id) {
                        batchRegistry.set(String(item.prompt_id), item);
                    }
                }
            }
        }
        const savedCounter = localStorage.getItem(BATCH_COUNTER_KEY);
        if (savedCounter) {
            // A negative or corrupted counter would index outside BATCH_COLORS
            // and render an undefined stroke color.
            batchCounter = Math.max(0, parseInt(savedCounter, 10) || 0);
        }
    } catch (e) {
        console.warn("[SaturnNodes BatchQueue] Failed to load batch storage:", e);
    }
}

let _saveStorageTimer = null;

function _flushSaveStorage() {
    _saveStorageTimer = null;
    try {
        // Prune entries to the 250 most recently queued items and cap in-memory Map (AUD-038).
        const allEntries = Array.from(batchRegistry.values());
        const sorted = allEntries
            .map((entry, index) => ({ entry, index }))
            .sort((a, b) => {
                const aTime = Number(a.entry && a.entry.queuedAt) || 0;
                const bTime = Number(b.entry && b.entry.queuedAt) || 0;
                return aTime - bTime || a.index - b.index;
            });
        const pruned = sorted.slice(-250).map(item => item.entry);
        if (batchRegistry.size > 500) {
            const keepIds = new Set(sorted.slice(-400).map(item => item.entry?.promptId).filter(Boolean));
            for (const key of Array.from(batchRegistry.keys())) {
                if (!keepIds.has(key)) batchRegistry.delete(key);
            }
        }
        localStorage.setItem(STORAGE_KEY, JSON.stringify(pruned));
        localStorage.setItem(BATCH_COUNTER_KEY, String(batchCounter));
    } catch (e) {
        // Storage full or private mode
    }
}

function saveStorage(immediate = false) {
    if (immediate || typeof requestAnimationFrame !== "function") {
        if (_saveStorageTimer) {
            clearTimeout(_saveStorageTimer);
            _saveStorageTimer = null;
        }
        _flushSaveStorage();
        return;
    }
    if (_saveStorageTimer) return;
    _saveStorageTimer = setTimeout(_flushSaveStorage, 150);
}

function getNextBatch(batchCount = 1) {
    batchCounter++;
    const colorIndex = (batchCounter - 1) % BATCH_COLORS.length;
    const color = BATCH_COLORS[colorIndex];
    const batchId = `batch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    
    const batch = {
        batchId,
        batchNumber: batchCounter,
        batchCount: Math.max(1, batchCount),
        color,
        colorIndex,
        queuedAt: Date.now(),
        prompts: []
    };
    return batch;
}

// Inject CSS for the 1D git-graph style line
function injectBatchStyles() {
    if (typeof document === "undefined") return;
    const styleId = "saturnnodes-batch-queue-styles";
    if (document.getElementById(styleId)) return;

    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = `
        /* SaturnNodes 1D Git-Graph Batch Line Container */
        .saturnnodes-batch-line-wrap {
            position: absolute;
            left: -9px;
            top: 0;
            bottom: 0;
            width: 9px;
            pointer-events: none;
            z-index: 50;
            display: flex;
            align-items: stretch;
            justify-content: center;
            overflow: visible;
        }

        .saturnnodes-batch-line-svg {
            width: 100%;
            height: 100%;
            display: block;
            overflow: visible;
        }

        /* Ensure parent card has relative positioning and allows line in left margin */
        [data-testid="job-assets-list"] [data-job-id] {
            position: relative !important;
            overflow: visible !important;
        }

        /* Support for classic frontend v1 queue table rows */
        .comfy-table tr[data-job-id],
        .comfy-queue-item {
            position: relative !important;
            overflow: visible !important;
        }

        /* Live batch submission progress pill */
        #saturnnodes-batch-progress-pill {
            position: fixed;
            top: 52px;
            right: 16px;
            z-index: 9999;
            display: inline-flex;
            align-items: center;
            gap: 8px;
            padding: 6px 12px;
            border-radius: 9999px;
            font-family: Inter, system-ui, -apple-system, sans-serif;
            font-size: 12px;
            font-weight: 500;
            line-height: 1.2;
            color: var(--fg-color, var(--foreground, #f4f4f5));
            background: var(--comfy-menu-bg, rgba(24, 24, 27, 0.94));
            border: 1px solid var(--border-color, rgba(255, 255, 255, 0.16));
            box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
            backdrop-filter: blur(8px);
            pointer-events: none;
            transition: opacity 0.2s ease, transform 0.2s ease;
        }

        #saturnnodes-batch-progress-pill.saturnnodes-pill-hidden {
            opacity: 0;
            transform: translateY(-6px);
            visibility: hidden;
        }

        #saturnnodes-batch-progress-pill.saturnnodes-pill-safe {
            border-color: rgba(16, 185, 129, 0.55);
        }

        #saturnnodes-batch-progress-pill.saturnnodes-pill-warn {
            border-color: rgba(245, 158, 11, 0.65);
        }

        #saturnnodes-batch-progress-pill.saturnnodes-pill-error {
            border-color: rgba(244, 63, 94, 0.65);
        }

        #saturnnodes-batch-progress-pill .saturnnodes-pill-dot {
            width: 8px;
            height: 8px;
            border-radius: 9999px;
            flex-shrink: 0;
            background: #10b981;
        }

        #saturnnodes-batch-progress-pill.saturnnodes-pill-warn .saturnnodes-pill-dot {
            background: #f59e0b;
        }

        #saturnnodes-batch-progress-pill.saturnnodes-pill-error .saturnnodes-pill-dot {
            background: #f43f5e;
        }

        /* Option 3J: Inline Batch Counter (Color Dot + Split Weight) */
        .saturnnodes-has-batch-counter {
            display: flex !important;
            align-items: center !important;
            gap: 6px !important;
            min-width: 0 !important;
        }

        .saturnnodes-has-batch-counter > :first-child {
            flex: 0 1 auto !important;
            min-width: 0 !important;
        }

        .saturnnodes-batch-counter {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            flex-shrink: 0;
            font-size: 11px;
            line-height: 1;
            font-variant-numeric: tabular-nums;
            white-space: nowrap;
            pointer-events: none;
            user-select: none;
        }

        .saturnnodes-batch-counter-dot {
            width: 4px;
            height: 4px;
            border-radius: 9999px;
            flex-shrink: 0;
            opacity: 0.92;
        }

        .saturnnodes-batch-counter-index {
            font-weight: 600;
            color: var(--fg-color, var(--foreground, #d0dae6));
            opacity: 0.92;
        }

        .saturnnodes-batch-counter-total {
            font-weight: 400;
            color: var(--muted-foreground, var(--descrip-text, #808a96));
            opacity: 0.85;
        }

        /* Lightly Colored Batch Background (intensity controlled by --saturn-batch-*-pct) */
        .saturnnodes-batch-tinted {
            background: color-mix(in srgb, var(--saturn-batch-color, #60a5fa) var(--saturn-batch-bg-pct, 14%), var(--secondary, transparent)) !important;
            border-color: color-mix(in srgb, var(--saturn-batch-color, #60a5fa) var(--saturn-batch-border-pct, 34%), var(--border, transparent)) !important;
            box-shadow: inset 3px 0 0 color-mix(in srgb, var(--saturn-batch-color, #60a5fa) var(--saturn-batch-bar-pct, 72%), transparent);
            border-radius: 6px;
        }

        .saturnnodes-batch-tinted:hover {
            background: color-mix(in srgb, var(--saturn-batch-color, #60a5fa) var(--saturn-batch-bg-hover-pct, 20%), var(--secondary, transparent)) !important;
            border-color: color-mix(in srgb, var(--saturn-batch-color, #60a5fa) var(--saturn-batch-border-hover-pct, 48%), var(--border, transparent)) !important;
        }

        /* Also tint inner thumbnail/letterbox area inside Colored Media Assets cards
           so landscape/portrait images don't sit on an opaque flat gray background */
        .saturnnodes-asset-tinted [data-saturnnodes-asset-media="1"],
        .saturnnodes-asset-tinted .aspect-square,
        .saturnnodes-asset-tinted .aspect-square .bg-muted {
            background: color-mix(in srgb, var(--saturn-batch-color, #60a5fa) var(--saturn-batch-media-pct, 12%), rgba(15, 17, 22, 0.42)) !important;
            background-color: color-mix(in srgb, var(--saturn-batch-color, #60a5fa) var(--saturn-batch-media-pct, 12%), rgba(15, 17, 22, 0.42)) !important;
        }

        .saturnnodes-asset-tinted:hover [data-saturnnodes-asset-media="1"],
        .saturnnodes-asset-tinted:hover .aspect-square,
        .saturnnodes-asset-tinted:hover .aspect-square .bg-muted {
            background: color-mix(in srgb, var(--saturn-batch-color, #60a5fa) var(--saturn-batch-media-hover-pct, 16%), rgba(15, 17, 22, 0.36)) !important;
            background-color: color-mix(in srgb, var(--saturn-batch-color, #60a5fa) var(--saturn-batch-media-hover-pct, 16%), rgba(15, 17, 22, 0.36)) !important;
        }

        /* Assets Pane Vertical Line Accent */
        .saturnnodes-asset-batch-line {
            position: relative !important;
            box-shadow: inset 3px 0 0 color-mix(in srgb, var(--saturn-batch-color, #60a5fa) 88%, transparent) !important;
            border-radius: 6px;
        }

        /* Compact Asset Pane Batch Counter Pill */
        .saturnnodes-asset-batch-badge {
            position: absolute;
            top: 6px;
            left: 6px;
            z-index: 25;
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 2px 6px;
            border-radius: 9999px;
            background: rgba(15, 17, 22, 0.82);
            border: 1px solid color-mix(in srgb, var(--saturn-batch-color, #60a5fa) 55%, rgba(255, 255, 255, 0.16));
            backdrop-filter: blur(4px);
            font-size: 10.5px;
            line-height: 1;
            font-variant-numeric: tabular-nums;
            pointer-events: none;
            user-select: none;
        }
    `;
    document.head.appendChild(style);
}

// Batch metadata comes from localStorage and the server, so never trust its
// color string as HTML/SVG markup. Only complete 3/4/6/8-digit hex colors are
// accepted (5 and 7-digit values are not valid CSS colors).
const HEX_COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function normalizeBatchColor(color, fallback = BATCH_COLORS[0]) {
    if (typeof color === "string") {
        const trimmed = color.trim();
        if (HEX_COLOR_PATTERN.test(trimmed)) return trimmed;
    }
    return fallback;
}

function normalizeSegmentType(segmentType) {
    return ["single", "first", "middle", "last"].includes(segmentType)
        ? segmentType
        : "single";
}

// Build 1D SVG line path according to segment type:
// 'single': bracket (rounded top & bottom curving right to card)
// 'first': rounded top curving right, straight all the way down
// 'middle': straight line top to bottom
// 'last': straight from top, rounded bottom curving right to card
function buildSvgPath(segmentType) {
    // Coordinate system: width=10, height=48. Curve bends toward the card (x=9)
    switch (segmentType) {
        case "single":
            return "M 9,6 Q 2,6 2,16 L 2,32 Q 2,42 9,42";
        case "first":
            return "M 9,6 Q 2,6 2,16 L 2,48";
        case "middle":
            return "M 2,0 L 2,48";
        case "last":
            return "M 2,0 L 2,32 Q 2,42 9,42";
        default:
            return "M 9,6 Q 2,6 2,16 L 2,32 Q 2,42 9,42";
    }
}

function renderBatchLineOnElement(element, segmentType, color) {
    if (!element) return;

    let wrap = element.querySelector(".saturnnodes-batch-line-wrap");
    if (!wrap) {
        wrap = document.createElement("div");
        wrap.className = "saturnnodes-batch-line-wrap";
        element.appendChild(wrap);
    }

    const safeSegment = normalizeSegmentType(segmentType);
    const safeColor = normalizeBatchColor(color);

    // Avoid rewriting the SVG on every status/executing refresh when the
    // visible segment and batch color have not changed.
    const signature = `${safeSegment}|${safeColor}`;
    if (wrap.dataset.saturnnodesBatchSignature === signature && wrap.innerHTML) return;
    wrap.dataset.saturnnodesBatchSignature = signature;

    const dPath = buildSvgPath(safeSegment);
    wrap.innerHTML = `
        <svg class="saturnnodes-batch-line-svg" viewBox="0 0 10 48" preserveAspectRatio="none">
            <path d="${dPath}" stroke="${safeColor}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" fill="none" />
        </svg>
    `;
}

function removeBatchLineFromElement(element) {
    if (!element) return;
    const wrap = element.querySelector(".saturnnodes-batch-line-wrap");
    if (wrap) {
        wrap.remove();
    }
}

function findBatchCounterHost(element) {
    if (!element || typeof element.querySelectorAll !== "function") {
        const direct = element?.querySelector?.(".text-muted-foreground");
        if (direct && direct.tagName === "DIV") return direct;
        return null;
    }

    // Primary path for ComfyUI v2 AssetsListItem: locate the flex-col text column
    // and return its 2nd child DIV (timestamp/duration row). This works uniformly
    // for queued ("In queue..."), running (text-foreground progress), and completed
    // rows, and avoids matching spinner <i> icons that also carry text-muted-foreground.
    const allDivs = element.querySelectorAll("div");
    for (const div of allDivs) {
        if (div.closest?.(".saturnnodes-batch-line-wrap, .saturnnodes-batch-counter")) continue;
        const cls = typeof div.className === "string" ? div.className : "";
        if (cls.includes("flex-col") && div.children && div.children.length >= 2) {
            const secondRow = div.children[1];
            if (secondRow && secondRow.tagName === "DIV") {
                return secondRow;
            }
        }
    }

    // Fallback for simplified/custom card markup: only accept a DIV (never an icon <i>/<span>).
    const mutedCandidates = element.querySelectorAll(".text-muted-foreground");
    for (const cand of mutedCandidates) {
        if (cand.tagName !== "DIV") continue;
        if (cand.closest?.(".saturnnodes-batch-line-wrap, .saturnnodes-batch-counter")) continue;
        return cand;
    }

    return null;
}

function removeBatchCounterFromElement(element) {
    if (!element) return;
    const counters = typeof element.querySelectorAll === "function"
        ? Array.from(element.querySelectorAll(".saturnnodes-batch-counter"))
        : [];
    if (!counters.length) {
        const single = element.querySelector?.(".saturnnodes-batch-counter");
        if (single) counters.push(single);
    }
    for (const counter of counters) {
        const parent = counter.parentNode;
        counter.remove();
        if (parent && parent.classList?.contains?.("saturnnodes-has-batch-counter")) {
            parent.classList.remove("saturnnodes-has-batch-counter");
        }
    }
    if (typeof element.querySelectorAll === "function") {
        for (const host of element.querySelectorAll(".saturnnodes-has-batch-counter")) {
            host.classList?.remove?.("saturnnodes-has-batch-counter");
        }
    }
}

function renderBatchCounterOnElement(element, itemIndex, batchCount, color) {
    if (!element) return;
    const safeCount = Math.max(1, Number(batchCount) || 1);
    if (safeCount <= 1) {
        removeBatchCounterFromElement(element);
        return;
    }

    const host = findBatchCounterHost(element);
    if (!host) {
        removeBatchCounterFromElement(element);
        return;
    }

    const safeIndex = Math.min(Math.max(0, Number.isInteger(itemIndex) ? itemIndex : 0), safeCount - 1);
    const displayIndex = safeIndex + 1;
    const safeColor = normalizeBatchColor(color);
    const signature = `${displayIndex}|${safeCount}|${safeColor}`;

    // Remove any stray counter attached to a different host inside this card.
    if (typeof element.querySelectorAll === "function") {
        for (const existing of Array.from(element.querySelectorAll(".saturnnodes-batch-counter"))) {
            if (existing.parentNode !== host) {
                const oldParent = existing.parentNode;
                existing.remove();
                oldParent?.classList?.remove?.("saturnnodes-has-batch-counter");
            }
        }
    }

    let counter = host.querySelector?.(".saturnnodes-batch-counter") || null;
    if (
        counter &&
        counter.dataset?.saturnnodesBatchCounter === signature &&
        host.classList?.contains?.("saturnnodes-has-batch-counter")
    ) {
        return;
    }

    let dotEl;
    let indexEl;
    let totalEl;
    if (!counter) {
        counter = document.createElement("span");
        counter.className = "saturnnodes-batch-counter";
        dotEl = document.createElement("span");
        dotEl.className = "saturnnodes-batch-counter-dot";
        indexEl = document.createElement("span");
        indexEl.className = "saturnnodes-batch-counter-index";
        totalEl = document.createElement("span");
        totalEl.className = "saturnnodes-batch-counter-total";
        counter.appendChild(dotEl);
        counter.appendChild(indexEl);
        counter.appendChild(totalEl);
        host.appendChild(counter);
    } else {
        dotEl = counter.querySelector?.(".saturnnodes-batch-counter-dot") || counter.children?.[0];
        indexEl = counter.querySelector?.(".saturnnodes-batch-counter-index") || counter.children?.[1];
        totalEl = counter.querySelector?.(".saturnnodes-batch-counter-total") || counter.children?.[2];
    }

    if (!counter.dataset) counter.dataset = {};
    counter.dataset.saturnnodesBatchCounter = signature;
    counter.title = `Batch item ${displayIndex} of ${safeCount}`;
    if (dotEl && dotEl.style) {
        dotEl.style.backgroundColor = safeColor;
    }
    if (indexEl) indexEl.textContent = String(displayIndex);
    if (totalEl) totalEl.textContent = `/${safeCount}`;
    host.classList?.add?.("saturnnodes-has-batch-counter");
}

function readComboSetting(settingId, validValues, fallback) {
    try {
        const val = app?.extensionManager?.setting?.get?.(settingId)
            ?? app?.ui?.settings?.getSettingValue?.(settingId)
            ?? app?.ui?.settings?.get?.(settingId);
        if (validValues.includes(val)) return val;
    } catch (_) {}
    return fallback;
}

function getQueueBatchVisualStyle() {
    return readComboSetting(SETTING_QUEUE_BATCH_STYLE, ["line", "colored", "none"], "line");
}

function getAssetBatchVisualStyle() {
    return readComboSetting(SETTING_ASSET_BATCH_STYLE, ["line", "colored", "none"], "colored");
}

function getBatchCounterLocation() {
    return readComboSetting(SETTING_BATCH_COUNTER_LOCATION, ["both", "queue", "assets", "none"], "both");
}

function showBatchCounterInQueue() {
    const loc = getBatchCounterLocation();
    return loc === "both" || loc === "queue";
}

function showBatchCounterInAssets() {
    const loc = getBatchCounterLocation();
    return loc === "both" || loc === "assets";
}

function markAssetMediaContainers(card, active) {
    if (!card) return;
    if (!active) {
        if (typeof card.querySelectorAll === "function") {
            for (const el of card.querySelectorAll('[data-saturnnodes-asset-media="1"]')) {
                el.removeAttribute?.("data-saturnnodes-asset-media");
            }
        }
        return;
    }
    const media = card.querySelector?.("img, video");
    let cur = media?.parentElement || media?.parentNode || null;
    let steps = 0;
    while (cur && cur !== card && steps < 6) {
        if (cur.nodeType === 1 && cur.setAttribute) {
            cur.setAttribute("data-saturnnodes-asset-media", "1");
        }
        cur = cur.parentElement || cur.parentNode || null;
        steps++;
    }
}

function applyBatchTintToElement(element, color, { isAssetCard = false } = {}) {
    if (!element) return;
    const safeColor = normalizeBatchColor(color);
    element.style?.setProperty?.("--saturn-batch-color", safeColor);
    element.classList?.add?.("saturnnodes-batch-tinted");
    if (isAssetCard) {
        element.classList?.add?.("saturnnodes-asset-tinted");
        markAssetMediaContainers(element, true);
    }
}

function removeBatchTintFromElement(element) {
    if (!element) return;
    element.classList?.remove?.("saturnnodes-batch-tinted");
    element.classList?.remove?.("saturnnodes-asset-tinted");
    element.classList?.remove?.("saturnnodes-asset-batch-line");
    markAssetMediaContainers(element, false);
    if (!element.classList?.contains?.("saturnnodes-batch-tinted") && !element.classList?.contains?.("saturnnodes-asset-batch-line")) {
        element.style?.removeProperty?.("--saturn-batch-color");
    }
}

function registerAssetOutputFile(filename, subfolder, promptId) {
    if (!filename || !promptId) return;
    const sub = String(subfolder || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const fname = String(filename).replace(/\\/g, "/").replace(/^\/+/, "");
    const rel = sub ? `${sub}/${fname}` : fname;
    const pid = String(promptId);
    const stripExt = (s) => s.replace(/\.[^./\\]+$/, "");
    assetFileToPrompt.set(rel, pid);
    assetFileToPrompt.set(fname, pid);
    assetFileToPrompt.set(stripExt(rel), pid);
    assetFileToPrompt.set(stripExt(fname), pid);
}

function resolvePromptIdForAssetCard(card) {
    if (!card || assetFileToPrompt.size === 0) return null;
    const tryKey = (raw) => {
        if (!raw) return null;
        const cleaned = String(raw).replace(/\\/g, "/").trim().replace(/^\/+/, "");
        if (!cleaned) return null;
        if (assetFileToPrompt.has(cleaned)) return assetFileToPrompt.get(cleaned);
        const noExt = cleaned.replace(/\.[^./\\]+$/, "");
        if (assetFileToPrompt.has(noExt)) return assetFileToPrompt.get(noExt);
        const bare = cleaned.split("/").pop();
        if (bare && assetFileToPrompt.has(bare)) return assetFileToPrompt.get(bare);
        const bareNoExt = bare ? bare.replace(/\.[^./\\]+$/, "") : "";
        if (bareNoExt && assetFileToPrompt.has(bareNoExt)) return assetFileToPrompt.get(bareNoExt);
        return null;
    };

    // 1. Check <img src="/api/view?filename=...&subfolder=...">
    const img = card.querySelector?.("img");
    if (img && img.src) {
        try {
            const url = new URL(img.src, window.location.origin);
            const fn = url.searchParams.get("filename");
            const sf = url.searchParams.get("subfolder") || "";
            if (fn) {
                const hit = tryKey(sf ? `${sf}/${fn}` : fn);
                if (hit) return hit;
            }
        } catch (_) {}
    }

    // 2. Check card label / title text (handles native /api/assets/<uuid>/content cards)
    const candidates = [];
    if (card.getAttribute?.("title")) candidates.push(card.getAttribute("title"));
    if (typeof card.querySelectorAll === "function") {
        for (const el of card.querySelectorAll("[title], p, span, div")) {
            if (el.closest?.(".saturnnodes-asset-batch-badge, .saturnnodes-batch-counter")) continue;
            const t = el.getAttribute?.("title");
            if (t) candidates.push(t);
            if (el.children?.length === 0) {
                const txt = (el.textContent || "").trim();
                if (txt && txt.length >= 6 && txt.length <= 260 && !/^\d+x\d+$/i.test(txt) && !/^(PNG|WEBP|JPG|JPEG)\s+\d+/i.test(txt)) {
                    candidates.push(txt);
                }
            }
        }
    }
    for (const cand of candidates) {
        const hit = tryKey(cand);
        if (hit) return hit;
    }
    return null;
}

function removeAssetBatchBadge(card) {
    if (!card) return;
    const existing = card.querySelector?.(".saturnnodes-asset-batch-badge");
    if (existing) existing.remove();
}

function renderAssetBatchBadge(card, itemIndex, batchCount, color) {
    if (!card || batchCount <= 1) {
        removeAssetBatchBadge(card);
        return;
    }
    const safeColor = normalizeBatchColor(color);
    const displayIndex = itemIndex + 1;
    const sig = `${displayIndex}|${batchCount}|${safeColor}`;
    let badge = card.querySelector?.(".saturnnodes-asset-batch-badge");
    if (badge && badge.dataset?.saturnnodesAssetBadge === sig) return;
    if (!badge) {
        badge = document.createElement("span");
        badge.className = "saturnnodes-asset-batch-badge";
        const dot = document.createElement("span");
        dot.className = "saturnnodes-batch-counter-dot";
        const idxEl = document.createElement("span");
        idxEl.className = "saturnnodes-batch-counter-index";
        const totEl = document.createElement("span");
        totEl.className = "saturnnodes-batch-counter-total";
        badge.appendChild(dot);
        badge.appendChild(idxEl);
        badge.appendChild(totEl);
        if (card.style && typeof getComputedStyle === "function" && getComputedStyle(card)?.position === "static") {
            card.style.position = "relative";
        }
        card.appendChild(badge);
    }
    if (!badge.dataset) badge.dataset = {};
    badge.dataset.saturnnodesAssetBadge = sig;
    badge.style?.setProperty?.("--saturn-batch-color", safeColor);
    badge.title = `Batch item ${displayIndex} of ${batchCount}`;
    const dot = badge.children?.[0];
    const idxEl = badge.children?.[1];
    const totEl = badge.children?.[2];
    if (dot?.style) dot.style.backgroundColor = safeColor;
    if (idxEl) idxEl.textContent = String(displayIndex);
    if (totEl) totEl.textContent = `/${batchCount}`;
}

function updateAssetsBatchVisuals() {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
    const assetStyle = getAssetBatchVisualStyle();
    const showCounter = showBatchCounterInAssets();

    const cards = Array.from(
        document.querySelectorAll('div[data-virtual-grid-item], [data-asset-id], .asset-card, [data-testid="asset-card"]')
    ).filter((card) => !card.closest?.('[data-job-id], [data-testid="job-assets-list"]'));

    if (assetStyle === "none" && !showCounter) {
        for (const card of cards) {
            removeBatchTintFromElement(card);
            removeAssetBatchBadge(card);
        }
        return;
    }

    for (const card of cards) {
        const pid = resolvePromptIdForAssetCard(card);
        const info = pid ? batchRegistry.get(pid) : null;
        if (!info || !info.batchId) {
            removeBatchTintFromElement(card);
            removeAssetBatchBadge(card);
            continue;
        }
        const color = normalizeBatchColor(info.color);
        const batchCount = Math.max(1, Number(info.batchCount) || 1);
        const rawIdx = Number.isInteger(info.itemIndex) ? info.itemIndex : 0;
        const itemIndex = Math.min(Math.max(0, rawIdx), batchCount - 1);

        if (assetStyle === "colored") {
            card.classList?.remove?.("saturnnodes-asset-batch-line");
            applyBatchTintToElement(card, color, { isAssetCard: true });
        } else if (assetStyle === "line") {
            card.classList?.remove?.("saturnnodes-batch-tinted");
            card.classList?.remove?.("saturnnodes-asset-tinted");
            markAssetMediaContainers(card, false);
            card.style?.setProperty?.("--saturn-batch-color", color);
            card.classList?.add?.("saturnnodes-asset-batch-line");
        } else {
            removeBatchTintFromElement(card);
        }

        if (showCounter) {
            renderAssetBatchBadge(card, itemIndex, batchCount, color);
        } else {
            removeAssetBatchBadge(card);
        }
    }
}

function isSnapshotGuardEnabled() {
    return getBoolSetting(app, SETTING_SNAPSHOT_GUARD, true);
}

function isTabSafeBatchEnabled() {
    return getBoolSetting(app, SETTING_TAB_SAFE_BATCH, false);
}

function isLockWorkflowSwitchDuringBatchEnabled() {
    return getBoolSetting(app, SETTING_LOCK_SWITCH_DURING_BATCH, false);
}

// --- Live batch submission progress pill & optional tab-switch guard ---------
let _batchProgressPillEl = null;
let _batchProgressHideTimer = null;
let _activeProgressState = null;

function ensureBatchProgressPill() {
    if (typeof document === "undefined" || !document.body) return null;
    if (_batchProgressPillEl) return _batchProgressPillEl;
    const existing = document.getElementById?.("saturnnodes-batch-progress-pill");
    if (existing) {
        _batchProgressPillEl = existing;
        return existing;
    }
    const pill = document.createElement("div");
    pill.id = "saturnnodes-batch-progress-pill";
    pill.className = "saturnnodes-pill-hidden";
    pill.setAttribute?.("role", "status");
    pill.setAttribute?.("aria-live", "polite");
    const dot = document.createElement("span");
    dot.className = "saturnnodes-pill-dot";
    const text = document.createElement("span");
    text.className = "saturnnodes-pill-text";
    pill.appendChild(dot);
    pill.appendChild(text);
    document.body.appendChild(pill);
    _batchProgressPillEl = pill;
    return pill;
}

function setPillClass(pill, stateClass) {
    if (!pill) return;
    const classes = ["saturnnodes-pill-safe", "saturnnodes-pill-warn", "saturnnodes-pill-error", "saturnnodes-pill-hidden"];
    if (pill.classList) {
        for (const c of classes) pill.classList.remove(c);
        if (stateClass) pill.classList.add(stateClass);
    } else {
        pill.className = stateClass || "";
    }
}

function setPillText(pill, message) {
    if (!pill) return;
    const textEl = pill.querySelector?.(".saturnnodes-pill-text") || pill.children?.[1] || pill;
    textEl.textContent = message;
}

function updateBatchProgressPill(submitted, total, { tabSafe = false } = {}) {
    if (total <= 1) return;
    clearTimeout(_batchProgressHideTimer);
    _batchProgressHideTimer = null;
    _activeProgressState = { submitted, total, tabSafe, active: true };

    const pill = ensureBatchProgressPill();
    if (!pill) return;
    const msg = tabSafe
        ? `Queuing batch ${submitted} / ${total} (tab-safe)`
        : `Queuing batch ${submitted} / ${total} — wait before switching`;
    setPillText(pill, msg);
    setPillClass(pill, tabSafe ? "saturnnodes-pill-safe" : "saturnnodes-pill-warn");
}

function finishBatchProgressPill(submitted, total, { tabSafe = false, hadError = false } = {}) {
    if (total <= 1) {
        _activeProgressState = null;
        return;
    }
    _activeProgressState = { submitted, total, tabSafe, active: false };
    const pill = ensureBatchProgressPill();
    if (!pill) return;

    const complete = !hadError && submitted >= total;
    const msg = complete
        ? `Batch queued (${submitted}/${total}) — safe to switch`
        : `Batch stopped (${submitted}/${total})`;
    setPillText(pill, msg);
    setPillClass(pill, complete ? "saturnnodes-pill-safe" : (hadError ? "saturnnodes-pill-error" : "saturnnodes-pill-warn"));

    clearTimeout(_batchProgressHideTimer);
    _batchProgressHideTimer = setTimeout(() => {
        if (!_activeProgressState?.active) {
            setPillClass(pill, "saturnnodes-pill-hidden");
        }
    }, complete ? 3500 : 5000);
}

function isWorkflowTabTarget(target) {
    if (!target || typeof target.closest !== "function") return false;
    return Boolean(
        target.closest(".workflow-tabs [role='tab'], .workflow-tabs .p-tab, .workflow-tab, [data-testid*='workflow-tab']")
    );
}

function installWorkflowSwitchGuard() {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    if (installWorkflowSwitchGuard._installed) return;
    installWorkflowSwitchGuard._installed = true;

    const guardHandler = (e) => {
        if (!_activeProgressState || !_activeProgressState.active || _activeProgressState.tabSafe) return;
        if (!isLockWorkflowSwitchDuringBatchEnabled()) return;
        if (!isWorkflowTabTarget(e.target)) return;

        e.preventDefault?.();
        e.stopPropagation?.();
        e.stopImmediatePropagation?.();
        const { submitted, total } = _activeProgressState;
        try {
            if (app?.extensionManager?.toast?.add) {
                app.extensionManager.toast.add({
                    severity: "warn",
                    summary: "Batch Submission In Progress",
                    detail: `Wait — queuing batch ${submitted}/${total}. Switch tabs once finished (or enable Tab-Safe Batch Submission).`,
                    life: 3500
                });
            }
        } catch (_) {}
    };

    document.addEventListener("pointerdown", guardHandler, true);
    document.addEventListener("click", guardHandler, true);
}

function generateRandomSeed() {
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
        const buf = new Uint32Array(2);
        crypto.getRandomValues(buf);
        // 48-bit positive integer (safe JS integer, matches ComfyUI seed range)
        return (buf[0] & 0xFFFF) * 0x100000000 + buf[1];
    }
    return Math.floor(Math.random() * 1125899906842624);
}

function captureSeedModesAtClick() {
    const modes = new Map();
    const visited = new Set();
    try {
        const rootGraph = getRootGraph(app);
        const rootSubgraphs = rootGraph?.subgraphs || rootGraph?._subgraphs;
        const resolveSubgraph = (node) => {
            if (node?.subgraph && typeof node.subgraph === "object") return node.subgraph;
            if (!rootSubgraphs || !node?.type) return null;
            if (typeof rootSubgraphs.get === "function") {
                return rootSubgraphs.get(node.type) || null;
            }
            if (typeof rootSubgraphs === "object") {
                return rootSubgraphs[node.type] || null;
            }
            return null;
        };
        const walkGraph = (graph, prefix = "") => {
            if (!graph || typeof graph !== "object" || visited.has(graph)) return;
            visited.add(graph);
            const nodes = graph?._nodes || graph?.nodes || [];
            for (const node of nodes) {
                if (!node || node.id === undefined) continue;
                const fullId = prefix ? `${prefix}:${node.id}` : String(node.id);
                const widgets = node.widgets || [];
                const ctrlWidget = widgets.find(
                    (w) => w && (w.name === "control_after_generate" || w.name === "control_mode")
                );
                if (ctrlWidget && typeof ctrlWidget.value === "string") {
                    modes.set(fullId, ctrlWidget.value.toLowerCase());
                }
                const inner = resolveSubgraph(node);
                if (inner) {
                    walkGraph(inner, fullId);
                }
            }
        };
        walkGraph(rootGraph);
    } catch (_) {}
    return modes;
}

function buildSnapshotBatchItem(basePrompt, seedModes, stepIndex) {
    const cloned = JSON.parse(JSON.stringify(basePrompt));
    if (stepIndex === 0 || !cloned || !cloned.output) return cloned;

    for (const [nodeId, nodeObj] of Object.entries(cloned.output)) {
        if (!nodeObj || !nodeObj.inputs) continue;
        // Default to "fixed": only step nodes with an explicit control widget
        const mode = seedModes?.get(String(nodeId)) || "fixed";
        if (mode === "fixed") continue;

        for (const [key, val] of Object.entries(nodeObj.inputs)) {
            if (!isSeedInput(key, val, nodeObj.inputs)) continue;
            const isString = typeof val === "string";
            const baseNum = Number(val);
            if (!Number.isFinite(baseNum)) continue;

            let nextNum;
            if (mode === "increment") {
                nextNum = baseNum + stepIndex;
            } else if (mode === "decrement") {
                nextNum = Math.max(0, baseNum - stepIndex);
            } else if (mode === "randomize") {
                nextNum = generateRandomSeed();
            } else {
                continue;
            }
            nodeObj.inputs[key] = isString ? String(nextNum) : nextNum;
        }
    }
    return cloned;
}

function isSeedInput(key, val, nodeInputs) {
    const k = String(key).toLowerCase();
    // 1. Direct seed properties (seed, noise_seed, sampler_seed, seed_num, random_seed, etc.)
    if (k.includes("seed")) {
        return typeof val === "number" || (typeof val === "string" && /^-?\d+$/.test(val.trim()));
    }
    // 2. Dynamic random integer/number properties (random_value, random_int, etc.)
    if (k.includes("random") && typeof val === "number") {
        return true;
    }
    // 3. ComfyUI PrimitiveNode controlling a seed widget (contains control_after_generate or control_mode)
    if (key === "value" && nodeInputs && (nodeInputs.control_after_generate !== undefined || nodeInputs.control_mode !== undefined)) {
        return typeof val === "number" || (typeof val === "string" && /^-?\d+$/.test(String(val).trim()));
    }
    return false;
}

function mergeDynamicSeeds(snapPrompt, livePrompt) {
    if (!snapPrompt) return livePrompt;
    try {
        const cloned = JSON.parse(JSON.stringify(snapPrompt));
        if (livePrompt && livePrompt.output && cloned.output) {
            for (const [nodeId, liveNode] of Object.entries(livePrompt.output)) {
                const snapNode = cloned.output[nodeId];
                if (snapNode && snapNode.inputs && liveNode.inputs) {
                    for (const [key, val] of Object.entries(liveNode.inputs)) {
                        if (isSeedInput(key, val, liveNode.inputs)) {
                            snapNode.inputs[key] = val;
                        }
                    }
                }
            }
        }
        // Also sync seed values in workflow metadata so saved PNG metadata matches generated seeds
        if (livePrompt && livePrompt.workflow && Array.isArray(livePrompt.workflow.nodes) && cloned.workflow && Array.isArray(cloned.workflow.nodes)) {
            const liveWorkflowMap = new Map();
            for (const n of livePrompt.workflow.nodes) {
                if (n && n.id !== undefined) liveWorkflowMap.set(String(n.id), n);
            }
            for (const snapNode of cloned.workflow.nodes) {
                if (!snapNode || snapNode.id === undefined) continue;
                const liveWfNode = liveWorkflowMap.get(String(snapNode.id));
                if (liveWfNode && Array.isArray(liveWfNode.widgets_values) && Array.isArray(snapNode.widgets_values)) {
                    const rootGraph = getRootGraph(app);
                    const graphNode = rootGraph?.getNodeById?.(snapNode.id) || rootGraph?.getNodeById?.(Number(snapNode.id));
                    for (let i = 0; i < liveWfNode.widgets_values.length; i++) {
                        const liveVal = liveWfNode.widgets_values[i];
                        const snapVal = snapNode.widgets_values[i];
                        if (typeof liveVal === "number" && typeof snapVal === "number" && liveVal !== snapVal) {
                            const widgetName = graphNode?.widgets?.[i]?.name;
                            if (widgetName) {
                                if (isSeedInput(widgetName, liveVal)) {
                                    snapNode.widgets_values[i] = liveVal;
                                }
                            } else {
                                const apiInputs = cloned.output?.[String(snapNode.id)]?.inputs;
                                if (apiInputs) {
                                    for (const [k, v] of Object.entries(apiInputs)) {
                                        if (v === liveVal && isSeedInput(k, v)) {
                                            snapNode.widgets_values[i] = liveVal;
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        return cloned;
    } catch (e) {
        console.warn("[SaturnNodes BatchQueue] Error merging dynamic seeds into snapshot:", e);
        return snapPrompt;
    }
}

// Sync with server if PersistentQueue is available
async function syncBatchToServer(promptId, batchInfo) {
    try {
        await authenticatedFetch("/saturnnodes/batch_queue/sync", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                prompt_id: promptId,
                batch_info: batchInfo
            })
        }).catch(() => null);
    } catch (e) {
        // Silently ignore if server endpoint is not present
    }
}

async function loadBatchFromServer() {
    try {
        if (!api || !api.fetchApi) return;
        const [res, assetsRes] = await Promise.all([
            api.fetchApi("/saturnnodes/batch_queue/data", { cache: "no-store" }).catch(() => null),
            api.fetchApi("/saturnnodes/batch_queue/assets_map", { cache: "no-store" }).catch(() => null),
        ]);
        if (res && res.ok) {
            const data = await res.json();
            if (data && typeof data === "object") {
                for (const [pid, info] of Object.entries(data)) {
                    if (!pid || !info || typeof info !== "object") continue;
                    const key = String(pid);
                    const existing = batchRegistry.get(key);
                    // Never let an older server snapshot overwrite newer local
                    // metadata for the same prompt.
                    if (existing && (Number(existing.queuedAt) || 0) > (Number(info.queuedAt) || 0)) {
                        continue;
                    }
                    batchRegistry.set(key, info);
                }
                saveStorage();
            }
        }
        if (assetsRes && assetsRes.ok) {
            const assetsData = await assetsRes.json();
            const files = assetsData?.files;
            if (files && typeof files === "object") {
                for (const [key, pid] of Object.entries(files)) {
                    if (key && pid) assetFileToPrompt.set(String(key), String(pid));
                }
            }
        }
    } catch (e) {}
}

// Queue cards are virtualized/reused by the Vue queue.  A card can keep the
// same DOM element when it moves from pending -> running or when the next batch
// starts, so the old batch line must be repainted after Vue has updated its
// data-job-id.  A single delayed update can race the async /jobs refresh; poll
// briefly after each queue event and let the MutationObserver below catch the
// actual attribute update as well.
let batchVisualRefreshToken = 0;

function scheduleBatchVisualRefresh(durationMs = 1200) {
    const token = ++batchVisualRefreshToken;
    const deadline = Date.now() + durationMs;

    const refresh = () => {
        if (token !== batchVisualRefreshToken) return;
        updateQueueBatchVisuals();
        if (Date.now() < deadline) {
            setTimeout(refresh, 200);
        }
    };

    refresh();
}

// Refresh visual lines/tints in DOM for both v1/v2 Queue and Assets pane
function updateQueueBatchVisuals() {
    const queueStyle = getQueueBatchVisualStyle();
    const showLines = queueStyle === "line";
    const showTint = queueStyle === "colored";
    const showCounter = showBatchCounterInQueue();

    if (!showLines) {
        document.querySelectorAll(".saturnnodes-batch-line-wrap").forEach(el => el.remove());
    }
    if (!showTint) {
        document.querySelectorAll('[data-job-id].saturnnodes-batch-tinted').forEach(el => removeBatchTintFromElement(el));
    }
    if (!showCounter) {
        document.querySelectorAll(".saturnnodes-batch-counter").forEach(el => {
            const parent = el.parentNode;
            el.remove();
            parent?.classList?.remove?.("saturnnodes-has-batch-counter");
        });
    }

    // Update Media Assets pane cards independently of Queue visibility toggle
    updateAssetsBatchVisuals();

    if (!showLines && !showTint && !showCounter) {
        return;
    }

    // Find all visible queue item elements in DOM (supports v2 job cards and v1 rows)
    const elements = Array.from(document.querySelectorAll('[data-testid="job-assets-list"] [data-job-id], .comfy-table tr[data-job-id]'));
    if (!elements.length) return;

    // Elements are strictly in visual screen order from top to bottom.
    // Dedupe by prompt id: a duplicate row would otherwise skew the batch
    // grouping counts and make the line segments disagree with the list.
    const visiblePromptIds = [];
    const elMap = new Map();
    const duplicateElements = [];
    for (const el of elements) {
        const pid = el.getAttribute("data-job-id");
        if (!pid) continue;
        if (elMap.has(pid)) {
            // A duplicate row must not keep a batch line painted by an earlier
            // render either; only the first visible occurrence is authoritative.
            duplicateElements.push(el);
            continue;
        }
        visiblePromptIds.push(pid);
        elMap.set(pid, el);
    }
    if (!visiblePromptIds.length) return;
    for (const el of duplicateElements) {
        removeBatchLineFromElement(el);
        removeBatchTintFromElement(el);
        removeBatchCounterFromElement(el);
    }

    // Group visible prompts by batch once (O(n)) instead of filtering the whole
    // visible list for every rendered card (O(n²)).
    const batchGroups = new Map();
    for (const pid of visiblePromptIds) {
        const info = batchRegistry.get(pid);
        if (!info || !info.batchId) continue;
        if (!batchGroups.has(info.batchId)) batchGroups.set(info.batchId, []);
        batchGroups.get(info.batchId).push(pid);
    }

    // For every prompt on screen, calculate segment type based on visual screen order:
    // - Top-most card on screen for Batch A curves at the top (┌)
    // - Bottom-most card on screen for Batch A curves at the bottom (└)
    // - 1-item Batch curves at both top and bottom (()
    // - Anything in between connects with straight lines (│)
    for (const pid of visiblePromptIds) {
        const el = elMap.get(pid);
        if (!el) continue;

        const info = batchRegistry.get(pid);
        if (!info || !info.batchId) {
            removeBatchLineFromElement(el);
            removeBatchTintFromElement(el);
            removeBatchCounterFromElement(el);
            continue;
        }

        const batchId = info.batchId;
        const color = normalizeBatchColor(info.color);
        const batchCount = Math.max(1, Number(info.batchCount) || 1);
        const rawItemIndex = Number.isInteger(info.itemIndex) ? info.itemIndex : 0;
        // Corrupt metadata must not produce a "middle" segment for an index
        // outside the batch (e.g. -1 or 99 in a 3-item batch).
        const itemIndex = Math.min(Math.max(0, rawItemIndex), batchCount - 1);

        // Update inline Option 3J batch counter next to timestamp on multi-item batches
        if (showCounter) {
            renderBatchCounterOnElement(el, itemIndex, batchCount, color);
        } else {
            removeBatchCounterFromElement(el);
        }

        if (showTint) {
            removeBatchLineFromElement(el);
            applyBatchTintToElement(el, color);
            continue;
        } else {
            removeBatchTintFromElement(el);
        }

        if (!showLines) {
            removeBatchLineFromElement(el);
            continue;
        }

        // All visible items of this batch in top-to-bottom visual order
        const occurrencesOnScreen = batchGroups.get(batchId) || [];

        if (occurrencesOnScreen.length <= 1) {
            // Only 1 item of this batch currently visible on screen
            if (batchCount === 1) {
                renderBatchLineOnElement(el, "single", color);
            } else {
                // Batch originally had multiple items, but only 1 is currently visible/unexecuted
                if (itemIndex === 0) {
                    renderBatchLineOnElement(el, "first", color);
                } else if (itemIndex === (batchCount - 1)) {
                    renderBatchLineOnElement(el, "last", color);
                } else {
                    renderBatchLineOnElement(el, "middle", color);
                }
            }
            continue;
        }

        const topPidOnScreen = occurrencesOnScreen[0];
        const bottomPidOnScreen = occurrencesOnScreen[occurrencesOnScreen.length - 1];

        if (pid === topPidOnScreen) {
            // Top card on screen -> curves at top (┌)
            renderBatchLineOnElement(el, "first", color);
        } else if (pid === bottomPidOnScreen) {
            // Bottom card on screen -> curves at bottom (└)
            renderBatchLineOnElement(el, "last", color);
        } else {
            // Middle cards on screen -> straight line (│)
            renderBatchLineOnElement(el, "middle", color);
        }
    }
}

let batchSubmissionQueue = Promise.resolve();
// Number of queue actions whose submission turn has not settled yet. Used to
// detect that ComfyUI will serialize this prompt later instead of immediately.
let pendingSubmissions = 0;
// Re-entrancy guard for direct tab-safe batch submission (replaces removed
// `app.processingQueue` property in ComfyUI 1.61+).
let _submittingTabSafeBatch = false;

function extractPartialQueueNodeIds(optionsOrQueueNodeIds) {
    if (Array.isArray(optionsOrQueueNodeIds)) {
        return optionsOrQueueNodeIds.length > 0 ? optionsOrQueueNodeIds : null;
    }
    if (optionsOrQueueNodeIds && typeof optionsOrQueueNodeIds === "object") {
        const ids = optionsOrQueueNodeIds.queueNodeIds ?? optionsOrQueueNodeIds.partialExecutionTargets;
        if (Array.isArray(ids) && ids.length > 0) {
            return ids;
        }
    }
    return null;
}

function buildTabSafeSubmissionOptions(optionsOrQueueNodeIds) {
    const optsObj = (optionsOrQueueNodeIds && !Array.isArray(optionsOrQueueNodeIds) && typeof optionsOrQueueNodeIds === "object")
        ? optionsOrQueueNodeIds
        : null;
    const apiOptions = {};
    const authOverrides = {};

    const previewMethod = optsObj?.previewMethod ?? getSettingValue(app, "Comfy.Execution.PreviewMethod");
    if (previewMethod && previewMethod !== "default") {
        apiOptions.previewMethod = previewMethod;
    }

    if (optsObj) {
        for (const key of ["workflowPath", "extra_data", "apiKey", "authToken"]) {
            if (optsObj[key] !== undefined) {
                apiOptions[key] = optsObj[key];
            }
        }
    }

    return {
        apiOptions: Object.keys(apiOptions).length > 0 ? apiOptions : undefined,
    };
}

function formatQueueErrorMessage(error, nodeErrors) {
    const parts = [];
    if (typeof error === "string" && error.trim()) {
        parts.push(error.trim());
    } else if (error && typeof error === "object") {
        const respErr = error.response?.error;
        if (typeof respErr === "string" && respErr.trim()) {
            parts.push(respErr.trim());
        } else if (respErr && typeof respErr === "object") {
            const msg = respErr.message || "";
            const details = respErr.details || "";
            if (msg) parts.push(details ? `${msg}: ${details}` : msg);
        }
        if (!parts.length) {
            const rendered = typeof error.toString === "function" ? error.toString() : "";
            if (rendered && rendered !== "[object Object]") {
                parts.push(rendered);
            } else if (error.message) {
                parts.push(String(error.message));
            }
        }
    }

    if (nodeErrors && typeof nodeErrors === "object") {
        const nodeLines = [];
        for (const [nodeId, nodeErr] of Object.entries(nodeErrors)) {
            if (!nodeErr || typeof nodeErr !== "object") continue;
            const title = nodeErr.class_type || `Node ${nodeId}`;
            const reasons = Array.isArray(nodeErr.errors)
                ? nodeErr.errors.map(r => (r?.details ? `${r.message}: ${r.details}` : r?.message)).filter(Boolean)
                : [];
            nodeLines.push(reasons.length ? `${title}: ${reasons.join("; ")}` : title);
        }
        if (nodeLines.length) {
            parts.push(nodeLines.join("\n"));
        }
    }

    return parts.filter(Boolean).join("\n") || "Failed to queue prompt.";
}

function surfaceQueueSubmissionError(error, nodeErrors) {
    const detail = formatQueueErrorMessage(error, nodeErrors);
    console.error("[SaturnNodes BatchQueue] Tab-safe batch submission failed:", error || nodeErrors);
    try {
        if (app?.extensionManager?.toast?.add) {
            app.extensionManager.toast.add({
                severity: "error",
                summary: "Prompt Execution Error",
                detail,
                life: 8000
            });
            return;
        }
    } catch (_) {}
    try {
        if (typeof app?.ui?.dialog?.show === "function") {
            app.ui.dialog.show(detail);
        }
    } catch (_) {}
}

function capturePromptAtClick() {
    // Serialize the graph now, while the canvas still shows what the user
    // clicked. ComfyUI's own loop calls graphToPrompt() much later when another
    // batch is still being submitted, so without this the text and LoRA
    // selection edited in the meantime bleed into the queued prompt.
    try {
        if (app && typeof app.graphToPrompt === "function") {
            return Promise.resolve(app.graphToPrompt()).catch(e => {
                console.warn("[SaturnNodes BatchQueue] Click-time prompt snapshot failed:", e);
                return null;
            });
        }
    } catch (e) {
        console.warn("[SaturnNodes BatchQueue] Click-time prompt snapshot failed:", e);
    }
    return null;
}

// Hook queuePrompt to track batch execution and guard multi-item batches
function setupQueueHooks() {
    if (setupQueueHooks._installed) return;
    setupQueueHooks._installed = true;
    loadStorage();

    // 1. Hook app.queuePrompt to know when a batch is initiated
    if (app && typeof app.queuePrompt === "function") {
        const origQueuePrompt = app.queuePrompt.bind(app);
        app.queuePrompt = async function(number, batchCount = 1, optionsOrQueueNodeIds) {
            const count = Math.max(1, parseInt(batchCount, 10) || 1);

            const hasPartialQueueNodes = extractPartialQueueNodeIds(optionsOrQueueNodeIds) !== null;
            const useTabSafeDirect = isTabSafeBatchEnabled() && count > 1 && !hasPartialQueueNodes;

            // Only an already-queued submission turn can delay serialization.
            // When idle, ComfyUI snapshots immediately, so skipping the extra
            // graphToPrompt() keeps single clicks cheap — unless Tab-Safe
            // Click-Time Batch Submission is enabled, in which case we ALWAYS
            // snapshot once at click time so switching tabs immediately after
            // clicking Run never aborts the batch.
            const shouldCapture = useTabSafeDirect || (
                isSnapshotGuardEnabled() &&
                (pendingSubmissions > 0 || _submittingTabSafeBatch)
            );
            const clickPromptPromise = shouldCapture ? capturePromptAtClick() : null;
            const clickSeedModes = useTabSafeDirect ? captureSeedModesAtClick() : null;

            pendingSubmissions++;

            // Chain onto batchSubmissionQueue to ensure sequential batch submissions
            const turn = batchSubmissionQueue.then(async () => {
                const batch = getNextBatch(count);
                if (clickPromptPromise) {
                    batch.clickPromptPromise = clickPromptPromise;
                }
                activeBatchContext = batch;
                try {
                    if (useTabSafeDirect && clickPromptPromise) {
                        const basePrompt = await clickPromptPromise;
                        if (basePrompt && basePrompt.output) {
                            batch.tabSafeDirect = true;
                            const { apiOptions } = buildTabSafeSubmissionOptions(optionsOrQueueNodeIds);

                            let hadError = false;
                            let queuedCount = 0;
                            _submittingTabSafeBatch = true;
                            updateBatchProgressPill(0, count, { tabSafe: true });
                            try {
                                api?.dispatchCustomEvent?.("promptQueueing", { batchCount: count });
                            } catch (_) {}
                            try {
                                for (let i = 0; i < count; i++) {
                                    const itemPrompt = buildSnapshotBatchItem(basePrompt, clickSeedModes, i);
                                    let res;
                                    try {
                                        // Pass explicit batch context via WeakMap-safe local call instead
                                        // of relying on global mutable activeBatchContext or mutating api.apiKey (AUD-097/098).
                                        activeBatchContext = batch;
                                        res = apiOptions !== undefined
                                            ? await api.queuePrompt(number, itemPrompt, apiOptions)
                                            : await api.queuePrompt(number, itemPrompt);
                                    } catch (err) {
                                        hadError = true;
                                        surfaceQueueSubmissionError(err, err?.response?.node_errors);
                                        break;
                                    } finally {
                                        if (activeBatchContext === batch) {
                                            activeBatchContext = null;
                                        }
                                    }
                                    if (res && res.node_errors && Object.keys(res.node_errors).length > 0) {
                                        hadError = true;
                                        surfaceQueueSubmissionError(
                                            res.error || "Workflow validation failed with node errors.",
                                            res.node_errors
                                        );
                                        if (!res.prompt_id) break;
                                    }
                                    queuedCount++;
                                    updateBatchProgressPill(queuedCount, count, { tabSafe: true });
                                }
                            } finally {
                                _submittingTabSafeBatch = false;
                                finishBatchProgressPill(queuedCount, count, { tabSafe: true, hadError });
                            }
                            if (queuedCount > 0) {
                                try {
                                    app?.ui?.queue?.update?.()?.catch?.(() => {});
                                } catch (_) {}
                                try {
                                    api?.dispatchCustomEvent?.("promptQueued", { number, batchCount: queuedCount });
                                } catch (_) {}
                            }
                            return !hadError;
                        }
                    }
                    batch.submittedCount = 0;
                    batch.trackProgress = count > 1;
                    if (batch.trackProgress) {
                        updateBatchProgressPill(0, count, { tabSafe: false });
                    }
                    let nativeError = false;
                    try {
                        return await origQueuePrompt(number, batchCount, optionsOrQueueNodeIds);
                    } catch (err) {
                        nativeError = true;
                        throw err;
                    } finally {
                        if (batch.trackProgress) {
                            finishBatchProgressPill(batch.submittedCount, count, {
                                tabSafe: false,
                                hadError: nativeError
                            });
                        }
                    }
                } finally {
                    activeBatchContext = null;
                }
            });
            batchSubmissionQueue = turn.catch(() => {});
            turn.then(
                () => { pendingSubmissions = Math.max(0, pendingSubmissions - 1); },
                () => { pendingSubmissions = Math.max(0, pendingSubmissions - 1); }
            );
            return turn;
        };
    }

    // 2. Hook api.queuePrompt to record every generated prompt_id & enforce snapshot guard
    if (api && typeof api.queuePrompt === "function") {
        const origApiQueuePrompt = api.queuePrompt.bind(api);
        api.queuePrompt = async function(number, prompt, targets, ...rest) {
            let promptToSend = prompt;

            // Reserve the item index before the request is sent; concurrent
            // direct api.queuePrompt() calls without an active app batch (or once
            // the active batch has already reserved all its slots) get isolated
            // single-item contexts so they cannot hijack or cross-contaminate (AUD-097).
            const canJoinActive = activeBatchContext &&
                (Number.isInteger(activeBatchContext.nextItemIndex) ? activeBatchContext.nextItemIndex : 0) < activeBatchContext.batchCount;
            const batchContext = canJoinActive ? activeBatchContext : getNextBatch(1);
            if (!Number.isInteger(batchContext.nextItemIndex)) {
                batchContext.nextItemIndex = 0;
            }
            if (!Number.isInteger(batchContext.inFlight)) {
                batchContext.inFlight = 0;
            }
            const itemIndex = batchContext.nextItemIndex++;
            batchContext.inFlight++;
            if (activeBatchContext === batchContext && batchContext.nextItemIndex >= batchContext.batchCount) {
                activeBatchContext = null;
            }

            // Batch Graph Snapshot Guard:
            // Freeze the prompt the user clicked instead of the live canvas.
            // Multi-item batches additionally reuse that snapshot for every
            // later item so canvas edits cannot bleed into the rest of the batch.
            // (Skipped when tabSafeDirect already built the exact snapshot item.)
            if (isSnapshotGuardEnabled() && !batchContext.tabSafeDirect) {
                let clickPrompt = null;
                if (itemIndex === 0 && batchContext.clickPromptPromise) {
                    try {
                        clickPrompt = await batchContext.clickPromptPromise;
                    } catch (e) {
                        clickPrompt = null;
                    }
                    batchContext.clickPromptPromise = null;
                }

                if (itemIndex === 0) {
                    if (clickPrompt && clickPrompt.output) {
                        try {
                            batchContext.snapshotPrompt = JSON.parse(JSON.stringify(clickPrompt));
                        } catch (e) {
                            console.warn("[SaturnNodes BatchQueue] Failed to snapshot prompt:", e);
                        }
                        // Keep randomized seeds from the live prompt so the
                        // generated image matches the seed the UI queued.
                        promptToSend = mergeDynamicSeeds(batchContext.snapshotPrompt, prompt);
                    } else if (batchContext.batchCount > 1) {
                        try {
                            batchContext.snapshotPrompt = JSON.parse(JSON.stringify(prompt));
                        } catch (e) {
                            console.warn("[SaturnNodes BatchQueue] Failed to snapshot prompt:", e);
                        }
                    }
                } else if (batchContext.snapshotPrompt) {
                    promptToSend = mergeDynamicSeeds(batchContext.snapshotPrompt, prompt);
                }
            }

            let res;
            try {
                res = await origApiQueuePrompt(number, promptToSend, targets, ...rest);
            } catch (e) {
                batchContext.inFlight--;
                if (activeBatchContext === batchContext &&
                    batchContext.nextItemIndex >= batchContext.batchCount &&
                    batchContext.inFlight === 0) {
                    activeBatchContext = null;
                }
                throw e;
            }
            batchContext.inFlight--;
            if (res && res.prompt_id) {
                const pid = String(res.prompt_id);
                const batchInfo = {
                    prompt_id: pid,
                    batchId: batchContext.batchId,
                    batchNumber: batchContext.batchNumber,
                    batchCount: batchContext.batchCount,
                    itemIndex: itemIndex,
                    color: batchContext.color,
                    colorIndex: batchContext.colorIndex,
                    isQueueFront: number < 0,
                    queuedAt: Date.now()
                };

                batchContext.prompts.push(pid);
                if (batchContext.trackProgress) {
                    batchContext.submittedCount = (batchContext.submittedCount || 0) + 1;
                    updateBatchProgressPill(batchContext.submittedCount, batchContext.batchCount, { tabSafe: false });
                }
                batchRegistry.set(pid, batchInfo);
                saveStorage();
                syncBatchToServer(pid, batchInfo);

                // If this batch completed its expected prompt count, clear context
                if (activeBatchContext === batchContext &&
                    batchContext.nextItemIndex >= batchContext.batchCount &&
                    batchContext.inFlight === 0) {
                    activeBatchContext = null;
                }

                scheduleBatchVisualRefresh(600);
            }
            return res;
        };
    }
}

app.registerExtension({
    name: "ComfyUI.SaturnNodes.BatchQueue",
    async setup() {
        injectBatchStyles();
        setupQueueHooks();
        installWorkflowSwitchGuard();
        loadBatchFromServer().then(() => scheduleBatchVisualRefresh(1200));

        // Listen for queue changes and newly executed output images (for Assets batch map)
        if (api && api.addEventListener) {
            const refreshAfterQueueEvent = () => scheduleBatchVisualRefresh();
            api.addEventListener("status", refreshAfterQueueEvent);
            api.addEventListener("execution_start", refreshAfterQueueEvent);
            api.addEventListener("executing", refreshAfterQueueEvent);
            api.addEventListener("executed", (e) => {
                const pid = e?.detail?.prompt_id;
                const imgs = e?.detail?.output?.images;
                if (pid && Array.isArray(imgs)) {
                    for (const im of imgs) {
                        if (im && im.filename && (im.type === "output" || !im.type)) {
                            registerAssetOutputFile(im.filename, im.subfolder, pid);
                        }
                    }
                }
                scheduleBatchVisualRefresh();
            });
            api.addEventListener("execution_success", refreshAfterQueueEvent);
            api.addEventListener("execution_error", refreshAfterQueueEvent);
            api.addEventListener("execution_interrupted", refreshAfterQueueEvent);
        }

        if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
            window.addEventListener("saturnnodes_batch_settings_changed", () => {
                updateQueueBatchVisuals();
            });
        }

        // Set up MutationObserver on body to detect queue sidebar rendering.
        // `attributes` is essential: Vue reuses a running card and only updates
        // its data-job-id when the next batch item starts. Without watching that
        // attribute, the old batch line can remain painted on the reused card.
        // `addedNodes` is inspected because a legacy .comfy-table can be
        // inserted with its rows already built, producing no later mutation
        // inside the table.
        const QUEUE_MUTATION_SELECTOR =
            '[data-testid="job-assets-list"], .comfy-table, [data-job-id], div[data-virtual-grid-item], [data-asset-id], .asset-card, [data-testid="asset-card"]';
        const mutationTouchesQueue = (m) => {
            if (m.target && m.target.nodeType === 1) {
                if (m.target.closest?.(QUEUE_MUTATION_SELECTOR) ||
                    m.target.matches?.(QUEUE_MUTATION_SELECTOR)) {
                    return true;
                }
            }
            for (const node of m.addedNodes || []) {
                if (node.nodeType !== 1) continue;
                if (node.matches?.(QUEUE_MUTATION_SELECTOR) ||
                    node.querySelector?.(QUEUE_MUTATION_SELECTOR)) {
                    return true;
                }
            }
            return false;
        };

        let debounceTimer = null;
        const observer = new MutationObserver((mutations) => {
            let shouldUpdate = false;
            for (const m of mutations) {
                if (mutationTouchesQueue(m)) {
                    shouldUpdate = true;
                    break;
                }
            }
            if (shouldUpdate) {
                clearTimeout(debounceTimer);
                debounceTimer = setTimeout(updateQueueBatchVisuals, 60);
            }
        });

        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["data-job-id"],
        });

        // Initial checks after load, including the async /jobs hydration.
        scheduleBatchVisualRefresh(2500);
    }
});

export { BATCH_COLORS, buildSvgPath };
