import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { authenticatedFetch } from "./js/auth_helper.js";

app.registerExtension({
    name: "ComfyUI.SaturnNodes.PersistentQueue",
    async setup() {
        let rgthreeModule = null;
        let rgthreeUnavailable = false;
        let rgthreeLoadPromise = null;
        let patchTimer = null;
        let lastClaimedClientId = null;

        const hasRgthreeInstalled = () => {
            try {
                if (typeof app?.extensions?.some === "function") {
                    return app.extensions.some((ext) => String(ext?.name || "").toLowerCase().includes("rgthree"));
                }
            } catch (_) {}
            return true;
        };

        const loadRgthree = async () => {
            if (rgthreeModule) return rgthreeModule;
            if (rgthreeUnavailable) return null;
            if (!hasRgthreeInstalled()) {
                rgthreeUnavailable = true;
                return null;
            }
            if (rgthreeLoadPromise) return rgthreeLoadPromise;
            rgthreeLoadPromise = (async () => {
                for (const url of [
                    "/rgthree/common/prompt_service.js",
                    "/extensions/rgthree-comfy/common/prompt_service.js",
                ]) {
                    try {
                        const mod = await import(url);
                        if (mod && mod.SERVICE) {
                            rgthreeModule = mod;
                            return rgthreeModule;
                        }
                    } catch (_) {}
                }
                rgthreeUnavailable = true;
                return null;
            })();
            const mod = await rgthreeLoadPromise;
            rgthreeLoadPromise = null;
            return mod;
        };

        const patchRgthree = async () => {
            if (rgthreeUnavailable) return;
            try {
                const rgthree = await loadRgthree();
                if (rgthree && rgthree.SERVICE) {
                    const queue = await api.getQueue();
                    const running = queue.queue_running || queue.Running || [];
                    const pending = queue.queue_pending || queue.Pending || [];
                    const runningIds = new Set(running.map(r => r[1]).filter(Boolean));
                    const allItems = [...running, ...pending];
                    let patched = false;
                    for (const item of allItems) {
                        const promptId = item[1];
                        const promptData = item[2];
                        if (promptId && promptData) {
                            const promptExecution = rgthree.SERVICE.getOrMakePrompt(promptId);
                            if (!promptExecution.totalNodes || !promptExecution.promptApi) {
                                promptExecution.setPrompt({ output: promptData });
                                if (rgthree.SERVICE.promptsMap) {
                                    rgthree.SERVICE.promptsMap.set(promptId, promptExecution);
                                }
                                patched = true;
                            }
                            if (runningIds.has(promptId)) {
                                if (!rgthree.SERVICE.currentExecution || !rgthree.SERVICE.currentExecution.totalNodes) {
                                    rgthree.SERVICE.currentExecution = promptExecution;
                                    patched = true;
                                }
                            }
                        }
                    }
                    if (patched) {
                        rgthree.SERVICE.dispatchProgressUpdate();
                        console.log("[SaturnNodes] Synced recovered queue with rgthree-comfy progress bar.");
                    }
                }
            } catch (e) {
                // rgthree-comfy not installed or path changed, stop retrying to avoid 404 spam
                rgthreeUnavailable = true;
            }
        };

        const schedulePatchRgthree = (delayMs = 150) => {
            if (rgthreeUnavailable) return;
            clearTimeout(patchTimer);
            patchTimer = setTimeout(() => {
                patchTimer = null;
                patchRgthree();
            }, delayMs);
        };

        const claimQueueOwnership = async (force = false) => {
            const clientId = api?.clientId;
            if (!clientId) return;
            if (!force && lastClaimedClientId === clientId) return;
            lastClaimedClientId = clientId;
            try {
                await authenticatedFetch("/saturnnodes/persistent_queue/claim", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ client_id: clientId })
                });
                
                // Wait for server to sync queue state back to clients, then patch rgthree
                schedulePatchRgthree(150);
            } catch (e) {
                lastClaimedClientId = null;
                console.error("[SaturnNodes PersistentQueue] Error claiming queue ownership:", e);
            }
        };

        // Delay execution until after app & API client ID initialization
        setTimeout(() => claimQueueOwnership(false), 500);
        schedulePatchRgthree(800);

        if (api && api.addEventListener) {
            api.addEventListener("status", () => {
                claimQueueOwnership(false);
                schedulePatchRgthree(200);
            });

            api.addEventListener("reconnected", () => {
                lastClaimedClientId = null;
                claimQueueOwnership(true);
            });
            
            api.addEventListener("execution_start", () => {
                schedulePatchRgthree(50);
            });

            api.addEventListener("executing", (e) => {
                if (e && e.detail) {
                    schedulePatchRgthree(50);
                }
            });
        }
    }
});
