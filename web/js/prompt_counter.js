import { app } from "/scripts/app.js";
import { isSaturnColorsEnabled } from "../saturnnodes_colors.js";
import { resolveLiveWidgetElement } from "./live_dom.js";
import { isNodeClass } from "./graph_utils.js";

function countPromptsInText(text, separator, customRegex) {
    if (!text || !text.trim()) return 0;
    const cleanText = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const sep = (separator || ">1 Empty Line").toLowerCase();

    if (sep.includes("regex")) {
        const patStr = (customRegex || "").trim() || "\\n\\s*\\n+";
        // Guard against ReDoS / catastrophic backtracking patterns on main thread (AUD-102)
        const isUnsafeRegex = patStr.length > 200 || /(\+|\*|\{\d+,?\d*\})\s*(\+|\*|\{\d+,?\d*\})|\((?:[^()\\]|\\.)*(\+|\*)(?:[^()\\]|\\.)*\)\s*(\+|\*|\{\d+)/.test(patStr);
        if (isUnsafeRegex) {
            return cleanText.split(/\n\s*\n+/).filter(b => b.trim()).length;
        }
        try {
            // Match backend parse_prompt_blocks() finditer span algorithm (AUD-112)
            const re = new RegExp(patStr, "g");
            let count = 0;
            let lastEnd = 0;
            let m;
            while ((m = re.exec(cleanText)) !== null) {
                if (m[0].length === 0) {
                    re.lastIndex = m.index + 1;
                    continue;
                }
                if (cleanText.slice(lastEnd, m.index).trim()) {
                    count++;
                }
                lastEnd = m.index + m[0].length;
            }
            if (cleanText.slice(lastEnd).trim()) {
                count++;
            }
            return count;
        } catch (e) {
            // Fallback on invalid regex
            const rawBlocks = cleanText.split(/\n\s*\n+/);
            return rawBlocks.filter(b => b.trim()).length;
        }
    } else if (sep.includes("newline")) {
        return cleanText.split('\n').filter(line => line.trim()).length;
    } else if (sep.includes(">2") || sep.includes("2 empty")) {
        return cleanText.split(/(?:\n\s*){3,}/).filter(b => b.trim()).length;
    } else { // >1 Empty Line / >1 Emptyline
        return cleanText.split(/\n\s*\n+/).filter(b => b.trim()).length;
    }
}

app.registerExtension({
    name: "ComfyUI.SaturnNodes.PromptCounter",
    async nodeCreated(node) {
        if (isNodeClass(node, "PromptCounter")) {
            const textWidget = node.widgets?.find(w => w.name === "text");
            const sepWidget = node.widgets?.find(w => w.name === "separator");
            const regexWidget = node.widgets?.find(w => w.name === "custom_regex");
            const pendingTimers = new Set();
            let hookedTextEl = null;
            const scheduleTimer = (fn, ms) => {
                const id = setTimeout(() => {
                    pendingTimers.delete(id);
                    fn();
                }, ms);
                pendingTimers.add(id);
                return id;
            };

            // Live Prompt Count preview widget matching ResolutionSelector styling
            let countWidget = node.widgets?.find(w => w.name === "prompt_count_preview" || w._isPromptCount);
            let badgeSpan = node._promptBadgeSpan;
            if (!countWidget) {
                const badgeEl = document.createElement("div");
                badgeEl.className = "border-none rounded-md flex w-full items-center justify-center gap-2 px-2 h-6 col-span-2";
                badgeEl.setAttribute("data-widget-name", "prompt_count_preview");
                badgeEl.setAttribute("node-type", "PromptCounter");
                badgeEl.style.cssText = "display: flex; align-items: center; justify-content: center; gap: 6px; padding: 0 8px; height: 24px !important; min-height: 24px !important; max-height: 24px !important; flex-grow: 0 !important; flex-shrink: 0 !important; align-self: center !important; overflow: hidden !important; border-radius: 6px; background: var(--secondary, rgba(255, 255, 255, 0.06)); color: var(--foreground, #e4e4e7); font-size: 12px; font-weight: 500; width: 100%; box-sizing: border-box; user-select: none;";

                badgeSpan = document.createElement("span");
                badgeSpan.className = "text-xs";
                badgeSpan.style.cssText = "font-weight: 600;";
                badgeSpan.textContent = "0 Prompts";
                badgeEl.appendChild(badgeSpan);
                node._promptBadgeSpan = badgeSpan;
                node._promptBadgeEl = badgeEl;

                const enforceFixedBadgeSize = () => {
                    badgeEl.style.setProperty("height", "24px", "important");
                    badgeEl.style.setProperty("min-height", "24px", "important");
                    badgeEl.style.setProperty("max-height", "24px", "important");
                    badgeEl.style.setProperty("flex-grow", "0", "important");
                    badgeEl.style.setProperty("flex-shrink", "0", "important");
                    badgeEl.style.setProperty("align-self", "center", "important");
                    const widgetContainer = badgeEl.closest?.(".lg-node-widget");
                    if (widgetContainer) {
                        widgetContainer.style.setProperty("align-self", "center", "important");
                        widgetContainer.style.setProperty("flex-grow", "0", "important");
                    }
                };
                node._enforceFixedBadgeSize = enforceFixedBadgeSize;

                countWidget = node.addDOMWidget("prompt_count_preview", "preview", badgeEl, {
                    serialize: false,
                    getValue() { return badgeSpan.textContent; },
                    setValue(v) { badgeSpan.textContent = v; }
                });
                countWidget._isPromptCount = true;
            }

            if (countWidget) {
                // Crucial: shadow computeLayoutSize so ComfyUI Vue deriveWidgetRenderState evaluates hasLayoutSize to false.
                // This forces grid-template-rows to use 'min-content' (24px) instead of 'auto' (which was stealing half the node height).
                Object.defineProperty(countWidget, "computeLayoutSize", {
                    value: undefined,
                    writable: true,
                    configurable: true
                });
                countWidget.hasLayoutSize = false;
                countWidget.computeSize = function() {
                    return [node.size ? (node.size[0] - 20) : 200, 24];
                };
            }

            function updatePromptBadgeColor() {
                const enabled = isSaturnColorsEnabled();
                const badgeEl = resolveLiveWidgetElement(
                    node._promptBadgeEl,
                    node.id,
                    "prompt_count_preview"
                );
                if (badgeEl) node._promptBadgeEl = badgeEl;
                const badgeSpan = badgeEl?.querySelector?.("span") || node._promptBadgeSpan;
                if (badgeSpan) node._promptBadgeSpan = badgeSpan;

                if (badgeSpan) {
                    badgeSpan.style.color = enabled ? "#f59e0b" : "var(--text-muted, #a1a1aa)";
                }
                if (badgeEl) {
                    badgeEl.style.background = enabled
                        ? "rgba(180, 140, 95, 0.12)"
                        : "var(--component-node-widget-background, rgba(255, 255, 255, 0.06))";
                    badgeEl.style.border = enabled
                        ? "1px solid rgba(180, 140, 95, 0.35)"
                        : "none";
                }
            }
            node._updateCounterBadgeColor = updatePromptBadgeColor;

            function getWidgetEl(w) {
                return w ? (w.element || null) : null;
            }

            function updateCount() {
                const textEl = getWidgetEl(textWidget);
                const text = (textEl ? textEl.value : textWidget?.value) || "";
                const sep = sepWidget?.value || ">1 Empty Line";
                const regex = regexWidget?.value || "";
                const count = countPromptsInText(text, sep, regex);
                node._promptCount = count;
                const label = `${count} Prompt${count === 1 ? "" : "s"}`;
                const liveBadgeEl = resolveLiveWidgetElement(
                    node._promptBadgeEl,
                    node.id,
                    "prompt_count_preview"
                );
                if (liveBadgeEl) node._promptBadgeEl = liveBadgeEl;
                const liveBadgeSpan = liveBadgeEl?.querySelector?.("span") || node._promptBadgeSpan;
                if (liveBadgeSpan) {
                    node._promptBadgeSpan = liveBadgeSpan;
                    liveBadgeSpan.textContent = label;
                }
                if (countWidget) {
                    countWidget.value = label;
                }
                updatePromptBadgeColor();

                // Manage custom_regex enable/disable
                if (regexWidget) {
                    const isCustom = String(sep || "").toLowerCase().includes("regex");
                    regexWidget.disabled = !isCustom;
                    const regexEl = getWidgetEl(regexWidget);
                    if (regexEl) {
                        regexEl.disabled = !isCustom;
                        regexEl.style.opacity = isCustom ? "1" : "0.4";
                        regexEl.style.pointerEvents = isCustom ? "auto" : "none";
                    }
                    if (regexWidget.options) {
                        regexWidget.options.disabled = !isCustom;
                    }
                }

                app.graph?.setDirtyCanvas(true, true);
            }

            const onTextInput = () => {
                if (hookedTextEl && textWidget) {
                    textWidget.value = hookedTextEl.value;
                    updateCount();
                }
            };
            const onTextPaste = () => {
                scheduleTimer(() => {
                    if (hookedTextEl && textWidget) {
                        textWidget.value = hookedTextEl.value;
                        updateCount();
                    }
                }, 20);
            };

            // Hook DOM input listener on text textarea
            function hookInputEl() {
                const textEl = getWidgetEl(textWidget);
                if (textEl === hookedTextEl) return;
                if (hookedTextEl) {
                    hookedTextEl.removeEventListener("input", onTextInput);
                    hookedTextEl.removeEventListener("paste", onTextPaste);
                }
                hookedTextEl = textEl;
                if (hookedTextEl) {
                    hookedTextEl.addEventListener("input", onTextInput);
                    hookedTextEl.addEventListener("paste", onTextPaste);
                }
            }

            if (textWidget) {
                const origTextCb = textWidget.callback;
                textWidget.callback = function(val) {
                    if (origTextCb) origTextCb.apply(this, arguments);
                    updateCount();
                };
            }

            if (sepWidget) {
                const origSepCb = sepWidget.callback;
                sepWidget.callback = function(val) {
                    if (origSepCb) origSepCb.apply(this, arguments);
                    updateCount();
                };
            }

            if (regexWidget) {
                const origRegexCb = regexWidget.callback;
                regexWidget.callback = function(val) {
                    if (origRegexCb) origRegexCb.apply(this, arguments);
                    updateCount();
                };

                const origMouse = regexWidget.mouse;
                regexWidget.mouse = function(event, pos, n) {
                    if (this.disabled) return false;
                    if (origMouse) return origMouse.apply(this, arguments);
                };

                const origDraw = regexWidget.draw;
                regexWidget.draw = function(ctx, n, widget_width, y, widget_height) {
                    if (this.disabled) {
                        ctx.save();
                        ctx.globalAlpha = 0.35;
                        if (origDraw) origDraw.apply(this, arguments);
                        ctx.restore();
                    } else {
                        if (origDraw) origDraw.apply(this, arguments);
                    }
                };
            }

            // Draw title pill badge when node is collapsed
            const origOnDrawForeground = node.onDrawForeground;
            node.onDrawForeground = function(ctx) {
                if (node.flags?.collapsed) {
                    const isSaturn = isSaturnColorsEnabled();
                    const count = node._promptCount ?? 0;
                    const label = `${count} Prompt${count === 1 ? "" : "s"}`;
                    ctx.save();
                    ctx.font = "bold 11px Inter, system-ui, sans-serif";
                    const badgeText = label;
                    const tw = ctx.measureText(badgeText).width;
                    const bx = node.size[0] - tw - 16;
                    const by = -(globalThis.LiteGraph?.NODE_TITLE_HEIGHT ?? 30) + 3;

                    if (isSaturn) {
                        ctx.fillStyle = count > 0 ? "rgba(180, 140, 95, 0.25)" : "rgba(255, 255, 255, 0.08)";
                        ctx.strokeStyle = count > 0 ? "rgba(180, 140, 95, 0.6)" : "rgba(255, 255, 255, 0.2)";
                    } else {
                        ctx.fillStyle = count > 0 ? "rgba(255, 255, 255, 0.12)" : "rgba(255, 255, 255, 0.08)";
                        ctx.strokeStyle = count > 0 ? "rgba(255, 255, 255, 0.25)" : "rgba(255, 255, 255, 0.2)";
                    }
                    ctx.lineWidth = 1;
                    ctx.beginPath();
                    if (ctx.roundRect) {
                        ctx.roundRect(bx, by, tw + 10, 18, 4);
                    } else {
                        ctx.rect(bx, by, tw + 10, 18);
                    }
                    ctx.fill();
                    ctx.stroke();

                    ctx.fillStyle = isSaturn ? (count > 0 ? "#decbb2" : "#cbd5e1") : (count > 0 ? "#e2e8f0" : "#cbd5e1");
                    ctx.textAlign = "left";
                    ctx.textBaseline = "middle";
                    ctx.fillText(badgeText, bx + 5, by + 9);
                    ctx.restore();
                }

                if (origOnDrawForeground) origOnDrawForeground.apply(this, arguments);
            };

            const origOnResize = node.onResize;
            node.onResize = function() {
                if (origOnResize) origOnResize.apply(this, arguments);
                node._enforceFixedBadgeSize?.();
            };

            const origOnConfigure = node.onConfigure;
            node.onConfigure = function() {
                if (origOnConfigure) origOnConfigure.apply(this, arguments);
                scheduleTimer(() => {
                    hookInputEl();
                    node._enforceFixedBadgeSize?.();
                    updateCount();
                }, 40);
            };

            const origOnRemoved = node.onRemoved;
            node.onRemoved = function() {
                for (const id of pendingTimers) clearTimeout(id);
                pendingTimers.clear();
                if (hookedTextEl) {
                    hookedTextEl.removeEventListener("input", onTextInput);
                    hookedTextEl.removeEventListener("paste", onTextPaste);
                    hookedTextEl = null;
                }
                if (origOnRemoved) origOnRemoved.apply(this, arguments);
            };

            scheduleTimer(() => {
                hookInputEl();
                updateCount();
            }, 20);
        }
    }
});
