import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { authenticatedFetch } from "./auth_helper.js";

function findGraphNode(id) {
    if (!id && id !== 0) return null;
    const strId = String(id);
    const numId = Number(id);

    let node = app.graph?.getNodeById?.(id) || app.graph?.getNodeById?.(numId) || app.graph?.getNodeById?.(strId);
    if (node) return node;

    if (app.graph && Array.isArray(app.graph._nodes)) {
        for (const n of app.graph._nodes) {
            if (String(n.id) === strId) return n;
            if (n.subgraph && typeof n.subgraph.getNodeById === "function") {
                const sub = n.subgraph.getNodeById(id) || n.subgraph.getNodeById(numId) || n.subgraph.getNodeById(strId);
                if (sub) return sub;
            }
        }
    }

    if (app.graph && app.graph._subgraphs) {
        const subgraphs = Array.isArray(app.graph._subgraphs)
            ? app.graph._subgraphs
            : Object.values(app.graph._subgraphs);
        for (const sg of subgraphs) {
            if (sg && typeof sg.getNodeById === "function") {
                const sub = sg.getNodeById(id) || sg.getNodeById(numId) || sg.getNodeById(strId);
                if (sub) return sub;
            }
        }
    }
    return null;
}

app.registerExtension({
    name: "ComfyUI.SaturnNodes.PromptQueueIterator",
    async setup() {
        if (api && api.addEventListener) {
            const handleProgress = (event) => {
                const data = event.detail;
                if (!data || !data.node_id) return;
                const node = findGraphNode(data.node_id);
                if (node && node.widgets) {
                    const statusWidget = node.widgets.find(w => w.name === "Progress");
                    if (statusWidget) {
                        statusWidget.value = `Run ${data.current_run} / ${data.total_runs}`;
                        app.graph?.setDirtyCanvas(true, true);
                    }
                }
            };
            api.addEventListener("saturnnodes_prompt_iterator_progress", handleProgress);
        }
    },
    async nodeCreated(node) {
        if (node.comfyClass === "PromptQueueIterator") {
            // 1. Live Progress Status Widget
            const statusWidget = node.addWidget("text", "Progress", "Ready (-- / --)", () => {}, { serialize: false });
            statusWidget.disabled = true;

            // 2. Reset Counter (0) Button
            const resetBtn = node.addWidget("button", "Reset Counter (0)", null, async () => {
                const proceed = confirm(
                    "Reset this node's prompt counter to 0?\n\n" +
                    "• New queued runs start again from the FIRST prompt.\n" +
                    "• Already-assigned running/queued items keep their prompt (crash recovery).\n" +
                    "• The state file is NOT emptied - use Settings → \"Reset All Queues\" for a full wipe.\n\nContinue?"
                );
                if (!proceed) return;
                try {
                    resetBtn.name = "⏳ Resetting...";
                    app.graph?.setDirtyCanvas(true, true);
                    const resp = await authenticatedFetch("/saturnnodes/prompt_iterator/reset_node", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ node_id: String(node.id) })
                    });
                    const res = await resp.json();
                    if (res && res.status === "ok") {
                        resetBtn.name = "✅ Reset to 0!";
                        statusWidget.value = "Reset (0 / --)";
                    } else {
                        resetBtn.name = "⚠️ Error";
                    }
                } catch (e) {
                    console.error("[SaturnNodes] Error resetting counter:", e);
                    resetBtn.name = "❌ Failed";
                }
                setTimeout(() => {
                    resetBtn.name = "Reset Counter (0)";
                    app.graph?.setDirtyCanvas(true, true);
                }, 1200);
            });
            resetBtn.serialize = false;

            // 3. Open Queue File in Default OS Editor Button
            const openFileBtn = node.addWidget("button", "Open Queue File", null, async () => {
                try {
                    openFileBtn.name = "⏳ Opening...";
                    app.graph?.setDirtyCanvas(true, true);
                    const resp = await authenticatedFetch("/saturnnodes/prompt_iterator/open_file", { method: "POST" });
                    const res = await resp.json();
                    if (res && res.status === "ok") {
                        openFileBtn.name = "✅ Opened in Editor!";
                    } else {
                        openFileBtn.name = "⚠️ Error";
                    }
                } catch (e) {
                    console.error("[SaturnNodes] Error opening state file:", e);
                    openFileBtn.name = "❌ Failed";
                }
                setTimeout(() => {
                    openFileBtn.name = "Open Queue File";
                    app.graph?.setDirtyCanvas(true, true);
                }, 1500);
            });
            // 4. Manage custom_regex enable/disable based on separator
            const sepWidget = node.widgets?.find(w => w.name === "separator");
            const regexWidget = node.widgets?.find(w => w.name === "custom_regex");

            function updateRegexState() {
                if (!sepWidget || !regexWidget) return;
                const isCustom = String(sepWidget.value || "").toLowerCase().includes("regex");
                regexWidget.disabled = !isCustom;
                const regexEl = regexWidget.element || regexWidget.inputEl;
                if (regexEl) {
                    regexEl.disabled = !isCustom;
                    regexEl.style.opacity = isCustom ? "1" : "0.4";
                    regexEl.style.pointerEvents = isCustom ? "auto" : "none";
                }
                if (regexWidget.options) {
                    regexWidget.options.disabled = !isCustom;
                }
                app.graph?.setDirtyCanvas(true, true);
            }

            if (sepWidget && regexWidget) {
                const origSepCb = sepWidget.callback;
                sepWidget.callback = function(val) {
                    if (origSepCb) origSepCb.apply(this, arguments);
                    updateRegexState();
                };

                const origMouse = regexWidget.mouse;
                regexWidget.mouse = function(event, pos, node) {
                    if (this.disabled) return false;
                    if (origMouse) return origMouse.apply(this, arguments);
                };

                const origDraw = regexWidget.draw;
                regexWidget.draw = function(ctx, node, widget_width, y, widget_height) {
                    if (this.disabled) {
                        ctx.save();
                        ctx.globalAlpha = 0.35;
                        if (origDraw) origDraw.apply(this, arguments);
                        ctx.restore();
                    } else {
                        if (origDraw) origDraw.apply(this, arguments);
                    }
                };

                setTimeout(updateRegexState, 20);
            }

            const origOnConfigure = node.onConfigure;
            node.onConfigure = function() {
                if (origOnConfigure) origOnConfigure.apply(this, arguments);
                setTimeout(updateRegexState, 40);
            };
        }
    }
});
