import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";

/**
 * Fallback clipboard copy helper that works in non-secure HTTP and headless contexts.
 */
async function copyToClipboard(text) {
    if (!text) return false;
    if (navigator.clipboard && window.isSecureContext) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch (e) {
            console.warn("[SaturnNodes CopyPrompt] Navigator clipboard failed, trying textarea fallback:", e);
        }
    }
    try {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.style.position = "fixed";
        textarea.style.left = "-9999px";
        textarea.style.top = "-9999px";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        const successful = document.execCommand("copy");
        document.body.removeChild(textarea);
        return successful;
    } catch (err) {
        console.error("[SaturnNodes CopyPrompt] Clipboard copy fallback failed:", err);
        return false;
    }
}

function isCopyEnabled(settingKey, defaultVal = true) {
    try {
        let val;
        if (app.extensionManager?.setting?.get) {
            val = app.extensionManager.setting.get(settingKey);
        }
        if ((val === undefined || val === null || val === "") && app.ui?.settings?.getSettingValue) {
            val = app.ui.settings.getSettingValue(settingKey);
        }
        if ((val === undefined || val === null || val === "") && app.ui?.settings?.get) {
            val = app.ui.settings.get(settingKey);
        }
        if (val === undefined || val === null || val === "") {
            return defaultVal;
        }
        return val === true || val === "true" || val === 1 || val === "1";
    } catch (_) {
        return defaultVal;
    }
}

const INSPECT_SVG = `<svg class="size-4 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>`;

function updateButtonGroupBorders(container) {
    if (!container) return;
    const buttons = Array.from(container.children).filter(el => el.tagName === "BUTTON");
    if (buttons.length === 0) return;
    if (buttons.length === 1) {
        buttons[0].classList.remove("rounded-l-lg", "rounded-r-lg", "rounded-none", "rounded-l-none", "rounded-r-none", "border-r", "border-modal-card-badge-border");
        buttons[0].classList.add("rounded-lg");
        return;
    }
    buttons.forEach((btn, index) => {
        btn.classList.remove("rounded-lg", "rounded-l-lg", "rounded-r-lg", "rounded-none", "rounded-l-none", "rounded-r-none", "border-r", "border-modal-card-badge-border");
        if (index === 0) {
            btn.classList.add("rounded-l-lg", "rounded-r-none", "border-r", "border-modal-card-badge-border");
        } else if (index === buttons.length - 1) {
            btn.classList.add("rounded-r-lg", "rounded-l-none");
        } else {
            btn.classList.add("rounded-none", "border-r", "border-modal-card-badge-border");
        }
    });
}

/**
 * Client-side binary PNG chunk parser to extract prompt/parameters directly from ArrayBuffer.
 */
