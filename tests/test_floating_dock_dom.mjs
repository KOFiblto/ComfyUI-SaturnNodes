import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apiUrl, getScreenProfileKey, getSettingValue } from "../web/js/graph_utils.js";
import {
    FakeMutationObserver,
    createDocument,
    createWindow,
    stripImports,
} from "./fake_dom.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const sourcePath = path.join(repoRoot, "web", "floating_latent_dock.js");

const document = createDocument();
const window = createWindow(document);

const extension = { name: "", setup: null };
const app = {
    registerExtension(candidate) {
        extension.name = candidate.name;
        extension.setup = candidate.setup;
    },
    ui: { settings: { get: () => undefined, getSettingValue: () => undefined } },
    graph: { setDirtyCanvas() {} },
};

let source = stripImports(fs.readFileSync(sourcePath, "utf8"));
source += "\nglobalThis.__dockTest = { FloatingLatentDock };\n";

const previewManagerPath = path.join(repoRoot, "web", "js", "preview_manager.js");
let previewManagerSource = stripImports(fs.readFileSync(previewManagerPath, "utf8"))
    .replace(/export const PreviewManager\s*=\s*new PreviewManagerClass\(\);/, "globalThis.__previewManagerTest = { PreviewManagerClass, PreviewManager: new PreviewManagerClass() };");

const createdImages = [];
class FakeImage {
    constructor() {
        this.onload = null;
        this.onerror = null;
        this.onabort = null;
        this._src = "";
        this.naturalWidth = 1024;
        this.naturalHeight = 768;
        this.width = 1024;
        this.height = 768;
        createdImages.push(this);
    }
    get src() { return this._src; }
    set src(val) { this._src = String(val || ""); }
}

const revokedUrls = [];
let blobSeq = 0;
const fakeURL = {
    createObjectURL: () => `blob:http://127.0.0.1:8188/fake-${++blobSeq}`,
    revokeObjectURL: (u) => { revokedUrls.push(String(u)); },
};

let storageMap = new Map();
const localStorageMock = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(String(k), String(v)); },
    removeItem: (k) => { storageMap.delete(String(k)); },
};

const context = vm.createContext({
    console,
    document,
    window,
    app,
    api: {
        addEventListener() {},
        apiURL: (p) => (String(p).startsWith("/api") ? p : `/api${p}`),
        fetchApi: async () => null,
    },
    apiUrl,
    getScreenProfileKey: () => "1920x1080",
    getSettingValue,
    Image: FakeImage,
    URL: fakeURL,
    URLSearchParams,
    Blob: class FakeBlob {},
    encodeURIComponent,
    localStorage: localStorageMock,
    MutationObserver: FakeMutationObserver,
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
    isNaN,
    Infinity,
});
vm.runInContext(previewManagerSource, context, { filename: previewManagerPath });
context.PreviewManager = context.__previewManagerTest.PreviewManager;
vm.runInContext(source, context, { filename: sourcePath });

assert.equal(typeof extension.setup, "function", "floating dock extension must register");
const { FloatingLatentDock } = context.__dockTest;

const dock = {
    dockEl: document.createElement("div"),
    btnEl: null,
    updates: 0,
    requestPositionUpdate() {
        this.updates++;
    },
};
document.body.appendChild(dock.dockEl);

// 1. No minimap and no toolbar: dock sits at the fallback offset.
FloatingLatentDock.prototype.updatePosition.call(dock);
assert.equal(dock.dockEl.style.bottom, "54px", "fallback dock offset");

// 2. A minimap mounted deep in the tree moves the dock above it.
const minimap = document.createElement("div");
minimap.className = "minimap-main-container";
minimap.setRect({ top: 700, height: 150, bottom: 850 });
minimap.offsetParent = {};
document.body.appendChild(minimap);

FloatingLatentDock.prototype.updatePosition.call(dock);
assert.equal(dock.dockEl.style.bottom, "208px", "dock must sit 8px above the minimap");

// 3. The observer must react to a deep minimap insertion/removal, not only to
//    direct children of <body>.
FloatingLatentDock.prototype.setupPositionObserver.call(dock);
const observer = FakeMutationObserver.instances.find(
    item => item.options?.childList && item.options?.subtree
);
assert.ok(observer, "dock observer must watch the whole subtree");

observer.emit([{
    type: "childList",
    target: document.body,
    addedNodes: [minimap],
    removedNodes: [],
}]);
assert.equal(dock.updates, 1, "minimap insertion must request a position update");

