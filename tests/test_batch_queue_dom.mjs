import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const sourcePath = path.join(repoRoot, "web", "batch_queue.js");

class FakeClassList {
    constructor(el) {
        this._el = el;
    }
    _set() {
        return new Set(String(this._el.className || "").split(/\s+/).filter(Boolean));
    }
    _write(set) {
        this._el.className = [...set].join(" ");
    }
    add(...names) {
        const s = this._set();
        for (const n of names) if (n) s.add(n);
        this._write(s);
    }
    remove(...names) {
        const s = this._set();
        for (const n of names) s.delete(n);
        this._write(s);
    }
    contains(name) {
        return this._set().has(name);
    }
}

class FakeElement {
    constructor(tagName) {
        this.tagName = String(tagName).toUpperCase();
        this.nodeType = 1;
        this.attributes = new Map();
        this.children = [];
        this.parentNode = null;
        this.className = "";
        this.classList = new FakeClassList(this);
        this.id = "";
        this.innerHTML = "";
        this.textContent = "";
        this.title = "";
        this.src = "";
        this.style = {
            _props: new Map(),
            setProperty(k, v) { this._props.set(k, v); },
            removeProperty(k) { this._props.delete(k); },
            getPropertyValue(k) { return this._props.get(k) || ""; },
        };
        this.dataset = {};
    }

    get parentElement() {
        return this.parentNode;
    }

    setAttribute(name, value) {
        this.attributes.set(String(name), String(value));
    }

    getAttribute(name) {
        return this.attributes.has(String(name)) ? this.attributes.get(String(name)) : null;
    }

    removeAttribute(name) {
        this.attributes.delete(String(name));
    }

    appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
    }

    remove() {
        if (!this.parentNode) return;
        const index = this.parentNode.children.indexOf(this);
        if (index >= 0) this.parentNode.children.splice(index, 1);
        this.parentNode = null;
    }

    querySelectorAll(selector) {
        const out = [];
        const walk = (node) => {
            for (const child of node.children) {
                if (child.matches(selector)) out.push(child);
                walk(child);
            }
        };
        walk(this);
        return out;
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    matches(selector) {
        return String(selector).split(",").some(rawPart => {
            const part = rawPart.trim();
            if (!part) return false;
            if (part === "[data-job-id]") return this.attributes.has("data-job-id");
            if (part === '[data-job-id].saturnnodes-batch-tinted') {
                return this.attributes.has("data-job-id") && this.classList.contains("saturnnodes-batch-tinted");
            }
            if (part === '[data-testid="job-assets-list"]') {
                return this.getAttribute("data-testid") === "job-assets-list";
            }
            if (part === '[data-testid="asset-card"]') {
                return this.getAttribute("data-testid") === "asset-card";
            }
            if (part === "div[data-virtual-grid-item]") {
                return this.tagName === "DIV" && this.attributes.has("data-virtual-grid-item");
            }
            if (part === "[data-asset-id]") return this.attributes.has("data-asset-id");
            if (part === '[data-saturnnodes-asset-media="1"]') {
                return this.getAttribute("data-saturnnodes-asset-media") === "1";
            }
            if (part === "[title]") return this.attributes.has("title");
            if (part === ".comfy-table") return this.classList.contains("comfy-table");
            if (part === ".asset-card") return this.classList.contains("asset-card");
            if (part === ".saturnnodes-batch-line-wrap") return this.classList.contains("saturnnodes-batch-line-wrap");
            if (part === ".saturnnodes-batch-counter") return this.classList.contains("saturnnodes-batch-counter");
            if (part === ".saturnnodes-asset-batch-badge") return this.classList.contains("saturnnodes-asset-batch-badge");
            if (part === ".saturnnodes-has-batch-counter") return this.classList.contains("saturnnodes-has-batch-counter");
            if (part === ".text-muted-foreground") return this.classList.contains("text-muted-foreground");
            if (part === "tr") return this.tagName === "TR";
            if (part === "div") return this.tagName === "DIV";
            if (part === "img") return this.tagName === "IMG";
            if (part === "video") return this.tagName === "VIDEO";
            if (part === "p") return this.tagName === "P";
            if (part === "span") return this.tagName === "SPAN";
            if (part === ".comfy-table tr[data-job-id]") {
                return this.tagName === "TR" && this.attributes.has("data-job-id");
            }
            return false;
        });
    }

    closest(selector) {
        let node = this;
        while (node) {
            if (node.matches?.(selector)) return node;
            node = node.parentNode;
        }
        return null;
    }
}

class FakeMutationObserver {
    constructor(callback) {
        this.callback = callback;
        this.target = null;
        this.options = null;
        FakeMutationObserver.instances.push(this);
    }

    observe(target, options) {
        this.target = target;
        this.options = options;
    }
}
FakeMutationObserver.instances = [];

