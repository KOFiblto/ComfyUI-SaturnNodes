import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { authenticatedFetch } from "./auth_helper.js";
import { findGraphNode, isNodeClass } from "./graph_utils.js";

// Create global styles for the decision buttons
const styles = document.createElement("style");
styles.textContent = `
    .saturnnodes-decision-btn {
        margin: 4px;
        padding: 6px 12px;
        border: none;
        border-radius: 4px;
        font-weight: bold;
        cursor: pointer;
        color: white;
        transition: all 0.2s;
    }
    .saturnnodes-decision-btn:disabled {
        opacity: 0.3;
        cursor: not-allowed;
        filter: grayscale(100%);
    }
    .saturnnodes-btn-continue { background-color: #2e7d32; }
    .saturnnodes-btn-continue:hover:not(:disabled) { background-color: #388e3c; }
    .saturnnodes-btn-cancel { background-color: #f57c00; }
    .saturnnodes-btn-cancel:hover:not(:disabled) { background-color: #fb8c00; }
    .saturnnodes-btn-stop { background-color: #d32f2f; }
    .saturnnodes-btn-stop:hover:not(:disabled) { background-color: #f44336; }
    
    .saturnnodes-decision-container {
        display: flex;
        flex-direction: column;
        align-items: center;
        width: 100%;
        padding: 4px;
        box-sizing: border-box;
    }
`;
document.head.appendChild(styles);

app.registerExtension({
    name: "ComfyUI.SaturnNodes.Decision",
    async setup() {
        const handleWaiting = (event) => {
            const data = event?.detail;
            if (data && data.node_id !== undefined && data.node_id !== null && data.node_id !== "") {
                const node = findGraphNode(data.node_id, app.graph);
                if (node && node.enableDecisionButtons) {
                    node.enableDecisionButtons();
                }
            }
        };

        const handleResolved = (event) => {
            const data = event?.detail;
            if (data && data.node_id !== undefined && data.node_id !== null && data.node_id !== "") {
                const node = findGraphNode(data.node_id, app.graph);
                if (node && node.disableDecisionButtons) {
                    node.disableDecisionButtons();
                }
            }
        };

        api.addEventListener("saturnnodes_decision_waiting", handleWaiting);
        api.addEventListener("saturnnodes_decision_resolved", handleResolved);
    },
    async nodeCreated(node) {
        if (isNodeClass(node, "SaturnDecision")) {
            const container = document.createElement("div");
            container.className = "saturnnodes-decision-container";

            const btnContinue = document.createElement("button");
            btnContinue.className = "saturnnodes-decision-btn saturnnodes-btn-continue";
            btnContinue.innerText = "Continue Workflow";
            btnContinue.disabled = true;

            const btnCancel = document.createElement("button");
            btnCancel.className = "saturnnodes-decision-btn saturnnodes-btn-cancel";
            btnCancel.innerText = "Cancel (Return True)";
            btnCancel.disabled = true;

            const btnStop = document.createElement("button");
            btnStop.className = "saturnnodes-decision-btn saturnnodes-btn-stop";
            btnStop.innerText = "Stop Workflow";
            btnStop.disabled = true;

            container.appendChild(btnContinue);
            container.appendChild(btnCancel);
            container.appendChild(btnStop);

            let savedColors = null;
            const statusEl = document.createElement("div");
            statusEl.style.cssText = "font-size: 11px; color: #f87171; min-height: 14px; text-align: center;";
            container.appendChild(statusEl);

            const showDecisionError = (msg) => {
                statusEl.textContent = msg;
                if (app.extensionManager?.toast?.add) {
                    app.extensionManager.toast.add({
                        severity: "error",
                        summary: "SaturnNodes Decision",
                        detail: msg,
                        life: 5000,
                    });
                }
            };

            const sendDecision = async (action) => {
                statusEl.textContent = "";
                node.disableDecisionButtons();
                try {
                    const resp = await authenticatedFetch("/saturnnodes/decision", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            node_id: String(node.id),
                            action: action
                        }),
                    });
                    if (!resp.ok) {
                        const errData = await resp.json().catch(() => ({}));
                        const errMsg = errData.error || errData.message || `Failed to send decision (${resp.status})`;
                        if (!(resp.status === 400 && /not waiting/i.test(errMsg))) {
                            node.enableDecisionButtons();
                        }
                        showDecisionError(errMsg);
                    }
                } catch (e) {
                    console.error("[SaturnNodes] Failed to send decision:", e);
                    node.enableDecisionButtons();
                    showDecisionError("Failed to send decision. Please try again.");
                }
            };

            btnContinue.addEventListener("click", () => sendDecision("continue"));
            btnCancel.addEventListener("click", () => sendDecision("cancel"));
            btnStop.addEventListener("click", () => sendDecision("stop"));

            const domWidget = node.addDOMWidget("decision_ui", "HTML", container, {
                serialize: false
            });
            
            // Adjust node size to fit buttons
            node.size = [300, 240];
            const originalComputeSize = node.computeSize;
            node.computeSize = function() {
                const sz = originalComputeSize ? originalComputeSize.apply(this, arguments) : [300, 240];
                return [Math.max(300, sz[0]), Math.max(240, sz[1])];
            };
            
            domWidget.computeLayoutSize = function() {
                return { minHeight: 120, maxHeight: undefined, minWidth: 280 };
            };
            delete domWidget.computeSize;

            node.enableDecisionButtons = () => {
                btnContinue.disabled = false;
                btnCancel.disabled = false;
                btnStop.disabled = false;
                if (!savedColors) {
                    savedColors = { color: node.color, bgcolor: node.bgcolor };
                }
                node.color = "#3a4a15";
                node.bgcolor = "#4a6311";
                if (app.graph) app.graph.setDirtyCanvas(true, true);
            };

            node.disableDecisionButtons = () => {
                btnContinue.disabled = true;
                btnCancel.disabled = true;
                btnStop.disabled = true;
                if (savedColors) {
                    node.color = savedColors.color;
                    node.bgcolor = savedColors.bgcolor;
                    savedColors = null;
                }
                if (app.graph) app.graph.setDirtyCanvas(true, true);
            };
        }
    }
});