observer.emit([{
    type: "childList",
    target: document.body,
    addedNodes: [document.createElement("div")],
    removedNodes: [],
}]);
assert.equal(dock.updates, 1, "unrelated DOM insertions must not request updates");

observer.emit([{
    type: "childList",
    target: document.body,
    addedNodes: [],
    removedNodes: [minimap],
}]);
assert.equal(dock.updates, 2, "minimap removal must request a position update");

// 4. Removing the minimap restores the toolbar-based offset.
minimap.remove();
const toolbar = document.createElement("div");
toolbar.setAttribute("role", "toolbar");
toolbar.setAttribute("aria-label", "Canvas Toolbar");
toolbar.setRect({ top: 820, height: 40, bottom: 860 });
document.body.appendChild(toolbar);

FloatingLatentDock.prototype.updatePosition.call(dock);
assert.equal(dock.dockEl.style.bottom, "88px", "dock must sit 8px above the canvas toolbar");

// 5. Idle dock modes: Auto-Hide and View Image start hidden and only show
//    once a fresh latent arrives; Keep Dock Visible always shows. View Image
//    additionally stays up when a decoded final image is displayed.
let apiHandlers = {};
const makeModeDock = (mode, { showIntermediate = false } = {}) => {
    const dockEl = document.createElement("div");
    dockEl.classList.add("saturn-dock-hidden");
    const settings = {
        "03_DockModeWhenIdle": mode,
        "01_EnableFloatingDock": true,
        "04_ShowIntermediateDecodedImages": showIntermediate,
    };
    return {
        dockEl,
        btnEl: null,
        isVisible: true,
        isGenerating: false,
        idleHidden: true,
        runSawLatent: false,
        displayedFinalImage: false,
        pendingFinalImage: false,
        pendingFinalCandidate: null,
        runAborted: false,
        statusBadge: null,
        lightboxEl: null,
        getSetting(id, fallback) {
            const key = Object.keys(settings).find(name => id.includes(name));
            return key ? settings[key] : fallback;
        },
        canvasEl: document.createElement("canvas"),
        titleTextEl: document.createElement("span"),
        currentImg: null,
        finalImageToken: 0,
        currentPromptId: null,
        runSawFinalImage: false,
        runGotSavedOutput: false,
        runLoadingFinalImage: false,
        runLoadingIsSavedOutput: false,
        runLoadingIsIntermediate: false,
        historyFetchAttempted: false,
        updateVisibility: FloatingLatentDock.prototype.updateVisibility,
        requestPositionUpdate() {},
        updatePosition() {},
        renderImageToDock(img) {
            this.renderedImg = img;
            return true;
        },
        applyDockMode: FloatingLatentDock.prototype.applyDockMode,
        getDockMode: FloatingLatentDock.prototype.getDockMode,
        getShowIntermediateDecoded: FloatingLatentDock.prototype.getShowIntermediateDecoded,
        pickBestOutputImage: FloatingLatentDock.prototype.pickBestOutputImage,
        extractImagesFromHistoryOutputs: FloatingLatentDock.prototype.extractImagesFromHistoryOutputs,
        onExecuted: FloatingLatentDock.prototype.onExecuted,
        onExecutionSuccess: FloatingLatentDock.prototype.onExecutionSuccess,
        fetchFinalImageFromHistory: FloatingLatentDock.prototype.fetchFinalImageFromHistory,
        _loadFinalImage: FloatingLatentDock.prototype._loadFinalImage,
        buildViewUrl: FloatingLatentDock.prototype.buildViewUrl,
        onNewPreview: FloatingLatentDock.prototype.onNewPreview,
    };
};
const registerHandlers = (target) => {
    apiHandlers = {};
    context.api.addEventListener = (name, callback) => {
        apiHandlers[name] = callback;
    };
    FloatingLatentDock.prototype.setupExecutionListeners.call(target);
};

const autoDock = makeModeDock("Auto-Hide");
autoDock.applyDockMode();
assert.ok(autoDock.dockEl.classList.contains("saturn-dock-hidden"), "Auto-Hide starts hidden");

registerHandlers(autoDock);
assert.equal(typeof apiHandlers.execution_start, "function", "execution_start handler must register");
assert.equal(typeof apiHandlers.executed, "function", "executed handler must register");

