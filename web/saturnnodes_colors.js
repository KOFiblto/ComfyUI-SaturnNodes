import { app } from "/scripts/app.js";

// Default Amber theme matching the Saturn theme (warm, deep amber, not blinding neon and not muddy brown)
export const DEFAULT_HEADER_COLOR = "#6a3f20";
export const DEFAULT_BG_COLOR = "#472a15";

export const SATURN_NODE_TYPES = new Set([
    // Visual Loaders
    "VisualLoraLoader",
    "FolderLoraLoader",
    "FolderLoraLoaderPretty",
    "LoadRecentOutputs",
    "CharacterPresetPicker",
    "ApplyCharacterLoRAs",

    // Automation, Flow & Utilities
    "LoadImageFromFolder",
    "TextAspectRatioFinder",
    "PreviewImageSizeAspectRatio",
    "TextLoraFinder",
    "PromptQueueIterator",
    "PromptCounter",
    "MultiTextReplacer",
    "SaturnTextSplit",
    "SaturnDecision",
    "RunLocalFileNode",

    // Queue & Previews
    "PreviewLatentLive",
    "SaturnStereo3D"
]);

let _lastColorsEnabled = null;

function readSettingValue(settingId) {
    if (app.ui?.settings?.getSettingValue) {
        const val = app.ui.settings.getSettingValue(settingId);
        if (val !== undefined && val !== null) return val;
    }
    if (app.ui?.settings?.get) {
        const val = app.ui.settings.get(settingId);
        if (val !== undefined && val !== null) return val;
    }
    if (typeof localStorage !== "undefined") {
        for (const prefix of ["Comfy.Settings.", ""]) {
            const raw = localStorage.getItem(`${prefix}${settingId}`);
            if (raw !== null && raw !== undefined) {
                try { return JSON.parse(raw); } catch (_) { return raw; }
            }
        }
    }
    return null;
}

export function getSaturnTheme() {
    let headerColor = DEFAULT_HEADER_COLOR;
    let bgColor = DEFAULT_BG_COLOR;
    try {
        const hc = readSettingValue("SaturnNodes.🖼️ Visual Loaders.00_CustomNodeHeaderColor");
        if (hc) headerColor = hc;
        const bg = readSettingValue("SaturnNodes.🖼️ Visual Loaders.00_CustomNodeBgColor");
        if (bg) bgColor = bg;
    } catch (_) {}
    return { color: headerColor, bgcolor: bgColor };
}

export function isSaturnColorsEnabled() {
    try {
        const res = readSettingValue("SaturnNodes.🖼️ Visual Loaders.00_EnableCustomColors");
        if (res !== null) return Boolean(res);
    } catch (_) {}
    return false; // Default is disabled (false)
}

export function applySaturnColorToNode(node, clearWhenDisabled = false) {
    if (!node) return;
    const type = node.comfyClass || node.type || node.constructor?.comfyClass || node.constructor?.type;
    if (!SATURN_NODE_TYPES.has(type)) return;

    if (isSaturnColorsEnabled()) {
        const theme = getSaturnTheme();
        node.color = theme.color;
        node.bgcolor = theme.bgcolor;
    } else if (clearWhenDisabled) {
        node.color = undefined;
        node.bgcolor = undefined;
    }
}

function walkGraphNodes(rootGraph, visitor) {
    const visited = new Set();
    const visit = (graph) => {
        if (!graph || typeof graph !== "object" || visited.has(graph)) return;
        visited.add(graph);
        const nodes = graph._nodes || graph.nodes || [];
        if (Array.isArray(nodes)) {
            for (const node of nodes) {
                if (!node) continue;
                visitor(node);
                const sub = node.subgraph || (typeof node.getInnerGraph === "function" ? node.getInnerGraph() : null);
                if (sub) visit(sub);
            }
        }
        const subgraphs = graph.subgraphs || graph._subgraphs;
        if (subgraphs && typeof subgraphs.forEach === "function") {
            subgraphs.forEach((sg) => visit(sg));
        } else if (subgraphs && typeof subgraphs === "object") {
            for (const sg of Object.values(subgraphs)) visit(sg);
        }
    };
    visit(rootGraph);
}

export function updateAllSaturnNodeColors() {
    if (!app.graph) return;
    const enabled = isSaturnColorsEnabled();
    const clearWhenDisabled = _lastColorsEnabled === true && enabled === false;
    _lastColorsEnabled = enabled;

    walkGraphNodes(app.graph, (node) => {
        applySaturnColorToNode(node, clearWhenDisabled);
        if (typeof node._updateCounterBadgeColor === "function") {
            node._updateCounterBadgeColor();
        }
    });
    if (typeof app.graph.setDirtyCanvas === "function") {
        app.graph.setDirtyCanvas(true, true);
    }
}

app.registerExtension({
    name: "ComfyUI.SaturnNodes.Colors",
    beforeRegisterNodeDef(nodeType, nodeData) {
        try {
            if (nodeData && nodeData.name && SATURN_NODE_TYPES.has(nodeData.name)) {
                if (isSaturnColorsEnabled()) {
                    const theme = getSaturnTheme();
                    if (nodeType) {
                        nodeType.color = theme.color;
                        nodeType.bgcolor = theme.bgcolor;
                    }
                } else {
                    if (nodeType) {
                        nodeType.color = undefined;
                        nodeType.bgcolor = undefined;
                    }
                }
            }
        } catch (_) {}
    },
    async nodeCreated(node) {
        applySaturnColorToNode(node, false);
    },
    async loadedGraphNode(node) {
        applySaturnColorToNode(node, false);
    },
    afterConfigureGraph() {
        updateAllSaturnNodeColors();
    },
    async setup() {
        _lastColorsEnabled = isSaturnColorsEnabled();
        setTimeout(() => updateAllSaturnNodeColors(), 100);
        setTimeout(() => updateAllSaturnNodeColors(), 500);
    }
});
