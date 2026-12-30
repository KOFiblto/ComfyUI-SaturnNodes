# Changelog

All notable changes to `ComfyUI-SaturnNodes` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.8.1] - 2026-12-30

### Added
- **Independent Batch Queue & Media Assets Visualization Settings**: Added independent **`Queue History Batch Visualization`** (`Vertical Line` / `Colored Background` / `None`), **`Asset Pane Batch Visualization`** (`Vertical Line` / `Colored Background` / `None`, including tinted thumbnail/letterbox background in Colored mode), **`Batch Item Counter (● i/N)`** (`Both` / `Queue History Only` / `Asset Pane Only` / `Off`), and **`Batch Color Intensity (%)`** (`0–100%`) settings under Settings → `🧬 Batch Queue`, backed by `GET /saturnnodes/batch_queue/assets_map` and live `executed` output tracking in `web/batch_queue.js`.

### Fixed
- **rgthree-comfy Topbar Progress Bar After Reload (`??% - ???` & Promise Rejection Storm)**: Switched queue hydration in `web/persistent_queue.js` to `/api/queue` (also unwrapping `{ prompt: [...] }` objects from `api.getQueue()`), hydrated all running/pending prompts immediately on setup, settled `"unknown"` and timed-out `apiPrompt` resolvers so `prompt_service.js:43` no longer emits `Uncaught (in promise) undefined`, and preserved live executing node/step/pass state across reloads.
- **Queue Height Persistence Across Reloads**: Initialized `saturnQueueHeightPx` from `getEffectiveQueueHeight()` on startup and after setting registration in `web/saturnnodes_settings.js` so dragged/configured queue overlay heights persist across page reloads.
- **Floating Live Latent Dock Final Image & Workflow Tab-Swap Glitch**: Defined the final image universally as the last image produced by a run (saved output preferred, falling back to the final image of any type on `execution_success`, and promoting intermediate `"Decoded Preview"` to `"Final Image"` on completion) in `web/floating_latent_dock.js`, and suppressed DOM `blob:` scraping once WebSocket binary previews are active (plus snapshotting existing canvas previews on `afterConfigureGraph`) in `web/js/preview_manager.js` so switching workflow tabs mid-run never flashes another workflow's cached image.
- **Character Presets Caching & Lookup Speedup**: Replaced repeated directory walks and O(N×M) LoRA scans in `nodes/character_presets.py` with a single-pass directory snapshot, O(1) LoRA lookup index, `mtime`-cached `load_usage()`, and cached `_build_presets_response()` (`~11–17×` faster on 190+ presets).
- **Power Control Deadlock, Cancellation & Queue Hook Hardening**: Fixed `PowerControlManager.check_and_execute()` self-deadlock on non-reentrant `self.lock` (`RLock` + release before executing restart/shutdown), caught `InterruptProcessingException(BaseException)` cleanly across `ApplyCharacterLoRAs`, `SaturnDecision`, `RunLocalFileNode`, and `PauseQueueManager`, honored `PromptQueue.get(timeout=0)` when paused, preserved running prompt persistence in `patched_wipe()`, and padded short restored queue tuples cleanly.
- **Event-Loop Offloading & Daemon Worker Hygiene**: Offloaded blocking disk/PIL/EXIF/DNS/`fsync` I/O via `asyncio.to_thread()` across `__init__.py`, `nodes/mobile_gallery.py`, `nodes/network_monitor.py`, `nodes/character_presets.py`, `nodes/generation_times.py`, and `nodes/queue_control.py`; added singleflight coalescing & 10s TTL cache for Mobile Gallery output scans, replaced non-daemon `ThreadPoolExecutor` and per-prompt thread spawning with bounded daemon worker queues, excluded `/saturnnodes/mobile/` from noisy remote connection logging, and removed duplicate `/internal/*` middleware registration.
- **VRAM, RAM & Tensor Robustness**: Guarded non-4D/empty/`<3`-channel/`NaN` tensors and chunked large batches (`B > 4`) in `SaturnStereo3D`, gated ONNX `CUDAExecutionProvider` on active ComfyUI CUDA device, freed superseded LoRA state dicts before loading replacements (and cleared multi-LoRA caches after execution), added `math.isfinite` validation for LoRA strengths, fixed `get_current_prompt_id()` list-mapping context, and cached `LoadRecentOutputs` directory scans.
- **UI Layout, QR V7–V10, Subgraph Routing & Frontend Hot Paths**: Fixed `FloatingLatentDock` initial collapsed 2×2 size & viewport clamping, `PreviewLatentLive` double rendering & `computeSize()`, right-docked `Power` popup positioning & z-index, ISO/IEC 18004 V7–V10 timing-intersecting alignment patterns in `mobile_gallery_qr.js`, `VisualLoraLoader` `onConfigure` serialized widget indexing & `Right Aligned` tile order, `PreviewImageSizeAspectRatio` initial crop box & `offsetParent` reflow removal, subgraph composite ID (`parent:child`) routing in `findGraphNode()`, serialized settings POST queue, bounded `batchRegistry` Map, rAF-throttled `Copy Prompt` observer, serialized `PreviewManager` blob decodes, `PromptCounter` JS/Python regex parity & ReDoS guard, `CharacterPresetPicker` trigger preview parity, and wired `CLEAR_PROMPT_ITERATOR_ON_LAUNCH` at startup.
- **Mobile Gallery Pairing Modal & LAN IP Ranking**: Restored clickability and input contrast in the Mobile Gallery QR pairing modal over Reka-UI's `body { pointer-events: none }` dialog lock (`web/js/mobile_gallery_qr.js`), and ranked physical LAN subnets (`192.168.x.x` → `10.x.x.x` → `172.16–31.x.x`) ahead of virtual WSL/Hyper-V adapters in `get_local_lan_ips()` (`nodes/mobile_gallery.py`).
- **Floating Dock Empty Placeholder Sizing**: Removed the hardcoded `320×220` cap on the idle Floating Live Latent Dock placeholder so it scales cleanly to the user's configured dock dimensions (`web/floating_latent_dock.js`).
- **Packaging Compliance**: Removed ComfyUI core packages (`pillow`, `numpy`) from `pyproject.toml` and `requirements.txt` and pinned all GitHub Actions workflows to immutable commit SHAs with explicit `permissions:`.

### Security
- Hardened localhost trust boundary in `nodes/utils.py` (`Host` loopback check, reverse-proxy header deny, `Origin`/`Referer` port matching, strict `Sec-Fetch-Site`, UTF-8 bytes `hmac.compare_digest`), added `is_same_origin_or_direct()` to all 5 remaining local GET endpoints, hardened `use_lora_preview_endpoint` & `_resolve_preview_for_request` path confinement, added raster magic-byte validation & redirect-safe JSON fetching in `nodes/lora_loader.py`, prevented `.env` wipe on transient read errors and stopped copying plaintext API keys into `os.environ` or child subprocesses, revoked hijacked loopback WebSocket SIDs in `nodes/network_monitor.py`, and fixed `batch_queue.js` concurrent `activeBatchContext` & global auth mutation races.
## [2.8.0] - 2026-12-28

