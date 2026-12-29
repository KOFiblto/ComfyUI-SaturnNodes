import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripImports } from "./fake_dom.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const sourcePath = path.join(repoRoot, "web", "persistent_queue.js");

let clock = 0;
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

async function flush() {
    for (let i = 0; i < 5; i++) await Promise.resolve();
}

const apiEvents = new Map();
const fetchCalls = [];
let fetchImpl = async (url, options) => {
    fetchCalls.push({ url, options });
    return { ok: true };
};

const api = {
    clientId: "client-abc",
    addEventListener(name, callback) {
        if (!apiEvents.has(name)) apiEvents.set(name, []);
        apiEvents.get(name).push(callback);
    },
};

const extension = { name: "", setup: null };
const app = {
    registerExtension(candidate) {
        extension.name = candidate.name;
        extension.setup = candidate.setup;
    },
};

const context = vm.createContext({
    console,
    app,
    api,
    authenticatedFetch: (url, options) => fetchImpl(url, options),
    setTimeout: fakeSetTimeout,
    clearTimeout: () => {},
    JSON,
    Promise,
    String,
    Object,
    Error,
});

const source = stripImports(fs.readFileSync(sourcePath, "utf8"));
vm.runInContext(source, context, { filename: sourcePath });

assert.equal(typeof extension.setup, "function", "persistent queue extension must register");
await extension.setup();

assert.deepEqual(
    [...apiEvents.keys()].sort(),
    ["executing", "execution_start", "progress", "reconnected", "status"],
    "persistent queue must listen for queue status, progress, and reconnect events"
);

// No claim before the 500ms startup delay.
advance(499);
await flush();
assert.equal(fetchCalls.length, 0, "queue ownership must not be claimed before startup settles");

advance(1);
await flush();
assert.equal(fetchCalls.length, 1, "queue ownership must be claimed after startup");
assert.equal(fetchCalls[0].url, "/saturnnodes/persistent_queue/claim");
assert.equal(fetchCalls[0].options.method, "POST");
assert.equal(fetchCalls[0].options.headers["Content-Type"], "application/json");
assert.deepEqual(
    JSON.parse(fetchCalls[0].options.body),
    { client_id: "client-abc" },
    "claim body must carry the API client id"
);

// Duplicate status events for the same client id must NOT re-claim ownership.
apiEvents.get("status")[0]();
await flush();
assert.equal(fetchCalls.length, 1, "duplicate status events for the same clientId must not re-claim");

// Reconnecting explicitly re-claims ownership for the same client id.
apiEvents.get("reconnected")[0]();
await flush();
assert.equal(fetchCalls.length, 2, "reconnect event must re-claim queue ownership");
assert.deepEqual(JSON.parse(fetchCalls[1].options.body), { client_id: "client-abc" });

// A client without an id must not send a claim.
api.clientId = "";
apiEvents.get("status")[0]();
await flush();
assert.equal(fetchCalls.length, 2, "clients without a client id must not claim ownership");

// A failed claim is contained and must not break later events.
api.clientId = "client-xyz";
fetchImpl = async () => {
    throw new Error("network unavailable");
};
apiEvents.get("status")[0]();
await flush();
assert.equal(fetchCalls.length, 2, "failed claim must not record a successful request");

// Restore a working transport and verify execution events do not throw when
// rgthree-comfy is not installed (the dynamic import is caught internally).
fetchImpl = async (url, options) => {
    fetchCalls.push({ url, options });
    return { ok: true };
};
apiEvents.get("execution_start")[0]({ detail: {} });
apiEvents.get("executing")[0]({ detail: { prompt_id: "p1" } });
await flush();
advance(1200);
await flush();

assert.equal(fetchCalls.length, 2, "execution events must not claim ownership");