async function extractPromptFromImageUrl(imgSrc) {
    try {
        const resp = await fetch(imgSrc);
        if (!resp.ok) return null;
        const arrayBuffer = await resp.arrayBuffer();
        const dataView = new DataView(arrayBuffer);

        // Verify PNG magic header: 0x89504E47 0x0D0A1A0A
        if (dataView.byteLength < 16) return null;
        if (dataView.getUint32(0) !== 0x89504E47 || dataView.getUint32(4) !== 0x0D0A1A0A) {
            return null;
        }

        let offset = 8;
        const textDecoder = new TextDecoder("utf-8");
        const latin1Decoder = new TextDecoder("latin1");
        const metadata = {};

        while (offset < dataView.byteLength - 8) {
            const length = dataView.getUint32(offset);
            const type = String.fromCharCode(
                dataView.getUint8(offset + 4),
                dataView.getUint8(offset + 5),
                dataView.getUint8(offset + 6),
                dataView.getUint8(offset + 7)
            );

            if (offset + 8 + length > dataView.byteLength) {
                break;
            }
            if (type === "tEXt" || type === "iTXt") {
                const chunkData = new Uint8Array(arrayBuffer, offset + 8, length);
                let nullIndex = 0;
                while (nullIndex < chunkData.length && chunkData[nullIndex] !== 0) nullIndex++;
                if (nullIndex >= chunkData.length) {
                    offset += 12 + length;
                    continue;
                }
                const keyword = latin1Decoder.decode(chunkData.subarray(0, nullIndex));

                let textValue = "";
                if (type === "tEXt") {
                    textValue = latin1Decoder.decode(chunkData.subarray(nullIndex + 1));
                } else if (type === "iTXt") {
                    if (nullIndex + 2 >= chunkData.length) {
                        offset += 12 + length;
                        continue;
                    }
                    const compFlag = chunkData[nullIndex + 1];
                    let textStart = nullIndex + 3;
                    while (textStart < chunkData.length && chunkData[textStart] !== 0) textStart++;
                    if (textStart >= chunkData.length) {
                        offset += 12 + length;
                        continue;
                    }
                    textStart++;
                    while (textStart < chunkData.length && chunkData[textStart] !== 0) textStart++;
                    if (textStart >= chunkData.length) {
                        offset += 12 + length;
                        continue;
                    }
                    textStart++;
                    if (compFlag === 0) {
                        textValue = textDecoder.decode(chunkData.subarray(textStart));
                    }
                }
                if (keyword && textValue) {
                    metadata[keyword.toLowerCase()] = textValue;
                }
            }
            offset += 12 + length;
        }

        // 1. Check A1111 / WebUI / Forge / Civitai parameters
        if (metadata["parameters"]) {
            const lines = metadata["parameters"].split("\n");
            const pos = [];
            for (const line of lines) {
                if (line.trim().startsWith("Negative prompt:") || line.trim().startsWith("Steps:")) break;
                pos.push(line);
            }
            const res = pos.join("\n").trim();
            if (res) return res;
        }

        // 2. Check native ComfyUI prompt graph JSON
        if (metadata["prompt"]) {
            try {
                const promptData = JSON.parse(metadata["prompt"]);
                if (typeof promptData === "object" && promptData !== null) {
                    const startNodes = [];
                    for (const [nid, ndata] of Object.entries(promptData)) {
                        const ctype = ndata?.class_type || "";
                        const inputs = ndata?.inputs || {};
                        if (ctype.includes("Sampler") || ctype.includes("KSampler") || ctype.includes("Guider") || ctype.includes("CFG")) {
                            for (const linkKey of ["positive", "conditioning", "guider"]) {
                                const link = inputs[linkKey];
                                if (Array.isArray(link) && link.length > 0) {
                                    startNodes.push(String(link[0]));
                                }
                            }
                        }
                    }

                    const visited = new Set();
                    const texts = [];

                    function walk(nid) {
                        if (!nid || visited.has(nid)) return;
                        visited.add(nid);
                        const ndata = promptData[nid];
                        if (!ndata || typeof ndata !== "object") return;
                        const inputs = ndata.inputs || {};

                        for (const tkey of ["text", "prompt", "text_g", "text_l", "text_positive", "positive_prompt", "value", "string"]) {
                            const val = inputs[tkey];
                            if (typeof val === "string" && val.trim()) {
                                const s = val.trim();
                                if (!texts.includes(s)) texts.push(s);
                            } else if (Array.isArray(val) && val.length > 0) {
                                walk(String(val[0]));
                            }
                        }

                        for (const [inName, inVal] of Object.entries(inputs)) {
                            if (Array.isArray(inVal) && inVal.length > 0) {
                                const low = inName.toLowerCase();
                                if (low.includes("negative")) continue;
                                if (["conditioning", "positive", "cond", "text", "prompt", "guider"].some(k => low.includes(k))) {
                                    walk(String(inVal[0]));
                                }
                            }
                        }
                    }

                    for (const sn of startNodes) {
                        walk(sn);
                    }

                    if (texts.length) return texts.join("\n");

                    // Fallback: search all text / prompt nodes
                    for (const [nid, ndata] of Object.entries(promptData)) {
                        const ctype = ndata?.class_type || "";
                        const inputs = ndata?.inputs || {};
                        if (ctype.includes("CLIPTextEncode") || ctype.includes("Text") || ctype.includes("Prompt")) {
                            for (const tkey of ["text", "prompt", "text_g", "text_l"]) {
                                const t = inputs[tkey];
                                if (typeof t === "string" && t.trim().length > 1) {
                                    const s = t.trim();
                                    if (!texts.includes(s)) texts.push(s);
                                }
                            }
                        }
                    }
                    if (texts.length) return texts.join("\n");
                }
            } catch (_) {}
        }
    } catch (e) {
        console.warn("[SaturnNodes CopyPrompt] Direct PNG metadata extraction failed:", e);
    }
    return null;
}

