import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { authenticatedFetch } from "./js/auth_helper.js";

app.registerExtension({
    name: "ComfyUI.SaturnNodes.PersistentQueue",
    async setup() {
        let rgthreeModule = null;
        let rgthreeUnavailable = false;
        const loadRgthree = async () => {
            if (rgthreeModule) return rgthreeModule;
            if (rgthreeUnavailable) return null;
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
        };

        const patchRgthree = async () => {
            if (rgthreeUnavailable) return;
            try {
                const rgthree = await loadRgthree();
                if (rgthree && rgthree.SERVICE) {
                    const queue = await api.getQueue();
                    const running = queue.queue_running || queue.Running || [];
                    const pending = queue.queue_pending || queue.Pending || [];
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
                            if (running.some(r => r[1] === promptId)) {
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

        const claimQueueOwnership = async () => {
            if (api && api.clientId) {
                try {
                    await authenticatedFetch("/saturnnodes/persistent_queue/claim", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ client_id: api.clientId })
                    });
                    
                    // Wait for server to sync queue state back to clients, then patch rgthree
                    setTimeout(patchRgthree, 150);
                    setTimeout(patchRgthree, 600);
                } catch (e) {
                    console.error("[SaturnNodes PersistentQueue] Error claiming queue ownership:", e);
                }
            }
        };

        // Delay execution until after app & API client ID initialization
        setTimeout(claimQueueOwnership, 500);
        setTimeout(patchRgthree, 800);

        if (api && api.addEventListener) {
            api.addEventListener("status", () => {
                claimQueueOwnership();
                setTimeout(patchRgthree, 200);
            });
            
            api.addEventListener("execution_start", (e) => {
                setTimeout(patchRgthree, 50);
            });

            api.addEventListener("executing", (e) => {
                if (e && e.detail) {
                    patchRgthree();
                }
            });
        }
    }
});