apiHandlers.execution_start();
assert.ok(
    autoDock.dockEl.classList.contains("saturn-dock-hidden"),
    "execution_start must keep Auto-Hide hidden until the first fresh latent"
);

// Simulate the first fresh latent of the run.
autoDock.runSawLatent = true;
autoDock.idleHidden = false;
autoDock.updateVisibility();
assert.ok(!autoDock.dockEl.classList.contains("saturn-dock-hidden"), "first latent reveals Auto-Hide");

apiHandlers.status({ detail: { exec_info: { queue_remaining: 0 } } });
assert.ok(autoDock.dockEl.classList.contains("saturn-dock-hidden"), "Auto-Hide hides when the queue finishes");

const keepDock = makeModeDock("Keep Dock Visible");
keepDock.applyDockMode();
assert.ok(!keepDock.dockEl.classList.contains("saturn-dock-hidden"), "Keep Dock Visible starts shown");
registerHandlers(keepDock);
apiHandlers.execution_start();
assert.ok(!keepDock.dockEl.classList.contains("saturn-dock-hidden"), "Keep Dock Visible never auto-hides");

const viewDock = makeModeDock("View Image");
viewDock.applyDockMode();
assert.ok(viewDock.dockEl.classList.contains("saturn-dock-hidden"), "View Image starts hidden");

viewDock.displayedFinalImage = true;
viewDock.isGenerating = false;
viewDock.applyDockMode();
assert.ok(!viewDock.dockEl.classList.contains("saturn-dock-hidden"), "View Image shows a decoded final image while idle");

viewDock.displayedFinalImage = false;
viewDock.idleHidden = true;
viewDock.isGenerating = false;
viewDock.updateVisibility();
registerHandlers(viewDock);
apiHandlers.execution_start();
assert.ok(
    viewDock.dockEl.classList.contains("saturn-dock-hidden"),
    "View Image stays hidden until the next run's first latent when no final image is shown"
);

// 6. Locale-independent toolbar detection via [data-testid="toggle-minimap-button"]
toolbar.remove();
const i18nToolbar = document.createElement("div");
i18nToolbar.setAttribute("role", "toolbar");
i18nToolbar.setAttribute("aria-label", "Barra de herramientas del lienzo");
i18nToolbar.setRect({ top: 810, height: 40, bottom: 850 });
const minimapToggleBtn = document.createElement("button");
minimapToggleBtn.setAttribute("data-testid", "toggle-minimap-button");
i18nToolbar.appendChild(minimapToggleBtn);
document.body.appendChild(i18nToolbar);

FloatingLatentDock.prototype.updatePosition.call(dock);
assert.equal(dock.dockEl.style.bottom, "98px", "dock must find non-English toolbar via toggle-minimap-button");

const btnDock = {
    btnEl: null,
    isVisible: true,
    dockEl: document.createElement("div"),
    getSetting: () => true,
    createToolbarButton: FloatingLatentDock.prototype.createToolbarButton,
    updateVisibility: FloatingLatentDock.prototype.updateVisibility,
    updatePosition() {},
    requestPositionUpdate() {},
};
FloatingLatentDock.prototype.injectToolbarButtonLoop.call(btnDock);
assert.ok(btnDock.btnEl, "toolbar button must be created and injected");
assert.equal(btnDock.btnEl.parentElement, i18nToolbar, "button must attach to localized toolbar");
assert.ok(!btnDock.btnEl.className.includes("bg-comfy-menu-bg"), "must not use missing bg-comfy-menu-bg class");
assert.ok(!btnDock.btnEl.className.includes("text-text-primary"), "must not use missing text-text-primary class");

// 7. Per-screen DockSize preservation during persistMaxSize() (sync & async setSettingValue)
storageMap.clear();
const syncFlagsSeen = [];
const persistedValues = [];
app.ui.settings.setSettingValue = (id, val) => {
    syncFlagsSeen.push(Boolean(window.__saturnDockSyncingSize));
    persistedValues.push([id, val]);
    // Simulate saturnnodes_settings.js slider onChange behavior
    if (!window.__saturnDockSyncingSize) {
        localStorageMock.removeItem("Comfy.SaturnNodes.DockSize.1920x1080");
    }
};
const sizeDock = {
    getScreenProfileKey: FloatingLatentDock.prototype.getScreenProfileKey,
    persistMaxSize: FloatingLatentDock.prototype.persistMaxSize,
};
sizeDock.persistMaxSize(420, 360);
assert.deepEqual(syncFlagsSeen, [true, true], "sync flag must be true while setSettingValue notifies onChange");
assert.equal(window.__saturnDockSyncingSize, false, "sync flag must reset after sync setSettingValue");
assert.equal(
    localStorageMock.getItem("Comfy.SaturnNodes.DockSize.1920x1080"),
    JSON.stringify({ maxW: 420, maxH: 360 }),
    "per-screen DockSize must survive persistMaxSize()"
);
for (const key of storageMap.keys()) {
    assert.ok(!key.startsWith("Comfy.Settings."), `must not write legacy Comfy.Settings.* key: ${key}`);
}

