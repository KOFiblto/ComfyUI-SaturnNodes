/**
 * Shared graph, node, screen-profile, and setting helpers for SaturnNodes frontend extensions.
 */

export function isNodeClass(node, className) {
    if (!node || !className) return false;
    return node.comfyClass === className || node.type === className;
}

export function findGraphNode(nodeId, rootGraph) {
    if (nodeId === undefined || nodeId === null || nodeId === "") return null;
    if (!rootGraph) return null;

    const target = String(nodeId);
    const visited = new Set();

    // Support subgraph composite IDs like "6:17" by walking parent -> subgraph -> child (AUD-099)
    if (target.includes(":")) {
        const parts = target.split(":").filter(Boolean);
        let curGraph = rootGraph;
        let curNode = null;
        for (let i = 0; i < parts.length; i++) {
            const seg = parts[i];
            const nodes = curGraph?._nodes || curGraph?.nodes || [];
            curNode = Array.isArray(nodes) ? nodes.find((n) => n && String(n.id) === seg) : null;
            if (!curNode) break;
            if (i < parts.length - 1) {
                curGraph = curNode.subgraph || curNode.inner_graph || (typeof curNode.getInnerGraph === "function" ? curNode.getInnerGraph() : null);
                if (!curGraph) {
                    curNode = null;
                    break;
                }
            }
        }
        if (curNode) return curNode;
    }

    function search(graph) {
        if (!graph || typeof graph !== "object" || visited.has(graph)) return null;
        visited.add(graph);

        const nodes = graph._nodes || graph.nodes || [];
        if (Array.isArray(nodes)) {
            for (const node of nodes) {
                if (!node) continue;
                if (String(node.id) === target) return node;
                if (node.subgraph) {
                    const found = search(node.subgraph);
                    if (found) return found;
                }
            }
        }

        const subgraphs = graph.subgraphs || graph._subgraphs;
        if (subgraphs && typeof subgraphs.forEach === "function") {
            let found = null;
            subgraphs.forEach((sg) => {
                if (!found) found = search(sg);
            });
            if (found) return found;
        } else if (subgraphs && typeof subgraphs === "object") {
            for (const sg of Object.values(subgraphs)) {
                const found = search(sg);
                if (found) return found;
            }
        }

        return null;
    }

    return search(rootGraph);
}

export function getScreenProfileKey() {
    try {
        const w = window.screen?.width || window.innerWidth || 1920;
        const h = window.screen?.height || window.innerHeight || 1080;
        return `${w}x${h}`;
    } catch {
        return "default";
    }
}

export function getRootGraph(app) {
    if (!app) return null;
    if ("rootGraphOrUndefined" in app) {
        return app.rootGraphOrUndefined ?? null;
    }
    if (app.isGraphReady === false) {
        return null;
    }
    return app.rootGraph ?? app.graph ?? null;
}

export function getSettingValue(app, id, fallback = undefined) {
    try {
        const em = app?.extensionManager?.setting;
        if (em && typeof em.get === "function") {
            const val = em.get(id);
            if (val !== undefined && val !== null) return val;
        }
    } catch {}
    try {
        if (typeof app?.ui?.settings?.getSettingValue === "function") {
            const val = app.ui.settings.getSettingValue(id);
            if (val !== undefined && val !== null) return val;
        }
    } catch {}
    try {
        if (typeof app?.ui?.settings?.get === "function") {
            const val = app.ui.settings.get(id);
            if (val !== undefined && val !== null) return val;
        }
    } catch {}
    return fallback;
}

export function setSettingValue(app, id, value) {
    try {
        const em = app?.extensionManager?.setting;
        if (em && typeof em.set === "function") {
            return em.set(id, value);
        }
    } catch {}
    try {
        if (typeof app?.ui?.settings?.setSettingValue === "function") {
            return app.ui.settings.setSettingValue(id, value);
        }
    } catch {}
    return undefined;
}

export function apiUrl(api, path) {
    const raw = String(path || "");
    const normalized = raw.startsWith("/") ? raw : `/${raw}`;
    if (api && typeof api.apiURL === "function") {
        return api.apiURL(normalized);
    }
    if (normalized === "/api" || normalized.startsWith("/api/")) {
        return normalized;
    }
    return `/api${normalized}`;
}

export function getBoolSetting(app, id, fallback = false) {
    const val = getSettingValue(app, id, undefined);
    if (val === undefined || val === null || val === "") {
        return Boolean(fallback);
    }
    if (typeof val === "string") {
        const lower = val.trim().toLowerCase();
        if (lower === "false" || lower === "0") return false;
        if (lower === "true" || lower === "1") return true;
    }
    return Boolean(val);
}
