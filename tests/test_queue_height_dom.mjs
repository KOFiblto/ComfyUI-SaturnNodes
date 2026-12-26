import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    createDocument,
    createWindow,
    stripImports,
} from "./fake_dom.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const sourcePath = path.join(repoRoot, "web", "saturnnodes_settings.js");

const document = createDocument();
const window = createWindow(document);

const registeredSettings = new Map();
const settingStore = new Map([
    // Pre-existing legacy plaintext secret that must be scrubbed on boot
    ["SaturnNodes.🖼️ Visual Loaders.01_CivitaiApiKey", "legacy-plaintext-civitai-secret"],
    ["SaturnNodes.🖼️ Visual Loaders.03_TMDBApiKey", "legacy-plaintext-tmdb-secret"],
]);
const storageMap = new Map();
const fetchLog = [];

const extension = { name: "", setup: null };
const app = {
    registerExtension(candidate) {
        extension.name = candidate.name;
        extension.setup = candidate.setup;
    },
    ui: {
        settings: {
            addSetting(def) {
                registeredSettings.set(def.id, def);
                const current = settingStore.has(def.id) ? settingStore.get(def.id) : def.defaultValue;
                if (!settingStore.has(def.id)) settingStore.set(def.id, current);
                // Simulate ComfyUI boot-time callback with oldValue === undefined
                if (typeof def.onChange === "function") {
                    def.onChange(current, undefined);
                }
            },
            get(id) {
                return settingStore.get(id);
            },
            getSettingValue(id) {
                return settingStore.get(id);
            },
            setSettingValue(id, value) {
                const prev = settingStore.get(id);
                settingStore.set(id, value);
                const def = registeredSettings.get(id);
                if (def && typeof def.onChange === "function") {
                    def.onChange(value, prev);
                }
            },
        },
    },
    extensionManager: { toast: { add() {} } },
    graph: { setDirtyCanvas() {} },
};