// Async setSettingValue test
storageMap.clear();
let asyncFlagInOnChange = null;
app.ui.settings.setSettingValue = (id, val) => new Promise((resolve) => {
    setTimeout(() => {
        asyncFlagInOnChange = Boolean(window.__saturnDockSyncingSize);
        if (!window.__saturnDockSyncingSize) {
            localStorageMock.removeItem("Comfy.SaturnNodes.DockSize.1920x1080");
        }
        resolve();
    }, 5);
});
sizeDock.persistMaxSize(512, 384);
assert.equal(window.__saturnDockSyncingSize, true, "sync flag stays true while async setSettingValue is pending");
await new Promise((r) => setTimeout(r, 25));
assert.equal(asyncFlagInOnChange, true, "sync flag must stay true until async setSettingValue finishes");
assert.equal(window.__saturnDockSyncingSize, false, "sync flag must reset after async setSettingValue settles");
assert.equal(
    localStorageMock.getItem("Comfy.SaturnNodes.DockSize.1920x1080"),
    JSON.stringify({ maxW: 512, maxH: 384 }),
    "per-screen DockSize must survive async persistMaxSize()"
);

// 8. Item 3: View Image mode grabs final image from Image Saver / subgraph,
//    normalizes Windows subfolder slashes, rejects temp downgrade & late latent,
//    and falls back to /history/{prompt_id} on execution_success.
createdImages.length = 0;
const sgDock = makeModeDock("View Image");
sgDock.applyDockMode();
registerHandlers(sgDock);
assert.equal(typeof apiHandlers.execution_success, "function", "execution_success handler must register");

// 8a. Subgraph Image Saver ("5:34") with NO PreviewImage and NO prior latent:
//     default showIntermediate=false defers loading until execution_success.
let historyCalls = 0;
context.api.fetchApi = async () => {
    historyCalls += 1;
    return { ok: true, async json() { return {}; } };
};
apiHandlers.execution_start({ detail: { prompt_id: "p-sg-1" } });
apiHandlers.executed({
    detail: {
        prompt_id: "p-sg-1",
        node: "5:34",
        display_node: "5:34",
        output: {
            images: [{ filename: "Krea2_001.png", subfolder: "krea2\\2026-12-27", type: "output" }],
        },
    },
});
assert.equal(createdImages.length, 0, "default mode must defer mid-run saved output until execution ends");
assert.ok(sgDock.pendingFinalCandidate, "saved output must be queued as pendingFinalCandidate");
apiHandlers.execution_success({ detail: { prompt_id: "p-sg-1" } });
assert.equal(historyCalls, 0, "flushing pendingFinalCandidate must skip unnecessary /history fetch");
assert.equal(createdImages.length, 1, "execution_success must flush subgraph Image Saver output");
assert.equal(
    createdImages[0].src,
    "/api/view?filename=Krea2_001.png&subfolder=krea2%2F2026-12-27&type=output",
    "buildViewUrl must normalize backslashes and use /api prefix"
);
createdImages[0].onload();
apiHandlers.status({ detail: { exec_info: { queue_remaining: 0 } } });
assert.equal(sgDock.displayedFinalImage, true, "dock must mark final image displayed");
assert.equal(sgDock.runSawFinalImage, true, "dock must mark current run final image received");
assert.equal(sgDock.titleTextEl.textContent, "Final Image", "title must switch to Final Image");
assert.ok(!sgDock.dockEl.classList.contains("saturn-dock-hidden"), "dock must appear even with no prior latent");

// 8b. A subsequent temp preview from the same run must NOT overwrite saved output
apiHandlers.executed({
    detail: {
        prompt_id: "p-sg-1",
        node: "6",
        output: { images: [{ filename: "ComfyUI_temp_001.png", subfolder: "", type: "temp" }] },
    },
});
assert.equal(createdImages.length, 1, "temp preview must not overwrite saved output from same run");