// Verify rgthree hydration handles BOTH raw /api/queue tuples AND ComfyUI's
// wrapped api.getQueue() ({ Running: [{ prompt: [...] }], Pending: [...] }) objects,
// and settles pending/rejected apiPrompt resolvers so prompt_service.js:43 never
// leaks Uncaught (in promise) undefined.
{
    const clearedTimeouts = [];
    const promptsMap = new Map();
    const makeExec = (id, { rejected = false } = {}) => {
        let resolvedVal = undefined;
        const exec = {
            id,
            promptApi: null,
            totalNodes: 0,
            executedNodeIds: [],
            currentlyExecuting: null,
            apiPrompt: {
                completed: rejected,
                resolved: false,
                rejected,
                timeout: id === "unknown" ? 901 : 902,
                promise: rejected ? Promise.resolve(null) : Promise.resolve(null),
                resolve(v) {
                    this.completed = true;
                    this.resolved = true;
                    resolvedVal = v;
                },
                reject() {
                    this.completed = true;
                    this.rejected = true;
                },
                get _resolvedVal() { return resolvedVal; },
            },
            setPrompt(p) {
                this.promptApi = p.output;
                this.totalNodes = Object.keys(p.output || {}).length;
                this.apiPrompt.resolve(null);
            },
            getNodeLabel(nid) {
                const n = this.promptApi?.[String(nid)];
                return n?._meta?.title || n?.class_type;
            },
        };
        promptsMap.set(id, exec);
        return exec;
    };

    const unknownPlaceholder = makeExec("unknown");
    unknownPlaceholder.currentlyExecuting = { nodeId: "5", nodeLabel: undefined, pass: 1, step: 3, maxSteps: 6 };
    unknownPlaceholder.executedNodeIds = ["1", "2"];

    const alreadyTimedOut = makeExec("p-wrapped", { rejected: true });
    alreadyTimedOut.currentlyExecuting = { nodeId: "9", nodeLabel: undefined, pass: 0 };

    let dispatchCount = 0;
    const fakeService = {
        promptsMap,
        currentExecution: unknownPlaceholder,
        lastQueueRemaining: 0,
        getOrMakePrompt(id) {
            return promptsMap.get(id) || makeExec(id);
        },
        dispatchProgressUpdate() {
            dispatchCount++;
        },
    };

    // Case 1: ComfyUI wrapped api.getQueue() format ({ Running: [{ prompt: [0, pid, data] }] })
    const wrappedEvents = new Map();
    let wrappedSetup = null;
    const wrappedCtx = vm.createContext({
        console,
        app: {
            runningNodeId: null,
            registerExtension(ext) { wrappedSetup = ext.setup; },
        },
        api: {
            clientId: "c-wrap",
            fetchApi: async () => null,
            getQueue: async () => ({
                Running: [{ prompt: [0, "p-wrapped", { "5": { class_type: "KSampler" }, "9": { _meta: { title: "MyCLIP" }, class_type: "CLIPTextEncode" } }] }],
                Pending: [{ prompt: [1, "p-pend", { "1": { class_type: "LoadImage" } }] }],
            }),
            addEventListener(name, cb) {
                if (!wrappedEvents.has(name)) wrappedEvents.set(name, []);
                wrappedEvents.get(name).push(cb);
            },
        },
        authenticatedFetch: async () => ({ ok: true }),
        setTimeout: fakeSetTimeout,
        clearTimeout: (id) => clearedTimeouts.push(id),
        JSON,
        Promise,
        String,
        Object,
        Array,
        Set,
        Map,
        Error,
    });
    const patchedSrc = source.replace(
        /await import\(url\)/g,
        "({ SERVICE: __fakeService })"
    );
    wrappedCtx.__fakeService = fakeService;
    vm.runInContext(patchedSrc, wrappedCtx, { filename: sourcePath });
    await wrappedSetup();
    await flush();

    assert.equal(fakeService.currentExecution.id, "p-wrapped", "wrapped api.getQueue() running prompt must be hydrated");
    assert.equal(fakeService.currentExecution.totalNodes, 2, "totalNodes must be populated from wrapped item.prompt[2]");
    assert.equal(fakeService.currentExecution.currentlyExecuting.nodeLabel, "MyCLIP", "nodeLabel must resolve after hydration");
    assert.equal(fakeService.currentExecution.apiPrompt.rejected, false, "already-rejected apiPrompt must be replaced with resolved placeholder");
    assert.equal(promptsMap.has("unknown"), false, "orphaned unknown placeholder must be cleaned up");
    assert.ok(clearedTimeouts.includes(901), "unknown placeholder 5s timeout must be cleared");
    assert.equal(promptsMap.get("p-pend")?.totalNodes, 1, "pending prompt must also be hydrated");
    assert.equal(fakeService.lastQueueRemaining, 2, "queue remaining count must reflect hydrated items");
    assert.ok(dispatchCount >= 1, "progress-update must be dispatched after hydration");

    // Case 2: Raw /api/queue response via api.fetchApi("/queue")
    const rawMap = new Map();
    const rawService = {
        promptsMap: rawMap,
        currentExecution: null,
        lastQueueRemaining: 0,
        getOrMakePrompt(id) {
            if (rawMap.has(id)) return rawMap.get(id);
            const e = makeExec(id);
            rawMap.set(id, e);
            return e;
        },
        dispatchProgressUpdate() {},
    };
    let rawSetup = null;
    const rawCtx = vm.createContext({
        console,
        app: {
            runningNodeId: "7",
            registerExtension(ext) { rawSetup = ext.setup; },
        },
        api: {
            clientId: "c-raw",
            fetchApi: async (path) => {
                if (path === "/queue") {
                    return {
                        ok: true,
                        json: async () => ({
                            queue_running: [[0, "p-raw", { "7": { class_type: "VAEDecodeTiled" }, "8": { class_type: "SaveImage" } }]],
                            queue_pending: [],
                        }),
                    };
                }
                return null;
            },
            addEventListener() {},
        },
        authenticatedFetch: async () => ({ ok: true }),
        setTimeout: fakeSetTimeout,
        clearTimeout: () => {},
        JSON,
        Promise,
        String,
        Object,
        Array,
        Set,
        Map,
        Error,
    });
    rawCtx.__fakeService = rawService;
    vm.runInContext(patchedSrc, rawCtx, { filename: sourcePath });
    await rawSetup();
    await flush();

    assert.equal(rawService.currentExecution?.id, "p-raw", "raw /queue running prompt must be hydrated");
    assert.equal(rawService.currentExecution?.totalNodes, 2, "raw /queue totalNodes must be populated");
    assert.equal(rawService.currentExecution?.currentlyExecuting?.nodeLabel, "VAEDecodeTiled", "app.runningNodeId must seed nodeLabel when missing");
}

console.log("persistent queue claim DOM regression test passed");
