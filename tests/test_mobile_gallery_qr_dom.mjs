import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDocument, createWindow, stripImports } from "./fake_dom.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const sourcePath = path.join(repoRoot, "web", "js", "mobile_gallery_qr.js");

const document = createDocument();
const window = createWindow(document);
const fetchLog = [];
let mockPairingPayload = {
    enabled: true,
    token: "AbCdEfGhIjKlMnOpQrStUvWxYz012345",
    port: 8188,
    listen_address: "127.0.0.1",
    is_exposed: false,
    local_ips: ["192.168.178.42", "10.0.0.5"],
    pairing_urls: [
        "http://192.168.178.42:8188/saturnnodes/mobile?token=AbCdEfGhIjKlMnOpQrStUvWxYz012345",
        "http://10.0.0.5:8188/saturnnodes/mobile?token=AbCdEfGhIjKlMnOpQrStUvWxYz012345",
    ],
    local_url: "http://127.0.0.1:8188/saturnnodes/mobile",
};

const app = {
    registerExtension() {},
    extensionManager: { toast: { add() {} } },
};
const authenticatedFetch = async (endpoint, options = {}) => {
    const method = (options.method || "GET").toUpperCase();
    fetchLog.push({ method, endpoint });
    if (endpoint === "/saturnnodes/mobile/pairing_info") {
        return { ok: true, status: 200, json: async () => ({ ...mockPairingPayload }) };
    }
    if (endpoint === "/saturnnodes/mobile/regenerate_token" && method === "POST") {
        mockPairingPayload = {
            ...mockPairingPayload,
            token: "ZZZyYxXwWvVuUtTsSrRqQpPoOnNmMlLk",
            pairing_urls: mockPairingPayload.local_ips.map(
                (ip) => `http://${ip}:8188/saturnnodes/mobile?token=ZZZyYxXwWvVuUtTsSrRqQpPoOnNmMlLk`
            ),
        };
        return { ok: true, status: 200, json: async () => ({ ...mockPairingPayload }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
};

// Minimal SVG namespace support on fake_dom document
if (typeof document.createElementNS !== "function") {
    document.createElementNS = (_ns, tag) => document.createElement(tag);
}
window.confirm = () => true;
window.open = () => {};

let code = stripImports(fs.readFileSync(sourcePath, "utf8"));
code = code.replace(/^export\s+/gm, "");
const ctx = vm.createContext({
    app,
    authenticatedFetch,
    document,
    window,
    navigator: { clipboard: { writeText: async () => {} } },
    TextEncoder,
    Uint8Array,
    Math,
    Number,
    String,
    Array,
    Error,
    setTimeout,
    clearTimeout,
    console,
    encodeURIComponent,
    unescape,
});
vm.runInContext(code, ctx);

// ---- Independent ISO/IEC 18004 QR Decoder & Reed-Solomon Syndrome Verifier ----
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
    let x = 1;
    for (let i = 0; i < 255; i++) {
        GF_EXP[i] = x;
        GF_LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}
const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);

const EC_SPECS = {
    M: [null, [26,10,1,16,0,0],[44,16,1,28,0,0],[70,26,1,44,0,0],[100,18,2,32,0,0],[134,24,2,43,0,0],[172,16,4,27,0,0],[196,18,4,31,0,0],[242,22,2,38,2,39],[292,22,3,36,2,37],[346,26,4,43,1,44]],
    L: [null, [26,7,1,19,0,0],[44,10,1,34,0,0],[70,15,1,55,0,0],[100,20,1,80,0,0],[134,26,1,108,0,0],[172,18,2,68,0,0],[196,20,2,78,0,0],[242,24,2,97,0,0],[292,30,2,116,0,0],[346,18,2,68,2,69]],
};
const ALIGN_POS = [[],[],[6,18],[6,22],[6,26],[6,30],[6,34],[6,22,38],[6,24,42],[6,26,46],[6,28,50]];

function verifyAndDecodeQr(qr) {
    const { size, version, ecLevel, mask, modules } = qr;
    assert.equal(size, version * 4 + 17);

    // 1. Check finder patterns
    const checkFinder = (top, left) => {
        for (let r = 0; r < 7; r++) {
            for (let c = 0; c < 7; c++) {
                const exp = (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)) ? 1 : 0;
                assert.equal(modules[top + r][left + c], exp, `finder mismatch at (${top + r},${left + c})`);
            }
        }
    };
    checkFinder(0, 0);
    checkFinder(0, size - 7);
    checkFinder(size - 7, 0);

    // 2. Timing patterns & dark module
    for (let i = 8; i < size - 8; i++) {
        assert.equal(modules[6][i], (i & 1) === 0 ? 1 : 0);
        assert.equal(modules[i][6], (i & 1) === 0 ? 1 : 0);
    }
    assert.equal(modules[4 * version + 9][8], 1, "dark module must be 1");

    // 3. Both format info copies must match & decode cleanly
    let f1 = 0;
    for (let i = 0; i <= 5; i++) f1 |= modules[i][8] << i;
    f1 |= modules[7][8] << 6;
    f1 |= modules[8][8] << 7;
    f1 |= modules[8][7] << 8;
    for (let i = 9; i < 15; i++) f1 |= modules[8][14 - i] << i;

    let f2 = 0;
    for (let i = 0; i < 8; i++) f2 |= modules[8][size - 1 - i] << i;
    for (let i = 8; i < 15; i++) f2 |= modules[size - 15 + i][8] << i;
    assert.equal(f1, f2, "both format info copies must match");

    const unmaskedFmt = f1 ^ 0x5412;
    const fmtEc = (unmaskedFmt >>> 13) & 0x3;
    const fmtMask = (unmaskedFmt >>> 10) & 0x7;
    assert.equal(fmtEc, ecLevel === "L" ? 0b01 : 0b00);
    assert.equal(fmtMask, mask);

    // 4. Mark reserved function cells and read data stream in zig-zag order
    const reserved = Array.from({ length: size }, () => new Uint8Array(size));
    const mark = (r, c) => { if (r >= 0 && r < size && c >= 0 && c < size) reserved[r][c] = 1; };
    for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) mark(r, c);
    for (let r = 0; r < 9; r++) for (let c = size - 8; c < size; c++) mark(r, c);
    for (let r = size - 8; r < size; r++) for (let c = 0; c < 9; c++) mark(r, c);
    for (let i = 8; i < size - 8; i++) { mark(6, i); mark(i, 6); }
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
            for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) mark(cr + dr, cc + dc);
        }
    }
    if (version >= 7) {
        for (let r = 0; r < 6; r++) for (let c = size - 11; c < size - 8; c++) { mark(r, c); mark(c, r); }
    }

    const maskFn = (m, r, c) => {
        if (m === 0) return (r + c) % 2 === 0;
        if (m === 1) return r % 2 === 0;
        if (m === 2) return c % 3 === 0;
        if (m === 3) return (r + c) % 3 === 0;
        if (m === 4) return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
        if (m === 5) return ((r * c) % 2) + ((r * c) % 3) === 0;
        if (m === 6) return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
        return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    };

    const rawBits = [];
    let upward = true;
    for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
        if (rightCol === 6) rightCol = 5;
        for (let step = 0; step < size; step++) {
            const r = upward ? size - 1 - step : step;
            for (let side = 0; side < 2; side++) {
                const c = rightCol - side;
                if (reserved[r][c]) continue;
                rawBits.push(modules[r][c] ^ (maskFn(fmtMask, r, c) ? 1 : 0));
            }
        }
        upward = !upward;
    }

    const [totalCw, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = EC_SPECS[ecLevel][version];
    const codewords = new Uint8Array(totalCw);
    for (let i = 0; i < totalCw; i++) {
        let b = 0;
        for (let j = 0; j < 8; j++) b = (b << 1) | rawBits[i * 8 + j];
        codewords[i] = b;
    }

    // 5. De-interleave blocks & verify EVERY Reed-Solomon syndrome is 0
    const totalBlocks = g1Blocks + g2Blocks;
    const dataBlocks = Array.from({ length: totalBlocks }, (_, idx) => new Uint8Array(idx < g1Blocks ? g1Data : g2Data));
    const ecBlocks = Array.from({ length: totalBlocks }, () => new Uint8Array(ecPerBlock));
    let ptr = 0;
    const maxData = Math.max(g1Data, g2Data);
    for (let col = 0; col < maxData; col++) {
        for (let b = 0; b < totalBlocks; b++) {
            if (col < dataBlocks[b].length) dataBlocks[b][col] = codewords[ptr++];
        }
    }
    for (let col = 0; col < ecPerBlock; col++) {
        for (let b = 0; b < totalBlocks; b++) ecBlocks[b][col] = codewords[ptr++];
    }
    assert.equal(ptr, totalCw);

    for (let b = 0; b < totalBlocks; b++) {
        const block = new Uint8Array(dataBlocks[b].length + ecPerBlock);
        block.set(dataBlocks[b], 0);
        block.set(ecBlocks[b], dataBlocks[b].length);
        for (let root = 0; root < ecPerBlock; root++) {
            const x = GF_EXP[root];
            let evalVal = 0;
            for (let i = 0; i < block.length; i++) {
                evalVal = gfMul(evalVal, x) ^ block[i];
            }
            assert.equal(evalVal, 0, `RS syndrome non-zero for V${version}-${ecLevel} block ${b} root ${root}`);
        }
    }

    // 6. Reassemble data bytes & decode Byte-mode UTF-8 payload
    const dataBits = [];
    for (const blk of dataBlocks) {
        for (const byte of blk) {
            for (let i = 7; i >= 0; i--) dataBits.push((byte >>> i) & 1);
        }
    }
    let bp = 0;
    const readBits = (n) => {
        let v = 0;
        for (let i = 0; i < n; i++) v = (v << 1) | dataBits[bp++];
        return v;
    };
    const mode = readBits(4);
    assert.equal(mode, 0b0100, "mode indicator must be Byte (0100)");
    const lenBits = version <= 9 ? 8 : 16;
    const len = readBits(lenBits);
    const outBytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) outBytes[i] = readBits(8);
    return new TextDecoder().decode(outBytes);
}