/**
 * Helper to fetch image metadata and extract the positive prompt text.
 * Prefers the backend endpoint to avoid downloading multi-MB raw binaries in JS.
 */
async function copyImagePrompt(imgSrc) {
    if (!imgSrc) return false;
    let promptText = null;

    // 1. Prefer server endpoint
    try {
        const url = new URL(imgSrc, window.location.origin);
        let filename = url.searchParams.get("filename");
        let type = url.searchParams.get("type") || "output";
        let subfolder = url.searchParams.get("subfolder") || "";

        if (!filename) {
            const parts = url.pathname.split("/").filter(Boolean);
            filename = parts.length ? decodeURIComponent(parts[parts.length - 1]) : "";
        }

        if (filename) {
            const query = `filename=${encodeURIComponent(filename)}&type=${encodeURIComponent(type)}&subfolder=${encodeURIComponent(subfolder)}`;
            const response = await api.fetchApi(`/saturnnodes/get_image_prompt?${query}`);
            if (response && response.ok) {
                const data = await response.json();
                if (data && data.prompt) {
                    promptText = data.prompt;
                }
            }
        }
    } catch (e) {
        console.warn("[SaturnNodes] Direct prompt fetch failed:", e);
    }

    // 2. Fallback to client-side direct binary PNG chunk extraction
    if (!promptText) {
        try {
            promptText = await extractPromptFromImageUrl(imgSrc);
        } catch (_) {}
    }

    if (promptText) {
        const copied = await copyToClipboard(promptText);
        if (copied && app.extensionManager?.toast?.add) {
            app.extensionManager.toast.add({
                severity: "success",
                summary: "📋 Prompt Copied",
                detail: promptText.length > 80 ? promptText.slice(0, 80) + "..." : promptText,
                life: 3000
            });
        }
        return copied;
    }
    return false;
}

// 1. Hook into Node Context Menu (Right Click)
app.registerExtension({
    name: "ComfyUI.SaturnNodes.CopyPrompt",

    async beforeRegisterNodeDef(nodeType, nodeData) {
        const origGetExtraMenuOptions = nodeType.prototype.getExtraMenuOptions;
        nodeType.prototype.getExtraMenuOptions = function (_, options) {
            if (origGetExtraMenuOptions) origGetExtraMenuOptions.apply(this, arguments);

            if (!isCopyEnabled("SaturnNodes.📋 Prompt Actions.02_EnableContextMenuCopyPrompt")) return;

            const imgs = this.imgs || this.images || (this.widgets && this.widgets.filter(w => w.type === "image" || w.name === "image"));
            if (imgs && imgs.length > 0) {
                options.push({
                    content: "📋 Copy Prompt",
                    callback: async () => {
                        const img = imgs[this.imageIndex || 0];
                        let src = typeof img === "string" ? img : (img?.src || img?.value);
                        if (!src) return;
                        if (typeof img !== "string" && !img?.src && img?.value && (this.comfyClass === "LoadImage" || this.type === "LoadImage")) {
                            const filename = String(img.value);
                            const query = `filename=${encodeURIComponent(filename)}&type=input`;
                            src = `/view?${query}`;
                        }
                        const success = await copyImagePrompt(src);
                        if (!success) {
                            if (app.extensionManager?.toast?.add) {
                                app.extensionManager.toast.add({
                                    severity: "warn",
                                    summary: "SaturnNodes Copy Prompt",
                                    detail: "Could not extract positive prompt from this image.",
                                    life: 3000
                                });
                            } else {
                                alert("SaturnNodes: Could not extract positive prompt from this image.");
                            }
                        }
                    },
                });
            }
        };
    }
});

