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
        this.seenDomPreviewSrcs = new Set();
        this.currentExecutingNodeId = null;
        this.previousUrl = null;
        this._frameSeq = 0;
        this._latestAppliedSeq = 0;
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
        const shouldPoll = this.listeners.size > 0 && this.isExecuting;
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
            this.currentExecutingNodeId = detail ?? null;
            this.setExecuting(detail !== null && detail !== undefined);
            if (this.isExecuting) {
                this.checkDomPreviewImages();
            }
        });

        this.api.addEventListener("progress", () => {
            this.setExecuting(true);
            this.checkDomPreviewImages();
        });

        this.api.addEventListener("execution_interrupted", () => {
            this.setExecuting(false);
        });

        this.api.addEventListener("execution_error", () => {
            this.setExecuting(false);
        });

        this.api.addEventListener("status", (e) => {
            const remaining = e?.detail?.exec_info?.queue_remaining;
            if (remaining === 0) {
                this.setExecuting(false);
            }
        });

        this.api.addEventListener("b_preview_with_metadata", (event) => {
            const detail = event?.detail;
            if (!detail) return;
            const { blob, nodeId, displayNodeId } = detail;
            if (!(blob instanceof Blob)) return;
            this.setExecuting(true);
            this.processBlob(blob, displayNodeId || nodeId);
        });

        this.api.addEventListener("b_preview", (event) => {
            if (this.api.serverSupportsFeature?.("supports_preview_metadata")) return;
            const blob = event?.detail;
            if (!(blob instanceof Blob)) return;

            this.setExecuting(true);
            const samplerId = this.currentExecutingNodeId !== null
                ? this.currentExecutingNodeId
                : (this.app?.runningNodeId || null);
            this.processBlob(blob, samplerId);
        });
    }

    checkDomPreviewImages() {
        if (this.listeners.size === 0 || !this.isExecuting) return;

        const images = document.querySelectorAll('img[alt*="Live sampling preview"]');
        images.forEach(imgEl => {
            const src = imgEl.src;
            if (!src || !src.startsWith("blob:")) return;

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

            const seq = ++this._frameSeq;
            const img = new Image();
            img.onload = () => {
                if (seq < this._latestAppliedSeq) return;
                this._latestAppliedSeq = seq;
                this.updatePreview(img, nodeId || this.currentExecutingNodeId);
            };
            img.src = src;
        });
    }

    processBlob(blob, samplerId) {
        const seq = ++this._frameSeq;
        const url = URL.createObjectURL(blob);
        const img = new Image();
        const cleanupUrl = () => {
            try { URL.revokeObjectURL(url); } catch (_) {}
        };
        img.onload = () => {
            if (seq < this._latestAppliedSeq) {
                cleanupUrl();
                return;
            }
            this._latestAppliedSeq = seq;
            if (this.previousUrl) {
                try { URL.revokeObjectURL(this.previousUrl); } catch (_) {}
            }
            this.previousUrl = url;

            const id = samplerId !== null && samplerId !== undefined ? String(samplerId) : null;
            this.updatePreview(img, id);
        };
        img.onerror = cleanupUrl;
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