// Verify QR round-trip across versions 1..10 (including M and L fallback)
const testPayloads = [
    "http://a.b", // V1-M
    "http://192.168.178.42:8188/saturnnodes/mobile?token=AbCdEfGhIjKlMnOpQrStUvWxYz012345", // Typical pairing URL (V5-M)
    "http://192.168.178.42:8188/saturnnodes/mobile?token=" + "X".repeat(90), // V7-M (version info!)
    "http://192.168.178.42:8188/saturnnodes/mobile?token=" + "Y".repeat(160), // V9/V10-M
    "http://192.168.178.42:8188/saturnnodes/mobile?token=" + "Z".repeat(200), // V10-L fallback
];
for (const payload of testPayloads) {
    const qr = ctx.encodeQrMatrix(payload);
    const decoded = verifyAndDecodeQr(qr);
    assert.equal(decoded, payload, `QR round-trip mismatch for length ${payload.length}`);
}

// Verify SVG output structure
const svg = ctx.renderQrSvg(testPayloads[1], { size: 224, quietZone: 4 });
assert.equal(svg.tagName.toLowerCase(), "svg");
assert.equal(svg.children.length, 2);
assert.equal(svg.children[0].tagName.toLowerCase(), "rect");
assert.equal(svg.children[0].getAttribute("fill"), "#ffffff");
assert.equal(svg.children[1].tagName.toLowerCase(), "path");
assert.ok(svg.children[1].getAttribute("d").length > 500, "QR SVG path should contain module commands");

