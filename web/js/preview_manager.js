class PreviewManagerClass {
    constructor() {
        this.latestImage = null;
        this.latestSamplerId = null;
        this.listeners = new Set();
        this.api = null;
        this.app = null;
        this.initialized = false;
        this.pollTimer = null;
        this.isExecuting = false;
        this.receivedWsPreview = false;
        this.seenDomPreviewSrcs = new Set();
        this.currentExecutingNodeId = null;
        this.previousUrl = null;
        this._pendingRevokes = new Map();
        this._frameSeq = 0;
        this._latestAppliedSeq = 0;
        this._lastDomCheckTs = 0;
        this._decodingBlob = false;
        this._queuedBlob = null;
    }

    init(appInstance, apiInstance) {
        if (this.initialized) return;
        this.app = appInstance;
        this.api = apiInstance;
        this.initialized = true;
        this.setupListener();
        this.syncPolling();
    }

    registerNode(node) {
        this.listeners.add(node);
        if (this.latestImage) {
            try {
                node.onNewPreview(this.latestImage, this.latestSamplerId);
            } catch (e) {
                console.error("[SaturnNodes PreviewManager] Listener error:", e);
            }
        }
        this.syncPolling();
    }

    unregisterNode(node) {
        this.listeners.delete(node);
        this.syncPolling();
    }

    setExecuting(executing) {
        this.isExecuting = Boolean(executing);
        this.syncPolling();
    }

    syncPolling() {
        const shouldPoll = this.listeners.size > 0 && this.isExecuting && !this.receivedWsPreview;
        if (shouldPoll && !this.pollTimer) {
            this.pollTimer = setInterval(() => {
                if (this.listeners.size > 0 && this.isExecuting) {
                    this.checkDomPreviewImages();
                } else {
                    this.stopPolling();
                }
            }, 500);
        } else if (!shouldPoll && this.pollTimer) {
            this.stopPolling();
        }
    }

    stopPolling() {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }

    setupListener() {
        if (!this.api) return;

        this.api.addEventListener("execution_start", () => {
            this.setExecuting(true);
        });

        this.api.addEventListener("executing", (event) => {
            const detail = event?.detail;
            this.currentExecutingNodeId = (detail !== null && detail !== undefined) ? String(detail) : null;
            this.setExecuting(detail !== null && detail !== undefined);
            if (this.isExecuting) {
                this.checkDomPreviewImages();
            }
        });

        this.api.addEventListener("progress", (event) => {
            const nodeId = event?.detail?.node;
            if (nodeId !== null && nodeId !== undefined) {
                this.currentExecutingNodeId = String(nodeId);
            }
            this.setExecuting(true);
            this.checkDomPreviewImages();
        });

        this.api.addEventListener("progress_state", (event) => {
            const nodes = event?.detail?.nodes;
            if (!nodes || typeof nodes !== "object") return;
            let runningId = null;
            for (const [key, state] of Object.entries(nodes)) {
                if (state && state.state === "running") {
                    runningId = state.display_node_id ?? state.node_id ?? key;
                    break;
                }
            }
            if (runningId !== null && runningId !== undefined) {
                this.currentExecutingNodeId = String(runningId);
                this.setExecuting(true);
                this.checkDomPreviewImages();
            }
        });

        this.api.addEventListener("execution_success", () => {
            this.currentExecutingNodeId = null;
            this.setExecuting(false);
        });

        this.api.addEventListener("execution_interrupted", () => {
            this.currentExecutingNodeId = null;
            this.setExecuting(false);
        });

        this.api.addEventListener("execution_error", () => {
            this.currentExecutingNodeId = null;
            this.setExecuting(false);
        });

        this.api.addEventListener("status", (e) => {
            const remaining = e?.detail?.exec_info?.queue_remaining;
            if (remaining === 0) {
                this.currentExecutingNodeId = null;
                this.setExecuting(false);
            }
        });

        this.api.addEventListener("b_preview_with_metadata", (event) => {
            const detail = event?.detail;
            if (!detail) return;
            const { blob, nodeId, displayNodeId } = detail;
            if (!(blob instanceof Blob)) return;
            this.receivedWsPreview = true;
            this.stopPolling();
            this.setExecuting(true);
            const samplerId = displayNodeId ?? nodeId ?? this.currentExecutingNodeId ?? null;
            this.processBlob(blob, samplerId);
        });

        // Only attach the deprecated legacy b_preview listener if explicitly unsupported
        // (avoids ComfyUI v1.63.0 deprecation warnings on modern servers).
        if (this.api.supports_preview_metadata === false) {
            this.api.addEventListener("b_preview", (event) => {
                const blob = event?.detail;
                if (!(blob instanceof Blob)) return;

                this.receivedWsPreview = true;
                this.stopPolling();
                this.setExecuting(true);
                const samplerId = this.currentExecutingNodeId !== null
                    ? this.currentExecutingNodeId
                    : (this.app?.runningNodeId ?? null);
                this.processBlob(blob, samplerId);
            });
        }
    }

    markExistingDomPreviewsSeen() {
        if (typeof document === "undefined") return;
        const images = document.querySelectorAll(
            '[data-node-id] img[src^="blob:"], [data-widgets-grid-node-id] img[src^="blob:"], .lg-node img[src^="blob:"], img[alt*="Live sampling preview"]'
        );
        images.forEach(imgEl => {
            const src = imgEl.src;
            if (!src || !src.startsWith("blob:")) return;
            if (imgEl.closest?.("#saturnnodes-floating-latent-dock, .lora-visual-container, .saturn-char-root")) return;
            imgEl.dataset.lastSaturnNodesSrc = src;
            this.seenDomPreviewSrcs.add(src);
        });
    }

    checkDomPreviewImages() {
        if (this.listeners.size === 0 || !this.isExecuting || this.receivedWsPreview) return;
        const now = (typeof performance !== "undefined" ? performance.now() : Date.now());
        if (now - this._lastDomCheckTs < 250) return;
        this._lastDomCheckTs = now;

        // Locale-independent lookup: match blob preview <img> elements inside canvas nodes
        // as primary selector, keeping English alt text only as secondary fallback.
        const images = document.querySelectorAll(
            '[data-node-id] img[src^="blob:"], [data-widgets-grid-node-id] img[src^="blob:"], .lg-node img[src^="blob:"], img[alt*="Live sampling preview"]'
        );
        images.forEach(imgEl => {
            const src = imgEl.src;
            if (!src || !src.startsWith("blob:")) return;
            if (imgEl.closest?.("#saturnnodes-floating-latent-dock, .lora-visual-container, .saturn-char-root")) return;

            // Always mark already-mounted blob URLs as seen. When switching
            // workflows while idle, Vue remounts that workflow's old preview
            // <img> with a fresh DOM node — ignoring it while not executing
            // prevents the dock from jumping back to another workflow's last latent.
            const alreadySeen = imgEl.dataset.lastSaturnNodesSrc === src || this.seenDomPreviewSrcs.has(src);
            imgEl.dataset.lastSaturnNodesSrc = src;
            this.seenDomPreviewSrcs.add(src);
            if (this.seenDomPreviewSrcs.size > 200) {
                const first = this.seenDomPreviewSrcs.values().next().value;
                if (first) this.seenDomPreviewSrcs.delete(first);
            }
            if (alreadySeen || !this.isExecuting) return;

            const nodeEl = imgEl.closest('[data-node-id], [data-widgets-grid-node-id], .lg-node');
            const nodeId = nodeEl ? (nodeEl.dataset.nodeId || nodeEl.dataset.widgetsGridNodeId || nodeEl.getAttribute('data-node-id')) : null;
            const resolvedNodeId = nodeId ?? this.currentExecutingNodeId ?? this.app?.runningNodeId ?? null;

            const seq = ++this._frameSeq;
            const img = new Image();
            img.onload = () => {
                if (seq < this._latestAppliedSeq) return;
                this._latestAppliedSeq = seq;
                this.updatePreview(img, resolvedNodeId);
            };
            img.src = src;
        });
    }

    _scheduleRevoke(url, delayMs = 5000) {
        if (!url || url === this.previousUrl) return;
        if (this._pendingRevokes.has(url)) return;
        const timer = setTimeout(() => {
            this._pendingRevokes.delete(url);
            if (url === this.previousUrl) return;
            try { URL.revokeObjectURL(url); } catch (_) {}
        }, delayMs);
        this._pendingRevokes.set(url, timer);
    }

    processBlob(blob, samplerId) {
        // Serialize Image decodes so rapid WS previews never pile up concurrent decodes (AUD-052)
        if (this._decodingBlob) {
            this._queuedBlob = { blob, samplerId };
            return;
        }
        this._decodingBlob = true;
        const seq = ++this._frameSeq;
        const url = URL.createObjectURL(blob);
        const img = new Image();
        const cleanupUrl = () => {
            try { URL.revokeObjectURL(url); } catch (_) {}
        };
        const finishDecode = () => {
            this._decodingBlob = false;
            const queued = this._queuedBlob;
            this._queuedBlob = null;
            if (queued) {
                this.processBlob(queued.blob, queued.samplerId);
            }
        };
        img.onload = () => {
            if (seq < this._latestAppliedSeq) {
                cleanupUrl();
                finishDecode();
                return;
            }
            this._latestAppliedSeq = seq;
            const oldUrl = this.previousUrl;
            this.previousUrl = url;

            const id = samplerId !== null && samplerId !== undefined ? String(samplerId) : null;
            this.updatePreview(img, id);

            // Defer revoking the superseded blob URL so async <img> consumers
            // (PreviewLatentLive, Lightbox, etc.) finish rendering without
            // hitting net::ERR_FILE_NOT_FOUND.
            if (oldUrl && oldUrl !== url) {
                this._scheduleRevoke(oldUrl);
            }
            finishDecode();
        };
        img.onerror = () => {
            cleanupUrl();
            finishDecode();
        };
        img.onabort = cleanupUrl;
        img.src = url;
    }

    updatePreview(img, samplerId) {
        this.latestImage = img;
        this.latestSamplerId = samplerId;

        for (const node of this.listeners) {
            try {
                node.onNewPreview(img, samplerId);
            } catch (e) {
                console.error("[SaturnNodes PreviewManager] Listener error:", e);
            }
        }
    }
}

export const PreviewManager = new PreviewManagerClass();
