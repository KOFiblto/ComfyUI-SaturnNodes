import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getBoolSetting, getRootGraph, getSettingValue } from "../web/js/graph_utils.js";

// Regression coverage for the queue-path bleed reported in the LoRA loader
// audit follow-up:
//
//   Queue prompt 1, then queue prompt 2 while prompt 1 is still being
//   submitted, then edit the canvas. ComfyUI serializes prompt 2 only after
//   prompt 1's submission turn finishes, so without a click-time snapshot the
//   edited text/LoRA selection bleeds into prompt 2.
//
// The fake ComfyUI queue below mirrors the real `app.queuePrompt` loop: it
// pushes items, returns early while `processingQueue` is true, and calls
// `graphToPrompt()` freshly for every submitted item.

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const sourcePath = path.join(repoRoot, "web", "batch_queue.js");

class FakeStyleElement {
    constructor() {
        this.textContent = "";
        this.id = "";
        this.className = "";
        this.children = [];
        this._classes = new Set();
        this._attrs = new Map();
    }
    get classList() {
        const el = this;
        return {
            add(...names) { names.forEach(n => n && el._classes.add(String(n))); el.className = [...el._classes].join(" "); },
            remove(...names) { names.forEach(n => el._classes.delete(String(n))); el.className = [...el._classes].join(" "); },
            contains(name) { return el._classes.has(String(name)); },
        };
    }
    setAttribute(k, v) { this._attrs.set(String(k), String(v)); }
    getAttribute(k) { return this._attrs.get(String(k)) ?? null; }
    remove() {}
    appendChild(child) {
        this.children.push(child);
        return child;
    }
    querySelector(sel) {
        if (sel === ".saturnnodes-pill-text") {
            return this.children.find(c => c.className === "saturnnodes-pill-text") || null;
        }
        return null;
    }
    querySelectorAll() {
        return [];
    }
}

const docListeners = new Map();
const document = {
    body: new FakeStyleElement(),
    head: new FakeStyleElement(),
    getElementById(id) {
        const search = (node) => {
            if (node.id === id) return node;
            for (const c of node.children || []) {
                const found = search(c);
                if (found) return found;
            }
            return null;
        };
        return search(this.head) || search(this.body);
    },
    createElement() {
        return new FakeStyleElement();
    },
    querySelector() {
        return null;
    },
    querySelectorAll() {
        return [];
    },
    addEventListener(type, fn, capture) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push({ fn, capture: Boolean(capture) });
    },
    dispatchEvent(event) {
        for (const entry of docListeners.get(event.type) || []) {
            entry.fn(event);
        }
    },
};

const storage = new Map();
const localStorage = {
    getItem(key) {
        return storage.has(key) ? storage.get(key) : null;
    },
    setItem(key, value) {
        storage.set(key, String(value));
    },
};

class FakeMutationObserver {
    constructor(callback) {
        this.callback = callback;
    }
    observe() {}
    disconnect() {}
}

// --- Fake ComfyUI canvas + queue ---------------------------------------------

const canvas = { text: "", lora: "[]", seed: 1 };
const submissions = [];
const pendingResponses = [];
let graphToPromptCalls = 0;
let nextPromptId = 0;

async function graphToPrompt() {
    graphToPromptCalls++;
    // Read values synchronously, like the real serializer does.
    return {
        output: {
            "10": {
                inputs: {
                    text: canvas.text,
                    _selected_lora: canvas.lora,
                    seed: canvas.seed,
                },
            },
        },
        workflow: { nodes: [] },
    };
}

let tabSafeEnabled = false;
let lockSwitchEnabled = false;
const toastCalls = [];
let origQueuePromptCalls = 0;
const apiQueuePromptArgs = [];
async function apiQueuePrompt(number, prompt, options) {
    // Copy the prompt exactly as it will be sent to the server.
    submissions.push(JSON.parse(JSON.stringify(prompt)));
    apiQueuePromptArgs.push({ number, options });
    await new Promise(resolve => pendingResponses.push(resolve));
    nextPromptId++;
    return { prompt_id: `pid-${nextPromptId}` };
}

async function comfyQueuePrompt(number, batchCount = 1) {
    origQueuePromptCalls++;
    this.queueItems.push({ number, batchCount });
    if (this.processingQueue) return false;
    this.processingQueue = true;
    try {
        while (this.queueItems.length) {
            const item = this.queueItems.pop();
            for (let r = 0; r < item.batchCount; r++) {
                const prompt = await this.graphToPrompt(this.rootGraph);
                await api.queuePrompt(item.number, prompt);
            }
        }
    } finally {
        this.processingQueue = false;
    }
    return true;
}