let clock = 1_000_000;
let timerId = 0;
const timers = [];

function fakeSetTimeout(callback, delay = 0) {
    const timer = {
        id: ++timerId,
        at: clock + Math.max(0, Number(delay) || 0),
        callback,
    };
    timers.push(timer);
    return timer.id;
}

function fakeClearTimeout(id) {
    const index = timers.findIndex(timer => timer.id === id);
    if (index >= 0) timers.splice(index, 1);
}

function advance(ms) {
    const end = clock + Math.max(0, Number(ms) || 0);
    while (true) {
        let nextIndex = -1;
        for (let i = 0; i < timers.length; i++) {
            if (timers[i].at <= end && (nextIndex < 0 || timers[i].at < timers[nextIndex].at)) {
                nextIndex = i;
            }
        }
        if (nextIndex < 0) break;
        const [timer] = timers.splice(nextIndex, 1);
        clock = Math.max(clock, timer.at);
        timer.callback();
    }
    clock = end;
}

const queueRoot = new FakeElement("div");
queueRoot.setAttribute("data-testid", "job-assets-list");
const activeCard = new FakeElement("div");
activeCard.setAttribute("data-job-id", "pid-a");
const pendingCard = new FakeElement("div");
pendingCard.setAttribute("data-job-id", "pid-b");
queueRoot.appendChild(activeCard);
queueRoot.appendChild(pendingCard);

// Legacy v1 rows and Media Assets cards are inserted separately by the test.
const v1Rows = [];
const assetCards = [];

const document = {
    body: new FakeElement("body"),
    head: new FakeElement("head"),
    getElementById(id) {
        const find = node => {
            if (node.id === id) return node;
            for (const child of node.children) {
                const found = find(child);
                if (found) return found;
            }
            return null;
        };
        return find(this.body) || find(this.head);
    },
    createElement(tagName) {
        return new FakeElement(tagName);
    },
    querySelectorAll(selector) {
        if (selector.includes("data-virtual-grid-item")) {
            return [...assetCards];
        }
        if (selector.includes(".comfy-table")) {
            return [activeCard, pendingCard, ...v1Rows];
        }
        if (selector.includes("[data-job-id].saturnnodes-batch-tinted")) {
            return [activeCard, pendingCard, ...v1Rows].filter(el => el.classList.contains("saturnnodes-batch-tinted"));
        }
        if (selector.includes("[data-job-id]")) {
            return [activeCard, pendingCard];
        }
        if (selector === ".saturnnodes-batch-line-wrap" || selector === ".saturnnodes-batch-counter") {
            return this.body.querySelectorAll(selector);
        }
        return [];
    },
};
document.body.appendChild(queueRoot);

const storage = new Map();
const localStorage = {
    getItem(key) {
        return storage.has(key) ? storage.get(key) : null;
    },
    setItem(key, value) {
        storage.set(key, String(value));
    },
};

function batchInfo(promptId, batchId, color, itemIndex, batchCount = 2) {
    return {
        prompt_id: promptId,
        batchId,
        batchNumber: 1,
        batchCount,
        itemIndex,
        color,
        colorIndex: 0,
        queuedAt: clock,
    };
}

const oldBatch = "batch_old";
const newBatch = "batch_new";
storage.set(
    "saturnnodes_batch_queue_meta",
    JSON.stringify([
        batchInfo("pid-a", oldBatch, "#4ade80", 0, 1),
        batchInfo("pid-b", newBatch, "#fbbf24", 1, 2),
        batchInfo("pid-c", newBatch, "#fbbf24", 0, 2),
        batchInfo("pid-d", newBatch, "#fbbf24", 1, 2),
    ])
);

const extension = {
    name: "test",
    setup: null,
};
const settingOverrides = {
    "SaturnNodes.🎨 Batch Queue.01_QueueBatchStyle": "line",
    "SaturnNodes.🎨 Batch Queue.01a_AssetPaneBatchStyle": "colored",
    "SaturnNodes.🎨 Batch Queue.01b_BatchCounterLocation": "both",
};
const app = {
    queuePrompt: async () => true,
    extensionManager: {
        setting: {
            get: (id) => (id in settingOverrides ? settingOverrides[id] : true),
        },
    },
    registerExtension(candidate) {
        extension.name = candidate.name;
        extension.setup = candidate.setup;
    },
};
const apiEvents = new Map();
const api = {
    queuePrompt: async () => ({ prompt_id: "queued" }),
    fetchApi: async () => null,
    addEventListener(name, callback) {
        if (!apiEvents.has(name)) apiEvents.set(name, []);
        apiEvents.get(name).push(callback);
    },
};

const source = fs
    .readFileSync(sourcePath, "utf8")
    .replace(/^import .*$/gm, "")
    .replace(/export \{[^}]*\};?\s*$/m, "");

