import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { apiUrl, getBoolSetting } from "./graph_utils.js";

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
    return getBoolSetting(app, settingKey, defaultVal);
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

        const checkParameters = isCopyEnabled("SaturnNodes.📋 Prompt Actions.03_CheckParametersMetadata", true);
        const checkGraph = isCopyEnabled("SaturnNodes.📋 Prompt Actions.04_CheckWorkflowPromptGraph", true);

        // 1. Check A1111 / WebUI / Forge / Civitai parameters
        if (checkParameters && metadata["parameters"]) {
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
        if (checkGraph && metadata["prompt"]) {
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

                    const isBatchSource = (ct) => {
                        const low = String(ct || "").toLowerCase();
                        return low.includes("iterator") || low.includes("promptqueue") || low.includes("promptcounter");
                    };

                    function walk(nid) {
                        if (!nid || visited.has(nid)) return;
                        visited.add(nid);
                        const ndata = promptData[nid];
                        if (!ndata || typeof ndata !== "object") return;
                        if (isBatchSource(ndata.class_type)) return;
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

                    // Fallback: search all text / prompt nodes (skipping negative and batch sources)
                    for (const [nid, ndata] of Object.entries(promptData)) {
                        const ctype = ndata?.class_type || "";
                        if (ctype.toLowerCase().includes("negative") || isBatchSource(ctype)) continue;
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

    // 1. Prefer server endpoint (skip for blob:/data: URLs which don't exist on server) (AUD-044)
    const isLocalSyntheticUrl = /^(?:blob:|data:)/i.test(String(imgSrc).trim());
    if (!isLocalSyntheticUrl) {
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
                            src = apiUrl(api, `/view?${query}`);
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
    "div[data-virtual-grid-item], [data-asset-id], .asset-card, [data-testid='asset-card'], .comfy-image-preview";

function anyCopyActionEnabled() {
    return (
        isCopyEnabled("SaturnNodes.📋 Prompt Actions.01_EnableAssetsCopyPromptButton") ||
        isCopyEnabled("SaturnNodes.📋 Prompt Actions.02_EnableContextMenuCopyPrompt")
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

const DOWNLOAD_ICON_SELECTOR = '[class*="icon-[lucide--download]"], [class*="lucide--download"]';
const ELLIPSIS_ICON_SELECTOR = '[class*="icon-[lucide--ellipsis]"], [class*="lucide--ellipsis"]';
const DOWNLOAD_BTN_FALLBACK_SELECTOR = 'button[aria-label="Download"], button[aria-label*="ownload" i]';

function isDownloadActionButton(el) {
    if (!el || el.tagName !== "BUTTON") return false;
    if (el.classList?.contains("saturnnodes-hover-btn")) return false;
    if (el.querySelector?.(DOWNLOAD_ICON_SELECTOR)) return true;
    const parent = el.parentElement;
    if (parent && parent.children) {
        const siblings = Array.from(parent.children);
        const idx = siblings.indexOf(el);
        const next = idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
        if (next && next.tagName === "BUTTON" && next.querySelector?.(ELLIPSIS_ICON_SELECTOR)) {
            return true;
        }
    }
    return Boolean(el.matches?.(DOWNLOAD_BTN_FALLBACK_SELECTOR));
}

function findDownloadButtons(root) {
    if (!root || typeof root.querySelectorAll !== "function") return [];
    const seen = new Set();
    const results = [];
    const addBtn = (btn) => {
        if (btn && btn.tagName === "BUTTON" && !btn.classList?.contains("saturnnodes-hover-btn") && !seen.has(btn)) {
            seen.add(btn);
            results.push(btn);
        }
    };

    // 1. Primary (locale-independent): buttons containing the Lucide download icon
    for (const icon of root.querySelectorAll(DOWNLOAD_ICON_SELECTOR)) {
        addBtn(icon.closest?.("button"));
    }

    // 2. Structural fallback: button immediately preceding a Lucide ellipsis button in a card action group
    for (const icon of root.querySelectorAll(ELLIPSIS_ICON_SELECTOR)) {
        const moreBtn = icon.closest?.("button");
        const parent = moreBtn?.parentElement;
        if (!parent || !parent.children) continue;
        const siblings = Array.from(parent.children);
        const idx = siblings.indexOf(moreBtn);
        const prev = idx > 0 ? siblings[idx - 1] : null;
        if (prev && prev.tagName === "BUTTON" && !prev.classList?.contains("saturnnodes-hover-btn")) {
            addBtn(prev);
        }
    }

    // 3. Secondary fallback: English aria-label
    for (const btn of root.querySelectorAll(DOWNLOAD_BTN_FALLBACK_SELECTOR)) {
        addBtn(btn);
    }

    return results;
}

// 3. Inject Copy Prompt Directly Next to Download Button on Asset Cards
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

    let copyBtn = parent.querySelector(".saturnnodes-hover-copy");
    if (!enableCopy) {
        if (copyBtn) copyBtn.remove();
        return;
    }
    if (copyBtn) return;

    let baseClasses = (downloadBtn.className || "").trim();
    if (!baseClasses || baseClasses.length < 5) {
        baseClasses = "inline-flex items-center justify-center font-medium transition-colors focus-visible:outline-hidden disabled:pointer-events-none disabled:opacity-50 border border-transparent cursor-pointer bg-transparent text-foreground hover:bg-secondary-background-hover size-8 p-0";
    }

    const hasModernIcons = !!(
        downloadBtn.querySelector("[class*='icon-']") ||
        document.querySelector("[class*='icon-[lucide']")
    );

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

    const siblings = Array.from(parent.children || []);
    const dlIdx = siblings.indexOf(downloadBtn);
    const nextRef = dlIdx >= 0 && dlIdx + 1 < siblings.length ? siblings[dlIdx + 1] : null;
    parent.insertBefore(copyBtn, nextRef);
}

const CONTEXT_MENU_SELECTOR = '[role="menu"], [data-reka-menu-content]';

// 4. Inject Copy Prompt into Reka UI Context Menu Next to Download Item
function injectContextMenuCopy(contextMenu) {
    if (!contextMenu) return;
    if (contextMenu.querySelector(".saturnnodes-contextmenu-copy")) return;
    if (!isCopyEnabled("SaturnNodes.📋 Prompt Actions.02_EnableContextMenuCopyPrompt")) return;

    // Guard: strictly ignore top menu, command menus, and main application menus
    if (
        contextMenu.closest?.(".comfy-command-menu, .comfy-menu") ||
        contextMenu.classList?.contains("comfy-command-menu") ||
        contextMenu.querySelector?.('[aria-label="File"], [aria-label="New"], [aria-label="Edit"], [aria-label="View"]')
    ) {
        return;
    }

    let downloadItem = null;
    const candidates = contextMenu.querySelectorAll('[role="menuitem"]');
    for (const item of candidates) {
        const label = (item.getAttribute("aria-label") || "").trim().toLowerCase();
        const text = (item.textContent || "").trim().toLowerCase();

        // Strictly ignore workflow export / save actions
        if (label.includes("export") || text.includes("export") || label.includes("save as") || text.includes("save as")) {
            continue;
        }

        // Primary (locale-independent): item with Lucide download icon
        if (item.querySelector?.(DOWNLOAD_ICON_SELECTOR)) {
            downloadItem = item;
            break;
        }

        // Secondary fallback: English label/text
        if (label === "download" || label === "download image" || text === "download" || text === "download image") {
            downloadItem = item;
            break;
        }

        if (!downloadItem && (label.includes("download") || text.includes("download"))) {
            downloadItem = item;
        }
    }
    if (!downloadItem || !downloadItem.parentElement) return;

    const hasModernIcons = !!(
        downloadItem.querySelector("[class*='icon-']") ||
        document.querySelector("[class*='icon-[lucide']")
    );
    const copyIconHtml = hasModernIcons
        ? `<i class="icon-[lucide--copy] size-4"></i>`
        : `<svg class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;

    const copyItem = document.createElement(downloadItem.tagName.toLowerCase());
    copyItem.className = `${downloadItem.className || ""} saturnnodes-contextmenu-copy`.trim();
    copyItem.setAttribute("role", "menuitem");
    copyItem.setAttribute("aria-label", "Copy prompt");
    copyItem.setAttribute("tabindex", "-1");
    copyItem.innerHTML = `${copyIconHtml}<span>Copy prompt</span>`;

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

    const parent = downloadItem.parentElement;
    const siblings = Array.from(parent.children || []);
    const idx = siblings.indexOf(downloadItem);
    const nextRef = idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
    parent.insertBefore(copyItem, nextRef);
}

// 5. Active Scanner for Dynamic Virtual Grid & Context Menus
function scanAndInject() {
    if (!anyCopyActionEnabled()) return;
    findDownloadButtons(document).forEach(injectCopyPromptNextToDownload);

    const menus = document.querySelectorAll(CONTEXT_MENU_SELECTOR);
    menus.forEach(injectContextMenuCopy);
}

// Delegated hover listener for instant injection during virtual scrolling
document.addEventListener("pointerover", (e) => {
    if (!anyCopyActionEnabled()) return;
    const hoveredBtn = e.target.closest?.("button");
    if (hoveredBtn && isDownloadActionButton(hoveredBtn)) {
        injectCopyPromptNextToDownload(hoveredBtn);
        return;
    }
    const card = e.target.closest?.('div[data-virtual-grid-item], [data-asset-id], .asset-card');
    if (card) {
        findDownloadButtons(card).forEach(injectCopyPromptNextToDownload);
    }
    const menu = e.target.closest?.(CONTEXT_MENU_SELECTOR);
    if (menu) {
        injectContextMenuCopy(menu);
    }
}, { passive: true });

// rAF-coalesced MutationObserver for DOM changes (AUD-045)
const _pendingAddedNodes = new Set();
let _mutationRafId = null;

function _flushPendingMutations() {
    _mutationRafId = null;
    if (!anyCopyActionEnabled()) {
        _pendingAddedNodes.clear();
        return;
    }
    const batch = Array.from(_pendingAddedNodes);
    _pendingAddedNodes.clear();
    for (const node of batch) {
        if (!node) continue;
        if (isQueueItemElement(node)) continue;
        if (isDownloadActionButton(node)) {
            injectCopyPromptNextToDownload(node);
        } else if (node.matches?.(CONTEXT_MENU_SELECTOR)) {
            injectContextMenuCopy(node);
        } else if (node.querySelectorAll) {
            findDownloadButtons(node).forEach(injectCopyPromptNextToDownload);
            const ctxMenus = node.querySelectorAll(CONTEXT_MENU_SELECTOR);
            ctxMenus.forEach(injectContextMenuCopy);
        }
    }
}

const observer = new MutationObserver((mutations) => {
    if (!anyCopyActionEnabled()) return;
    for (const mutation of mutations) {
        if (mutation.type === "childList") {
            for (const node of mutation.addedNodes) {
                if (node.nodeType === Node.ELEMENT_NODE) {
                    _pendingAddedNodes.add(node);
                }
            }
        }
    }
    if (_pendingAddedNodes.size > 0 && _mutationRafId === null) {
        if (typeof requestAnimationFrame === "function") {
            _mutationRafId = requestAnimationFrame(_flushPendingMutations);
        } else {
            _flushPendingMutations();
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