function collectText(node) {
    if (!node) return "";
    let out = node._textContent || node.textContent || "";
    if (Array.isArray(node.children)) {
        for (const child of node.children) out += " " + collectText(child);
    }
    return out;
}

// Verify Pairing Modal behavior (unexposed warning, IP selector, regenerate token)
await ctx.openMobilePairingModal();
const modal = document.getElementById("saturnnodes-mobile-pairing-modal");
assert.ok(modal, "pairing modal should mount");
assert.ok(collectText(modal).includes("--listen 0.0.0.0"), "unexposed host must warn about --listen 0.0.0.0");

// Click Regenerate Token button
const buttons = Array.from(modal.querySelectorAll("button"));
const regenBtn = buttons.find((b) => (b.textContent || "").includes("Regenerate Token"));
assert.ok(regenBtn, "Regenerate Token button must exist");
regenBtn.click();
await new Promise((r) => setTimeout(r, 20));
assert.ok(
    fetchLog.some((e) => e.method === "POST" && e.endpoint === "/saturnnodes/mobile/regenerate_token"),
    "Regenerate Token must POST to /saturnnodes/mobile/regenerate_token"
);

// Exposed banner check
mockPairingPayload = { ...mockPairingPayload, is_exposed: true, listen_address: "0.0.0.0" };
await ctx.openMobilePairingModal();
const modalExposed = document.getElementById("saturnnodes-mobile-pairing-modal");
assert.ok(collectText(modalExposed).includes("Reachable on LAN"), "exposed host must show Reachable on LAN banner");

// Disabled state banner check
mockPairingPayload = { ...mockPairingPayload, enabled: false, pairing_urls: [] };
await ctx.openMobilePairingModal();
const modal2 = document.getElementById("saturnnodes-mobile-pairing-modal");
assert.ok(collectText(modal2).includes("currently disabled"), "disabled state banner must render");

console.log("PASS: test_mobile_gallery_qr_dom.mjs");
