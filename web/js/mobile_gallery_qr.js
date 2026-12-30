import { app } from "/scripts/app.js";
import { authenticatedFetch } from "./auth_helper.js";

/**
 * 🪐 SaturnNodes — Mobile Gallery QR Code Pairing Modal
 *
 * Includes a self-contained ISO/IEC 18004 QR Code encoder (Byte mode,
 * Versions 1-10, Error Correction M with automatic L fallback) and renders
 * crisp scannable vector SVGs locally with zero external CDN or API calls.
 */

const MODAL_ID = "saturnnodes-mobile-pairing-modal";

// GF(256) log / exp tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
    let x = 1;
    for (let i = 0; i < 255; i++) {
        GF_EXP[i] = x;
        GF_LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) {
        GF_EXP[i] = GF_EXP[i - 255];
    }
})();

function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecCount) {
    let poly = new Uint8Array([1]);
    for (let i = 0; i < ecCount; i++) {
        const next = new Uint8Array(poly.length + 1);
        const factor = GF_EXP[i];
        for (let j = 0; j < poly.length; j++) {
            next[j] ^= poly[j];
            next[j + 1] ^= gfMul(poly[j], factor);
        }
        poly = next;
    }
    return poly;
}

function rsComputeEcc(data, ecCount) {
    const gen = rsGeneratorPoly(ecCount);
    const rem = new Uint8Array(ecCount);
    for (let i = 0; i < data.length; i++) {
        const factor = data[i] ^ rem[0];
        rem.copyWithin(0, 1);
        rem[ecCount - 1] = 0;
        if (factor !== 0) {
            for (let j = 0; j < ecCount; j++) {
                rem[j] ^= gfMul(gen[j + 1], factor);
            }
        }
    }
    return rem;
}

// [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]
const EC_SPECS = {
    M: [
        null,
        [26, 10, 1, 16, 0, 0],   // V1
        [44, 16, 1, 28, 0, 0],   // V2
        [70, 26, 1, 44, 0, 0],   // V3
        [100, 18, 2, 32, 0, 0],  // V4
        [134, 24, 2, 43, 0, 0],  // V5
        [172, 16, 4, 27, 0, 0],  // V6
        [196, 18, 4, 31, 0, 0],  // V7
        [242, 22, 2, 38, 2, 39], // V8
        [292, 22, 3, 36, 2, 37], // V9
        [346, 26, 4, 43, 1, 44], // V10
    ],
    L: [
        null,
        [26, 7, 1, 19, 0, 0],    // V1
        [44, 10, 1, 34, 0, 0],   // V2
        [70, 15, 1, 55, 0, 0],   // V3
        [100, 20, 1, 80, 0, 0],  // V4
        [134, 26, 1, 108, 0, 0], // V5
        [172, 18, 2, 68, 0, 0],  // V6
        [196, 20, 2, 78, 0, 0],  // V7
        [242, 24, 2, 97, 0, 0],  // V8
        [292, 30, 2, 116, 0, 0], // V9
        [346, 18, 2, 68, 2, 69], // V10
    ],
};

// Format info EC level bits (ISO/IEC 18004 Table 12)
const EC_FORMAT_BITS = { L: 0b01, M: 0b00 };

// Alignment pattern centers for versions 1..10
const ALIGN_POS = [
    [],
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50],
];

function utf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") {
        return new TextEncoder().encode(String(str));
    }
    const encoded = unescape(encodeURIComponent(String(str)));
    const out = new Uint8Array(encoded.length);
    for (let i = 0; i < encoded.length; i++) out[i] = encoded.charCodeAt(i);
    return out;
}

function chooseVersion(byteLen, ecLevel) {
    const table = EC_SPECS[ecLevel];
    for (let v = 1; v <= 10; v++) {
        const spec = table[v];
        const totalData = spec[2] * spec[3] + spec[4] * spec[5];
        const lenBits = v <= 9 ? 8 : 16;
        const capBits = totalData * 8;
        if (4 + lenBits + byteLen * 8 <= capBits) return v;
    }
    return 0;
}

