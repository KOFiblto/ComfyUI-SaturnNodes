import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { authenticatedFetch } from "./auth_helper.js";
import { findGraphNode, isNodeClass } from "./graph_utils.js";

app.registerExtension({
    name: "ComfyUI.SaturnNodes.PromptQueueIterator",
    async setup() {
        if (api && api.addEventListener) {
            const handleProgress = (event) => {
                const data = event?.detail;
                if (!data || data.node_id === undefined || data.node_id === null || data.node_id === "") return;
                const node = findGraphNode(data.node_id, app.graph);
                if (node && node.widgets) {
                    const statusWidget = node.widgets.find(w => w.name === "Progress");
                    if (statusWidget) {
                        statusWidget.value = (typeof data.status_text === "string" && data.status_text.trim())
                            ? data.status_text
                            : `Run ${data.current_run} / ${data.total_runs}`;
                        app.graph?.setDirtyCanvas(true, true);
                    }
                }
            };
            api.addEventListener("saturnnodes_prompt_iterator_progress", handleProgress);
        }
    },
    async nodeCreated(node) {
        if (isNodeClass(node, "PromptQueueIterator")) {
            let resetBusy = false;
            let openBusy = false;
            const pendingTimers = new Set();
            const scheduleTimer = (fn, ms) => {
                const id = setTimeout(() => {
                    pendingTimers.delete(id);
                    fn();
                }, ms);
                pendingTimers.add(id);
                return id;
            };

            // 1. Live Progress Status Widget
            const statusWidget = node.addWidget("text", "Progress", "Ready (-- / --)", () => {}, { serialize: false });
            statusWidget.serialize = false;
            statusWidget.disabled = true;

            // 2. Reset Counter (0) Button
            const resetBtn = node.addWidget("button", "Reset Counter (0)", null, async () => {
                if (resetBusy) return;
                const proceed = confirm(
                    "Reset this node's prompt counter to 0?\n\n" +
                    "• New queued runs start again from the FIRST prompt.\n" +
                    "• Already-assigned running/queued items keep their prompt (crash recovery).\n" +
                    "• The state file is NOT emptied - use Settings → \"Reset All Queues\" for a full wipe.\n\nContinue?"
                );
                if (!proceed) return;
                resetBusy = true;
                try {
                    resetBtn.name = "⏳ Resetting...";
                    app.graph?.setDirtyCanvas(true, true);
                    const resp = await authenticatedFetch("/saturnnodes/prompt_iterator/reset_node", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ node_id: String(node.id) })
                    });
                    if (!resp.ok) {
                        resetBtn.name = "⚠️ Error";
                    } else {
                        const res = await resp.json().catch(() => null);
                        if (res && res.status === "ok") {
                            resetBtn.name = "✅ Reset to 0!";
                            statusWidget.value = "Reset (0 / --)";
                        } else {
                            resetBtn.name = "⚠️ Error";
                        }
                    }
                } catch (e) {
                    console.error("[SaturnNodes] Error resetting counter:", e);
                    resetBtn.name = "❌ Failed";
                } finally {
                    resetBusy = false;
                }
                scheduleTimer(() => {
                    resetBtn.name = "Reset Counter (0)";
                    app.graph?.setDirtyCanvas(true, true);
                }, 1200);
            });
            resetBtn.serialize = false;

            // 3. Open Queue File in Default OS Editor Button
            const openFileBtn = node.addWidget("button", "Open Queue File", null, async () => {
                if (openBusy) return;
                openBusy = true;
                try {
                    openFileBtn.name = "⏳ Opening...";
                    app.graph?.setDirtyCanvas(true, true);
                    const resp = await authenticatedFetch("/saturnnodes/prompt_iterator/open_file", { method: "POST" });
                    if (!resp.ok) {
                        openFileBtn.name = "⚠️ Error";
                    } else {
                        const res = await resp.json().catch(() => null);
                        if (res && res.status === "ok") {
                            openFileBtn.name = "✅ Opened in Editor!";
                        } else {
                            openFileBtn.name = "⚠️ Error";
                        }
                    }
                } catch (e) {
                    console.error("[SaturnNodes] Error opening state file:", e);
                    openFileBtn.name = "❌ Failed";
                } finally {
                    openBusy = false;
                }
                scheduleTimer(() => {
                    openFileBtn.name = "Open Queue File";
                    app.graph?.setDirtyCanvas(true, true);
                }, 1500);
            });
            openFileBtn.serialize = false;
            // 4. Manage custom_regex enable/disable based on separator
            const sepWidget = node.widgets?.find(w => w.name === "separator");
            const regexWidget = node.widgets?.find(w => w.name === "custom_regex");

            function updateRegexState() {
                if (!sepWidget || !regexWidget) return;
                const isCustom = String(sepWidget.value || "").toLowerCase().includes("regex");
                regexWidget.disabled = !isCustom;
                const regexEl = regexWidget.element;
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
                regexWidget.draw = function(ctx, n, widget_width, y, widget_height) {
                    if (this.disabled) {
                        ctx.save();
                        ctx.globalAlpha = 0.35;
                        if (origDraw) origDraw.apply(this, arguments);
                        ctx.restore();
                    } else {
                        if (origDraw) origDraw.apply(this, arguments);
                    }
                };

                scheduleTimer(updateRegexState, 20);
            }

            const origOnConfigure = node.onConfigure;
            node.onConfigure = function() {
                if (origOnConfigure) origOnConfigure.apply(this, arguments);
                scheduleTimer(updateRegexState, 40);
            };

            const origOnRemoved = node.onRemoved;
            node.onRemoved = function() {
                for (const id of pendingTimers) clearTimeout(id);
                pendingTimers.clear();
                if (origOnRemoved) origOnRemoved.apply(this, arguments);
            };
        }
    }
});