// 2. Active Interaction Tracking & Image URL Resolution
let lastInteractedAssetCard = null;
let lastInteractedAssetKey = null;

const ASSET_CARD_SELECTOR =
    "div[data-virtual-grid-item], [data-asset-id], .asset-card, [data-testid='asset-card'], [data-node-id], .lg-node, .comfy-image-preview";

function anyCopyActionEnabled() {
    return (
        isCopyEnabled("SaturnNodes.📋 Prompt Actions.01_EnableAssetsCopyPromptButton") ||
        isCopyEnabled("SaturnNodes.📋 Prompt Actions.02_EnableContextMenuCopyPrompt") ||
        isCopyEnabled("SaturnNodes.📋 Prompt Actions.04_EnableInspectAssetButton", false)
    );
}

function assetIdentityKey(card) {
    if (!card) return null;
    const assetId = card.getAttribute?.("data-asset-id")
        || card.closest?.("[data-asset-id]")?.getAttribute?.("data-asset-id");
    if (assetId) return `asset:${assetId}`;
    const img = card.querySelector?.("img");
    if (img && img.src) return `src:${img.src}`;
    return null;
}

function isQueueItemElement(el) {
    if (!el || typeof el.closest !== "function") return false;
    // An asset card is explicitly an asset card in the gallery/history, never a queue job row
    if (el.closest("div[data-virtual-grid-item], [data-asset-id], .asset-card, [data-testid='asset-card']")) {
        return !!el.closest("[data-job-id]");
    }
    return !!el.closest("[data-job-id], .comfy-queue-item, .queue-item, .queue-list-item, .queue-entry");
}

function registerAssetInteraction(target) {
    if (!target) return;
    const card = target.closest?.(ASSET_CARD_SELECTOR);
    if (card && !isQueueItemElement(card)) {
        lastInteractedAssetCard = card;
        lastInteractedAssetKey = assetIdentityKey(card);
    }
}

// The virtual grid recycles card elements. A stored card can therefore be
// detached, or now display a different asset than the one the user clicked.
function getLiveInteractedCard() {
    const card = lastInteractedAssetCard;
    if (!card) return null;
    if (card.isConnected === false) {
        lastInteractedAssetCard = null;
        lastInteractedAssetKey = null;
        return null;
    }
    const key = assetIdentityKey(card);
    if (lastInteractedAssetKey && key && key !== lastInteractedAssetKey) {
        lastInteractedAssetCard = null;
        lastInteractedAssetKey = null;
        return null;
    }
    return card;
}

document.addEventListener("pointerdown", (e) => registerAssetInteraction(e.target), true);
document.addEventListener("click", (e) => registerAssetInteraction(e.target), true);
document.addEventListener("contextmenu", (e) => registerAssetInteraction(e.target), true);

function getActiveImageSrc() {
    // 1. From last clicked / right-clicked / interacted asset card
    const interactedCard = getLiveInteractedCard();
    if (interactedCard) {
        const img = interactedCard.querySelector("img");
        if (img && img.src) return img.src;
    }
    // 2. From currently selected asset card in DOM
    const selected = document.querySelector(
        'div[data-virtual-grid-item] [data-selected="true"], [data-asset-id][data-selected="true"], .asset-card[data-selected="true"]'
    );
    if (selected) {
        const img = selected.querySelector("img");
        if (img && img.src) return img.src;
    }
    // 3. Any active hover card
    const hovered = document.querySelector("div[data-virtual-grid-item]:hover, .asset-card:hover");
    if (hovered) {
        const img = hovered.querySelector("img");
        if (img && img.src) return img.src;
    }
    return null;
}