### Added
- **Queue Inline Batch Counter (Option 3J)**: Added a compact, uniform `● i/N` batch indicator (4px batch-color dot + bold index + dimmed `/total` with tabular numerals) inline next to timestamps on multi-item queued and completed batches in `web/batch_queue.js`, independently toggleable via **`Show Batch Queue Item Counter`** (`SaturnNodes.🎨 Batch Queue.01b_ShowBatchCounter`, default `true`; zero `innerHTML`, handles queued spinners, active progress rows, and reused virtual cards cleanly).
- **Batch Submission Progress Pill & Optional Tab-Switch Guard**: Added a live theme-aware floating progress pill (`#saturnnodes-batch-progress-pill`) showing `Queuing batch X / Y` → `Batch queued (Y/Y) — safe to switch`, plus an optional **`Block Tab Switch While Queuing Non-Tab-Safe Batch`** setting (`default: false`).
- **Floating Dock `Show Intermediate Decoded Images` Setting**: Added `SaturnNodes.👁️ Live Preview.04_ShowIntermediateDecodedImages` (`default: false`) to match the Assets pane by default (ignoring temporary `PreviewImage` nodes and deferring mid-run saved outputs until execution completes so live latents stay uninterrupted), while letting users opt into intermediate decoded previews as each stage finishes.
- **Copy Prompt Metadata Source Toggles**: Added **`Read Image Parameters Metadata`** (`COPY_PROMPT_CHECK_PARAMETERS=true`) and **`Read Workflow Prompt Graph`** (`COPY_PROMPT_CHECK_GRAPH=true`) settings under Settings → `📋 Prompt Actions` (both enabled by default, synced to `.env`, and honored by both backend extraction and the client-side PNG fallback).
- **Automatic State TTL & LRU Self-Cleanup**: Added shared `prune_timestamped_state()` / `prune_state_file_on_disk()` helpers (30-day inactivity TTL + 100-key LRU cap) with a non-blocking startup sweep across `character_cycle_state.json`, `lora_loader_state.json`, and `prompt_iterator_state.json`, plus 14-day stale expiry (`persisted_at`) for abandoned entries in `persistent_queue.json`.
- **Mobile Output Gallery & Queue Status PWA**: Opt-in, zero-dependency Progressive Web App (`ENABLE_MOBILE_GALLERY=false` by default) served at `/saturnnodes/mobile` with live queue/pause polling (pauses when hidden), infinite-scroll WebP thumbnail grid with generation-time badges, swipeable fullscreen lightbox with **Copy Prompt** and **Download**, iOS/Android *Add to Home Screen* manifest & icon, token pairing with `HttpOnly; SameSite=Lax` HMAC-signed cookies, strict `output/` path confinement, and a local-only pure-JS/SVG QR code pairing modal under Settings → `📱 Mobile Gallery` (with LAN exposure check and token regeneration).
- **Stealth Queue Counter Tray Icon**: Optional second, independent OS system tray icon (`ENABLE_QUEUE_COUNTER_TRAY=false` by default) rendering only the live count of remaining tasks (`running + queued`) on a transparent background with no menu, click action, or ComfyUI-identifying tooltip.

### Fixed
- **Zero-Copy Queue Counting (Fixes Large-Batch Stall & `Fatal Python error: Aborted`)**: Replaced slow `PromptQueue.get_current_queue()` calls (which `copy.deepcopy()` every queued workflow graph under `queue.mutex`) with O(1) `get_tasks_remaining()` / `get_current_queue_volatile()` / lock-protected `len()` reads across `nodes/tray_icon.py` (`QueueCounterTrayManager`), `nodes/mobile_gallery.py`, and `nodes/utils.py` (`get_current_prompt_id`), eliminating background CPU/RAM churn and preventing Python aborts during 50+ item batches.
- **Copy Prompt on Large (`>64 KB` EXIF) Lossless WebP Files**: Added Pillow `ExifIFD` (`0x8769 → 0x9286 UserComment`) and EXIF `0x0110 Model` (`prompt:`) parsing ahead of `piexif.load()` in `nodes/prompt_metadata.py` so `Copy Prompt` extracts prompts reliably from lossless WebP outputs carrying large embedded workflows.
- **Floating Live Latent Dock (`View Image`) & Blob Revocation Race**: Added per-run final-image tracking, `execution_success` → `/history/{prompt_id}` fallback across all nodes (including subgraph IDs like `"5:34"`), Windows backslash normalization via `apiUrl()`, protection against temp previews/late latents overwriting saved outputs, and 5s deferred `URL.revokeObjectURL` in `PreviewManager` (fixing `blob: net::ERR_FILE_NOT_FOUND` console errors).
- **Tab-Safe Batch Submission Subgraph Seed Stepping**: Updated `captureSeedModesAtClick()` in `web/batch_queue.js` to traverse modern `rootGraph.subgraphs` `Map` entries in addition to legacy `node.subgraph` references.
- **Registry Packaging Hygiene & Deprecated Fallback Cleanup**: Excluded `SECURITY_AUDIT_PLAYBOOK.md` from `.comfyignore` (removes 4 doc-only YARA scanner false positives), removed the non-transmitting UDP `socket.socket`/`sock.connect` probe from `nodes/mobile_gallery.py` (`get_local_lan_ips()` now uses `socket.getaddrinfo` hostname enumeration with private-LAN ranking, avoiding `python_network_operations` scanner false positives), and removed a dormant `input.link` fallback in `web/js/character_presets.js`.
- **Copy Prompt Single-Prompt Extraction (Batch / Iterator Workflows)**: Prioritized runtime-evaluated A1111/`Image Saver` `parameters` (and EXIF `UserComment`) ahead of static ComfyUI `prompt` graph tracing in `nodes/prompt_metadata.py`, and stopped graph traversal at `PromptQueueIterator` / `PromptCounter` nodes in both `prompt_metadata.py` and `web/js/copy_prompt.js` so Copy Prompt returns only the single prompt generated for that image rather than the entire multi-prompt input batch.
- **Windows 11 Tray Icon Taskbar Pinning**: Added deterministic Win32 `NIF_GUID` (`guidItem`) and fixed `uID` identifiers to `pystray` tray icons on Windows so Windows 11 remembers pinned taskbar positions permanently across ComfyUI restarts instead of resetting icons into the hidden overflow menu.

## [2.7.0] - 2026-12-26

### Fixed
- **Settings Overhaul & Boot Sync**: Eliminated the boot-time `onChange` overwrite storm (20+ concurrent POSTs, `.env` security-gate re-enabling, `pause_state.json` deletion, and `disabled_nodes.json` races) by passing static factory defaults, ignoring boot `oldValue === undefined` callbacks, hydrating backend values cleanly, and adding atomic `{node, enabled}` patching; added explicit `sortOrder` across all 12 categories and 18 Node Management items so settings no longer render upside-down in ComfyUI `1.61+`; fixed Settings Footer observer on category switch & non-English search; fixed Floating Dock per-monitor size being wiped on drag and page reload; fixed Pause button color syncing to `.env` and System Tray icon (with hex validation); fixed Cancel on `Restore Now`/`Export Debug Profile` flashing green success, removed leaky wrapper `attrs.onClick`, added confirmation before destructive `Reset Active Queues State`, and aligned `RestoredAssetsCount` (`1–1000`) and `MaxRestoreRetries` (`0–10`) bounds with server-side schema validation and `.env` key deduplication.
- **ComfyUI `v0.50.0` & Frontend `1.61–1.63` Compatibility**: Fixed **Tab-Safe Click-Time Batch Submission** being dead code when ComfyUI `1.61+` passes `{ intent }` as the 3rd `queuePrompt` argument (and preserved `workflowPath`/auth/`previewMethod`/error surfacing); fixed **`RunLocalFileNode`** authorization sending `parameters` & `working_directory` and showing armed countdown inside the button label for Vue Nodes 2.0; fixed **`SaturnDecision`** cancel passing `prompt_id` to `PromptQueue.interrupt_if_running(prompt_id)`; preserved **`lora_metadata`** (`return_metadata=True`) across all SaturnNodes LoRA loaders (fixing LTXV IC-LoRAs and other metadata-dependent LoRAs); routed direct preview/view URLs through `api.apiURL()` (`/api` prefix, resolving Core `v0.50.0` warnings); migrated `PreviewManager` off unconditional `b_preview` and deprecated `app.runningNodeId` (resolving Frontend `v1.63.0` warnings); replaced English-only DOM selectors with locale-independent `data-testid` / structural selectors; wired `Bypass Thumbnail Downscaling` to `CharacterPresetPicker` as well.
- **Character Presets**: Preserved `tags`, `notes`, and `enabled` on edit; fixed Windows case-only rename data loss (with HTTP `409` on distinct collision); fixed double-click editor lock and modal `keydown` leaks; surfaced `thumbnail_error` instead of hiding it; fixed Fetch CivitAI guard on duplicates; fixed Unicode/uppercase trigger boundaries and non-overlapping match preservation; capped `character_cycle_state.json` at 100 entries and cleaned/migrated `character_usage.json`.
- **Queue, Pause, Restart & Assets Restore**: Flushed `persistent_queue.json` before `os._exit(0)`; fixed `patched_delete()` first-match semantics and `restore_queue()` TOCTOU race; locked `batch_meta`; fixed `PauseQueueManager` busy-spin on interrupt while paused; validated pause route payloads; guarded `execute_restart`/`execute_shutdown` with `_executing`; updated `assets_restore.py` to remove private ComfyUI SQLite DB writes and automatically skip startup scans when ComfyUI's native SQLite Assets DB (`--enable-assets` / Windows standalone build) is active.
- **UI & Overlays**: Fixed Power sidebar self-close bug and overbroad `[aria-label*="Power"]` selector; replaced dark-only colors across Settings footer, custom buttons, secret inputs, workflow tabs, and queue resize handle with ComfyUI `1.61+` semantic Dark/Light theme tokens; added automatic HTTP `403` CSRF token refresh/retry in `auth_helper.js`; fixed Tab-Safe Batch Submission defaulting unknown/random-named widgets to `"randomize"`; fixed `assets_columns.js` scale formatting (`1.0x`) and cascading `window.resize`; fixed `preview_node.js` frame-by-frame reflow thrashing; fixed `PreviewManager` out-of-order blob revocation & idle polling; fixed `VisualLoraLoader` `IntersectionObserver` leaks & client-side sort caching; fixed `Copy Prompt` disabled short-circuit, `LoadImage` resolution, and bounds-checked PNG parsing; fixed `PromptQueueIterator` `Random (Cycle)` reshuffling and `Custom Regex` capture groups; fixed `LoadImageFromFolder` corrupt-file loop and uninterruptible sleep; fixed `SaturnDecision` concurrency/deadlock/removed cancel API; fixed `Stereogram` content-hash cache key and repo-folder download fallback.

