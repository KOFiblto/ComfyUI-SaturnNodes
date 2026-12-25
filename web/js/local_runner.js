import { app } from "/scripts/app.js";
import { authenticatedFetch } from "./auth_helper.js";
import { getRootGraph, isNodeClass } from "./graph_utils.js";

function formatCountdown(remainingMs) {
    const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${mins}:${String(secs).padStart(2, "0")}`;
}

// SaturnNodes Local File Runner In-Memory Consent Gate Extension
app.registerExtension({
    name: "ComfyUI.SaturnNodes.LocalRunner",
    async nodeCreated(node) {
        if (!isNodeClass(node, "RunLocalFileNode")) return;

        node._isAuthorized = false;
        node._authExpiresAt = 0;
        let expiryTimer = null;
        let countdownInterval = null;

        const clearAuthTimers = () => {
            if (expiryTimer !== null) {
                clearTimeout(expiryTimer);
                expiryTimer = null;
            }
            if (countdownInterval !== null) {
                clearInterval(countdownInterval);
                countdownInterval = null;
            }
        };

        const scheduleAuthTimers = () => {
            clearAuthTimers();
            const remainingMs = node._authExpiresAt - Date.now();
            if (remainingMs > 0) {
                expiryTimer = setTimeout(() => {
                    expiryTimer = null;
                    disarm();
                }, remainingMs);
                countdownInterval = setInterval(() => {
                    if (!node._isAuthorized || node._authExpiresAt <= Date.now()) {
                        disarm();
                    } else {
                        updateVisualStatus();
                    }
                }, 1000);
            }
        };

        const getWidget = (name) => node.widgets?.find(w => w.name === name);
        const filePathWidget = getWidget("file_path");
        const parametersWidget = getWidget("parameters");
        const workingDirWidget = getWidget("working_directory");

        let authButton = null;

        const updateVisualStatus = () => {
            const now = Date.now();
            const remainingMs = node._authExpiresAt - now;
            const isArmed = Boolean(node._isAuthorized && remainingMs > 0);

            if (isArmed) {
                const countdown = formatCountdown(remainingMs);
                node.title = `🪐 ⚡ Run Local File [ARMED (${countdown})]`;
                node.color = "#047857";
                node.bgcolor = "#064e3b";
                if (authButton) {
                    authButton.label = `✅ Armed (${countdown})`;
                    authButton.triggerDraw?.();
                }
            } else {
                clearAuthTimers();
                node._isAuthorized = false;
                node._authExpiresAt = 0;
                node.title = "🪐 ⚡ Run Local File [DISARMED]";
                node.color = "#7f1d1d";
                node.bgcolor = "#18181b";
                if (authButton) {
                    authButton.label = "⚡ Authorize Run";
                    authButton.triggerDraw?.();
                }
            }
            node.setDirtyCanvas?.(true, true);
            getRootGraph(app)?.setDirtyCanvas?.(true, true);
        };

        const disarm = () => {
            clearAuthTimers();
            node._isAuthorized = false;
            node._authExpiresAt = 0;
            updateVisualStatus();
        };

        // Keep widget.name stable for Vue Nodes 2.0 widgetId lookup; update widget.label for display.
        authButton = node.addWidget(
            "button",
            "⚡ Authorize Run",
            null,
            async () => {
                if (authButton.disabled) return;
                const liveFilePath = getWidget("file_path")?.value || "";
                const liveParameters = getWidget("parameters")?.value || "";
                const liveWorkingDir = getWidget("working_directory")?.value || "";
                const scriptName = liveFilePath.trim() || "configured script";

                const extraDetails = [];
                if (liveParameters.trim()) {
                    extraDetails.push(`Parameters: ${liveParameters.trim()}`);
                }
                if (liveWorkingDir.trim()) {
                    extraDetails.push(`Working Directory: ${liveWorkingDir.trim()}`);
                }
                const extraBlock = extraDetails.length ? `\n${extraDetails.join("\n")}\n` : "\n";

                const confirmed = confirm(
                    "🪐 SaturnNodes Security Verification\n\n" +
                    `Authorize a SINGLE run of local script:\n'${scriptName}'` +
                    extraBlock + "\n" +
                    "Notice: Scripts can execute shell commands on your system.\n" +
                    "• The script must reside inside 'ComfyUI/scripts/'.\n" +
                    "• Authorization is temporary (expires in 5 minutes) and single-use.\n" +
                    "• External workflows can NEVER run scripts without your live authorization.\n\n" +
                    "Authorize this run now?"
                );

                if (!confirmed) return;

                authButton.disabled = true;
                try {
                    const resp = await authenticatedFetch("/saturnnodes/local_runner/authorize", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            node_id: String(node.id),
                            file_path: liveFilePath,
                            parameters: liveParameters,
                            working_directory: liveWorkingDir
                        })
                    });

                    if (!resp.ok) {
                        const err = await resp.json().catch(() => ({}));
                        const errMsg = err.error || "Failed to authorize node run.";
                        if (app.extensionManager?.toast?.add) {
                            app.extensionManager.toast.add({
                                severity: "error",
                                summary: "🪐 Authorization Failed",
                                detail: errMsg,
                                life: 6000
                            });
                        } else {
                            alert("❌ " + errMsg);
                        }
                        return;
                    }

                    node._isAuthorized = true;
                    node._authExpiresAt = Date.now() + (300 * 1000);
                    scheduleAuthTimers();
                    updateVisualStatus();

                    if (app.extensionManager?.toast?.add) {
                        app.extensionManager.toast.add({
                            severity: "success",
                            summary: "⚡ Script Run Authorized",
                            detail: `Node ${node.id} authorized for 5 minutes. Single-use: will be consumed upon execution.`,
                            life: 5000
                        });
                    }
                } catch (e) {
                    console.error("[SaturnNodes Security] Error authorizing script run:", e);
                    alert("❌ Error communicating with authorization service: " + e.message);
                } finally {
                    authButton.disabled = false;
                }
            }
        );
        authButton.label = "⚡ Authorize Run";
        authButton.serialize = false;

        // Intercept workflow load / configuration: ALWAYS disarm on load!
        const origOnConfigure = node.onConfigure;
        node.onConfigure = function(info) {
            if (origOnConfigure) origOnConfigure.apply(this, arguments);
            // GUARANTEE: Never let imported workflow or image auto-run with consent pre-checked
            disarm();
        };

        // If any authorized field changes, immediately invalidate existing authorization
        for (const widget of [filePathWidget, parametersWidget, workingDirWidget]) {
            if (!widget) continue;
            const origCallback = widget.callback;
            widget.callback = function() {
                disarm();
                if (origCallback) origCallback.apply(this, arguments);
            };
        }

        const origOnRemoved = node.onRemoved;
        node.onRemoved = function() {
            clearAuthTimers();
            if (origOnRemoved) origOnRemoved.apply(this, arguments);
        };

        // Draw security alert ribbon on LiteGraph canvas
        const origOnDrawForeground = node.onDrawForeground;
        node.onDrawForeground = function(ctx) {
            if (origOnDrawForeground) origOnDrawForeground.apply(this, arguments);
            if (node.flags?.collapsed) return;

            const now = Date.now();
            const remainingMs = node._authExpiresAt - now;
            const isArmed = Boolean(node._isAuthorized && remainingMs > 0);

            ctx.save();
            ctx.textAlign = "center";
            ctx.font = "italic 9px sans-serif";
            ctx.fillStyle = "#9ca3af";
            ctx.fillText("Script Location: ComfyUI/scripts/", node.size[0] / 2, node.size[1] - 19);

            ctx.font = "bold 10px sans-serif";
            if (!isArmed) {
                ctx.fillStyle = "#ef4444";
                ctx.fillText("🛡️ DISARMED: Click 'Authorize Run' to execute", node.size[0] / 2, node.size[1] - 7);
            } else {
                const countdown = formatCountdown(remainingMs);
                ctx.fillStyle = "#10b981";
                ctx.fillText(`⚡ ARMED (${countdown} left) - Consumed on run`, node.size[0] / 2, node.size[1] - 7);
            }
            ctx.restore();
        };

        updateVisualStatus();
    }
});