// 3. Inject Copy Prompt & Inspect Directly Next to Download Button on Asset Cards
function injectCopyPromptNextToDownload(downloadBtn) {
    if (!downloadBtn || !downloadBtn.parentElement) return;

    if (isQueueItemElement(downloadBtn)) return;

    const card = downloadBtn.closest(ASSET_CARD_SELECTOR);
    if (!card) return;
    if (isQueueItemElement(card)) return;

    const img = card.querySelector("img");
    if (!img || !img.src) return;
    if (img.classList.contains("size-8") || img.closest(".size-8, .size-10, .h-12")) return;

    const parent = downloadBtn.parentElement;
    const enableCopy = isCopyEnabled("SaturnNodes.📋 Prompt Actions.01_EnableAssetsCopyPromptButton");
    const enableInspect = isCopyEnabled("SaturnNodes.📋 Prompt Actions.04_EnableInspectAssetButton", false);

    if (!enableCopy && !enableInspect) return;

    let baseClasses = downloadBtn.className
        .replace(/\brounded-[a-z0-9-]+\b/g, "")
        .replace(/\brounded\b/g, "")
        .replace(/\bborder-r\b/g, "")
        .replace(/\bborder-modal-card-badge-border\b/g, "")
        .trim();

    if (!baseClasses || baseClasses.length < 5) {
        baseClasses = "inline-flex items-center justify-center font-medium font-inter transition-colors focus-visible:outline-hidden disabled:pointer-events-none disabled:opacity-50 border border-transparent shadow-xs cursor-pointer bg-modal-card-badge-background text-modal-card-badge-foreground hover:bg-modal-card-badge-background-hover size-8 p-0";
    }

    const hasModernIcons = !!(
        downloadBtn.querySelector("[class*='icon-']") ||
        document.querySelector("[class*='icon-[lucide']")
    );

    let lastBtn = downloadBtn;

    // 1. Copy Prompt Button
    let copyBtn = parent.querySelector(".saturnnodes-hover-copy");
    if (enableCopy) {
        if (!copyBtn) {
            copyBtn = document.createElement("button");
            copyBtn.type = "button";
            copyBtn.title = "Copy Prompt";
            copyBtn.setAttribute("aria-label", "Copy Prompt");
            copyBtn.className = `saturnnodes-hover-btn saturnnodes-hover-copy ${baseClasses} shrink-0`;

            if (hasModernIcons) {
                copyBtn.innerHTML = `<i class="icon-[lucide--copy] size-4 pointer-events-none"></i>`;
            } else {
                copyBtn.innerHTML = `<svg class="size-4 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
            }

            copyBtn.onclick = async (e) => {
                e.preventDefault();
                e.stopPropagation();
                // Resolve the card/image at click time: the grid may have
                // recycled this card for another asset since injection.
                const liveCard = copyBtn.closest(ASSET_CARD_SELECTOR) || card;
                const activeImg = liveCard.querySelector("img") || img;
                if (!activeImg || !activeImg.src) return;
                const success = await copyImagePrompt(activeImg.src);
                if (copyBtn._resetTimer) clearTimeout(copyBtn._resetTimer);
                if (hasModernIcons) {
                    copyBtn.innerHTML = success
                        ? `<i class="icon-[lucide--check] size-4 text-emerald-600 pointer-events-none"></i>`
                        : `<i class="icon-[lucide--x] size-4 text-rose-600 pointer-events-none"></i>`;
                    copyBtn._resetTimer = setTimeout(() => {
                        copyBtn._resetTimer = null;
                        copyBtn.innerHTML = `<i class="icon-[lucide--copy] size-4 pointer-events-none"></i>`;
                    }, 2000);
                } else {
                    copyBtn.innerHTML = success
                        ? `<svg class="size-4 text-emerald-600 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>`
                        : `<svg class="size-4 text-rose-600 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
                    copyBtn._resetTimer = setTimeout(() => {
                        copyBtn._resetTimer = null;
                        copyBtn.innerHTML = `<svg class="size-4 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
                    }, 2000);
                }
            };
            parent.insertBefore(copyBtn, lastBtn.nextSibling);
        }
        lastBtn = copyBtn;
    } else if (copyBtn) {
        copyBtn.remove();
    }

    // 2. Inspect Asset (Zoom) Button
    let inspectBtn = parent.querySelector(".saturnnodes-hover-inspect");
    if (enableInspect) {
        if (!inspectBtn) {
            inspectBtn = document.createElement("button");
            inspectBtn.type = "button";
            inspectBtn.title = "Inspect asset";
            inspectBtn.setAttribute("aria-label", "Inspect asset");
            inspectBtn.className = `saturnnodes-hover-btn saturnnodes-hover-inspect ${baseClasses} shrink-0`;
            inspectBtn.innerHTML = INSPECT_SVG;

            inspectBtn.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                const liveCard = inspectBtn.closest(ASSET_CARD_SELECTOR) || card;
                const target = liveCard.querySelector(".aspect-square, [class*='aspect-square'], img") || img;
                if (target) {
                    target.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, view: window }));
                }
            };
            parent.insertBefore(inspectBtn, lastBtn.nextSibling);
        }
        lastBtn = inspectBtn;
    } else if (inspectBtn) {
        inspectBtn.remove();
    }

    updateButtonGroupBorders(parent);
}