### Security
- Removed raw plaintext API keys from `GET /saturnnodes/settings` (now returns `*_configured` + masked last-4 hints only), required CSRF authentication on `GET /saturnnodes/settings`, added `POST /saturnnodes/settings/reveal_key` for on-demand eye-toggle reveal, scrubbed legacy plaintext keys from `comfy.settings.json`, and fixed `.env`-first precedence in `lora_loader.py` and debug export.
- Stripped `item[5]` sensitive auth/API tokens before persisting `persistent_queue.json`.
- Stripped `Authorization` / `Cookie` headers on external image CDN downloads, fixed TMDB v3 Bearer header, hardened SSRF guard with DNS IP `is_global` checks and redirect re-validation, and pinned SHA-256 verification on `stereogram.py` model download.
- Bound `RunLocalFileNode` authorization to canonical relative path + parameters + working directory, rejected empty path and `cmd.exe` metacharacters on `.bat`/`.cmd`.
- Scoped `saturnnodes_remote_connection` WS alerts strictly to verified loopback client `sid`s, escaped XSS sinks in `power_sidebar.js` and `copy_prompt.js`, and made `is_local_request(None)` / `is_same_origin_or_direct(None)` fail closed.
- Confined `/saturnnodes/get_image_prompt` strictly to the requested base directory and enforced `is_safe_path` / `is_same_origin_or_direct` consistently.