const extension = { setup: null };
const app = {
    queuePrompt: comfyQueuePrompt,
    graphToPrompt,
    graph: { getNodeById: () => null },
    queueItems: [],
    processingQueue: false,
    extensionManager: {
        setting: {
            get: (id) => {
                if (id === "SaturnNodes.🎨 Batch Queue.03_TabSafeBatchSubmission") {
                    return tabSafeEnabled;
                }
                if (id === "SaturnNodes.🎨 Batch Queue.04_LockWorkflowSwitchDuringBatch") {
                    return lockSwitchEnabled;
                }
                if (id === "SaturnNodes.🎨 Batch Queue.01_QueueBatchStyle") {
                    return "line";
                }
                if (id === "SaturnNodes.🎨 Batch Queue.02_SnapshotGuard") {
                    return true;
                }
                return undefined;
            },
        },
        toast: {
            add: (msg) => toastCalls.push(msg),
        },
    },
    registerExtension(candidate) {
        extension.setup = candidate.setup;
    },
    setDirtyCanvas() {},
};

const api = {
    queuePrompt: apiQueuePrompt,
    fetchApi: async () => null,
    addEventListener() {},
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
    getBoolSetting,
    getRootGraph,
    getSettingValue,
    document,
    localStorage,
    MutationObserver: FakeMutationObserver,
    setTimeout: (callback) => setTimeout(callback, 0),
    clearTimeout,
    Date,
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

const flush = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
};
const resolveNext = async () => {
    const resolve = pendingResponses.shift();
    assert.ok(resolve, "expected a pending API submission");
    resolve();
    await flush();
};
const resetCanvas = (text, lora = "[]", seed = 1) => {
    canvas.text = text;
    canvas.lora = lora;
    canvas.seed = seed;
};
const promptText = index => submissions[index].output["10"].inputs.text;
const promptLora = index => submissions[index].output["10"].inputs._selected_lora;
const promptSeed = index => submissions[index].output["10"].inputs.seed;

// --- Scenario 1: queued prompt must keep the text/LoRA shown at click time ---

resetCanvas("prompt one text", '["LoRA_A.safetensors"]');
graphToPromptCalls = 0;

// First click starts submission immediately (no extra snapshot needed).
const first = app.queuePrompt(0, 1);
await flush();
assert.equal(app.processingQueue, true, "first submission must be in flight");
assert.equal(graphToPromptCalls, 1, "an idle click must not serialize twice");

// The user immediately clicks Queue again, then keeps editing the canvas
// while the first prompt is still being submitted.
const second = app.queuePrompt(0, 1);
assert.equal(
    graphToPromptCalls,
    2,
    "a queued click during an in-flight submission must snapshot the graph at click time"
);

canvas.text = "prompt two text";                 // edited after both clicks
canvas.lora = '["LoRA_B.safetensors"]';
canvas.seed = 2;

await resolveNext(); // finish prompt one
await resolveNext(); // finish prompt two
await Promise.all([first, second]);
await flush();

assert.equal(submissions.length, 2, "both queued prompts must be submitted");
assert.equal(promptText(0), "prompt one text");
assert.equal(promptLora(0), '["LoRA_A.safetensors"]');
assert.equal(
    promptText(1),
    "prompt one text",
    "canvas text edited after the click must not bleed into the queued prompt"
);
assert.equal(
    promptLora(1),
    '["LoRA_A.safetensors"]',
    "LoRA selection edited after the click must not bleed into the queued prompt"
);

// --- Scenario 2: a multi-item batch stays frozen at click time --------------

submissions.length = 0;
resetCanvas("batch base text", '["LoRA_C.safetensors"]', 3);
app.queueItems.length = 0;

const batch = app.queuePrompt(0, 3);
await flush(); // item 0 in flight

canvas.text = "edited mid batch";                 // must not leak into items 2/3
canvas.lora = '["LoRA_D.safetensors"]';
canvas.seed = 99;

await resolveNext(); // item 0
await resolveNext(); // item 1
await resolveNext(); // item 2
await batch;
await flush();