const context = vm.createContext({
    console,
    app,
    api,
    authenticatedFetch: async () => null,
    getBoolSetting: (targetApp, id, fallback = false) => {
        const val = targetApp?.extensionManager?.setting?.get?.(id);
        return val === undefined || val === null ? Boolean(fallback) : Boolean(val);
    },
    document,
    window: { location: { origin: "http://127.0.0.1:8188" }, addEventListener() {} },
    URL,
    localStorage,
    MutationObserver: FakeMutationObserver,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    Date: { now: () => clock },
    Math,
    JSON,
    String,
    Number,
    Object,
    Array,
    Map,
    Set,
    Promise,
    parseInt,
    isNaN,
    Infinity,
});
vm.runInContext(source, context, { filename: sourcePath });

assert.equal(typeof extension.setup, "function", "batch queue extension must register");
await extension.setup();
advance(100);

const activeLine = activeCard.querySelector(".saturnnodes-batch-line-wrap");
assert.ok(activeLine, "active card must have a batch line");
assert.match(activeLine.innerHTML, /#4ade80/, "initial active line must use its own batch color");

const observer = FakeMutationObserver.instances.find(
    item => item.options && item.options.attributes && item.options.attributeFilter?.includes("data-job-id")
);
assert.ok(observer, "queue observer must watch data-job-id attribute changes");

// Simulate Vue reusing the running card for the first item of the next batch.
// The old green SVG remains in the DOM until the attribute mutation is handled.
activeCard.setAttribute("data-job-id", "pid-c");
observer.callback([{ target: activeCard, type: "attributes", attributeName: "data-job-id" }]);
advance(100);

assert.match(
    activeCard.querySelector(".saturnnodes-batch-line-wrap").innerHTML,
    /#fbbf24/,
    "reused active card must repaint with the new batch color"
);
assert.doesNotMatch(
    activeCard.querySelector(".saturnnodes-batch-line-wrap").innerHTML,
    /#4ade80/,
    "stale batch color must not survive a data-job-id change"
);

// The new batch's pending item and active item must share the same color.
const pendingLine = pendingCard.querySelector(".saturnnodes-batch-line-wrap");
assert.ok(pendingLine, "pending card must have a batch line");
assert.match(pendingLine.innerHTML, /#fbbf24/, "pending item must use the new batch color");

// 4. Legacy v1: a table can be inserted with its rows already built, so the
//    mutation target is the new parent and the table only appears in addedNodes.
const table = new FakeElement("table");
table.className = "comfy-table";
const v1Row = new FakeElement("tr");
v1Row.setAttribute("data-job-id", "pid-d");
table.appendChild(v1Row);
const tableWrapper = new FakeElement("div");
document.body.appendChild(tableWrapper);
tableWrapper.appendChild(table);
v1Rows.push(v1Row);

observer.callback([{
    type: "childList",
    target: tableWrapper,
    addedNodes: [table],
    removedNodes: [],
}]);
advance(100);

const v1Line = v1Row.querySelector(".saturnnodes-batch-line-wrap");
assert.ok(v1Line, "a v1 table inserted with rows must get a batch line");
assert.match(v1Line.innerHTML, /#fbbf24/, "v1 row must use the batch color");

// 5. Duplicate data-job-id rows must not skew batch grouping or paint twice.
const duplicateRow = new FakeElement("tr");
duplicateRow.setAttribute("data-job-id", "pid-b");
// Simulate a line left over from an earlier render on the duplicate.
const staleDuplicateLine = new FakeElement("div");
staleDuplicateLine.className = "saturnnodes-batch-line-wrap";
duplicateRow.appendChild(staleDuplicateLine);
table.appendChild(duplicateRow);
v1Rows.push(duplicateRow);

observer.callback([{
    type: "childList",
    target: table,
    addedNodes: [duplicateRow],
    removedNodes: [],
}]);
advance(100);

assert.equal(
    duplicateRow.querySelector(".saturnnodes-batch-line-wrap"),
    null,
    "duplicate job row must be ignored"
);
assert.ok(
    pendingCard.querySelector(".saturnnodes-batch-line-wrap"),
    "the first occurrence of the job id keeps its batch line"
);

// 6. Independent Queue History / Asset Pane visualization & Batch Counter settings,
//    plus tinting of inner thumbnail/letterbox media wrappers on colored Asset cards.
const textCol = new FakeElement("div");
textCol.className = "flex flex-col";
const titleRow = new FakeElement("div");
titleRow.textContent = "In queue...";
const timeRow = new FakeElement("div");
timeRow.className = "text-muted-foreground";
timeRow.textContent = "03:10:58";
textCol.appendChild(titleRow);
textCol.appendChild(timeRow);
pendingCard.appendChild(textCol);

const assetCard = new FakeElement("div");
assetCard.setAttribute("data-virtual-grid-item", "");
const aspectWrap = new FakeElement("div");
aspectWrap.className = "relative aspect-square overflow-hidden";
const mutedWrap = new FakeElement("div");
mutedWrap.className = "relative size-full overflow-hidden rounded-sm bg-muted";
const imgEl = new FakeElement("img");
imgEl.src = "http://127.0.0.1:8188/api/view?filename=Krea2_batch_item.webp&subfolder=krea2/2026-12-29&type=output";
mutedWrap.appendChild(imgEl);
aspectWrap.appendChild(mutedWrap);
const assetTitle = new FakeElement("div");
assetTitle.textContent = "krea2/2026-12-29/Krea2_batch_item.webp";
assetCard.appendChild(aspectWrap);
assetCard.appendChild(assetTitle);
document.body.appendChild(assetCard);
assetCards.push(assetCard);

// Register output file for pid-b via executed WebSocket event
for (const cb of apiEvents.get("executed") || []) {
    cb({
        detail: {
            prompt_id: "pid-b",
            output: { images: [{ filename: "Krea2_batch_item.webp", subfolder: "krea2/2026-12-29", type: "output" }] },
        },
    });
}
advance(300);

// Queue=line, Assets=colored, Counter=both
assert.ok(pendingCard.querySelector(".saturnnodes-batch-line-wrap"), "queue uses line mode");
assert.equal(pendingCard.classList.contains("saturnnodes-batch-tinted"), false, "queue must not be tinted in line mode");
assert.ok(pendingCard.querySelector(".saturnnodes-batch-counter"), "queue shows counter when counter=both");
assert.equal(assetCard.classList.contains("saturnnodes-asset-tinted"), true, "asset card uses colored mode independently");
assert.equal(mutedWrap.getAttribute("data-saturnnodes-asset-media"), "1", "inner bg-muted thumbnail wrapper must be marked for batch tinting");
assert.equal(aspectWrap.getAttribute("data-saturnnodes-asset-media"), "1", "outer aspect-square wrapper must be marked for batch tinting");
assert.ok(assetCard.querySelector(".saturnnodes-asset-batch-badge"), "asset card shows counter pill when counter=both");

// Switch to Queue=colored, Assets=line, Counter=queue
settingOverrides["SaturnNodes.🎨 Batch Queue.01_QueueBatchStyle"] = "colored";
settingOverrides["SaturnNodes.🎨 Batch Queue.01a_AssetPaneBatchStyle"] = "line";
settingOverrides["SaturnNodes.🎨 Batch Queue.01b_BatchCounterLocation"] = "queue";
context.updateQueueBatchVisuals();

assert.equal(pendingCard.querySelector(".saturnnodes-batch-line-wrap"), null, "queue line removed in colored mode");
assert.equal(pendingCard.classList.contains("saturnnodes-batch-tinted"), true, "queue tinted in colored mode");
assert.ok(pendingCard.querySelector(".saturnnodes-batch-counter"), "queue counter visible when counter=queue");
assert.equal(assetCard.classList.contains("saturnnodes-asset-batch-line"), true, "asset card uses line mode");
assert.equal(assetCard.classList.contains("saturnnodes-asset-tinted"), false, "asset tint removed in line mode");
assert.equal(mutedWrap.getAttribute("data-saturnnodes-asset-media"), null, "media tint attribute removed in line mode");
assert.equal(assetCard.querySelector(".saturnnodes-asset-batch-badge"), null, "asset counter hidden when counter=queue");

// Switch to Queue=none, Assets=none, Counter=assets
settingOverrides["SaturnNodes.🎨 Batch Queue.01_QueueBatchStyle"] = "none";
settingOverrides["SaturnNodes.🎨 Batch Queue.01a_AssetPaneBatchStyle"] = "none";
settingOverrides["SaturnNodes.🎨 Batch Queue.01b_BatchCounterLocation"] = "assets";
context.updateQueueBatchVisuals();

assert.equal(pendingCard.classList.contains("saturnnodes-batch-tinted"), false, "queue tint removed when queue=none");
assert.equal(pendingCard.querySelector(".saturnnodes-batch-counter"), null, "queue counter hidden when counter=assets");
assert.equal(assetCard.classList.contains("saturnnodes-asset-batch-line"), false, "asset line removed when assets=none");
assert.ok(assetCard.querySelector(".saturnnodes-asset-batch-badge"), "asset counter still renders when counter=assets even if assets visual=none");

// Switch Counter=none
settingOverrides["SaturnNodes.🎨 Batch Queue.01b_BatchCounterLocation"] = "none";
context.updateQueueBatchVisuals();
assert.equal(assetCard.querySelector(".saturnnodes-asset-batch-badge"), null, "asset counter hidden when counter=none");

console.log("batch queue DOM regression test passed");