### Removed
- **Visual Image Loader**: Removed `VisualImageLoader` node, its frontend browser, and `IMAGE_LOADER_METADATA_LIMIT` (prompt extraction for Copy Prompt moved to lightweight `nodes/prompt_metadata.py`).
- **Obsolete UI Overrides**: Removed the custom ~320-line `SketchColorPicker` (replaced with ComfyUI's native `type: "color"` picker for all 4 color settings), removed the redundant Assets *Inspect Asset (Zoom)* overlay button (handled natively by ComfyUI), removed private SQLite `_ingest_assets()` DB writes, and stripped ~20 dead PrimeVue selectors and legacy `Comfy.Settings.*` `localStorage` mirrors.
- **Dead Code & Repo Junk**: Removed unused `FolderLoraLoaderVisualPretty` branch, dead `openImportModal()`, dead `getImagePromptAndMeta()`, dead `TrayIconManager` callbacks (`disable_and_stop`), orphan routes, legacy setting IDs, stale `LORA_LOADER_AUDIT.md`, duplicate 94.5 MiB `models/` ONNX copy, and legacy root runtime JSONs.

### Changed
- **Settings Organization & Defaults**: Regrouped misplaced settings cleanly via `category` (Node Colors & Queue Height → `🎨 UI Tweaks`; Process Management → `🛡️ Security`), deduplicated category emojis (`🧬 Batch Queue`, `🗂️ Assets Restore`), trimmed Workflow Tabs CSS to uncap filenames without fighting native floating pills, and made **Assets Size Slider** (`03a_EnableAssetsSizeSlider`) and **Adaptive Assets Row Aspect Ratio** (`03_AdaptiveAssetsAspectRatio`) opt-in (`default: false`) with explicit tooltips noting `VirtualGrid` scroll-math quirks.
- **Shared Core**: Consolidated `atomic_write_text`/`atomic_write_json` (guaranteed `.tmp` cleanup), `parse_env_bool`, `get_current_prompt_id`, and `get_or_create_thumbnail` in `nodes/utils.py`, plus `isNodeClass`, `findGraphNode`, `getRootGraph`, `getSettingValue`, `setSettingValue`, `apiUrl`, `getScreenProfileKey`, and `getBoolSetting` in `web/js/graph_utils.js`.
- **Packaging, CI & Docs**: Locked down `.comfyignore`, added Node.js + `compileall` + `node --check` to GitHub Actions CI, and synced `README.md`, `WALKTHROUGH.md`, `SECURITY.md`, `AGENTS.md`, and `.env.example`.

## [2.6.4-beta.1] - 2026-12-25

> **Interim Pre-Release Snapshot:** This beta captures features implemented since `v2.6.3` as a last-known checkpoint before the upcoming `v2.7.0` cleanup, bugfix, and security overhaul. It is **not** marked as the latest stable release — stick with `v2.6.3` or wait for `v2.7.0`.

### Added
- **Character Preset Picker**: New visual card browser that selects character/style presets from `ComfyUI/user/default/SaturnNodes/character_presets/` and emits their LoRA stack, prompt snippet and negative prompt. Connecting a prompt text makes it pick cards by any of their trigger words instead.
- **Apply Character LoRAs**: Companion node that applies the picker's stack to `MODEL`/`CLIP`, using each card entry's own model and clip strength and skipping missing files.
- **Character Card Editor**: Wide modal editor with a 30%-wide image column; the card id, an editable **Display name** (shown on the tile and node), the trigger list and the side-by-side prompt/negative fields sit beside it, followed by multi-LoRA rows with per-entry strengths. The preview uses the same `3:4` ratio as picker tiles, the prompt fields grow to fill the available height, icon buttons upload/remove the thumbnail, and **Fetch CivitAI Image** reports `LoRA not found` / `Image not found` / `Image applied!` inline (with no reserved empty status gap). Cards can be duplicated into a prefilled editor, renamed across folders, and deleted from the picker.
- **Picker Selection Modes**: `Sequential`, `Random`, `Random (No Replace)`, `All` and `None` over the cards the user clicked, with persisted cycle state and post-run flashing of the cards actually used.
- **Character Preset Usage Tracking**: New `ENABLE_CHARACTER_USAGE` setting (ComfyUI Settings → `Enable Character Preset Usage Tracking`) gates usage counting, tile badges and the `Usage` sort options independently from LoRA usage. Disabling it keeps the existing `character_usage.json` history. The picker now also prunes selections whose card was deleted or moved, using the full card-id list returned by `get_presets`.
- **Character-Driven LoRA Usage**: Applying a character card's LoRA stack through **Apply Character LoRAs** now increments the same `lora_usage.json` counters used by the Visual LoRA Loader, so character renders update LoRA badges and usage sorting too.
- **Character Picker Alignment & Maintenance**: The picker now has **Left / Right** content alignment (`content_alignment`), plus confirmed **↺ Counter**, **🧹 Usage** and **🗑 Cache** reset buttons that clear the per-node cycle state, `character_usage.json`, or the shared thumbnail cache without touching cards or LoRA files.
- **Character Picker Rank Borders**: Gold/silver/bronze borders mark the three most-used cards and an animated RGB border marks cards with 1,000+ uses, at 150% of the normal tile border thickness. Controlled by the new `SaturnNodes.🖼️ Visual Loaders.05b_CharacterRankBorders` setting (default on); usage count badges stay visible in every mode.
- **Character Picker Corner Usage Badges**: Usage counts now render as a flap tucked into the top-right corner of each tile (flush with the top and right edges, rounded on the inner edge) whose size grows logarithmically with the usage count.
- **Picker Control-Bar Card Actions**: **Edit**, **Duplicate** and **Delete** moved from per-tile overlays into the top control bar; the icon buttons are enabled only when exactly one card is selected and greyed out otherwise.
- **Floating Dock Idle Modes**: New `Dock Mode when Idle` setting with three choices — `Auto-Hide`, `Keep Dock Visible`, and `View Image`. `View Image` keeps the last latent on screen, swaps to the decoded final output image from the `executed` event once it has loaded, and holds it until the next run's first latent. `Auto-Hide` and `View Image` keep the dock hidden at startup until the first latent arrives.
- **Full-Width Workflow Tabs**: New `Full-Width Workflow Tabs` setting (`SaturnNodes.🎨 UI Tweaks.01_FullWidthWorkflowTabs`, default on) removes the 150px filename cap on top workflow tabs so full workflow names stay readable whenever space permits, shrinking smoothly only when too many tabs are open.
- **Assets Pane Per-Screen Size Slider & Adaptive Row Aspect Ratio**: Added a compact, ComfyUI-styled smooth size multiplier slider (`0.5x`–`3.0x`) on the right side of the `Generated / Imported` row in the Assets sidebar pane (remembered per screen resolution), plus an `Adaptive Assets Row Aspect Ratio` setting (`SaturnNodes.🎨 UI Tweaks.03_AdaptiveAssetsAspectRatio`, default on) that adapts each row's thumbnail aspect ratio to its images instead of forcing `1:1` squares with empty letterbox bars.
- **Remote Connection Monitor & Alerts**: New observation middleware (`nodes/network_monitor.py`) that logs non-localhost (LAN/remote) HTTP and WebSocket connections to `ComfyUI/user/default/SaturnNodes/remote_connections.jsonl` with non-blocking reverse-DNS lookup, shows local-only browser warning toasts and OS system tray notifications (60s per-IP cooldown), and adds a local-only **View Remote Connections Log** modal under Settings → `🛡️ Security`.
- **Character Preset Picker `match_index`**: New optional `match_index` integer input (`0` = 1st matched character in prompt, `1` = 2nd, `2` = 3rd, …) when detecting from connected `text` with `match_all` disabled. Lets multi-character workflows wire every picker directly to the raw prompt without `MultiTextReplacer` stripping workarounds, even for multi-trigger alias cards (e.g. `hermione` → `Young Emma Watson`).
- **Tab-Safe Click-Time Batch Submission**: New opt-in setting (`SaturnNodes.🎨 Batch Queue.03_TabSafeBatchSubmission`, default off) that snapshots the workflow once the instant you click Run for multi-item batches and submits all items directly from that frozen snapshot (respecting `randomize`/`increment`/`decrement`/`fixed` seed modes), so switching workflow tabs mid-submission no longer aborts the remaining items.
- **Character Picker Selection Count**: A line under the card grid now reports how many cards are selected, e.g. `3 cards selected`, updating on every click, range, folder toggle or prune.
- **Character Preview Scraping**: The hidden `_scrape_on_new` flag starts the shared CivitAI/TMDB preview scraper after saving or importing cards (and on picker refresh), with no visible button.
- **Selection-Order Badges**: Both the Character Preset Picker and the Visual LoRA Loader now number selected cards in the order they were clicked, matching the order the LoRAs are actually applied.
- **Character Preset Tests**: 54 Python tests for card normalization, path containment, LoRA resolution, read-route authorization, import scanning and naming, matching order, selection modes, prompt assembly and the applier, plus a fake-DOM regression test for the picker grid, selection numbering, text-driven highlighting, the LoRA import modal and post-run feedback.

### Changed
- **Automatic Text Detection**: The picker's `mode` widget is gone. A non-empty connected `text` input switches to trigger detection; an empty or unconnected text falls back to the clicked cards, so the node never errors for a missing prompt.
- **Detect Feedback**: Trigger matches use a green overlay wash plus a `MATCH` pill, visually distinct from the green ring used by manual selection, and the grid becomes read-only while text detection is active.
- **Picker Layout Matches the Visual LoRA Loader**: The card grid is now grouped into collapsible folder sections (name, card count, collapse arrow, select-all checkbox, remembered per folder) instead of one flat list. Tiles use a fixed `80px` / `3:4` size and wrap, so resizing the node changes how many cards fit per row but never their height.
- **Picker Control Bar**: `selection_mode`, `sort_presets_by`, `sort_folders_by`, `content_alignment` and `display_mode` moved out of the native widget stack into a loader-style control bar (**Mode**, **Sort**, **Folders**, **Align**, **View**, **Reset**) that drives the hidden widgets, next to icon-only **New**, **Refresh** and **Open folder** buttons. The bar buttons are 125% of the Visual LoRA Loader's size. **Scroll** keeps a fixed-height scrolling grid; **Show All** grows the node to fit every card and returns to your previous height afterwards.
- **Picker Selection & Pruning**: A plain click now selects only that card, **Ctrl/Cmd+click** toggles individual cards and **Shift+click** selects the visual range from the last clicked card (matching the Visual LoRA Loader); clicking the only selected card clears it. Deleted or moved cards are pruned from the selection on refresh instead of staying stuck as an invisible selection.
- **New Card Id Suggestions**: New cards start from the current folder with a normalized single-slash id and a unique suffix, so repeated **New** clicks no longer suggest `Krea2\/New Character` or overwrite the previous card.
- **Native Picker Widgets**: The folder filter is a real ComfyUI `folder` widget again (empty = all presets) instead of a DOM dropdown, and a native `tile_size` slider (`50`–`180`, saved per node) controls the card width.
- **Picker Tile Actions**: **Edit / Duplicate / Delete** live in the top control bar (rather than per-tile overlays) and require exactly one selected card. **Duplicate** opens a prefilled editor with `(1)` appended to the id instead of writing a copy immediately.
- **Multi-Trigger Cards & Prompt Snippets**: Cards support a canonical `triggers` list (the legacy single `trigger` is still read and written as the first entry). Prompt detection checks every trigger, and the new **Prompt snippet** field becomes the `positive` output; cards without a snippet fall back to their display name, so existing cards keep working unchanged.

### Removed
- **Character Picker Import & Search Controls**: The **Import** button and search field were removed from the picker control bar. Folder filtering uses the native `folder` widget, and cards are created with the **＋** button or by dropping `<Name>.json` files into the presets folder.

### Fixed
- **Queue Overlay Height Per Screen**: The saved queue height is now correctly restored per monitor/window profile on startup, no longer overwritten by the global setting during initialization. Set it to `0` (Native) and the stale per-screen value is cleared. On startup and on every window resize the height is clamped to the space actually available in the viewport, so a size saved on a 4K monitor cannot overflow a laptop screen.
- **Character Picker `display_mode` Invalid Input**: `sort_folders_by` is appended after the existing widgets instead of being inserted before `folder_position`, so existing workflows no longer shift their saved widget values. The picker also re-validates every combo in `onConfigure` (after workflow values are applied), repairing already-saved shifted values such as `display_mode = "Folders First"` back to `Scrollable` instead of failing validation.
- **Character Picker Blank Grid**: The picker's read routes (`get_presets`, `get_preview`, `get_loras`) no longer require the CSRF header, which plain `fetch` and `<img>` requests cannot send. The card grid, thumbnails and folder filter now populate on localhost, while every mutating route keeps the strict token check. The picker also renders immediately instead of looking empty while loading.
- **Floating Latent Dock Stale Preview**: With *Auto-hide when idle* enabled, the dock no longer pops up at `execution_start` showing the previous run's latent. It stays hidden until the first fresh preview of the current run arrives.
- **Floating Latent Dock Reopen & Workflow Switch**: Manually reopening a closed dock now immediately repaints the latest received preview/final image instead of waiting for the next step. Switching workflow tabs while idle no longer replays the other workflow's old last latent into the dock.
- **Reopened Tab Queue Ownership**: Closing and reopening the browser tab while a run is active now reclaims orphaned running/pending queue items whose previous `client_id` is disconnected, clearing *"Running in another tab"* and restoring live latent previews.
- **ComfyUI Frontend `1.61+` (Reka UI) Compatibility & Deprecations**: Updated workflow tabs (`[role="tab"]`), Assets right-click context menu injection (`[role="menu"]` / `[role="menuitem"]`), and the SaturnNodes settings footer (`[data-testid="settings-dialog"]`) for ComfyUI's migration off PrimeVue. Removed startup Node Management toast spam and migrated `widget.inputEl` (`prompt_counter.js`, `prompt_iterator.js`) and `input.link` (`character_presets.js`) to the non-deprecated `widget.element` / `node.getInputLink()` APIs.
- **Inherited LoRA Preview Extension**: **Fetch CivitAI Image** (formerly *Use LoRA preview*) now copies the image with its real extension instead of always writing a `.png`, so JPEG/WebP previews are stored with a matching extension and any stale sidecar of another type is removed. The endpoint now distinguishes a missing LoRA (`LoRA not found`) from a LoRA without a preview (`Image not found`), and the editor shows the result inline.
- **Editor LoRA Names With `/`**: The card editor and `get_loras` now normalize backslashes to forward slashes and compare names case-insensitively, so LoRAs stored as `Krea2/Celebrity/...` are no longer flagged as `(missing)` on Windows.

---

## [2.6.3] - 2026-10-30 [Stable]

### Added
- **Restore Regression Test Matrix**: 64 new deterministic Python tests and 3 new Node fake-DOM tests covering DOM injection, cross-day timestamps, equal-mtime ordering, restore limits, corrupt images, batches, cancellation, retries, corrupt state, and recovery. The existing `test_batch_queue_dom.mjs` is now run by the suite as well.
- **Queue Bleed Regression Tests**: `test_batch_queue_snapshot_dom.mjs` models two Queue clicks with an in-flight submission and asserts prompt text/LoRA freezing with live seed merging, and `test_prompt_iterator.py` covers linked-prompt precedence over stale local text.

### Changed
- **Deterministic Restore Ordering**: Output scanning and the Visual Image Loader now tie-break equal modification times by relative path, so bulk-copied or archive-extracted files always restore in the same order and receive stable history numbering.
- **Restored Queue Identity Repair**: `persistent_queue.json` entries are normalized on load and before restore. The top-level `prompt_id` is authoritative, `item[1]` is re-synced before queueing, duplicates collapse to the last occurrence, and malformed entries are dropped instead of crashing recovery.
- **Synthetic Restored Queue Timestamps**: Restored items receive strictly increasing `create_time` values ending just before "now", preserving their saved queue order instead of sharing one timestamp.
- **Best-Effort Asset DB Ingestion**: A failing `app.assets` registration no longer aborts a successful history restore.
- **Serialized Restores**: Startup restore and manual "Restore Now" requests are serialized by a restore lock so overlapping calls cannot interleave history writes or asset ingestion.

### Fixed
- **Restored Duration Validation**: `NaN`, infinite, negative, and non-numeric durations are rejected when recorded and when read, so they can no longer poison restored timestamps or produce invalid JSON.
- **Generation Times Persistence**: `generation_times.json` saves now sanitize corrupt entries, use unique temp files, retry transient Windows `os.replace` locks, serialize with `allow_nan=False`, and clean up leftover temp files.
- **Cancel/Wipe Recovery Loss**: Persistent queue entries are removed only after ComfyUI confirms the cancel or wipe; a failed operation keeps the crash-recovery copy intact.
- **Restore Robustness**: Missing queue mutexes, non-dict histories, history-read failures, malformed retry counters, and invalid restore limits are handled without aborting recovery.
- **EXIF / A1111 Metadata**: EXIF UserComments with BOM/NUL padding and byte-valued A1111 `parameters` now decode to clean prompt text.
- **Batch Color Injection**: Batch colors from `localStorage`/the server are restricted to plain hex values before entering SVG markup; invalid colors fall back to the palette.
- **Batch Counter & Metadata Corruption**: Negative persisted batch counters clamp into the palette range, metadata pruning uses `queuedAt` recency, unknown segment types normalize safely, out-of-range item indexes clamp to the batch bounds, and older server snapshots can no longer overwrite newer local batch metadata.
- **Concurrent Batch Item Indexes**: Concurrent submissions reserve unique `itemIndex` values through a captured batch context and `inFlight` counter, so two prompts can no longer claim the same index or clear the batch early.
- **Recent Output Loading**: `Load Recent Outputs` clamps invalid `amount`/`index` values, tie-breaks equal mtimes by path, and closes image handles after loading.
- **Registry Publisher ID**: `PublisherId` now matches the registry's case-sensitive publisher id `kofiblto` (the previous `KOFiblto` resolved to 404 on `api.comfy.org`), and the publish workflow fails fast with a readable message when `REGISTRY_ACCESS_TOKEN` is missing instead of running a full install first.
- **Sequential LoRA Cycle Reordering**: The Sequential cycle now persists the selection order it started with instead of indexing the live (reorderable) list, so deselecting and reselecting LoRAs can no longer repeat one LoRA and skip another from the same state bucket.
- **Missing LoRA Selection Mode Default**: `load_lora` and `IS_CHANGED` now fall back to `Sequential` (matching `INPUT_TYPES` and the UI) instead of `All`, so API prompts without `_selection_mode` cycle one LoRA per prompt instead of stacking every selected LoRA into one render.
- **Click-to-Queue Prompt Bleed**: Queue clicks made while another batch is still being submitted now serialize the graph at click time. Text, LoRA selections and other node inputs edited afterwards can no longer bleed into the queued prompt, and single-item queues get the same protection as multi-item batches while random seeds still follow the live prompt.
- **Prompt Iterator Linked Input**: A connected `prompt` input now takes precedence over the node's local multiline `text`, so stale local text can no longer be replayed instead of the upstream *Prompt Counter* output.
- **LoRA Picker Console Flood**: The Visual LoRA Loader now reads its thumbnail setting once per picker render and without the deprecated `getSettingValue(id, default)` argument, so opening a large LoRA folder no longer emits a console warning for every tile.

---

## [2.6.2] - 2026-10-24 [Stable]

### Added
- **Per-Resolution Dock Memory & Drag Resize Handles**: The Floating Latent Dock and the queue overlay now remember their size per resolution/monitor and expose on-screen drag resize handles.
- **Visual LoRA Loader Maintenance Controls**: New `↺ Counter`, `🧹 Usage` and `🗑 Cache` reset buttons on the Visual LoRA Loader node (each with a confirmation prompt) to reset the per-node Sequential/Random LoRA cycle and prompt→LoRA assignments, clear usage badges, or delete cached thumbnails.
- **ComfyUI Registry Packaging**: Complete registry metadata (`pyproject.toml` with `requires-comfyui`, classifiers and optional extras), a Saturn icon (`web/logo.png`), a `.comfyignore` manifest, and an automated `publish_action.yml` workflow.
- **Curated GitHub Releases**: `release.yml` now publishes the matching `CHANGELOG.md` section as the GitHub Release body instead of raw auto-generated compare links.
- **Real Generation Times on Restored Assets**: SaturnNodes now records prompt execution duration and output filenames in `generation_times.json`; restored history entries expose real start/success timestamps and the stock duration display when available. Older images keep their file mtime for sorting but show no fabricated `0.00s` duration.
- **Prompt Iterator Tracking Modes & Exhaustion Output**: New `track_by` choice (`Text & Node` / `Node Only`) and `exhausted` boolean output for `Sequential (Stop on End)`.
- **Persistent Pause State**: Optional `PERSIST_PAUSE_STATE` setting restores the last manual Pause/Continue state and pause mode after a restart.
- **Queue Restore Retry Limit**: Optional `PERSISTENT_QUEUE_MAX_RETRIES` setting controls how many later launches may retry failed queue items (default `0`).
- **Assets Restore Controls**: New recursive-folder scan toggle, generation-time display toggle, and a **Restore Now** settings button.
- **Visual Image Loader Metadata Limit**: New `IMAGE_LOADER_METADATA_LIMIT` setting (default `128`) controls how many newest images are scanned for prompts.

### Changed
- **Free-Form Dock Resize**: Dragging the Floating Latent Dock's corner now resizes width and height independently (no longer locked to the latent's aspect ratio) within sane 100–2000px bounds. The drag starts from the dock's current on-screen size (no jump to the larger saved settings box), shows the free-form box live, writes the dragged dimensions back into the `Floating Dock Max Width/Height` settings (now 1px-stepped sliders), and snaps the dock to the exact latent fit on release.
- **Route Namespacing**: All HTTP routes live exclusively under `/saturnnodes/*`; the transitional pre-2.6 route aliases (`/pause_queue/*`, `/persistent_queue/*`, `/image_loader/*`, `/folder_lora_loader/*`) were removed entirely.
- **Compatibility Surface Reduction**: All remaining pre-rename compatibility layers were purged — duplicate legacy route handlers, frontend settings migration and legacy settings-ID lookups, legacy localStorage/storage keys, the legacy CSRF header fallback, the legacy user-directory auto-migration, and all superseded node class-name aliases. No backward-compatibility surface remains.
- **Persistent Queue Schema Versioning**: `persistent_queue.json` now uses a top-level `{"schema_version": 1, "items": [...]}` envelope. Legacy bare-list files are migrated atomically on first load, files written by a newer SaturnNodes are kept read-only when downgrading, and transient Windows sharing violations during the atomic replace are retried.
- **Naming Consistency**: Unified `ComfyUI.SaturnNodes.*` frontend extension names, `saturnnodes-*` CSS prefixes, and `[SaturnNodes ...]` console log tags.
- **Documentation Rebrand**: `WALKTHROUGH.md`, the README settings reference, `.env.example`, `AGENTS.md` and `SECURITY.md` were fully rebranded and reconciled with the real setting labels, widget names and environment variables.
- **Registry Identity**: Package name set to `saturnnodes` (per registry naming best practices); version bumped to `2.6.2`.