assert.equal(submissions.length, 3);
for (let i = 0; i < 3; i++) {
    assert.equal(promptText(i), "batch base text", `batch item ${i + 1} text must stay frozen`);
    assert.equal(
        promptLora(i),
        '["LoRA_C.safetensors"]',
        `batch item ${i + 1} LoRA must stay frozen`
    );
}

// --- Scenario 3: dynamic seeds still follow the live prompt -----------------

submissions.length = 0;
resetCanvas("blocker", "[]", 10);
const blocker = app.queuePrompt(0, 1);
await flush(); // blocker in flight so the next click has a submission backlog

resetCanvas("seed batch", "[]", 11);
const seeded = app.queuePrompt(0, 2);
await flush();
canvas.seed = 12; // simulates the seed widget randomizing before submission
await resolveNext(); // blocker
await resolveNext(); // seeded item 0
await resolveNext(); // seeded item 1
await blocker;
await seeded;
await flush();

assert.equal(submissions.length, 3);
assert.equal(promptSeed(1), 12, "item 0 must use the seed the live prompt queued");
assert.equal(promptSeed(2), 12, "item 1 must use the live seed after merging");
assert.equal(promptText(1), "seed batch");
assert.equal(promptText(2), "seed batch");

// --- Scenario 4: idle clicks keep serializing once and never double-queue ---

submissions.length = 0;
resetCanvas("solo", "[]", 20);
const solo = app.queuePrompt(0, 1);
await flush();
assert.equal(graphToPromptCalls > 0, true);
await resolveNext();
await solo;

assert.equal(submissions.length, 1);
assert.equal(promptText(0), "solo");

// --- Scenario 5: Tab-Safe Batch works with ComfyUI 1.61+ { intent } options -

tabSafeEnabled = true;
submissions.length = 0;
apiQueuePromptArgs.length = 0;
origQueuePromptCalls = 0;
resetCanvas("tab-safe prompt", '["LoRA_T.safetensors"]', 42);

const tabSafeRun = app.queuePrompt(0, 2, { intent: "run", workflowPath: "workflows/demo.json" });
await flush();

// Simulate user switching tabs / mutating canvas mid-submission
canvas.text = "other workflow tab";
canvas.lora = '["LoRA_OTHER.safetensors"]';

await resolveNext(); // item 0
await resolveNext(); // item 1
await tabSafeRun;
await flush();

assert.equal(origQueuePromptCalls, 0, "tab-safe batch with { intent } must submit directly instead of delegating");
assert.equal(submissions.length, 2, "tab-safe batch must submit all items from the frozen snapshot");
assert.equal(promptText(0), "tab-safe prompt");
assert.equal(promptText(1), "tab-safe prompt");
assert.equal(apiQueuePromptArgs[0]?.options?.workflowPath, "workflows/demo.json", "workflowPath option must be preserved");

// Partial-node queue ({ queueNodeIds: [...] }) must still delegate to native queuePrompt
submissions.length = 0;
origQueuePromptCalls = 0;
const partialRun = app.queuePrompt(0, 2, { intent: "run", queueNodeIds: ["10"] });
await flush();
await resolveNext();
await resolveNext();
await partialRun;
assert.equal(origQueuePromptCalls, 1, "partial queueNodeIds must delegate to native queuePrompt");

// --- Scenario 6: Live Batch Progress Pill & Tab-Switch Guard ----------------
const getPillText = () => {
    const pill = document.getElementById("saturnnodes-batch-progress-pill");
    return pill?.querySelector(".saturnnodes-pill-text")?.textContent || "";
};
const getPill = () => document.getElementById("saturnnodes-batch-progress-pill");

// 6a. Tab-safe mode shows live progress and marks safe to switch
tabSafeEnabled = true;
lockSwitchEnabled = true;
submissions.length = 0;
toastCalls.length = 0;
const tsProgressRun = app.queuePrompt(0, 2, { intent: "run" });
await flush();
assert.ok(getPillText().includes("0 / 2"), `expected initial progress, got: ${getPillText()}`);
assert.ok(getPillText().includes("tab-safe"), `expected tab-safe label, got: ${getPillText()}`);

// Tab clicks must NOT be blocked when tab-safe mode is active
let tsPrevented = false;
document.dispatchEvent({
    type: "click",
    target: { closest: (sel) => sel.includes("workflow-tab") ? {} : null },
    preventDefault() { tsPrevented = true; },
    stopPropagation() {},
    stopImmediatePropagation() {},
});
assert.equal(tsPrevented, false, "tab click must NOT be blocked during tab-safe batch");

