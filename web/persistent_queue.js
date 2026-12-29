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

        const extractQueueTuple = (item) => {
            if (Array.isArray(item)) return item;
            if (item && Array.isArray(item.prompt)) return item.prompt;
            return null;
        };

        const settleApiPrompt = (exec) => {
            if (!exec || !exec.apiPrompt) return;
            try {
                if (exec.apiPrompt.timeout != null) {
                    clearTimeout(exec.apiPrompt.timeout);
                    exec.apiPrompt.timeout = null;
                }
                if (exec.apiPrompt.rejected) {
                    // Replace an already-timed-out rejected resolver so subsequent
                    // executing() calls on this prompt do not emit Uncaught (in promise) undefined.
                    exec.apiPrompt = {
                        completed: true,
                        resolved: true,
                        rejected: false,
                        promise: Promise.resolve(null),
                        resolve: () => {},
                        reject: () => {},
                        timeout: null,
                    };
                } else if (!exec.apiPrompt.completed && typeof exec.apiPrompt.resolve === "function") {
                    exec.apiPrompt.resolve(null);
                }
            } catch (_) {}
        };

        const fetchRawQueue = async () => {
            if (api && typeof api.fetchApi === "function") {
                try {
                    const res = await api.fetchApi("/queue", { cache: "no-store" });
                    if (res && res.ok) {
                        const data = await res.json();
                        if (data && (Array.isArray(data.queue_running) || Array.isArray(data.queue_pending))) {
                            return {
                                running: data.queue_running || [],
                                pending: data.queue_pending || [],
                            };
                        }
                    }
                } catch (_) {}
            }
            if (api && typeof api.getQueue === "function") {
                const queue = await api.getQueue();
                return {
                    running: queue?.queue_running || queue?.Running || [],
                    pending: queue?.queue_pending || queue?.Pending || [],
                };
            }
            return { running: [], pending: [] };
        };

        const patchRgthree = async () => {
            if (rgthreeImportFailed) return;
            try {
                const rgthree = await loadRgthree();
                if (!rgthree || !rgthree.SERVICE) return;
                const service = rgthree.SERVICE;
                const { running, pending } = await fetchRawQueue();
                const runningTuples = running.map(extractQueueTuple).filter(Boolean);
                const pendingTuples = pending.map(extractQueueTuple).filter(Boolean);
                const runningIds = new Set(runningTuples.map(r => r[1]).filter(Boolean));
                const allTuples = [...runningTuples, ...pendingTuples];
                let patched = false;

                for (const tuple of allTuples) {
                    const promptId = tuple[1];
                    const promptData = tuple[2];
                    if (!promptId || !promptData) continue;

                    const promptExecution = service.getOrMakePrompt(promptId);
                    if (!promptExecution.totalNodes || !promptExecution.promptApi) {
                        promptExecution.setPrompt({ output: promptData });
                        settleApiPrompt(promptExecution);
                        if (service.promptsMap) {
                            service.promptsMap.set(promptId, promptExecution);
                        }
                        patched = true;
                    } else if (promptExecution.apiPrompt?.timeout != null) {
                        settleApiPrompt(promptExecution);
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
                                // Settle orphaned placeholder so rgthree's 5s getResolver()
                                // timeout does not throw Uncaught (in promise) undefined.
                                settleApiPrompt(cur);
                                if (cur.id === "unknown" && service.promptsMap) {
                                    service.promptsMap.delete("unknown");
                                }
                            }
                            if (!promptExecution.currentlyExecuting && app?.runningNodeId != null) {
                                const nid = String(app.runningNodeId);
                                promptExecution.currentlyExecuting = {
                                    nodeId: nid,
                                    nodeLabel: promptExecution.getNodeLabel?.(nid),
                                    pass: 0,
                                };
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

                // Clean up any dangling "unknown" placeholder in promptsMap so its
                // 5s apiPrompt timeout cannot emit Uncaught (in promise) undefined.
                const staleUnknown = service.promptsMap?.get?.("unknown");
                if (staleUnknown && staleUnknown !== service.currentExecution) {
                    settleApiPrompt(staleUnknown);
                    service.promptsMap.delete("unknown");
                }

                if (allTuples.length > 0 && (!service.lastQueueRemaining || service.lastQueueRemaining < allTuples.length)) {
                    service.lastQueueRemaining = allTuples.length;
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

        // Delay claim until after app & API client ID initialization,
        // but hydrate rgthree immediately so 5s apiPrompt resolvers never time out.
        setTimeout(() => claimQueueOwnership(false), 500);
        patchRgthree();
        schedulePatchRgthree(250);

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