### Fixed
- **Publishing Compliance**: Removed `install.py` (no runtime `pip` execution, matching the documented "Zero Runtime Package Installs" claim) and corrected a stale README claim about legacy route aliases.
- **Test Isolation**: The test suite now redirects every module-level SaturnNodes state path (persistent queue, LoRA usage/cycle state, caches, iterator state, generation times) to a disposable temporary user directory. Running tests while ComfyUI is active can no longer overwrite live user data.
- **Audit Remediation Hardening**: Full audit remediation pass - pause queue stall/deadlock fixes, restart verification hardening, atomic `.env` writes with proper error responses, debug endpoint guards, subgraph-safe lookups, runner pipe streaming, IPv4-mapped loopback handling and more (160 unit tests passing).
- **DOM Reuse & Recycled Widget Hardening**: Fixed all eight stale-DOM audit findings. Power-popup document listeners now die with their popup and a detached popup can no longer swallow a reopen. Copy Prompt revalidates the interacted card by asset identity, rejects detached/recycled cards, re-resolves the image at click time, and rebinds legacy hover-overlay buttons. The floating latent dock observes deep minimap/toolbar/sidebar layout changes. Remounted node widgets (live preview image, prompt counter badge, LoRA count badge) re-resolve their live DOM element instead of writing to detached nodes. Batch lines are painted when a legacy v1 queue table mounts with its rows already built, duplicate `data-job-id` rows no longer skew batch grouping, and the saved queue height is re-applied to `.comfy-list` elements mounted after setup.
- **Restored Queue Batch-Line Repaint**: Queue cards reused by ComfyUI's virtualized Vue list could keep the previous batch's colored line when the next batch started, making the running item appear to jump from the pending color to the previous batch color. Batch lines now repaint on `data-job-id` attribute changes and during a short post-event refresh window; unchanged SVG lines are skipped to avoid unnecessary DOM churn.
- **Floating Latent Dock Resize Crash**: Fixed a `this.renderImage is not a function` error thrown while dragging the dock's resize handles or when the screen profile changed; the resize paths now invoke the dock's actual render routine.
- **Queue Overlay Resize Lag**: Resizing the queue overlay no longer rewrites a stylesheet on every pointermove (which forced a full-document style recalculation, layout and paint churn on every frame); heights are now applied as scoped, rAF-throttled inline styles.
- **Dock Drag Performance & Stuck Drags**: Dragging the dock no longer rebuilds the full-resolution canvas backing store (GPU texture/layer churn, ~74% GPU load during drags) on every pointermove — only CSS sizes change while dragging, with one full-quality redraw on release. Pointer capture plus `pointercancel`/window-blur guards fix drags that "never stopped" when the pointer was released outside the window.
- **Prompt Iterator Reset Clarity**: The Prompt Queue Iterator's `Reset Counter (0)` button now confirms before resetting and explains that it resets the run pointer to the first prompt without wiping the queue state file (use Settings → `Reset All Queues` for a full wipe).
- **Prompt Iterator Correctness & Concurrency**: Hard resets now clear crash-recovery assignments and shuffle permutations; state keys include splitter/mode configuration; `Random (Cycle)` remaining text follows the real shuffle order; `Random (Keep)` no longer reports a fake remaining ordered list; state reads use an mtime cache behind a lock; global state pruning keeps the most recently used entries.
- **LoRA Loader State Growth & Performance**: Prompt→LoRA assignment maps and global cycle state are now bounded by recency; selection mapping is resolved once per run; usage counters are batched in memory and flushed atomically; No-Replace cycles avoid an immediate repeat while still visiting every LoRA; Civitai SHA256 hashes are cached by mtime/size; `TextLoraFinder` scans the prompt once instead of once per installed LoRA.
- **Persistent Queue I/O Storm**: `persistent_queue.json` writes are debounced, compact and fsynced instead of rewriting the full file for every queued/removed item; batch metadata and recently-finished prompt IDs are capped to prevent unbounded growth; late batch syncs can no longer resurrect finished prompts.
- **Assets Restore Blocking & Coverage**: Output scanning, image metadata parsing and asset DB registration now happen outside `prompt_queue.mutex`; restore uses a bounded top-N scan and a single DB session; JPEG/WebP EXIF metadata and A1111/Forge `parameters` prompts are supported; debug reports include elapsed time, scanned count, metadata hits and generation-time matches.
- **Visual Image Loader Responsiveness**: Folder scans and thumbnail generation run off the asyncio event loop; thumbnails are cached on disk by path/mtime/size.
- **Settings/.env Divergence**: `/saturnnodes/settings` now returns the complete effective settings surface, the UI seeds from backend values before registering defaults, and parsed `.env` values are cached with mtime invalidation and explicitly invalidated after saves.