function buildDataCodewords(bytes, version, ecLevel) {
    const spec = EC_SPECS[ecLevel][version];
    const totalData = spec[2] * spec[3] + spec[4] * spec[5];
    const lenBits = version <= 9 ? 8 : 16;
    const bits = [];

    const pushBits = (val, count) => {
        for (let i = count - 1; i >= 0; i--) {
            bits.push((val >>> i) & 1);
        }
    };

    // Byte mode indicator = 0100
    pushBits(0b0100, 4);
    pushBits(bytes.length, lenBits);
    for (let i = 0; i < bytes.length; i++) {
        pushBits(bytes[i], 8);
    }

    // Terminator (up to 4 zero bits)
    const maxBits = totalData * 8;
    const termLen = Math.min(4, maxBits - bits.length);
    pushBits(0, termLen);

    // Byte alignment padding
    while (bits.length % 8 !== 0) bits.push(0);

    const out = new Uint8Array(totalData);
    const dataLen = bits.length / 8;
    for (let i = 0; i < dataLen; i++) {
        let b = 0;
        for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
        out[i] = b;
    }

    // Alternating pad bytes 0xEC, 0x11
    for (let i = dataLen, padIdx = 0; i < totalData; i++, padIdx++) {
        out[i] = (padIdx & 1) === 0 ? 0xec : 0x11;
    }
    return out;
}

function interleaveBlocks(dataBytes, version, ecLevel) {
    const [, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = EC_SPECS[ecLevel][version];
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;

    for (let i = 0; i < g1Blocks; i++) {
        const blk = dataBytes.subarray(offset, offset + g1Data);
        dataBlocks.push(blk);
        ecBlocks.push(rsComputeEcc(blk, ecPerBlock));
        offset += g1Data;
    }
    for (let i = 0; i < g2Blocks; i++) {
        const blk = dataBytes.subarray(offset, offset + g2Data);
        dataBlocks.push(blk);
        ecBlocks.push(rsComputeEcc(blk, ecPerBlock));
        offset += g2Data;
    }

    const maxDataLen = Math.max(g1Data, g2Data);
    const out = [];
    for (let col = 0; col < maxDataLen; col++) {
        for (let b = 0; b < dataBlocks.length; b++) {
            if (col < dataBlocks[b].length) out.push(dataBlocks[b][col]);
        }
    }
    for (let col = 0; col < ecPerBlock; col++) {
        for (let b = 0; b < ecBlocks.length; b++) {
            out.push(ecBlocks[b][col]);
        }
    }
    return new Uint8Array(out);
}

function bchRemainder(val, poly, deg) {
    let rem = val << deg;
    for (let i = 31; i >= deg; i--) {
        if ((rem >>> i) & 1) {
            rem ^= poly << (i - deg);
        }
    }
    return rem;
}

function computeFormatBits(ecLevel, mask) {
    const data = (EC_FORMAT_BITS[ecLevel] << 3) | mask;
    const rem = bchRemainder(data, 0x537, 10);
    return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
    const rem = bchRemainder(version, 0x1f25, 12);
    return (version << 12) | rem;
}

function buildBaseMatrix(version) {
    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Uint8Array(size));
    const reserved = Array.from({ length: size }, () => new Uint8Array(size));

    const setFunc = (r, c, dark) => {
        if (r < 0 || r >= size || c < 0 || c >= size) return;
        modules[r][c] = dark ? 1 : 0;
        reserved[r][c] = 1;
    };

    const placeFinder = (top, left) => {
        for (let dr = -1; dr <= 7; dr++) {
            for (let dc = -1; dc <= 7; dc++) {
                const r = top + dr;
                const c = left + dc;
                if (r < 0 || r >= size || c < 0 || c >= size) continue;
                const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
                const dark = inBox && (
                    dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
                    (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
                );
                setFunc(r, c, dark);
            }
        }
    };

    placeFinder(0, 0);
    placeFinder(0, size - 7);
    placeFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
        const dark = (i & 1) === 0;
        setFunc(6, i, dark);
        setFunc(i, 6, dark);
    }

    // Alignment patterns (ISO/IEC 18004: skip only the 3 finder-pattern corners,
    // NOT timing-pattern intersections on V7-V10) (AUD-101)
    const pos = ALIGN_POS[version];
    for (let i = 0; i < pos.length; i++) {
        for (let j = 0; j < pos.length; j++) {
            const isFinderCorner =
                (i === 0 && j === 0) ||
                (i === 0 && j === pos.length - 1) ||
                (i === pos.length - 1 && j === 0);
            if (isFinderCorner) continue;
            const cr = pos[i];
            const cc = pos[j];
            for (let dr = -2; dr <= 2; dr++) {
                for (let dc = -2; dc <= 2; dc++) {
                    const dist = Math.max(Math.abs(dr), Math.abs(dc));
                    setFunc(cr + dr, cc + dc, dist === 2 || dist === 0);
                }
            }
        }
    }

    // Reserve format information cells + always-dark module
    for (let i = 0; i <= 8; i++) {
        if (i !== 6) {
            reserved[8][i] = 1;
            reserved[i][8] = 1;
        }
    }
    for (let i = 0; i < 8; i++) {
        reserved[8][size - 1 - i] = 1;
    }
    for (let i = 0; i < 7; i++) {
        reserved[size - 1 - i][8] = 1;
    }
    setFunc(4 * version + 9, 8, true);

    // Version info for v >= 7
    if (version >= 7) {
        const vbits = computeVersionBits(version);
        for (let i = 0; i < 18; i++) {
            const bit = ((vbits >>> i) & 1) === 1;
            const r = Math.floor(i / 3);
            const c = size - 11 + (i % 3);
            setFunc(r, c, bit);
            setFunc(c, r, bit);
        }
    }

    return { size, modules, reserved };
}