await resolveNext();
assert.ok(getPillText().includes("1 / 2"), `expected 1 / 2 progress, got: ${getPillText()}`);
await resolveNext();
await tsProgressRun;
await flush();
assert.ok(getPillText().includes("Batch queued (2/2)"), `expected completion text, got: ${getPillText()}`);
assert.ok(getPillText().includes("safe to switch"), `expected safe-to-switch text, got: ${getPillText()}`);
assert.ok(getPill().classList.contains("saturnnodes-pill-safe"), "completed pill should use safe style");

// 6b. Native mode (Tab-Safe OFF) warns "wait before switching" & optional lock blocks tab click
tabSafeEnabled = false;
lockSwitchEnabled = true;
submissions.length = 0;
toastCalls.length = 0;
const nativeProgressRun = app.queuePrompt(0, 2, { intent: "run" });
await flush();
assert.ok(getPillText().includes("wait before switching"), `expected native warning text, got: ${getPillText()}`);
assert.ok(getPill().classList.contains("saturnnodes-pill-warn"), "active native pill should use warn style");

let nativePrevented = false;
document.dispatchEvent({
    type: "click",
    target: { closest: (sel) => sel.includes("workflow-tab") ? {} : null },
    preventDefault() { nativePrevented = true; },
    stopPropagation() {},
    stopImmediatePropagation() {},
});
assert.equal(nativePrevented, true, "tab click must be blocked when LockWorkflowSwitchDuringBatch is enabled during native batch");
assert.equal(toastCalls.length, 1, "blocked tab click must show a warning toast");

await resolveNext();
assert.ok(getPillText().includes("1 / 2"), `expected native 1 / 2 progress, got: ${getPillText()}`);
await resolveNext();
await nativeProgressRun;
await flush();
assert.ok(getPillText().includes("Batch queued (2/2) — safe to switch"), `expected native done text, got: ${getPillText()}`);

// Once idle, tab clicks must NOT be blocked
let idlePrevented = false;
document.dispatchEvent({
    type: "click",
    target: { closest: (sel) => sel.includes("workflow-tab") ? {} : null },
    preventDefault() { idlePrevented = true; },
    stopPropagation() {},
    stopImmediatePropagation() {},
});
assert.equal(idlePrevented, false, "tab click must NOT be blocked when idle");

// 6c. Subgraph Map-based seed stepping in Tab-Safe mode
tabSafeEnabled = true;
submissions.length = 0;
const sgUuid = "sg-uuid-sampler";
const origGraph = app.graph;
const origGraphToPrompt = app.graphToPrompt;
app.graph = {
    _nodes: [{ id: 5, type: sgUuid, widgets: [] }],
    subgraphs: new Map([
        [sgUuid, {
            _nodes: [{
                id: 34,
                type: "KSampler",
                widgets: [
                    { name: "seed", value: 100 },
                    { name: "control_after_generate", value: "increment" },
                ],
            }],
        }],
    ]),
    getNodeById: () => null,
};
app.graphToPrompt = async () => ({
    output: {
        "5:34": { inputs: { seed: 100 } },
    },
    workflow: { nodes: [] },
});
const sgBatch = app.queuePrompt(0, 3, { intent: "run" });
await flush();
await resolveNext();
await resolveNext();
await resolveNext();
await sgBatch;
await flush();
assert.equal(submissions[0].output["5:34"].inputs.seed, 100, "subgraph seed step 0 must stay 100");
assert.equal(submissions[1].output["5:34"].inputs.seed, 101, "subgraph seed step 1 must increment to 101");
assert.equal(submissions[2].output["5:34"].inputs.seed, 102, "subgraph seed step 2 must increment to 102");
app.graph = origGraph;
app.graphToPrompt = origGraphToPrompt;

// 6d. Error path updates pill to stopped state
const origApiQP = api.queuePrompt;
api.queuePrompt = async () => { throw new Error("Server busy"); };
const errRun = app.queuePrompt(0, 2, { intent: "run" });
await flush();
await errRun;
await flush();
assert.ok(getPillText().includes("Batch stopped (0/2)"), `expected stopped pill text, got: ${getPillText()}`);
assert.ok(getPill().classList.contains("saturnnodes-pill-error"), "error pill should use error style");
api.queuePrompt = origApiQP;

console.log("batch queue click-time snapshot DOM test passed");