### Removed
- `install.py` — dependencies are declared in `pyproject.toml` / `requirements.txt` only, and ComfyUI Manager handles installation.

---

## [2.5.0] - 2026-10-10 [Stable]

### Added
- **Floating Latent Live Preview Dock & Core Lightbox Live Inspection**:
  - Floating live latent preview dock with dynamic aspect ratio preservation and contain-scaling, eliminating letterbox bars and layout jitter.
  - Minimap tracking and alignment alongside canvas navigation controls.
  - **Native Core Lightbox Live Inspecting View**: Clicking the floating latent dock opens the live generation directly in ComfyUI's native inspecting lightbox view, updating live in real time as each diffusion sampling step arrives.
  - Minimalist design: removed redundant "Sampling..." badge overlays for distraction-free monitoring.
- **High-Performance LoRA Loader Engine & Viewport WebP Lazy-Loading**:
  - **Disk-Cached WebP Generation**: High-resolution preview images are downscaled via bicubic fast-WebP encoding and cached in `ComfyUI/user/default/SaturnNodes/cache/lora_thumbs/` (~35KB per card).
  - **Non-Blocking Background Worker**: Thumbnail processing runs asynchronously on worker threads with `threading.Event`, eliminating canvas UI thread lockups during heavy directory indexing.
  - **Viewport IntersectionObserver**: Implemented native `IntersectionObserver` on visual LoRA cards so thumbnails only load as they scroll into view.
  - Added an explicit settings toggle to bypass thumbnail generation if desired.
- **Stereoscopic 3D / Cross-Eye Generator (`SaturnStereo3D`)**:
  - Transform 2D images into stereoscopic 3D pairs for cross-eye viewing, parallel 3D viewers, VR displays, and red-cyan anaglyphs.
  - Hybrid depth execution: accepts any input `depth_map` (zero downloads, 1ms execution) or automatically falls back to built-in Depth Anything V2 Small ONNX model cached locally, with mathematical gradient fallback when ONNX is absent.
  - Stereonix-inspired controls: `depth_intensity`, `depth_gamma`, `invert_depth`, `convergence_plane`, `image_zoom`, `pan_horizontal`, `pan_vertical`.
  - Framing and focus controls: adjustable `gap_spacing`, `outer_border` padding, and high-contrast `alignment_dots`.
- **Stereoscopic 3D Live Viewer (`SaturnStereo3DLive`)**:
  - Interactive live viewer node featuring a real-time **1s countdown timer** on parameter adjustment.
  - **Mid-Render Interruption**: Modifying sliders during generation immediately sends `/interrupt` to abort obsolete rendering and restarts the 1s countdown.
  - **In-Memory Depth Map Caching**: Cached depth predictions allow near-instant (~5ms) re-rendering when tweaking intensity, gamma, zoom, pan, and spacing on the same input image.
- **Queue Execution Controls & Mid-Generation Pause**:
  - Added execution interception hook allowing the queue to pause before popping the next item from the queue.
  - Restored queue prompt `create_time` timestamps are refreshed upon restart to prevent deprioritization in history.
- **Modernized Continuous Sliders Settings UI**:
  - Converted `Visible Queue Items (Height)` and `Live Latent Dock Size` from rigid dropdowns into smooth continuous sliders.
  - Cleaned settings categories and isolated context menus to prevent bleeding into top PrimeVue application menubars.
- **CLI Terminal Branding & Clean Telemetry**:
  - Clean unified startup banner styled in Saturn amber theme.
  - Cleaned noisy internal debug logging, displaying concise status lines for node count, persistence status, and storage paths.

### Fixed
- **Persistent Queue Restored Creation Timestamp**:
  - Fixed an issue where unfinished prompts resumed after a server restart sorted to the bottom of the history and assets list by updating `create_time` to the current timestamp on recovery.
- **Live Viewer Widget Value Corruption**:
  - Fixed an issue where sliding widgets on `SaturnStereo3DLive` set them to `NaN` or `0` due to arrow-function callback scoping, preventing "wrong type" and "missing connection" validation errors.