function drawFormatBits(modules, size, ecLevel, mask) {
    const fbits = computeFormatBits(ecLevel, mask);
    // Bit 0 is LSB, bit 14 is MSB
    const getBit = (idx) => (fbits >>> idx) & 1;

    // Copy 1: around top-left finder
    for (let i = 0; i <= 5; i++) modules[i][8] = getBit(i);
    modules[7][8] = getBit(6);
    modules[8][8] = getBit(7);
    modules[8][7] = getBit(8);
    for (let i = 9; i < 15; i++) modules[8][14 - i] = getBit(i);

    // Copy 2: top-right horizontal & bottom-left vertical
    for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = getBit(i);
    for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = getBit(i);
}

function placeDataBits(modules, reserved, size, codewords) {
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;
    for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
        if (rightCol === 6) rightCol = 5; // skip vertical timing pattern
        for (let step = 0; step < size; step++) {
            const r = upward ? (size - 1 - step) : step;
            for (let side = 0; side < 2; side++) {
                const c = rightCol - side;
                if (reserved[r][c]) continue;
                let bit = 0;
                if (bitIdx < totalBits) {
                    const byte = codewords[bitIdx >>> 3];
                    bit = (byte >>> (7 - (bitIdx & 7))) & 1;
                    bitIdx++;
                }
                modules[r][c] = bit;
            }
        }
        upward = !upward;
    }
}

function maskBit(mask, r, c) {
    switch (mask) {
        case 0: return (r + c) % 2 === 0;
        case 1: return r % 2 === 0;
        case 2: return c % 3 === 0;
        case 3: return (r + c) % 3 === 0;
        case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
        case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
        case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
        case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
        default: return false;
    }
}

