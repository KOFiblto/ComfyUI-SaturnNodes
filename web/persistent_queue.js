import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { authenticatedFetch } from "./js/auth_helper.js";

app.registerExtension({
    name: "ComfyUI.SaturnNodes.PersistentQueue",
    async setup() {
        let rgthreeModule = null;
        let rgthreeImportFailed = false;
        let rgthreeLoadPromise = null;
        let patchTimer = null;
        let lastClaimedClientId = null;

        const loadRgthree = async () => {
            if (rgthreeModule) return rgthreeModule;
            if (rgthreeImportFailed) return null;
            if (rgthreeLoadPromise) return rgthreeLoadPromise;
            rgthreeLoadPromise = (async () => {
                // Use the exact URL rgthree's progress_bar.js imports so we share
                // the live PROMPT_SERVICE singleton instead of a duplicate module.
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
                rgthreeImportFailed = true;
                return null;
            })();
            const mod = await rgthreeLoadPromise;
            rgthreeLoadPromise = null;
            return mod;
        };

        const patchRgthree = async () => {
            if (rgthreeImportFailed) return;
            try {
                const rgthree = await loadRgthree();
                if (!rgthree || !rgthree.SERVICE) return;
                const service = rgthree.SERVICE;
                const queue = await api.getQueue();
                const running = queue?.queue_running || queue?.Running || [];
                const pending = queue?.queue_pending || queue?.Pending || [];
                const runningIds = new Set(running.map(r => r?.[1]).filter(Boolean));
                const allItems = [...running, ...pending];
                let patched = false;

                for (const item of allItems) {
                    const promptId = item?.[1];
                    const promptData = item?.[2];
                    if (!promptId || !promptData) continue;

                    const promptExecution = service.getOrMakePrompt(promptId);
                    if (!promptExecution.totalNodes || !promptExecution.promptApi) {
                        promptExecution.setPrompt({ output: promptData });
                        if (service.promptsMap) {
                            service.promptsMap.set(promptId, promptExecution);
                        }
                        patched = true;
                    }

                    if (runningIds.has(promptId)) {
                        const cur = service.currentExecution;
                        const needsAdopt = !cur || cur.id === "unknown" || !cur.totalNodes || cur.id === promptId;
                        if (needsAdopt) {
                            // Preserve live executing node/step/pass state if rgthree
                            // created a placeholder ("unknown" or prompt without promptApi)
                            // before queue hydration finished on reload.
                            if (cur && cur !== promptExecution) {
                                if (!promptExecution.currentlyExecuting && cur.currentlyExecuting) {
                                    promptExecution.currentlyExecuting = { ...cur.currentlyExecuting };
                                }
                                if (Array.isArray(cur.executedNodeIds) && cur.executedNodeIds.length > (promptExecution.executedNodeIds?.length || 0)) {
                                    promptExecution.executedNodeIds = [...cur.executedNodeIds];
                                }
                            }
                            if (promptExecution.currentlyExecuting && promptExecution.currentlyExecuting.nodeId != null) {
                                const resolvedLabel = promptExecution.getNodeLabel?.(promptExecution.currentlyExecuting.nodeId);
                                if (resolvedLabel) {
                                    promptExecution.currentlyExecuting.nodeLabel = resolvedLabel;
                                }
                            }
                            service.currentExecution = promptExecution;
                            patched = true;
                        }
                    }
                }

                if (allItems.length > 0 && (!service.lastQueueRemaining || service.lastQueueRemaining < allItems.length)) {
                    service.lastQueueRemaining = allItems.length;
                    patched = true;
                }

                if (patched) {
                    service.dispatchProgressUpdate();
                }
            } catch (_) {
                // Transient fetch/queue errors should not permanently disable rgthree sync.
            }
        };

        const schedulePatchRgthree = (delayMs = 150) => {
            if (rgthreeImportFailed) return;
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
        schedulePatchRgthree(150);

        if (api && api.addEventListener) {
            api.addEventListener("status", () => {
                claimQueueOwnership(false);
                schedulePatchRgthree(100);
            });

            api.addEventListener("reconnected", () => {
                lastClaimedClientId = null;
                claimQueueOwnership(true);
            });
            
            api.addEventListener("execution_start", () => {
                schedulePatchRgthree(20);
            });

            api.addEventListener("executing", (e) => {
                if (e && e.detail) {
                    const cur = rgthreeModule?.SERVICE?.currentExecution;
                    if (!cur || cur.id === "unknown" || !cur.totalNodes || !cur.currentlyExecuting?.nodeLabel) {
                        schedulePatchRgthree(20);
                    }
                }
            });

            api.addEventListener("progress", () => {
                const cur = rgthreeModule?.SERVICE?.currentExecution;
                if (!cur || cur.id === "unknown" || !cur.totalNodes || !cur.currentlyExecuting?.nodeLabel) {
                    schedulePatchRgthree(50);
                }
            });
        }
    }
});