- **Top Application Menubar Injection**:
  - Fixed an issue where "Copy prompt" appeared in the main application menu (between File and Edit) on PrimeVue Frontend V2 by strictly excluding `.comfy-command-menu`, `.comfy-menu`, `.p-menubar`, and top-level menuitems.
- **CI & Environment Resilience**:
  - Replaced OpenCV dependency with PIL and ensured graceful fallback when `onnxruntime` is not installed.
- **Security & Path Confinement**:
  - Hardened directory traversal guards against UNC paths and relative escapes, passing 119 unit tests.

---

## [2.4.0] - 2026-09-24 [Stable]

### Fixed
- **Frontend V1 Sizing & Layout Stability**:
  - Eliminated rapid runaway downward expansion loop in `VisualLoraLoader` and `ImageLoader` on LiteGraph classic (Frontend V1).
  - Cleaned duplicate function stubs and unified `computeSize()` and `computeLayoutSize()`.
- **Core Stability & Logic**:
  - Implemented true cycle permutation for `Random (Cycle)` in `PromptQueueIterator`.
  - Upgraded comma parsing in `MultiTextReplacer` with `csv.reader` to preserve quoted phrases.
  - Removed legacy pre-rebrand node class mappings.
  - Added robust exception handling for unterminated regex in text splitting.
  - Optimized 60fps canvas draw loops by decoupling badge geometry enforcement from `onDrawForeground`.

---

## [2.3.2] - 2026-09-22

### Changed & Rebranded
- **Full Suite Rebrand to SaturnNodes (`🪐`)**:
  - Renamed the entire suite to **`ComfyUI-SaturnNodes`** with signature emoji `🪐`.
  - Node display names updated with the `🪐` prefix across all 16 custom nodes.
  - Node category updated to `🪐 SaturnNodes/*` (`Loaders`, `Utils`, `Previews`, `Queue`, `Automation`).
  - Full backward compatibility: all legacy pre-rebrand class names preserved and aliased alongside the new class names in `NODE_CLASS_MAPPINGS`.
  - Dual HTTP route registration for full compatibility with existing scripts, extensions, and bookmarks.
  - Dual WebSocket event emission for full frontend compatibility.
  - Seamless settings migration: frontend settings and local storage automatically migrated to `SaturnNodes.*` keys with instant fallback.
  - Automatic user directory migration: `.env` and `prompt_iterator_state.json` migrated smoothly into `user/default/SaturnNodes/`.
  - Removed third-party PromptBookmarks coupling: cleaned UI bookmarks button from copy prompt node for modularity.

---

## [2.3.1] - 2026-09-22

### Security & Hardening
- **Universal CSRF Protection Across All Mutation Routes**:
  - Protected the prompt iterator reset, clear, and open-file endpoints with `is_authenticated_local_request`.
  - Protected the decision node endpoint with `is_authenticated_local_request`.
  - Protected all queue-mutating endpoints (pause controls, persistent queue claim, batch queue sync, assets restore) with `is_authenticated_local_request`.
  - Updated all frontend callers in `web/` to send the session CSRF header via `authenticatedFetch`.
- **SSRF Protection & Scheme Filtering for Preview Scrapers**:
  - Added `is_safe_external_image_url` validating that downloaded image URLs use standard `https` or `http` schemes.
  - Strictly blocked internal loopback (`127.0.0.1`, `localhost`), private networks (`10.*`, `172.16.*`, `192.168.*`), and link-local cloud metadata endpoints (`169.254.*`).
- **Safe Write & Permission Error Handling**:
  - Wrapped downloaded preview image disk writes in `try / except (PermissionError, OSError)` with clear logging to prevent crashes on read-only directories or shared network mounts.
- **Canonical Confinement for OS Application Launches**:
  - Verified that `open_prompt_iterator_file` can only open files strictly confined within the authorized ComfyUI user directory (`USER_DIR`) via `os.path.commonpath`.
- **Conditional Core Queue Monkey-Patching**:
  - Guarded `PersistentQueueManager.patch_server()` so core ComfyUI `prompt_queue` methods are not touched when `ENABLE_PERSISTENT_QUEUE=false`.
- **Explicit Scripts Confinement Documentation & UI Canvas Indicators**:
  - Added explicit italic indicator `📂 Script Location: ComfyUI/scripts/` to `RunLocalFileNode` canvas foreground.
  - Added widget tooltips and settings descriptions clarifying that scripts and working directories must reside exclusively in `ComfyUI/scripts/`.

---

## [2.3.0] - 2026-09-20