function scoreMatrix(modules, size) {
    let penalty = 0;

    // Rule 1: 5+ same-color consecutive modules in row or column
    const scoreRuns = (getCell) => {
        for (let i = 0; i < size; i++) {
            let runColor = getCell(i, 0);
            let runLen = 1;
            for (let j = 1; j < size; j++) {
                const color = getCell(i, j);
                if (color === runColor) {
                    runLen++;
                    if (runLen === 5) penalty += 3;
                    else if (runLen > 5) penalty += 1;
                } else {
                    runColor = color;
                    runLen = 1;
                }
            }
        }
    };
    scoreRuns((r, c) => modules[r][c]);
    scoreRuns((c, r) => modules[r][c]);

    // Rule 2: 2x2 blocks of same color
    for (let r = 0; r < size - 1; r++) {
        for (let c = 0; c < size - 1; c++) {
            const v = modules[r][c];
            if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
                penalty += 3;
            }
        }
    }

    // Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
    const isPattern = (arr, start) => (
        arr[start] === 1 && arr[start + 1] === 0 && arr[start + 2] === 1 &&
        arr[start + 3] === 1 && arr[start + 4] === 1 && arr[start + 5] === 0 &&
        arr[start + 6] === 1
    );
    const hasWhiteRun = (arr, start) => (
        arr[start] === 0 && arr[start + 1] === 0 && arr[start + 2] === 0 && arr[start + 3] === 0
    );
    const line = new Uint8Array(size);
    const checkLine = () => {
        for (let i = 0; i <= size - 11; i++) {
            if (isPattern(line, i) && hasWhiteRun(line, i + 7)) penalty += 40;
            if (hasWhiteRun(line, i) && isPattern(line, i + 4)) penalty += 40;
        }
    };
    for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) line[c] = modules[r][c];
        checkLine();
    }
    for (let c = 0; c < size; c++) {
        for (let r = 0; r < size; r++) line[r] = modules[r][c];
        checkLine();
    }

    // Rule 4: balance of dark modules
    let dark = 0;
    for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) dark += modules[r][c];
    }
    const pct = (dark * 100) / (size * size);
    const prev5 = Math.floor(pct / 5) * 5;
    const next5 = prev5 + 5;
    penalty += Math.min(Math.abs(prev5 - 50), Math.abs(next5 - 50)) * 2;

    return penalty;
}

export function encodeQrMatrix(text, preferredEc = "M") {
    const bytes = utf8Bytes(text);
    let ecLevel = preferredEc === "L" ? "L" : "M";
    let version = chooseVersion(bytes.length, ecLevel);
    if (!version && ecLevel === "M") {
        ecLevel = "L";
        version = chooseVersion(bytes.length, ecLevel);
    }
    if (!version) {
        throw new Error(`QR payload too long (${bytes.length} bytes; max 271 for Version 10-L)`);
    }

    const dataBytes = buildDataCodewords(bytes, version, ecLevel);
    const codewords = interleaveBlocks(dataBytes, version, ecLevel);
    const base = buildBaseMatrix(version);

    placeDataBits(base.modules, base.reserved, base.size, codewords);

    let bestMask = 0;
    let bestScore = Infinity;
    let bestModules = null;

    for (let mask = 0; mask < 8; mask++) {
        const candidate = base.modules.map((row) => new Uint8Array(row));
        for (let r = 0; r < base.size; r++) {
            for (let c = 0; c < base.size; c++) {
                if (!base.reserved[r][c] && maskBit(mask, r, c)) {
                    candidate[r][c] ^= 1;
                }
            }
        }
        drawFormatBits(candidate, base.size, ecLevel, mask);
        const score = scoreMatrix(candidate, base.size);
        if (score < bestScore) {
            bestScore = score;
            bestMask = mask;
            bestModules = candidate;
        }
    }

    return {
        version,
        ecLevel,
        mask: bestMask,
        size: base.size,
        modules: bestModules,
    };
}

export function renderQrSvg(text, options = {}) {
    const quiet = Number.isFinite(options.quietZone) ? Math.max(0, options.quietZone) : 4;
    const pixelSize = Number.isFinite(options.size) ? Math.max(80, options.size) : 240;
    const fg = options.fg || "#000000";
    const bg = options.bg || "#ffffff";
    const qr = encodeQrMatrix(text, options.ecLevel || "M");
    const total = qr.size + quiet * 2;

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("xmlns", svgNS);
    svg.setAttribute("viewBox", `0 0 ${total} ${total}`);
    svg.setAttribute("width", String(pixelSize));
    svg.setAttribute("height", String(pixelSize));
    svg.setAttribute("shape-rendering", "crispEdges");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "QR code for mobile gallery pairing");
    svg.style.display = "block";
    svg.style.width = `${pixelSize}px`;
    svg.style.height = `${pixelSize}px`;

    const bgRect = document.createElementNS(svgNS, "rect");
    bgRect.setAttribute("width", String(total));
    bgRect.setAttribute("height", String(total));
    bgRect.setAttribute("fill", bg);
    svg.appendChild(bgRect);

    let d = "";
    for (let r = 0; r < qr.size; r++) {
        for (let c = 0; c < qr.size; c++) {
            if (qr.modules[r][c]) {
                d += `M${c + quiet},${r + quiet}h1v1h-1z`;
            }
        }
    }
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", fg);
    svg.appendChild(path);

    return svg;
}

