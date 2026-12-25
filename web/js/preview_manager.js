let currentExecutingNodeId = null;
let previousUrl = null;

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
    }

    init(appInstance, apiInstance) {
        if (this.initialized) return;
        this.app = appInstance;
        this.api = apiInstance;
        this.initialized = true;
        this.setupListener();
        this.startSafePolling();
    }

    registerNode(node) {
        this.listeners.add(node);
        if (this.latestImage) {
            node.onNewPreview(this.latestImage, this.latestSamplerId);
        }
    }

    unregisterNode(node) {
        this.listeners.delete(node);
    }

    setupListener() {
        if (!this.api) return;

        this.api.addEventListener("execution_start", () => {
            this.isExecuting = true;
        });

        this.api.addEventListener("executing", ({ detail }) => {
            currentExecutingNodeId = detail;
            this.isExecuting = detail !== null && detail !== undefined;
            if (this.isExecuting) {
                this.checkDomPreviewImages();
            }
        });

        this.api.addEventListener("progress", () => {
            this.isExecuting = true;
            this.checkDomPreviewImages();
        });

        this.api.addEventListener("execution_interrupted", () => {
            this.isExecuting = false;
        });

        this.api.addEventListener("execution_error", () => {
            this.isExecuting = false;
        });

        this.api.addEventListener("status", (e) => {
            const remaining = e?.detail?.exec_info?.queue_remaining;
            if (remaining === 0) {
                this.isExecuting = false;
            }
        });

        this.api.addEventListener("b_preview_with_metadata", (event) => {
            const { blob, nodeId, displayNodeId } = event.detail;
            if (!(blob instanceof Blob)) return;
            this.isExecuting = true;
            this.processBlob(blob, displayNodeId || nodeId);
        });

        this.api.addEventListener("b_preview", (event) => {
            if (this.api.serverSupportsFeature?.("supports_preview_metadata")) return;
            const blob = event.detail;
            if (!(blob instanceof Blob)) return;

            this.isExecuting = true;
            const samplerId = currentExecutingNodeId !== null ? currentExecutingNodeId : (this.app?.runningNodeId || null);
            this.processBlob(blob, samplerId);
        });
    }

    checkDomPreviewImages() {
        if (this.listeners.size === 0) return;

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

            const img = new Image();
            img.onload = () => {
                this.updatePreview(img, nodeId || currentExecutingNodeId);
            };
            img.src = src;
        });
    }

    startSafePolling() {
        if (this.pollTimer) clearInterval(this.pollTimer);
        // Gentle 500ms check ONLY when preview nodes exist on canvas
        this.pollTimer = setInterval(() => {
            if (this.listeners.size > 0) {
                this.checkDomPreviewImages();
            }
        }, 500);
    }

    processBlob(blob, samplerId) {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
            if (previousUrl) {
                URL.revokeObjectURL(previousUrl);
            }
            previousUrl = url;

            const id = samplerId !== null ? String(samplerId) : null;
            this.updatePreview(img, id);
        };
        img.src = url;
    }

    updatePreview(img, samplerId) {
        this.latestImage = img;
        this.latestSamplerId = samplerId;

        for (const node of this.listeners) {
            node.onNewPreview(img, samplerId);
        }
    }
}

export const PreviewManager = new PreviewManagerClass();