// 8c. A late-arriving latent preview after execution ended must NOT overwrite Final Image
const staleLatent = { naturalWidth: 512, naturalHeight: 512, src: "blob:stale" };
sgDock.onNewPreview(staleLatent, "25");
assert.equal(sgDock.currentImg, createdImages[0], "late latent must not replace Final Image in View Image mode");
assert.equal(sgDock.displayedFinalImage, true, "displayedFinalImage must remain true");

// 8d. Run 2 starts while Run 1's image is still shown; executed has no images,
//     so execution_success must fall back to /history/{prompt_id}.
let historyRequestedPath = null;
context.api.fetchApi = async (reqPath) => {
    historyRequestedPath = reqPath;
    return {
        ok: true,
        async json() {
            return {
                "p-sg-2": {
                    outputs: {
                        "6:34": {
                            images: [{ filename: "Krea2_002.png", subfolder: "krea2/2026-12-27", type: "output" }],
                        },
                    },
                },
            };
        },
    };
};
createdImages.length = 0;
apiHandlers.execution_start({ detail: { prompt_id: "p-sg-2" } });
assert.equal(sgDock.runSawFinalImage, false, "new run must reset runSawFinalImage even while old final image stays visible");
apiHandlers.executed({ detail: { prompt_id: "p-sg-2", node: "6:34", output: {} } });
assert.equal(createdImages.length, 0, "empty executed output must not load an image");
apiHandlers.execution_success({ detail: { prompt_id: "p-sg-2" } });
await new Promise((r) => setTimeout(r, 10));
assert.equal(historyRequestedPath, "/history/p-sg-2", "execution_success must query /history/{prompt_id} fallback");
assert.equal(createdImages.length, 1, "history fallback must load subgraph output image");
assert.ok(createdImages[0].src.includes("Krea2_002.png"), "history fallback must load Run 2 output image");
createdImages[0].onload();
assert.equal(sgDock.currentImg, createdImages[0], "Run 2 final image must replace Run 1 image");

// 8e. execution_success with empty history clears pendingFinalImage and hides dock cleanly
context.api.fetchApi = async () => ({
    ok: true,
    async json() { return { "p-sg-3": { outputs: {} } }; },
});
apiHandlers.execution_start({ detail: { prompt_id: "p-sg-3" } });
sgDock.pendingFinalImage = true;
apiHandlers.execution_success({ detail: { prompt_id: "p-sg-3" } });
await new Promise((r) => setTimeout(r, 10));
assert.equal(sgDock.pendingFinalImage, false, "empty history must clear pendingFinalImage so dock does not stick");
assert.equal(sgDock.displayedFinalImage, false, "empty history must clear displayedFinalImage");
assert.equal(sgDock.idleHidden, true, "empty history must hide dock cleanly");

// 8f. Default (showIntermediate=false) multi-stage workflow:
//     ignores temp PreviewImage, defers stage-1 output, overwrites with stage-2 output,
//     and flushes ONLY stage-2 final output on execution_success.
createdImages.length = 0;
let multiStageHistoryCalls = 0;
context.api.fetchApi = async () => {
    multiStageHistoryCalls += 1;
    return { ok: true, async json() { return {}; } };
};
const defDock = makeModeDock("View Image", { showIntermediate: false });
defDock.applyDockMode();
registerHandlers(defDock);
apiHandlers.execution_start({ detail: { prompt_id: "p-multi-1" } });
const liveLatent1 = { naturalWidth: 512, naturalHeight: 512, src: "blob:live-1" };
defDock.onNewPreview(liveLatent1, "10");
assert.equal(defDock.currentImg, liveLatent1, "stage-1 live latent displayed");
apiHandlers.executed({
    detail: {
        prompt_id: "p-multi-1",
        node: "7",
        output: { images: [{ filename: "Preview_temp_1.png", subfolder: "", type: "temp" }] },
    },
});
assert.equal(createdImages.length, 0, "default mode must ignore temp PreviewImage mid-run");
assert.equal(defDock.pendingFinalCandidate, null, "temp preview must not set pendingFinalCandidate");
apiHandlers.executed({
    detail: {
        prompt_id: "p-multi-1",
        node: "12",
        output: { images: [{ filename: "Stage1_out.png", subfolder: "", type: "output" }] },
    },
});
assert.equal(createdImages.length, 0, "stage-1 saved output must be deferred while generating");
assert.equal(defDock.currentImg, liveLatent1, "live latent must stay visible during stage 1");
assert.equal(defDock.pendingFinalCandidate.filename, "Stage1_out.png", "stage-1 saved output recorded");
apiHandlers.executed({
    detail: {
        prompt_id: "p-multi-1",
        node: "24",
        output: { images: [{ filename: "Stage2_final.png", subfolder: "out", type: "output" }] },
    },
});
assert.equal(createdImages.length, 0, "stage-2 saved output must stay deferred while generating");
assert.equal(defDock.pendingFinalCandidate.filename, "Stage2_final.png", "stage-2 must overwrite pendingFinalCandidate");
apiHandlers.execution_success({ detail: { prompt_id: "p-multi-1" } });
assert.equal(multiStageHistoryCalls, 0, "flushing stage-2 candidate must not hit /history");
assert.equal(createdImages.length, 1, "only stage-2 final output should be loaded");
assert.ok(createdImages[0].src.includes("Stage2_final.png"), "must load Stage2_final.png");
createdImages[0].onload();
assert.equal(defDock.titleTextEl.textContent, "Final Image");
assert.equal(defDock.displayedFinalImage, true);
assert.equal(defDock.runSawFinalImage, true);