const CONTEXT_MENU_SELECTOR = '.p-contextmenu, [data-pc-name="contextmenu"], [role="menu"], [data-reka-menu-content]';

// 4. Inject Copy Prompt into Context Menu (Reka UI & PrimeVue) Next to Download Item
function injectContextMenuCopy(contextMenu) {
    if (!contextMenu) return;
    if (contextMenu.querySelector(".saturnnodes-contextmenu-copy")) return;
    if (!isCopyEnabled("SaturnNodes.📋 Prompt Actions.02_EnableContextMenuCopyPrompt")) return;

    // Guard: strictly ignore top menu, menubar, command menus, and main application menus!
    if (
        contextMenu.closest?.(".comfy-command-menu, .comfy-menu, .p-menubar, [data-pc-name='menubar'], [data-pc-name='tieredmenu']") ||
        contextMenu.classList?.contains("comfy-command-menu") ||
        contextMenu.classList?.contains("p-tieredmenu") ||
        contextMenu.querySelector?.(".p-menubar-root-list, .p-tieredmenu-root-list, [aria-label='File'], [aria-label='New'], [aria-label='Edit'], [aria-label='View']")
    ) {
        return;
    }

    let downloadLi = null;
    const candidates = contextMenu.querySelectorAll('[role="menuitem"], [data-pc-section="item"]');
    for (const item of candidates) {
        const label = (item.getAttribute("aria-label") || "").trim().toLowerCase();
        const text = (item.textContent || "").trim().toLowerCase();

        // Strictly ignore workflow export / save actions
        if (label.includes("export") || text.includes("export") || label.includes("save as") || text.includes("save as")) {
            continue;
        }

        if (label === "download" || label === "download image" || text === "download" || text === "download image") {
            downloadLi = item;
            break;
        }

        if (!downloadLi && (label.includes("download") || text.includes("download"))) {
            downloadLi = item;
        }
    }
    if (!downloadLi || !downloadLi.parentElement) return;

    const isPrimeVueItem = downloadLi.tagName === "LI" || downloadLi.hasAttribute("data-pc-section");
    const hasModernIcons = !!(
        downloadLi.querySelector("[class*='icon-']") ||
        document.querySelector("[class*='icon-[lucide']")
    );
    const copyIconHtml = hasModernIcons
        ? `<i class="icon-[lucide--copy] size-4"></i>`
        : `<svg class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;

    let copyItem;
    if (isPrimeVueItem) {
        const refBtn = downloadLi.querySelector("button");
        const btnClass = refBtn
            ? refBtn.className
            : "relative inline-flex items-center gap-2 cursor-pointer touch-manipulation whitespace-nowrap appearance-none border-none font-medium font-inter transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 text-secondary-foreground bg-secondary-background hover:bg-secondary-background-hover h-8 rounded-lg p-2 text-xs w-full justify-start p-contextmenu-item-link";

        copyItem = document.createElement("li");
        copyItem.className = "p-contextmenu-item saturnnodes-contextmenu-copy";
        copyItem.setAttribute("role", "menuitem");
        copyItem.setAttribute("aria-label", "Copy prompt");
        copyItem.setAttribute("data-pc-section", "item");
        copyItem.setAttribute("data-p-active", "false");
        copyItem.setAttribute("data-p-focused", "false");

        const contentDiv = document.createElement("div");
        contentDiv.className = "p-contextmenu-item-content";
        contentDiv.setAttribute("data-pc-section", "itemcontent");

        const btn = document.createElement("button");
        btn.className = btnClass;
        btn.setAttribute("tabindex", "-1");
        btn.setAttribute("data-pc-section", "itemlink");
        btn.innerHTML = `${copyIconHtml}<span>Copy prompt</span>`;

        contentDiv.appendChild(btn);
        copyItem.appendChild(contentDiv);
    } else {
        // Reka UI (ComfyUI frontend 1.61+): mirror the sibling menuitem's tag & classes
        copyItem = document.createElement(downloadLi.tagName.toLowerCase());
        copyItem.className = `${downloadLi.className || ""} saturnnodes-contextmenu-copy`.trim();
        copyItem.setAttribute("role", "menuitem");
        copyItem.setAttribute("aria-label", "Copy prompt");
        copyItem.setAttribute("tabindex", "-1");
        copyItem.innerHTML = `${copyIconHtml}<span>Copy prompt</span>`;
    }

    copyItem.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const span = copyItem.querySelector("span");
        const src = getActiveImageSrc();
        if (src) {
            const success = await copyImagePrompt(src);
            if (span) span.textContent = success ? "Copied! ✅" : "Failed to copy ❌";
        } else {
            if (span) span.textContent = "No image found ❌";
        }
    });

    downloadLi.parentElement.insertBefore(copyItem, downloadLi.nextSibling);
}

// 5. Fallback Hook for Older Frontend Action Bars
function injectHoverCopyAction(overlayBar) {
    if (!overlayBar) return;
    if (!isCopyEnabled("SaturnNodes.📋 Prompt Actions.01_EnableAssetsCopyPromptButton")) return;

    if (isQueueItemElement(overlayBar)) return;

    const downloadBtn = overlayBar.querySelector('button[aria-label="Download"], button[aria-label*="ownload" i]');
    if (downloadBtn) {
        injectCopyPromptNextToDownload(downloadBtn);
        return;
    }

    const iconGroup =
        overlayBar.querySelector(".flex.shrink-0") ||
        overlayBar.querySelector('button[aria-label="Zoom in"]')?.parentElement ||
        overlayBar.querySelector('button[aria-label*="zoom" i]')?.parentElement ||
        overlayBar;

    const parentCard = overlayBar.closest(ASSET_CARD_SELECTOR);
    if (!parentCard) return;
    if (isQueueItemElement(parentCard)) return;

    const img = parentCard.querySelector("img");
    if (!img || !img.src) return;
    if (img.classList.contains("size-8") || img.closest(".size-8, .size-10, .h-12")) return;

    // Older action bars keep injected children when they are reused for the
    // next asset. Drop a button that is bound to a previous asset instead of
    // leaving it to copy the old image.
    const assetKey = assetIdentityKey(parentCard) || "";
    const existingBtn = overlayBar.querySelector(".saturnnodes-hover-copy");
    if (existingBtn && existingBtn.dataset.saturnnodesAssetKey === assetKey) return;
    if (existingBtn) existingBtn.remove();

    const copyBtn = document.createElement("button");
    copyBtn.className =
        "saturnnodes-hover-btn saturnnodes-hover-copy relative inline-flex items-center justify-center cursor-pointer touch-manipulation appearance-none border-none text-xs font-medium font-inter transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 bg-white text-gray-700 hover:bg-gray-100 size-8 p-0 rounded-none pointer-events-auto border-r border-gray-200 shrink-0";
    copyBtn.title = "Copy Prompt";
    copyBtn.setAttribute("aria-label", "Copy Prompt");
    copyBtn.setAttribute("data-pd-tooltip", "true");
    copyBtn.dataset.saturnnodesAssetKey = assetKey;
    copyBtn.innerHTML = "<span class='text-sm pointer-events-none'>📋</span>";

    copyBtn.onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        // Re-resolve at click time: the overlay may now belong to another asset.
        const liveCard = copyBtn.closest(ASSET_CARD_SELECTOR) || parentCard;
        const liveImg = liveCard.querySelector("img") || img;
        if (!liveImg || !liveImg.src) return;
        const success = await copyImagePrompt(liveImg.src);
        if (copyBtn._resetTimer) clearTimeout(copyBtn._resetTimer);
        if (success) {
            copyBtn.innerHTML = "<span class='text-sm pointer-events-none'>✅</span>";
        } else {
            copyBtn.innerHTML = "<span class='text-sm pointer-events-none'>❌</span>";
        }
        copyBtn._resetTimer = setTimeout(() => {
            copyBtn._resetTimer = null;
            copyBtn.innerHTML = "<span class='text-sm pointer-events-none'>📋</span>";
        }, 2000);
    };

    const moreBtn =
        iconGroup.querySelector('button[aria-label="More options"]') ||
        iconGroup.querySelector('button[aria-label="More"]') ||
        iconGroup.lastElementChild;

    if (moreBtn && moreBtn.parentElement === iconGroup) {
        iconGroup.insertBefore(copyBtn, moreBtn);
    } else {
        iconGroup.appendChild(copyBtn);
    }
}

// 6. Active Scanner for Dynamic Virtual Grid & Context Menus
function scanAndInject() {
    if (!anyCopyActionEnabled()) return;
    const downloadBtns = document.querySelectorAll(
        'button[aria-label="Download"], button[aria-label*="ownload" i]'
    );
    downloadBtns.forEach(injectCopyPromptNextToDownload);

    const menus = document.querySelectorAll(CONTEXT_MENU_SELECTOR);
    menus.forEach(injectContextMenuCopy);

    const olderOverlays = document.querySelectorAll(
        '[data-testid="asset-card-actions"], .asset-card-overlay, .asset-item-overlay'
    );
    olderOverlays.forEach(injectHoverCopyAction);
}

// Delegated hover listener for instant injection during virtual scrolling
document.addEventListener("pointerover", (e) => {
    if (!anyCopyActionEnabled()) return;
    const btn = e.target.closest?.('button[aria-label="Download"], button[aria-label*="ownload" i]');
    if (btn) {
        injectCopyPromptNextToDownload(btn);
        return;
    }
    const card = e.target.closest?.('div[data-virtual-grid-item], [data-asset-id], .asset-card');
    if (card) {
        const cardDl = card.querySelector('button[aria-label="Download"], button[aria-label*="ownload" i]');
        if (cardDl) injectCopyPromptNextToDownload(cardDl);
    }
    const menu = e.target.closest?.(CONTEXT_MENU_SELECTOR);
    if (menu) {
        injectContextMenuCopy(menu);
    }
}, { passive: true });

// MutationObserver for DOM changes
const observer = new MutationObserver((mutations) => {
    if (!anyCopyActionEnabled()) return;
    for (const mutation of mutations) {
        if (mutation.type === "childList") {
            for (const node of mutation.addedNodes) {
                if (node.nodeType === Node.ELEMENT_NODE) {
                    if (isQueueItemElement(node)) continue;

                    if (node.matches?.('button[aria-label="Download"], button[aria-label*="ownload" i]')) {
                        injectCopyPromptNextToDownload(node);
                    } else if (node.matches?.(CONTEXT_MENU_SELECTOR)) {
                        injectContextMenuCopy(node);
                    } else if (node.matches?.('[data-testid="asset-card-actions"], .asset-card-overlay, .asset-item-overlay')) {
                        injectHoverCopyAction(node);
                    } else if (node.querySelectorAll) {
                        const dlBtns = node.querySelectorAll('button[aria-label="Download"], button[aria-label*="ownload" i]');
                        dlBtns.forEach(injectCopyPromptNextToDownload);

                        const ctxMenus = node.querySelectorAll(CONTEXT_MENU_SELECTOR);
                        ctxMenus.forEach(injectContextMenuCopy);

                        const overlays = node.querySelectorAll('[data-testid="asset-card-actions"], .asset-card-overlay, .asset-item-overlay');
                        overlays.forEach(injectHoverCopyAction);
                    }
                }
            }
        }
    }
});
observer.observe(document.body, { childList: true, subtree: true });

// Run initial scanner once on DOM ready; MutationObserver + pointerover handle
// all subsequent dynamic cards and context menus without a 500ms global poll.
if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scanAndInject);
} else {
    scanAndInject();
}