const authenticatedFetch = async (endpoint, options = {}) => {
    const method = (options.method || "GET").toUpperCase();
    fetchLog.push({ method, endpoint, body: options.body ? JSON.parse(options.body) : null });
    if (method === "GET" && endpoint === "/saturnnodes/settings") {
        return {
            ok: true,
            status: 200,
            json: async () => ({
                version: "2.7.0",
                native_assets_enabled: true,
                civitai_api_key_configured: true,
                civitai_api_key_hint: "••••abcd",
                tmdb_api_key_configured: false,
                tmdb_api_key_hint: "",
                enable_civitai_scraping: true,
                pause_button_unpaused_color: "#22c55e",
                pause_button_paused_color: "#f97316",
                restore_assets_count: 128,
            }),
        };
    }
    if (method === "GET" && endpoint === "/saturnnodes/disabled_nodes") {
        return {
            ok: true,
            status: 200,
            json: async () => ({
                disabled_nodes: ["VisualLoraLoader"],
                nodes_info: [
                    { key: "VisualLoraLoader", name: "Loaders / Visual LoRA Loader", desc: "🪐 🖼️ Visual LoRA Loader" },
                    { key: "FolderLoraLoader", name: "Loaders / LoRA Loader (Folder)", desc: "🪐 📁 LoRA Loader (Folder)" },
                ],
            }),
        };
    }
    if (method === "POST" && endpoint === "/saturnnodes/disabled_nodes") {
        const body = JSON.parse(options.body);
        return {
            ok: true,
            status: 200,
            json: async () => ({
                status: "ok",
                disabled_nodes: body.enabled ? [] : [body.node],
            }),
        };
    }
    if (method === "POST" && endpoint === "/saturnnodes/settings") {
        return { ok: true, status: 200, json: async () => ({ status: "ok" }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
};

let source = stripImports(fs.readFileSync(sourcePath, "utf8"));
source += "\nglobalThis.__settingsTest = { clampQueueHeight, getQueueHeightViewportLimit, normalizeHexColor };\n";

const context = vm.createContext({
    console,
    document,
    window,
    app,
    api: { addEventListener() {} },
    authenticatedFetch,
    updateAllSaturnNodeColors() {},
    SATURN_NODE_TYPES: new Set(["FolderLoraLoader", "VisualLoraLoader"]),
    getScreenProfileKey: () => "1920x1080",
    localStorage: {
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => { storageMap.set(String(k), String(v)); },
        removeItem: (k) => { storageMap.delete(String(k)); },
    },
    CustomEvent: class CustomEvent {
        constructor(type, init = {}) {
            this.type = type;
            this.detail = init.detail;
        }
    },
    fetch: async () => ({ ok: false, json: async () => ({}) }),
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    Math,
    JSON,
    String,
    Number,
    Object,
    Array,
    Map,
    Set,
    Promise,
    Date,
    parseInt,
    parseFloat,
    isNaN,
    Infinity,
});
vm.runInContext(source, context, { filename: sourcePath });

assert.equal(typeof extension.setup, "function", "settings extension must register");
const { clampQueueHeight, getQueueHeightViewportLimit, normalizeHexColor } = context.__settingsTest;

// 1. Queue height clamping & viewport limits
assert.equal(clampQueueHeight(2000, 800), 800, "stored height is capped to the viewport");
assert.equal(clampQueueHeight("540px", 800), 540, "string values keep their pixel number");
assert.equal(clampQueueHeight(500, 300), 300, "small viewports cap large heights");
assert.equal(clampQueueHeight(50, 800), 120, "heights never drop below the usable minimum");
assert.equal(clampQueueHeight(0, 800), 0, "0 keeps Native height");
assert.equal(clampQueueHeight("Native", 800), 0, "Native never gets a max-height");
assert.equal(
    getQueueHeightViewportLimit(900),
    780,
    "without an overlay top, room is left for browser chrome and the toolbar"
);
assert.equal(
    getQueueHeightViewportLimit(900, 100),
    784,
    "the overlay top is used to measure the free space below it"
);
assert.equal(
    getQueueHeightViewportLimit(200, 190),
    120,
    "the viewport limit never goes below the minimum usable height"
);

// 2. Hex normalization (handling FormColorPicker hashless values)
assert.equal(normalizeHexColor("6a3f20", "#000000"), "#6a3f20", "adds missing leading #");
assert.equal(normalizeHexColor("#16A34A", "#000000"), "#16a34a", "lowercases valid 6-digit hex");
assert.equal(normalizeHexColor("#fff", "#16a34a"), "#16a34a", "rejects 3-digit hex");
assert.equal(normalizeHexColor("not-a-color", "#ea580c"), "#ea580c", "falls back on invalid hex");

// 3. Setup, static defaults, zero boot POSTs, secret scrubbing, and hydration
await extension.setup();

const bootPosts = fetchLog.filter((entry) => entry.method === "POST");
assert.equal(bootPosts.length, 0, "boot registration and hydration must send zero POSTs");

assert.equal(
    settingStore.get("SaturnNodes.🖼️ Visual Loaders.01_CivitaiApiKey"),
    "",
    "legacy plaintext Civitai key in ComfyUI store must be scrubbed on boot"
);
assert.equal(
    settingStore.get("SaturnNodes.🖼️ Visual Loaders.03_TMDBApiKey"),
    "",
    "legacy plaintext TMDB key in ComfyUI store must be scrubbed on boot"
);

assert.equal(
    registeredSettings.has("SaturnNodes.📋 Prompt Actions.04_EnableInspectAssetButton"),
    false,
    "removed Inspect Asset setting must not be registered"
);
assert.equal(
    registeredSettings.get("SaturnNodes.🎨 UI Tweaks.03a_EnableAssetsSizeSlider")?.defaultValue,
    false,
    "Assets Size Slider must default to false"
);
assert.equal(
    registeredSettings.get("SaturnNodes.🎨 UI Tweaks.03_AdaptiveAssetsAspectRatio")?.defaultValue,
    false,
    "Adaptive Assets Aspect Ratio must default to false"
);
assert.equal(
    registeredSettings.get("SaturnNodes.🖼️ Visual Loaders.02_EnableCivitaiScraping")?.defaultValue,
    false,
    "static factory defaultValue must not be poisoned by backend true value"
);
assert.equal(
    settingStore.get("SaturnNodes.🖼️ Visual Loaders.02_EnableCivitaiScraping"),
    true,
    "hydrated store value must reflect backend .env true value"
);
assert.equal(
    settingStore.get("SaturnNodes.🧩 Node Management.VisualLoraLoader"),
    false,
    "hydrated disabled node must reflect backend disabled_nodes"
);
assert.equal(
    registeredSettings.get("SaturnNodes.⏸️ Pause Controls.07_AllowProcessManagement")?.category?.[1],
    "🛡️ Security",
    "Allow Process Management must be grouped under Security"
);

// All 4 color settings must use native type: "color"
for (const colorId of [
    "SaturnNodes.🖼️ Visual Loaders.00_CustomNodeHeaderColor",
    "SaturnNodes.🖼️ Visual Loaders.00_CustomNodeBgColor",
    "SaturnNodes.⏸️ Pause Controls.04_ToolbarButtonUnpausedColor",
    "SaturnNodes.⏸️ Pause Controls.05_ToolbarButtonPausedColor",
]) {
    assert.equal(registeredSettings.get(colorId)?.type, "color", `${colorId} must use native color picker`);
}

// 4. Atomic node toggle POST & pause color hashless normalization POST
app.ui.settings.setSettingValue("SaturnNodes.🧩 Node Management.VisualLoraLoader", true);
const nodePost = fetchLog.find((e) => e.method === "POST" && e.endpoint === "/saturnnodes/disabled_nodes");
assert.deepEqual(
    nodePost?.body,
    { node: "VisualLoraLoader", enabled: true },
    "Node Management toggle must POST atomic {node, enabled} payload"
);

app.ui.settings.setSettingValue("SaturnNodes.⏸️ Pause Controls.04_ToolbarButtonUnpausedColor", "11aa22");
assert.equal(
    document.documentElement.style.getPropertyValue("--pq-unpaused-color"),
    "#11aa22",
    "hashless color from FormColorPicker must be normalized before setting CSS var"
);
const colorPost = fetchLog.find(
    (e) => e.method === "POST" && e.endpoint === "/saturnnodes/settings" && e.body?.pause_button_unpaused_color
);
assert.equal(colorPost?.body?.pause_button_unpaused_color, "#11aa22", "pause button color must POST normalized hex");

// 5. Per-screen DockSize preservation vs manual Settings slider edit
storageMap.set("Comfy.SaturnNodes.DockSize.1920x1080", JSON.stringify({ maxW: 400, maxH: 300 }));
window.__saturnDockSyncingSize = true;
app.ui.settings.setSettingValue("SaturnNodes.👁️ Live Preview.02a_FloatingDockMaxWidth", 400);
window.__saturnDockSyncingSize = false;
assert.ok(
    storageMap.has("Comfy.SaturnNodes.DockSize.1920x1080"),
    "slider onChange must NOT delete per-screen DockSize when __saturnDockSyncingSize is true"
);

app.ui.settings.setSettingValue("SaturnNodes.👁️ Live Preview.02a_FloatingDockMaxWidth", 500);
assert.equal(
    storageMap.has("Comfy.SaturnNodes.DockSize.1920x1080"),
    false,
    "manual slider change in Settings must clear per-screen DockSize override"
);

// 6. Verify no legacy Comfy.Settings.* keys were written to localStorage
for (const key of storageMap.keys()) {
    assert.ok(!key.startsWith("Comfy.Settings."), `must not write legacy Comfy.Settings.* key: ${key}`);
}

console.log("queue height & settings DOM regression test passed");