// 8g. Default (showIntermediate=false) temp-only run (no saved output in executed or /history):
//     must NOT display the temp image and must hide dock cleanly matching Assets pane.
createdImages.length = 0;
context.api.fetchApi = async () => ({
    ok: true,
    async json() {
        return {
            "p-temp-only": {
                outputs: {
                    "9": { images: [{ filename: "OnlyTemp_001.png", subfolder: "", type: "temp" }] },
                },
            },
        };
    },
});
const tempOnlyDock = makeModeDock("View Image", { showIntermediate: false });
tempOnlyDock.applyDockMode();
registerHandlers(tempOnlyDock);
apiHandlers.execution_start({ detail: { prompt_id: "p-temp-only" } });
tempOnlyDock.onNewPreview({ naturalWidth: 512, naturalHeight: 512, src: "blob:live-t" }, "10");
apiHandlers.executed({
    detail: {
        prompt_id: "p-temp-only",
        node: "9",
        output: { images: [{ filename: "OnlyTemp_001.png", subfolder: "", type: "temp" }] },
    },
});
apiHandlers.status({ detail: { exec_info: { queue_remaining: 0 } } });
apiHandlers.execution_success({ detail: { prompt_id: "p-temp-only" } });
await new Promise((r) => setTimeout(r, 10));
assert.equal(createdImages.length, 0, "temp-only run must never load temp image in default mode");
assert.equal(tempOnlyDock.idleHidden, true, "temp-only run must hide dock cleanly");
assert.equal(tempOnlyDock.displayedFinalImage, false, "temp-only run must leave displayedFinalImage=false");
assert.equal(tempOnlyDock.pendingFinalImage, false, "temp-only run must clear pendingFinalImage");
assert.ok(tempOnlyDock.dockEl.classList.contains("saturn-dock-hidden"), "dock element must be hidden");

// 8h. Interrupted run must NOT flush pendingFinalCandidate on status queue_remaining=0.
createdImages.length = 0;
const abortDock = makeModeDock("View Image", { showIntermediate: false });
abortDock.applyDockMode();
registerHandlers(abortDock);
apiHandlers.execution_start({ detail: { prompt_id: "p-abort" } });
apiHandlers.executed({
    detail: {
        prompt_id: "p-abort",
        node: "12",
        output: { images: [{ filename: "AbortedStage1.png", subfolder: "", type: "output" }] },
    },
});
apiHandlers.execution_interrupted({ detail: { prompt_id: "p-abort" } });
apiHandlers.status({ detail: { exec_info: { queue_remaining: 0 } } });
assert.equal(abortDock.runAborted, true, "execution_interrupted must mark runAborted");
assert.equal(createdImages.length, 0, "aborted run must not flush pendingFinalCandidate");