### Added
- **🍃 ⚡ "Run Local File" Node (`RunLocalFileNode`)**:
  - Executes local scripts and binaries (`.bat`, `.cmd`, `.ps1`, `.exe` on Windows; `.sh` and executables on Linux/macOS) directly within ComfyUI workflows.
  - Parameter arguments supporting multi-line or standard quotes (`shlex` tokenized, safe non-shell execution).
  - Configurable working directory (`cwd`), defaulting to the script's directory if unspecified.
  - **Synchronous Mode**: Captures `stdout`, `stderr`, `exit_code`, and `success` boolean outputs, with real-time ComfyUI cancel button interrupt handling and configurable execution timeout.
  - **Asynchronous Mode**: Detaches process to run in the background without blocking the ComfyUI generation queue.
  - Optional `trigger` wildcard input and `passthrough` wildcard output for sequencing file execution in any pipeline.
  - **Multi-Layered Security Sandbox**:
    - Confined strictly to `ComfyUI/scripts/` via canonical `realpath` and `commonpath` validation.
    - Strict rejection of absolute paths (`C:\`, `/etc/`, `\\server`) and directory traversal sequences (`..`).
    - Never invokes `shell=True` (eliminating command chaining and command injection vulnerabilities).
    - Recursive process tree termination on timeout or cancellation (uses `taskkill /F /T` on Windows to prevent orphaned background processes).
    - **In-Memory Operator Authorization Gate**: Removed `security_consent` from `INPUT_TYPES` so consent never serializes into workflow JSON or dropped image metadata. Requires active canvas button click `[⚡ Authorize Run]` with 5-minute single-use memory token.
    - Visual node status indicator (`[ARMED]` in emerald green vs `[DISARMED]` in red).
    - Global `Allow Local File Execution` toggle setting (default `false`).
- **🛡️ CSRF Defense & Request Authentication**:
  - Added `is_authenticated_local_request` validating loopback origin, `Sec-Fetch-Site` header (blocking `cross-site` calls from visited web pages), and `Origin`/`Referer` headers.
  - Cryptographically secure per-session CSRF token generated via `secrets.token_hex(32)` and validated with `secrets.compare_digest`.
  - Added frontend auth helper (`web/js/auth_helper.js`) automatically fetching and attaching CSRF tokens to administrative fetch requests.
- **⚡ Two-Step Power Action Handshake**:
  - Server restart and shutdown endpoints require `ALLOW_PROCESS_MANAGEMENT=true` plus a two-step confirmation handshake (requesting a 30-second single-use ticket, then confirming the action to consume and execute it).

### Fixed & Compliance
- **Complete Removal of `ALLOW_ANY_SCRIPT_PATH`**: Eliminated all path escape settings to guarantee execution confinement to `ComfyUI/scripts/`.
- **Dynamic Node Count**: Replaced hardcoded node count in startup banner with dynamic `len(NODE_CLASS_MAPPINGS)` (now reporting all 16 registered nodes).
- **Universal Synchronized Versioning**: Version `2.3.0` synchronized across `__init__.py`, `pyproject.toml`, the debug export endpoint, `README.md`, and `CHANGELOG.md`.
- **Process Management Security Toggle**: Server restart and shutdown controls are disabled by default (`ALLOW_PROCESS_MANAGEMENT=false`). If disabled, attempts to trigger restart/shutdown via the UI or API return HTTP 403 with clear instructions.
- **Optional `pystray` Dependency**: Made `pystray` an optional extra (`[project.optional-dependencies] tray = ["pystray"]`) and removed all runtime `pip install` subprocess calls, ensuring zero crashes on headless cloud servers, Docker, or Google Colab.
- **Universal Loopback Protection**: Added `is_local_request(request)` validation to all legacy queue endpoints (`/pause_queue/*` and `/persistent_queue/claim`).
- **Windows Console Unicode Safety**: Added `UnicodeEncodeError` guard around startup emoji printing for legacy Windows terminals.
- **Clean Dynamic Imports**: Replaced static imports of desktop private `app.*` in `assets_restore.py` with dynamic `importlib.import_module` calls.
- **Cleaned Dead Code**: Removed orphaned canvas classes from `queue_control.py`.

### Testing
- Comprehensive automated test coverage expanded to **105 unit tests** covering all nodes, CSRF authentication, power action tickets, in-memory runner authorization, and path confinement.

---

## [2.2.0] - 2026-09-08

> ⚠️ **Important Frontend Compatibility Notice**:
> The previous release (**v2.1.0**) does **not** support the new ComfyUI frontend package (`@comfyorg/comfyui-frontend` / modern Vue virtual grid).
> **v2.2.0 introduces complete support for the new frontend package**, restoring action buttons (Copy Prompt, Save to Prompt Bookmarks, Inspect Asset zoom) directly on modern virtual grid cards, alongside the 1D Git-Graph batch queue visualizer and per-node zoom settings!

### Added
- **🌐 Full Modern ComfyUI Frontend Package Support**:
  - Full compatibility with `@comfyorg/comfyui-frontend` modern virtual grid and card DOM structures.
  - Seamless overlay action bar button groups for modern asset cards with dynamic rounded pill styling (`rounded-l-lg`, `rounded-r-lg`, `rounded-none`, `border-r`).
- **🔍 Toggleable "Inspect Asset" Button (`04_EnableInspectAssetButton`)**:
  - Restores the direct "Inspect asset" (zoom in) button directly onto image cards in the Assets pane hover action bar, placed seamlessly alongside Download, Copy Prompt, and Bookmarks (restoring access since newer ComfyUI versions tucked it away behind the 3-dots submenu). Default is `false` (opt-in).
- **🔖 Robust Inline SVG Icons for "Save to Prompt Bookmarks"**:
  - Replaced runtime Tailwind icon class references with crisp inline SVG ribbons, fixing an issue in modern `comfyui_frontend_package` where the bookmark icon rendered with 0 dimensions (empty space).
- **🎨 1D Git-Graph Batch Queue Visualizer**:
  - Automatically identifies workflows queued together as batches in both ComfyUI Frontend V2 (`JobAssetsList`) and Classic V1 queue list.
  - Purely graphical 1D colored line along the left edge of queue items without any text or number clutter.
  - **36 Curated Cycling Colors**: Sequential assignment ensures adjacent batches have distinct, high-contrast colors.
  - **Start / Middle / End / Single Segments**:
    - First item in batch segment curves inward at the top (`┌`) and continues straight down.
    - Middle items connect with a continuous straight line (`│`).
    - Last item in batch segment comes straight from the top and curves inward at the bottom (`└`).
    - Single-item batches curve inward at both top and bottom (`(`).
  - **In-between Infiltration Handling**: When another prompt or batch is queued in-between items of an existing batch, the interrupted batch retains its open straight ends (no false start/end curves), while the inserted item is cleanly enclosed in its own bracket.
  - **PersistentQueue Interoperability**: Operates client-side via `localStorage` when standalone, and synchronizes with `PersistentQueueManager` so batch relationships restore automatically upon server restart.
  - **Settings Toggle**: Added an enable/disable batch queue setting in the ComfyUI Settings menu.

### Fixed
- **📐 Independent Per-Node `tile_size` in Visual Loaders**:
  - Decoupled `tile_size` zoom levels from global browser `localStorage` in `VisualLoraLoader` (V1 & V2) and `VisualImageLoader`.
  - Tile zoom values are now persisted directly in `node.properties["tile_size"]` within the workflow JSON, allowing multiple loader nodes on the canvas to maintain independent, custom tile sizes across browser reloads.
- **🛡️ Queue Container Conflict Prevention**:
  - Hardened image card button injection guards to avoid injecting into queue item elements or small icon previews in modern virtual grids.

### Security & Registry Compliance
- **Local-Only Route Enforcement**: All server control endpoints (power actions, settings updates, queue sync) now strictly verify loopback origin (`127.0.0.1` / `::1`), rejecting remote calls with `403 Forbidden`.
- **Directory Traversal Protection**: Image loading (`VisualImageLoader`) and thumbnail endpoints are strictly confined to ComfyUI `input`, `output`, and `temp` directories.
- **Packaging & Installation Standards**: Removed runtime `install.py` in favor of standard `requirements.txt` (`Pillow`, `piexif`, `numpy`, `pystray`), and removed `"torch"` from `pyproject.toml` to prevent host CUDA environment corruption.
- **Opt-In Preview Scraping**: Civitai and TMDB network scraping defaulted to disabled (`ENABLE_CIVITAI_SCRAPING=false`, `ENABLE_TMDB_SCRAPING=false`).

### Changed
- **Text Aspect Ratio Finder Whitelist / Open Mode**:
  - When `aspect_ratios` is populated (e.g. `16:9, 9:16, 1:1`), strictly matches only those configured ratios in prompt text, falling back to default if prompt contains non-whitelisted ratios.
  - When `aspect_ratios` is left empty (`""`), enters open mode and accepts any valid aspect ratio found in text.

---

## [2.1.0] - 2026-08-24

### Added
- **Centralized ComfyUI User Directory (`ComfyUI/user/default/SaturnNodes/`)**:
  - All runtime JSON state (`lora_usage.json`, `lora_loader_state.json`, `image_prompts_cache.json`, `failed_scrapes.json`, `prompt_iterator_state.json`, `persistent_queue.json`, `.env`) now strictly lives inside the ComfyUI user folder rather than polluting the node directory.
- **Structured ComfyUI V2 Settings Menu**:
  - Restructured settings into 6 explicit subcategories with clear titles, info tooltips, and real styled action buttons (`🗑️ Reset Scrapes Cache`, `🔄 Reset All Queues`).
- **Prompt Queue Iterator Live Sync**:
  - Added interactive Reset widget button directly onto the canvas node and WebSocket live synchronization for multiline prompt text as items are popped.
- **Cross-Platform Matrix CI**:
  - Automated GitHub Actions unit testing across Python 3.10, 3.11, 3.12 on both Ubuntu and Windows with 56 automated unit tests.

### Fixed
- Fixed empty folder matching edge case in `BackToPlaceholder` (`undo_placeholder.py`).
- Fixed XML entity escaping for native Windows Toast Notifications in the decision node.
- Removed accidental scrape cache reset during minor settings updates in `__init__.py`.
- Removed obsolete `playwright` dependency from `pyproject.toml` and `install.py`.

---

## [2.0.0] - 2026-08-20

### Added
- **🍃 ⭐ Favorite Prompts**: Preview and loader system for saved favorite prompts and generation presets with subfolder categorizing.
- **🍃 📐 Text Aspect Ratio Finder & Preview**: Dynamic aspect ratio parser (e.g. `16:9`, `2:3`) with resolution calculation and visual aspect box preview.
- **🍃 🔎 Text LoRA Finder & Loader**: Automatic text prompt scanning for LoRA names with model/clip loading and pretty name formatting.
- **🍃 🔄 Prompt Queue Iterator**: Multiline batch prompt queue iterator with Pop, Cycle, and Random modes.
- **🍃 🔤 Multi Text Replacer**: High-performance multi-target find & replace node with protection against recursive replacement loops.
- **🍃 ✂️ Text Split**: Split strings into two outputs using literal delimiters or regex patterns (forward/backward).
- **🍃 ⏸️ Decision**: Interactive mid-workflow pause node with UI buttons (Continue / Cancel / Stop) and desktop notifications.
- **🍃 🔔 System Tray Integration**: OS notification area tray icon with real-time queue status colors and outside-browser queue controls.
- **🍃 🖼️ Assets & History Restore**: Automatic restoration of recent generations into the ComfyUI Assets / History pane on startup.

---

## [1.0.0] - 2026-07-24

### Added
- **Pause Queue**: Added V2 top action bar Pause (Finish) & Pause (Instant) toolbar controls.
- **Persistent Queue**: Real-time queue persistence to disk (`persistent_queue.json`) with auto-restore on startup in paused state and client session ownership claiming.
- **Visual LoRA Loader**: Folder-filtered LoRA selector with formatted pretty names, usage tracking, and Civitai SHA256 API preview thumbnail downloading.
- **Visual Image Loader**: Folder image picker with PNG parameters & EXIF user comments metadata parsing.
- **Auto Watcher**: Folder watcher with non-blocking check (`wait_for_image = False`) and blocking poll (`wait_for_image = True`).
- **Undo Placeholder**: Prompt placeholder restoration tool for LoRA/subject names.
- **Recent Outputs**: Output image loader by recent step index for assets/sidebar integration.
- **Live Latent Preview**: Real-time sampler latent preview canvas node renderer.
- **Settings Panel**: Native ComfyUI Settings menu controls for API keys and UI toggles.