let activeModalClose = null;

function makeButton(label, variant = "default") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    const isDanger = variant === "danger";
    const isPrimary = variant === "primary";
    btn.style.cssText = `
        padding: 7px 13px; border-radius: 8px; font-size: 12px; font-weight: 600;
        cursor: pointer; white-space: nowrap; transition: opacity 0.15s ease, background-color 0.15s ease;
        background: ${isDanger ? "rgba(239, 68, 68, 0.16)" : isPrimary ? "rgba(245, 158, 11, 0.18)" : "var(--secondary, #27272a)"};
        border: 1px solid ${isDanger ? "rgba(239, 68, 68, 0.45)" : isPrimary ? "rgba(245, 158, 11, 0.5)" : "var(--border, rgba(255,255,255,0.16))"};
        color: ${isDanger ? "#fca5a5" : "var(--foreground, #f4f4f5)"};
    `;
    return btn;
}

function showToast(severity, summary, detail) {
    if (app?.extensionManager?.toast?.add) {
        try {
            app.extensionManager.toast.add({ severity, summary, detail, life: 4500 });
            return;
        } catch (_) {}
    }
    console.warn(`[SaturnNodes Mobile] ${summary}: ${detail}`);
}

export async function openMobilePairingModal() {
    if (typeof document === "undefined") return;
    if (activeModalClose) {
        activeModalClose();
    } else {
        const existing = document.getElementById(MODAL_ID);
        if (existing) existing.remove();
    }

    const overlay = document.createElement("div");
    overlay.id = MODAL_ID;
    overlay.style.cssText = `
        position: fixed; inset: 0; z-index: 100000;
        pointer-events: auto;
        background: rgba(0, 0, 0, 0.65); backdrop-filter: blur(4px);
        display: flex; align-items: center; justify-content: center;
        padding: 20px; box-sizing: border-box;
    `;

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", "Pair Phone — Mobile Gallery");
    modal.style.cssText = `
        width: min(490px, 95vw); max-height: 90vh;
        pointer-events: auto;
        display: flex; flex-direction: column;
        background: var(--comfy-menu-bg, #18181b);
        border: 1px solid var(--border-color, rgba(255,255,255,0.16));
        border-radius: 12px; color: var(--fg-color, #f4f4f5);
        font-family: Inter, system-ui, sans-serif; font-size: 13px;
        box-shadow: 0 20px 50px rgba(0,0,0,0.6); overflow: hidden;
    `;

    const header = document.createElement("div");
    header.style.cssText = `
        display: flex; align-items: center; justify-content: space-between;
        padding: 14px 18px; border-bottom: 1px solid var(--border, rgba(255,255,255,0.12));
    `;
    const titleWrap = document.createElement("div");
    const title = document.createElement("div");
    title.style.cssText = "font-weight: 700; font-size: 15px;";
    title.textContent = "📱 Pair Phone — Mobile Gallery";
    const subtitle = document.createElement("div");
    subtitle.style.cssText = "font-size: 11px; color: var(--muted-foreground, #a1a1aa); margin-top: 2px;";
    subtitle.textContent = "Scan with your phone camera to open the live outputs PWA";
    titleWrap.appendChild(title);
    titleWrap.appendChild(subtitle);

    const closeBtn = makeButton("Close");
    header.appendChild(titleWrap);
    header.appendChild(closeBtn);

    const body = document.createElement("div");
    body.style.cssText = "padding: 16px 18px 18px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px;";
    const loadingDiv = document.createElement("div");
    loadingDiv.style.cssText = "color: var(--muted-foreground, #a1a1aa); text-align: center; padding: 24px 0;";
    loadingDiv.textContent = "Loading pairing info...";
    body.appendChild(loadingDiv);

    const closeModal = () => {
        document.removeEventListener("keydown", onKey);
        if (activeModalClose === closeModal) activeModalClose = null;
        overlay.remove();
    };
    activeModalClose = closeModal;

    const onKey = (e) => {
        if (e.key === "Escape") closeModal();
    };
    document.addEventListener("keydown", onKey);
    closeBtn.addEventListener("click", closeModal);
    overlay.addEventListener("click", (e) => {
        if (e.target === overlay) closeModal();
    });

    const renderBanner = (kind, text) => {
        const box = document.createElement("div");
        const isWarn = kind === "warn";
        const isErr = kind === "err";
        box.style.cssText = `
            padding: 10px 12px; border-radius: 8px; font-size: 12px; line-height: 1.45;
            background: ${isErr ? "rgba(239,68,68,0.14)" : isWarn ? "rgba(245,158,11,0.14)" : "rgba(34,197,94,0.14)"};
            border: 1px solid ${isErr ? "rgba(239,68,68,0.4)" : isWarn ? "rgba(245,158,11,0.42)" : "rgba(34,197,94,0.4)"};
            color: var(--foreground, #f4f4f5);
        `;
        box.textContent = text;
        return box;
    };

    const renderPairingData = (data) => {
        body.textContent = "";
        if (!data || !data.enabled) {
            body.appendChild(
                renderBanner(
                    "warn",
                    "Mobile Gallery is currently disabled. Toggle 'Enable Mobile Gallery' ON in Settings -> SaturnNodes -> Mobile Gallery, then reopen this dialog."
                )
            );
            return;
        }

        const listenAddr = data.listen_address || "127.0.0.1";
        const port = data.port || 8188;
        if (data.is_exposed) {
            body.appendChild(
                renderBanner("ok", `✅ Reachable on LAN (listening on ${listenAddr}:${port})`)
            );
        } else {
            body.appendChild(
                renderBanner(
                    "warn",
                    `⚠️ ComfyUI is bound to ${listenAddr} — launch with --listen 0.0.0.0 so your phone can connect.`
                )
            );
        }

        const urls = Array.isArray(data.pairing_urls) ? data.pairing_urls : [];
        const ips = Array.isArray(data.local_ips) ? data.local_ips : [];
        const localUrl = data.local_url || `http://127.0.0.1:${port}/saturnnodes/mobile`;
        let selectedIdx = 0;

        const qrCard = document.createElement("div");
        qrCard.style.cssText = `
            align-self: center; padding: 12px; border-radius: 12px;
            background: #ffffff; border: 1px solid var(--border, rgba(0,0,0,0.15));
            box-shadow: 0 6px 18px rgba(0,0,0,0.28);
            display: flex; align-items: center; justify-content: center;
        `;

        const urlInput = document.createElement("input");
        urlInput.type = "text";
        urlInput.readOnly = true;
        urlInput.style.cssText = `
            width: 100%; padding: 8px 10px; border-radius: 8px; box-sizing: border-box;
            background: var(--comfy-input-bg, #27272a);
            border: 1px solid var(--border-color, rgba(255,255,255,0.16));
            color: var(--fg-color, #f4f4f5);
            font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px;
        `;
        urlInput.addEventListener("focus", () => urlInput.select());

        const getCurrentUrl = () => (urls[selectedIdx] || localUrl);

        const paintQr = () => {
            qrCard.textContent = "";
            const url = getCurrentUrl();
            urlInput.value = url;
            try {
                qrCard.appendChild(renderQrSvg(url, { size: 224, quietZone: 4 }));
            } catch (err) {
                const msg = document.createElement("div");
                msg.style.cssText = "color:#111;font-size:12px;padding:18px;max-width:220px;text-align:center;";
                msg.textContent = `Could not generate QR code: ${err?.message || err}`;
                qrCard.appendChild(msg);
            }
        };

        if (ips.length > 1) {
            const ipRow = document.createElement("div");
            ipRow.style.cssText = "display:flex;align-items:center;gap:8px;";
            const ipLabel = document.createElement("label");
            ipLabel.style.cssText = "font-size:12px;color:var(--muted-foreground,#a1a1aa);white-space:nowrap;";
            ipLabel.textContent = "Network IP:";
            const select = document.createElement("select");
            select.style.cssText = `
                flex:1; padding:6px 8px; border-radius:8px; font-size:12px;
                background: var(--comfy-input-bg, #27272a);
                border: 1px solid var(--border-color, rgba(255,255,255,0.16));
                color: var(--fg-color, #f4f4f5);
            `;
            ips.forEach((ip, idx) => {
                const opt = document.createElement("option");
                opt.value = String(idx);
                opt.textContent = ip;
                select.appendChild(opt);
            });
            select.addEventListener("change", () => {
                selectedIdx = Number(select.value) || 0;
                paintQr();
            });
            ipRow.appendChild(ipLabel);
            ipRow.appendChild(select);
            body.appendChild(ipRow);
        } else if (ips.length === 0) {
            body.appendChild(
                renderBanner("warn", "No LAN IPv4 address detected automatically. Showing local preview URL.")
            );
        }

        paintQr();
        body.appendChild(qrCard);

        const tip = document.createElement("div");
        tip.style.cssText = "font-size: 11px; color: var(--muted-foreground, #a1a1aa); text-align: center;";
        tip.textContent = "On iOS Safari / Android Chrome, tap Share / Menu -> Add to Home Screen for fullscreen app mode.";
        body.appendChild(tip);

        body.appendChild(urlInput);

        const btnRow = document.createElement("div");
        btnRow.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;justify-content:center;";

        const copyBtn = makeButton("Copy Pairing Link", "primary");
        copyBtn.addEventListener("click", async () => {
            const target = getCurrentUrl();
            try {
                if (navigator.clipboard && window.isSecureContext) {
                    await navigator.clipboard.writeText(target);
                } else {
                    urlInput.select();
                    document.execCommand("copy");
                }
                const orig = copyBtn.textContent;
                copyBtn.textContent = "Copied!";
                setTimeout(() => { copyBtn.textContent = orig; }, 1600);
            } catch (_) {
                urlInput.select();
                showToast("warn", "🪐 Mobile Gallery", "Select and copy the URL manually.");
            }
        });

        const previewBtn = makeButton("Open Local Preview");
        previewBtn.addEventListener("click", () => {
            window.open(localUrl, "_blank", "noopener,noreferrer");
        });

        btnRow.appendChild(copyBtn);
        btnRow.appendChild(previewBtn);
        body.appendChild(btnRow);

        const dangerRow = document.createElement("div");
        dangerRow.style.cssText = `
            display:flex; justify-content:center; padding-top:8px;
            border-top: 1px solid var(--border, rgba(255,255,255,0.1));
        `;
        const regenBtn = makeButton("Regenerate Token (Disconnect All Phones)", "danger");
        regenBtn.addEventListener("click", async () => {
            const ok = window.confirm(
                "Regenerate the Mobile Gallery pairing token?\n\nAll previously paired phones will be disconnected immediately and must scan the new QR code."
            );
            if (!ok) return;
            regenBtn.disabled = true;
            try {
                const resp = await authenticatedFetch("/saturnnodes/mobile/regenerate_token", {
                    method: "POST",
                });
                if (!resp || !resp.ok) {
                    throw new Error(`HTTP ${resp?.status || "?"}`);
                }
                const nextData = await resp.json();
                renderPairingData(nextData);
                showToast("success", "🪐 Mobile Gallery", "Token regenerated. All previous sessions invalidated.");
            } catch (err) {
                regenBtn.disabled = false;
                showToast("error", "🪐 Mobile Gallery", `Failed to regenerate token: ${err?.message || err}`);
            }
        });
        dangerRow.appendChild(regenBtn);
        body.appendChild(dangerRow);
    };

    const loadInfo = async () => {
        try {
            const res = await authenticatedFetch("/saturnnodes/mobile/pairing_info");
            if (!res || !res.ok) {
                body.textContent = "";
                body.appendChild(
                    renderBanner("err", `Failed to load pairing info (HTTP ${res?.status || "?"}). Local authenticated access only.`)
                );
                return;
            }
            const data = await res.json();
            renderPairingData(data);
        } catch (err) {
            body.textContent = "";
            body.appendChild(renderBanner("err", `Error loading pairing info: ${err?.message || err}`));
        }
    };

    modal.appendChild(header);
    modal.appendChild(body);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    await loadInfo();
}

app.registerExtension({
    name: "ComfyUI.SaturnNodes.MobileGalleryQR",
    setup() {
        window.addEventListener("saturnnodes:open-mobile-pairing", () => {
            openMobilePairingModal();
        });
    },
});