// 8i. Enabled (showIntermediate=true): mid-run temp/output displays immediately as "Decoded Preview",
//     subsequent stage latent replaces it via onNewPreview, and execution_success locks in final saved output.
createdImages.length = 0;
const intDock = makeModeDock("View Image", { showIntermediate: true });
intDock.applyDockMode();
registerHandlers(intDock);
apiHandlers.execution_start({ detail: { prompt_id: "p-int-1" } });
apiHandlers.executed({
    detail: {
        prompt_id: "p-int-1",
        node: "7",
        output: { images: [{ filename: "MidTemp_1.png", subfolder: "", type: "temp" }] },
    },
});
assert.equal(createdImages.length, 1, "showIntermediate=true must display mid-run temp preview immediately");
assert.ok(createdImages[0].src.includes("MidTemp_1.png"));
createdImages[0].onload();
assert.equal(intDock.titleTextEl.textContent, "Decoded Preview", "mid-run decoded title must be Decoded Preview");
assert.equal(intDock.runSawFinalImage, false, "intermediate decode must not lock runSawFinalImage");
assert.equal(intDock.displayedFinalImage, false, "intermediate decode must not mark displayedFinalImage");

const stage2Latent = { naturalWidth: 768, naturalHeight: 768, src: "blob:stage-2" };
intDock.onNewPreview(stage2Latent, "20");
assert.equal(intDock.currentImg, stage2Latent, "subsequent stage latent must replace intermediate preview");
assert.equal(intDock.titleTextEl.textContent, "Live Latent");

apiHandlers.executed({
    detail: {
        prompt_id: "p-int-1",
        node: "24",
        output: { images: [{ filename: "FinalSaved_1.png", subfolder: "out", type: "output" }] },
    },
});
assert.equal(createdImages.length, 2, "mid-run saved output must display immediately when showIntermediate=true");
createdImages[1].onload();
assert.equal(intDock.titleTextEl.textContent, "Decoded Preview", "still mid-run until execution ends");
assert.equal(intDock.runSawFinalImage, false);
assert.equal(intDock.pendingFinalCandidate.filename, "FinalSaved_1.png");

apiHandlers.execution_success({ detail: { prompt_id: "p-int-1" } });
assert.equal(createdImages.length, 3, "execution_success must flush and lock final saved output");
assert.ok(createdImages[2].src.includes("FinalSaved_1.png"));
createdImages[2].onload();
assert.equal(intDock.titleTextEl.textContent, "Final Image");
assert.equal(intDock.runSawFinalImage, true);
assert.equal(intDock.displayedFinalImage, true);

// 8j. Auto-Hide + showIntermediate=true shows mid-run Decoded Preview and hides after completion.
createdImages.length = 0;
const autoIntDock = makeModeDock("Auto-Hide", { showIntermediate: true });
autoIntDock.applyDockMode();
registerHandlers(autoIntDock);
apiHandlers.execution_start({ detail: { prompt_id: "p-autoint-1" } });
apiHandlers.executed({
    detail: {
        prompt_id: "p-autoint-1",
        node: "7",
        output: { images: [{ filename: "AutoMidTemp.png", subfolder: "", type: "temp" }] },
    },
});
assert.equal(createdImages.length, 1);
createdImages[0].onload();
assert.equal(autoIntDock.titleTextEl.textContent, "Decoded Preview");
assert.equal(autoIntDock.idleHidden, false, "Auto-Hide shows intermediate preview while generating");
assert.ok(!autoIntDock.dockEl.classList.contains("saturn-dock-hidden"));
apiHandlers.status({ detail: { exec_info: { queue_remaining: 0 } } });
assert.equal(autoIntDock.idleHidden, true, "Auto-Hide hides after completion");
assert.ok(autoIntDock.dockEl.classList.contains("saturn-dock-hidden"));

// 9. PreviewManager deferred URL.revokeObjectURL prevents ERR_FILE_NOT_FOUND race
revokedUrls.length = 0;
createdImages.length = 0;
const pm = new context.__previewManagerTest.PreviewManagerClass();
const fakeBlob = {};
pm.processBlob(fakeBlob, "1");
const firstImg = createdImages[0];
const firstUrl = firstImg.src;
firstImg.onload();
assert.equal(revokedUrls.length, 0, "first blob URL must stay alive");

pm.processBlob(fakeBlob, "1");
const secondImg = createdImages[1];
secondImg.onload();
assert.equal(
    revokedUrls.includes(firstUrl),
    false,
    "superseded blob URL must NOT be revoked synchronously on next frame"
);
assert.equal(pm._pendingRevokes.has(firstUrl), true, "superseded blob URL must be queued for deferred revocation");
for (const timer of pm._pendingRevokes.values()) clearTimeout(timer);
pm._pendingRevokes.clear();

console.log("floating dock DOM regression test passed");
