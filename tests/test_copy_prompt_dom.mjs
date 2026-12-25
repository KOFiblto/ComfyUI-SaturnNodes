import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    FakeMutationObserver,
    createDocument,
    createWindow,
    stripImports,
} from "./fake_dom.mjs";
import { apiUrl, getBoolSetting } from "../web/js/graph_utils.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const sourcePath = path.join(repoRoot, "web", "js", "copy_prompt.js");

const document = createDocument();
const window = createWindow(document);

const extension = { name: "", beforeRegisterNodeDef: null };
const app = {
    registerExtension(candidate) {
        extension.name = candidate.name;
        extension.beforeRegisterNodeDef = candidate.beforeRegisterNodeDef;
    },
    extensionManager: {
        setting: { get: () => true },
        toast: { add() {} },
    },
    ui: { settings: { get: () => undefined, getSettingValue: () => undefined } },
    graph: { setDirtyCanvas() {} },
};

let source = stripImports(fs.readFileSync(sourcePath, "utf8"));
source += `
globalThis.__copyTest = {
    registerAssetInteraction,
    getActiveImageSrc,
    injectCopyPromptNextToDownload,
    setCopyImagePrompt: (fn) => { copyImagePrompt = fn; },
    getLastCard: () => lastInteractedAssetCard,
};
`;

const copied = [];
const context = vm.createContext({
    console,
    document,
    window,
    navigator: {},
    app,
    api: { addEventListener() {}, fetchApi: async () => null },
    apiUrl,
    getBoolSetting,
    MutationObserver: FakeMutationObserver,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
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
    Node: { ELEMENT_NODE: 1 },
    MouseEvent: class MouseEvent {
        constructor(type, init = {}) {
            this.type = type;
            this.bubbles = !!init.bubbles;
            this.cancelable = !!init.cancelable;
        }
    },
});
vm.runInContext(source, context, { filename: sourcePath });

assert.equal(typeof extension.beforeRegisterNodeDef, "function", "copy prompt extension must register");

const {
    registerAssetInteraction,
    getActiveImageSrc,
    injectCopyPromptNextToDownload,
    setCopyImagePrompt,
    getLastCard,
} = context.__copyTest;

setCopyImagePrompt(async src => {
    copied.push(src);
    return true;
});

function makeCard(assetId, src) {
    const card = document.createElement("div");
    card.setAttribute("data-asset-id", assetId);
    const img = document.createElement("img");
    img.src = src;
    card.appendChild(img);
    document.body.appendChild(card);
    return { card, img };
}

// 1. A fresh interaction resolves the current asset.
const first = makeCard("asset-1", "a.png");
registerAssetInteraction(first.img);
assert.equal(getActiveImageSrc(), "a.png", "fresh card interaction must resolve its image");

// 2. The virtual grid recycles the same element for another asset. The stale
//    pointer must not silently copy the new asset.
first.card.setAttribute("data-asset-id", "asset-2");
first.img.src = "b.png";
assert.equal(getActiveImageSrc(), null, "recycled card must not resolve a different asset");
assert.equal(getLastCard(), null, "recycled card must be discarded");

// 3. A detached card is discarded as well.
registerAssetInteraction(first.img);
first.card.remove();
assert.equal(getActiveImageSrc(), null, "detached card must not resolve an image");
assert.equal(getLastCard(), null, "detached card must be cleared");

// 4. Modern asset card hover bar (locale-independent Lucide download icon):
//    the injected button must resolve the live image when the virtual grid
//    recycles the card for another asset.
const modern = makeCard("asset-3", "c.png");
const bar = document.createElement("div");
const downloadBtn = document.createElement("button");
downloadBtn.setAttribute("aria-label", "Herunterladen"); // non-English locale
const downloadIcon = document.createElement("i");
downloadIcon.className = "icon-[lucide--download] size-4";
downloadBtn.appendChild(downloadIcon);
bar.appendChild(downloadBtn);
modern.card.appendChild(bar);

injectCopyPromptNextToDownload(downloadBtn);
const copyBtn = bar.querySelector(".saturnnodes-hover-copy");
assert.ok(copyBtn, "card with non-English Lucide download button must receive a copy button");

await copyBtn.onclick({ preventDefault() {}, stopPropagation() {} });
assert.deepEqual(copied, ["c.png"], "copy button must copy the displayed image");

// Recycle the same card for another asset; clicking must copy the new image.
modern.card.setAttribute("data-asset-id", "asset-4");
modern.img.src = "d.png";
await copyBtn.onclick({ preventDefault() {}, stopPropagation() {} });
assert.deepEqual(copied, ["c.png", "d.png"], "recycled card copy button must resolve the live image");

// 5. Re-injecting for the same card must not duplicate the button.
injectCopyPromptNextToDownload(downloadBtn);
assert.equal(bar.querySelectorAll(".saturnnodes-hover-copy").length, 1, "same card must keep exactly one copy button");

console.log("copy prompt DOM regression test passed");
