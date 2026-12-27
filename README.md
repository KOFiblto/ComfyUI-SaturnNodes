# 🪐 ComfyUI-SaturnNodes

A unified workflow control and productivity suite for **ComfyUI**. Both **Frontend V1 (LiteGraph)** and **Frontend V2 (Vue UI)** are supported, though `VisualLoraLoader` breaks on V1 for now (will be fixed).

> 📖 **New here?** Follow the step-by-step [Complete Walkthrough](WALKTHROUGH.md) for setup, node recipes, and batch-prompting patterns.

---

## 🚀 Key Capabilities & Overview

- **Live Latent Preview**: Watch generations materialize step-by-step directly inside your graph canvas nodes in real time.
- **Stereoscopic 3D & Cross-Eye Generator**: Convert 2D artwork and renders into 3D stereograms, parallel views, and red-cyan anaglyphs with automatic Depth Anything V2 fallback.
- **Batch Prompting & Iteration**: Queue multiple prompts automatically with delimiter splits, regex blocks, and persistent queue state tracking.
- **Visual Thumbnail Browsing**: Browse LoRAs and image folders with auto-scraped Civitai & TMDB previews, ranking badges, and multi-selection.
- **Character Preset Cards**: Save characters as visual cards (thumbnail, multiple trigger words, prompt snippet, LoRA stack) and either click them or let a connected prompt text pick them by trigger word.
- **Real-Time Queue & Pause Controls**: Pause, resume, or cleanly cancel execution mid-generation, with automatic crash recovery for interrupted queues.
- **Aspect Ratio & Resolution Utilities**: Find exact matching aspect ratios, crop dimensions, and visual sizing helpers.
- **Safe Local Script Execution**: Run local scripts and executables strictly confined to `ComfyUI/scripts/` with interactive operator authorization.

---

## 📦 Individual Nodes Reference

Expand any node below to view its description, inputs, outputs, and usage documentation.

<details>
<summary><b>🪐 📁 LoRA Loader (Folder)</b> (<code>FolderLoraLoader</code>)</summary>

#### Overview
Loads a LoRA by folder path using raw filename matching or formatted names with customizable output formatting options.

#### Inputs & Widgets
- **`model`** (`MODEL`): Input model.
- **`clip`** (`CLIP`): Input CLIP.
- **`folder`** (`STRING`): Subfolder filter (e.g. `Characters`, `Styles/Anime`, `*`).
- **`lora_name`** (`COMBO`): Dropdown listing available LoRA files in the target folder.
- **`strength_model`** (`FLOAT`): Model weight strength (default `1.0`).
- **`strength_clip`** (`FLOAT`): CLIP weight strength (default `1.0`).
- **`output_format`** (`COMBO`, *Advanced*): Choose output format (`Parsed Name`, `Filename`, `Filename without extension`, `Relative Path`, `Full Path`, `Custom Regex`).
- **`custom_regex`** (`STRING`, *Advanced*): Pattern used when `output_format` is `Custom Regex`.

#### Outputs
- **`MODEL`**: Patched model.
- **`CLIP`**: Patched CLIP.
- **`lora_name`** (`STRING`): Formatted name or filename of the loaded LoRA.
</details>

<details>
<summary><b>🪐 ✨ LoRA Loader (Pretty)</b> (<code>FolderLoraLoaderPretty</code>)</summary>

#### Overview
Loads a LoRA using formatted pretty names (e.g. `Cyberpunk Character V1` instead of `char_Cyberpunk-Character_v1.safetensors`).

#### Inputs & Widgets
- **`model`** (`MODEL`): Input model.
- **`clip`** (`CLIP`): Input CLIP.
- **`folder`** (`STRING`): Subfolder filter.
- **`lora_name`** (`COMBO`): Dropdown listing formatted LoRA names.
- **`strength_model`** (`FLOAT`): Model weight strength.
- **`strength_clip`** (`FLOAT`): CLIP weight strength.

#### Outputs
- **`MODEL`**: Patched model.
- **`CLIP`**: Patched CLIP.
- **`lora_name`** (`STRING`): Selected LoRA name.
</details>

<details>
<summary><b>🪐 🖼️ Visual LoRA Loader</b> (<code>VisualLoraLoader</code>)</summary>

#### Overview
Visual thumbnail browser for LoRAs with Civitai SHA256 search & TMDB auto-scraping, popularity rank badges (🔥), multi-selection support with click-order numbering, and independent per-node thumbnail zoom sizing.

#### Maintenance Reset Buttons
The node's control bar exposes three maintenance buttons — each asks for confirmation before acting:
- **`↺ Counter`**: Resets this node's `Sequential`/`Random` cycle position and clears its prompt→LoRA assignments (stored in `user/default/SaturnNodes/lora_loader_state.json`). ⚠️ Only use between batches: running/queued workflows will restart the cycle from the first selected LoRA and can mismatch their prompts.
- **`🧹 Usage`**: Clears all LoRA usage counters and badges (`lora_usage.json`). Cosmetic only — affects badges and `Usage` sortings, not LoRA loading.
- **`🗑 Cache`**: Deletes cached thumbnail images. They regenerate automatically when you view the grid.

#### Inputs & Widgets
- **`model`** (`MODEL`): Input model.
- **`clip`** (`CLIP`): Input CLIP.
- **`folder`** (`STRING`): Subfolder filter.
- **`strength_model`** (`FLOAT`): Model strength.
- **`strength_clip`** (`FLOAT`): CLIP strength.
- **`tile_size`** (`SLIDER`, UI): Adjust thumbnail card size (persisted per node in workflow JSON).
- **`display_mode`** (`COMBO`, *Advanced*): `Scrollable` vs `Show All`.
- **`sort_loras_by`** (`COMBO`, *Advanced*): Sort by `Name (A-Z)`, `Name (Z-A)`, `Date Modified (Newest First)`, `Date Modified (Oldest First)`, or `Usage (Most Used First)`.
- **`sort_folders_by`** (`COMBO`, *Advanced*): Folder sort order.
- **`folder_position`** (`COMBO`, *Advanced*): `Folders First` vs `Folders Last`.
- **`content_alignment`** (`COMBO`, *Advanced*): `Left Aligned` vs `Right Aligned`.
- **`output_format`** (`COMBO`, *Advanced*): Output name format (`Parsed Name`, `Filename`, `Filename without extension`, `Relative Path`, `Full Path`, `Custom Regex`).
- **`custom_regex`** (`STRING`, *Advanced*): Regex used when `output_format` is `Custom Regex`.

#### Outputs
- **`MODEL`**: Patched model.
- **`CLIP`**: Patched CLIP.
- **`lora_name`** (`STRING`): Comma-separated list of active LoRA names.
</details>

<details>
<summary><b>🪐 📂 Load Image From Folder</b> (<code>LoadImageFromFolder</code>)</summary>

#### Overview
Monitors a folder for incoming images, loads the target image into a PyTorch tensor, with an optional toggle to delete the image after loading. Path access and deletion are strictly confined to ComfyUI `input` and `output` directories.

#### Inputs & Widgets
- **`folder`** (`STRING`): Watch directory path (default `input/watch`).
- **`wait_if_folder_is_empty`** (`BOOLEAN`): Poll until image arrives vs return dummy tensor immediately.
- **`rescan_interval`** (`INT`): Polling frequency in seconds.
- **`sort_by`** (`COMBO`): Sort by `date_modified`, `date_created`, or `name`.
- **`regex_filter`** (`STRING`): Regex pattern to filter filenames.
- **`delete_image`** (`BOOLEAN`, *Default: false*): If enabled, deletes the image file from disk after loading (strictly inside `input` or `output`).

#### Outputs
- **`image`** (`IMAGE`): Loaded image tensor.
- **`has_image`** (`BOOLEAN`): True if image loaded, False if folder empty.
</details>

<details>
<summary><b>🪐 ⏱️ Recent Outputs</b> (<code>LoadRecentOutputs</code>)</summary>

#### Overview
Loads the N newest images from an output directory with step-through index selection.

#### Inputs & Widgets
- **`output_folder`** (`STRING`): Target output directory.
- **`amount`** (`INT`): Number of newest images to pool (1-100).
- **`index`** (`INT`): Step index selection.
- **`order`** (`COMBO`): Sort direction (`Newest First` vs `Oldest First`).

#### Outputs
- **`IMAGE`**: Output image tensor.
</details>

<details>
<summary><b>🪐 👁️ Live Latent Preview</b> (<code>PreviewLatentLive</code>)</summary>

#### Overview
Canvas rendering node that listens to sampler WebSocket latent binary streams and displays real-time live previews on the canvas during generation.

#### Inputs & Outputs
- **Category**: `🪐 SaturnNodes/Previews`
- **Output Node**: True
</details>

<details>
<summary><b>🪐 ⏸️ Saturn Decision</b> (<code>SaturnDecision</code>)</summary>

#### Overview
Pauses workflow execution at a specific step and displays an inline UI popup with Continue, Cancel, or Stop Workflow actions, plus optional native OS desktop notifications.

#### Inputs & Widgets
- **`disable`** (`BOOLEAN`): Bypass decision gate.
- **`send_os_notification`** (`BOOLEAN`): Trigger native OS desktop toast on pause.
- **`timeout`** (`INT`): Auto-continue timeout in seconds (-1 = infinite).

#### Outputs
- **`cancel`** (`BOOLEAN`): False on Continue, True on Cancel (for branch routing).
</details>

<details>
<summary><b>🪐 📐 Text Aspect Ratio Finder</b> (<code>TextAspectRatioFinder</code>)</summary>

#### Overview
Parses input text for aspect ratios (e.g. `16:9`, `2.35:1`), syntax-checks them, and calculates pixel resolution for a target megapixel target.

#### Inputs & Widgets
- **`aspect_ratios`** (`STRING`): Allowed ratio list (e.g. `16:9, 9:16, 1:1`). When populated, strictly enforces matching only the configured ratios and ignores any other numbers/ratios in text. When left completely empty (`""`), acts in open mode and accepts any valid ratio found in text.
- **`search_mode`** (`COMBO`): `First match (Front)` vs `Last match (Back)`.
- **`target_mp`** (`FLOAT`): Target megapixels (e.g. `1.0 MP`).
- **`default_aspect_ratio`** (`COMBO`): Fallback ratio if none found.
- **`multiple_of`** (`INT`, *Advanced*): Dimension step multiple (default `8`).
- **`min_mp`** (`FLOAT`, *Advanced*): Minimum megapixel limit.
- **`max_mp`** (`FLOAT`, *Advanced*): Maximum megapixel limit.
- **`text`** (`STRING`, *Optional Input*): Input text to search.

#### Outputs
- **`width`** (`INT`): Computed width in pixels.
- **`height`** (`INT`): Computed height in pixels.
- **`aspect_ratio`** (`STRING`): Detected or fallback aspect ratio string.
- **`cleaned_text`** (`STRING`): Input text with the aspect ratio token stripped.
</details>

<details>
<summary><b>🪐 📐 Preview Image Size & Aspect Ratio</b> (<code>PreviewImageSizeAspectRatio</code>)</summary>

#### Overview
Computes image dimensions and aspect ratio from an input image tensor and formats the result for previewing.

#### Inputs & Widgets
- **`image`** (`IMAGE`): Input image tensor.
- **`ratio_float`** (`FLOAT`, *Optional Input*): Optional float aspect ratio override.

#### Outputs
- **`width`** (`INT`): Image width.
- **`height`** (`INT`): Image height.
- **`aspect_ratio`** (`STRING`): Closest matched aspect ratio string.
</details>

<details>
<summary><b>🪐 🔎 Text LoRA Finder & Loader</b> (<code>TextLoraFinder</code>)</summary>

#### Overview
Scans input prompt text for LoRA names matching a folder on disk (or a custom regex), dynamically applies them, and returns patched models plus the loaded LoRA summary string.

#### Inputs & Widgets
- **`model`** (`MODEL`): Input model.
- **`clip`** (`CLIP`): Input CLIP.
- **`folder`** (`STRING`): Subfolder to search for LoRA files.
- **`search_for`** (`COMBO`): Which part of the LoRA name to match against the prompt.
- **`custom_regex`** (`STRING`): Custom regex pattern (supports capture group `group(1)` when present).
- **`search_mode`** (`COMBO`): `First match (Front)` vs `Last match (Back)`.
- **`find_amount`** (`INT`): Maximum number of LoRAs to load.
- **`strength_model`** (`FLOAT`): Model strength applied to matched LoRAs.
- **`strength_clip`** (`FLOAT`): CLIP strength applied to matched LoRAs.
- **`output_format`** (`COMBO`): Output format for the returned `loras` string.
- **`text`** (`STRING`, *Optional Input*): Input prompt text to scan.

#### Outputs
- **`MODEL`**: Patched model.
- **`CLIP`**: Patched CLIP.
- **`loras`** (`STRING`): Summary list of matched/loaded LoRAs.
</details>

<details>
<summary><b>🪐 🔄 Prompt Queue Iterator</b> (<code>PromptQueueIterator</code>)</summary>

#### Overview
Deterministically iterates over multiline prompt text blocks per queue run with live progress display, counter reset controls, and index tracking. Supports splitting prompts by empty lines, newlines, or a custom regular expression delimiter.

#### Inputs & Widgets
- **`pop_mode`** (`COMBO`): `Sequential (Loop on End)`, `Sequential (Stop on End)`, `Random (Keep)`, `Random (Cycle)`.
- **`track_by`** (`COMBO`): `Text & Node` (default; the pointer is isolated per prompt text and splitter configuration) or `Node Only` (one pointer per graph node that survives prompt edits and splitter changes).
- **`separator`** (`COMBO`): Split prompts by `>1 Empty Line`, `Newline`, `>2 Empty Lines`, or `Custom Regex`.
- **`custom_regex`** (`STRING`): Custom regular expression delimiter (e.g. `\n---\n`). Automatically enabled when `separator` is set to `Custom Regex` and disabled otherwise.
- **`text`** (`STRING`, Multiline): Multiline prompt text containing your queued blocks.
- **`prompt`** (`STRING`, Optional Input): Connect an external multiline string node (such as *Prompt Counter*).

#### Outputs
- **`prompt`** (`STRING`): The selected prompt block for the current queue run.
- **`remaining_text`** (`STRING`): All remaining prompt blocks joined by the delimiter. For `Random (Keep)` this is empty because random selection does not consume an ordered queue.
- **`remaining_count`** (`INT`): Count of remaining items in the current cycle (always `0` for `Random (Keep)`).
- **`exhausted`** (`BOOLEAN`): `True` when `Sequential (Stop on End)` has reached the final prompt (subsequent runs repeat the last prompt and remain exhausted).

Clicking `Reset Counter (0)` now also clears crash-recovery prompt assignments and random shuffle permutations for the node, so the next run starts from a clean state.
</details>

<details>
<summary><b>🪐 📝 Prompt Counter</b> (<code>PromptCounter</code>)</summary>

#### Overview
Multiline text prompt input node that functions identically to a standard multiline string node, with real-time prompt counting according to your chosen delimiter (`>1 Empty Line`, `Newline`, `>2 Empty Lines`, or `Custom Regex`). Displays the live prompt count directly on the node on every keystroke, allowing you to easily determine and set the exact ComfyUI batch size before running your queue.

#### Inputs & Widgets
- **`text`** (`STRING`, Multiline): Input prompt text block.
- **`separator`** (`COMBO`, *Advanced*): Prompt delimiter (`>1 Empty Line`, `Newline`, `>2 Empty Lines`, `Custom Regex`). Hidden by default under Advanced Options.
- **`custom_regex`** (`STRING`, *Advanced*): Custom regex delimiter pattern (e.g. `\n---\n`). Dynamically enabled/disabled based on delimiter selection.

#### Outputs
- **`STRING`**: The unmodified prompt text (ready to connect into samplers or *Prompt Queue Iterator*).
- **`count`** (`INT`): The registered prompt count integer.
</details>

<details>
<summary><b>🪐 🔤 Multi Text Replacer</b> (<code>MultiTextReplacer</code>)</summary>

#### Overview
Performs multiple text replacements in a single step using comma-separated or newline-separated find/replace lists, with support for exact phrases and regex matching.

#### Inputs & Widgets
- **`find`** (`STRING`, Multiline): Search terms (comma-separated list or regex patterns).
- **`replace`** (`STRING`, Multiline): Replacement terms.
- **`case_sensitive`** (`BOOLEAN`): Toggle case-sensitive matching.
- **`search_mode`** (`COMBO`): `Comma Separated List` vs `Regex Pattern`.
- **`text`** (`STRING`, *Optional Input*): Input text to modify.

#### Outputs
- **`text`** (`STRING`): Modified text.
- **`replaced_count`** (`INT`): Number of non-empty replacements applied.
</details>

<details>
<summary><b>🪐 ✂️ Text Split</b> (<code>SaturnTextSplit</code>)</summary>

#### Overview
Splits text into two parts at a specified delimiter. Supports forward (from start) and backward (from end) search, as well as regular expressions.

#### Inputs & Widgets
- **`text`** (`STRING`, Multiline): Input text to split.
- **`split_by`** (`STRING`): Character sequence or regex pattern to split on (e.g. `--`, `,`, `---`, `\n`).
- **`split_direction`** (`COMBO`, *Advanced*): `forward (first occurrence from start)` vs `backward (last occurrence from end)`.
- **`use_regex`** (`BOOLEAN`, *Advanced*): Treat delimiter as a regular expression pattern.
- **`strip_whitespace`** (`BOOLEAN`, *Advanced*): Trims surrounding whitespace from output strings.

#### Outputs
- **`text1`** (`STRING`): Text before the split delimiter.
- **`text2`** (`STRING`): Text after the split delimiter.
</details>

<details>
<summary><b>🪐 ⚡ Run Local File</b> (<code>RunLocalFileNode</code>)</summary>

#### Overview
Safely executes a local script or executable (`.bat`, `.cmd`, `.ps1`, `.exe` on Windows; `.sh` or binaries on Linux/macOS) with command-line parameters and working directory control. Built with multi-layered security guards to ensure malicious workflows or dropped images cannot execute code without explicit authorization.

> [!IMPORTANT]
> **Scripts Directory Restriction**: For operator security, this node can **ONLY execute scripts and binaries located inside the `ComfyUI/scripts/` directory** (e.g. `ComfyUI/scripts/my_script.bat`). Relative subfolders (such as `subfolder/process.sh`) are supported as long as they resolve inside `ComfyUI/scripts/`. Absolute paths (e.g. `C:\...` or `/bin/...`) and directory traversal sequences (`..`) are permanently blocked.

#### Inputs & Widgets
- **`file_path`** (`STRING`): Relative path to the executable or script (e.g. `process.bat`, `subfolder/script.sh`). Strictly confined to `ComfyUI/scripts/` with absolute path and traversal (`..`) rejection.
- **`parameters`** (`STRING`, Multiline, Optional): Command-line arguments. Supports spaces and standard quoting (parsed safely via `shlex` without shell expansion).
- **`working_directory`** (`STRING`, Optional): Execution working directory (`cwd`). Defaults to the folder containing the script if left blank.
- **`run_mode`** (`COMBO`): `Synchronous (Wait for Output)` vs `Asynchronous (Background)`.
- **`timeout`** (`INT`): Maximum execution time in seconds for synchronous mode (`0` = no timeout). If exceeded, the process tree is cleanly terminated via OS process management.
- **`trigger`** (`*`, Optional Wildcard): Input wire allowing you to connect any workflow data to order execution.
- **⚡ In-Memory Authorization**: Does NOT use an input widget (preventing malicious authorization smuggling inside shared workflow JSON or image metadata). Instead, the operator must click the interactive `⚡ Authorize Run (5 min)` button directly on the canvas node to grant a 5-minute single-use execution token.

#### Outputs
- **`stdout`** (`STRING`): Captured standard output stream.
- **`stderr`** (`STRING`): Captured standard error stream.
- **`exit_code`** (`INT`): Process exit return code (`0` = success, `-1` = blocked / timed out).
- **`success`** (`BOOLEAN`): `True` if `exit_code == 0`, `False` otherwise.
- **`passthrough`** (`*`): Passes input `trigger` data through untouched to downstream nodes.
</details>

<details>
<summary><b>🪐 👓 Stereoscopic 3D / Cross-Eye Generator</b> (<code>SaturnStereo3D</code>)</summary>

#### Overview
Inspired by Stereonix, this node transforms any 2D image into stereoscopic 3D pairs for cross-eye viewing, parallel 3D viewers, VR/3D displays, and red-cyan anaglyph 3D glasses using depth-based horizontal disparity mapping (DIBR). Features automatic on-demand Depth Anything V2 Small fallback, crop/zoom/pan controls, outer border framing, empty gap spacing, and focus alignment guide dots.

#### Inputs & Widgets
- **`image`** (`IMAGE`): The source 2D image.
- **`mode`** (`COMBO`): 3D viewing format (`Cross-Eye`, `Parallel (Wall-Eyed)`, `Red-Cyan Anaglyph`, `Side-by-Side (Parallel)`, `Top-Bottom (Over-Under)`, `Left Eye Only`, `Right Eye Only`).
- **`depth_intensity`** (`FLOAT` slider, `0.0` - `100.0`, default `25.0`): Controls how much the left and right eye perspectives shift apart horizontally.
- **`depth_gamma`** (`FLOAT` slider, `0.1` - `3.0`, default `0.50`): Adjusts the depth curve for realistic falloff.
- **`invert_depth`** (`BOOLEAN`, default `False`): Flips near and far depth planes.
- **`convergence_plane`** (`FLOAT` slider, `0.0` - `1.0`, default `0.50`): Focal depth plane where horizontal shift is zero (the screen surface). Depths closer pop out; depths farther sink in.
- **`image_zoom`** (`FLOAT` slider, `10.0` - `300.0`, default `100.0`): Zoom into areas of interest before generating 3D disparity.
- **`pan_horizontal`** (`FLOAT` slider, `-100.0` - `100.0`, default `0.0`): Horizontal pan offset.
- **`pan_vertical`** (`FLOAT` slider, `-100.0` - `100.0`, default `0.0`): Vertical pan offset.
- **`gap_spacing`** (`INT`, default `20`): Empty black space between the left and right eye panels.
- **`outer_border`** (`INT`, default `0`): Black border padding around the canvas (allows shrinking images for easier cross-eye viewing on large monitors).
- **`alignment_dots`** (`BOOLEAN`, default `True`): Renders focus guide dots centered above each eye view to easily lock into 3D cross-eye view.
- **`fill_method`** (`COMBO`): Hole-filling method (`Smooth (Bilinear Grid)` vs `Nearest Neighbor (Stereonix)`).
- **`preview_zoom`** (`COMBO`): Scale preview for comfortable canvas cross-eye viewing (`Fit`, `25%`, `33%`, `50%`, `75%`, `100%`).
- **`depth_map`** (`IMAGE`, *Optional Input*): Optional depth map from any node. If not connected, automatically downloads and runs Depth Anything V2 Small ONNX model internally.

#### Outputs
- **`stereogram`** (`IMAGE`): The composited 3D stereogram image.
- **`left_eye`** (`IMAGE`): The warped left eye viewpoint.
- **`right_eye`** (`IMAGE`): The warped right eye viewpoint.
- **`depth_map`** (`IMAGE`): The normalized depth map used for disparity calculation.
</details>

<details>
<summary><b>🪐 🧑‍🎤 Character Preset Picker</b> (<code>CharacterPresetPicker</code>)</summary>

#### Overview
A visual browser for **character preset cards**. Each card stores a thumbnail, one or more trigger words, a prompt snippet, a negative prompt, and a stack of LoRAs (each with its own model/clip strength). Pick cards by clicking them, or connect a prompt text to the `text` input and let the node find the character by any of its triggers instead.

Cards are plain JSON files with an optional sidecar image, stored in `ComfyUI/user/default/SaturnNodes/character_presets/` (subfolders act as categories). The node only outputs data — use the companion **Apply Character LoRAs** node to patch `MODEL`/`CLIP`.

> [!TIP]
> The card's **prompt snippet** is emitted as the `positive` output. Trigger words are only used to find the card when text is connected; they are not injected into the prompt. A card with an empty snippet falls back to its display name.

#### Inputs & Widgets
- **`folder`** (`STRING`): Native folder filter widget, matching the **Visual LoRA Loader**. Leave it empty for all presets or enter a subfolder such as `Celebrity`.
- **`tile_size`** (slider, `50`–`180`, default `80`): Native slider that sets the card tile width. Saved per node and remembered across sessions.
- **`selection_mode`** (`COMBO`): How the clicked cards are used — `Sequential` (one per run, in order), `Random` (one random card), `Random (No Replace)` (shuffles and uses every clicked card before repeating), `All` (every clicked card in one run), `None` (emits nothing). Hidden in the UI and driven by the **Mode** dropdown.
- **`separator`** (`STRING`, *Advanced*, default `", "`): Joins positive/negative prompts when several cards are used.
- **`match_mode`** (`COMBO`, *Advanced*): `Whole Word` (default), `Contains`, or `Exact`. No regular expressions.
- **`match_all`** (`BOOLEAN`, *Advanced*, default `False`): Off = the earliest matching card wins; on = every card with any trigger found in the text is used.
- **`case_sensitive`** (`BOOLEAN`, *Advanced*, default `False`).
- **`include_disabled`** (`BOOLEAN`, *Advanced*, default `False`): Also show cards marked as disabled.
- **`sort_presets_by`** (`COMBO`, *Advanced*): Name, usage count, or date modified (both directions). Hidden in the UI and driven by the **Sort** dropdown.
- **`sort_folders_by`** (`COMBO`, *Advanced*): `Name (A-Z)`, `Name (Z-A)`, `Total Usage (High to Low)`, `Average Usage (High to Low)` or `Total LoRAs (Most First)`. Hidden in the UI and driven by the **Folders** dropdown.
- **`content_alignment`** (`COMBO`, *Advanced*): `Left Aligned` (default) or `Right Aligned`. Hidden in the UI and driven by the **Align** buttons.
- **`_scrape_on_new`** (`STRING`, hidden, default `"true"`): Starts the shared CivitAI/TMDB preview scraper when cards are saved or imported, and when the picker refreshes. There is no visible toggle.
- **`folder_position`** (`COMBO`, *Advanced*): `Folders First` or `Root Presets First`.
- **`display_mode`** (`COMBO`, *Advanced*): `Scrollable` (fixed height grid) or `Show All` (taller node). Hidden in the UI and driven by the **Scroll / Show All** buttons.
- **`text`** (`STRING`, optional input socket): The prompt text scanned for trigger words. While it carries text, detection is active and the clicked selection is ignored; when it is empty or unconnected, the clicked cards are used instead.
- **`match_index`** (`INT`, optional, *Advanced*, default `0`): When detecting from `text` with `match_all` disabled, selects which distinct matched character to return by appearance order (`0` = 1st character in prompt, `1` = 2nd, `2` = 3rd, etc.). Emits empty outputs if fewer characters match — ideal for multi-character workflows without needing `MultiTextReplacer` stripping nodes.

#### Outputs
- **`loras`** (`SATURN_LORA_STACK`): The resolved LoRA stack, with per-entry model/clip strength.
- **`loras_json`** (`STRING`): The same stack serialized as JSON (connect to **Apply Character LoRAs**).
- **`positive`** (`STRING`): Joined prompt snippets of the used cards (the display name is used when a card has no snippet).
- **`negative`** (`STRING`): Joined negative prompts of the used cards.
- **`names`** (`STRING`): Names of the used cards.

#### Picker UI
The card grid mirrors the **Visual LoRA Loader**: a compact control bar, collapsible folder groups, and fixed-width `3:4` tiles that wrap instead of stretching with the node width.
- **Folder groups**: cards are grouped under their folder name with a card count, a collapse arrow, and a select-all checkbox. Collapse state is remembered per folder.
- **Control bar**: **Mode** (run behavior), **Sort** (per-folder ordering), **Folders** (folder-group ordering: name, total usage, average usage or LoRA count), **Align** (`Left` / `Right` content alignment), **View** (`Scroll` / `Show All`), **Reset** (`↺ Counter`, `🧹 Usage`, `🗑 Cache`, each with a confirmation prompt), and icon-only **New** (`＋`), **Refresh** (`↻`), **Open folder** (`📂`), **Edit** (`✎`), **Duplicate** (`⧉`) and **Delete** (`✕`) actions. The card actions enable only when exactly one card is selected. The folder filter and tile-size slider are native node widgets below the picker, like the **Visual LoRA Loader**.
- **Usage badges & borders**: usage counts always render as a flap tucked into the top-right corner, flush with the top/right edges and rounded on the inner edge, growing with the usage count. When Character Preset usage tracking and rank borders are enabled, the three most-used cards additionally get gold/silver/bronze borders and cards with **1,000+ uses** get an animated RGB border, both 150% of the normal border thickness.
- **Selection count**: a line under the grid reports how many cards are currently selected (for example `3 cards selected`).
- **Click** a card to select only it (green ring + selection-order number), **Ctrl/Cmd+click** to add or remove individual cards, and **Shift+click** to select every card visually between the last clicked card and the one clicked. Clicking the only selected card again clears the selection; **double-click** edits a card, or use the **✎ Edit**, **⧉ Duplicate** and **✕ Delete** icons in the top control bar, which enable only when exactly one card is selected.
- **Duplicate** opens the editor prefilled with a copy whose id gets a `(1)` suffix; adjust it before saving.
- Manual selection is shown with a green ring and a numbered badge in click order; connected-text matches are shown with a green wash and a `MATCH` pill, and the grid stops accepting clicks.
- After every run the cards that were actually used flash on the canvas, so you can see what detection picked.

**Card editor:** set the card id, a display name shown on the node, a comma-separated **Triggers** list (for example `Madison Beer, madison_beer`), the **Prompt snippet** that becomes the `positive` output, a negative prompt, and any number of LoRAs with per-entry model/clip strengths. The editor is a wide modal with a 30%-wide image column using the same `3:4` ratio as the picker tiles; the id, display name, triggers and the side-by-side prompt/negative fields sit beside it, and the prompt fields grow to fill the remaining height. Icon buttons upload or remove the image, and **Fetch CivitAI Image** reports its result inline (`LoRA not found`, `Image not found`, `Image applied!`). LoRA names may use either `/` or `\` and are matched against the installed list.

Overwrite mode merges instead of clobbering: a card that is imported again keeps its existing prompts and triggers and only gets the LoRA added if it is missing.
</details>

<details>
<summary><b>🪐 🧬 Apply Character LoRAs</b> (<code>ApplyCharacterLoRAs</code>)</summary>

#### Overview
Applies the LoRA stack produced by **Character Preset Picker** to a `MODEL`/`CLIP` pair, using each card entry's own model and clip strength. Missing LoRA files are skipped with a console warning instead of failing the run. Successfully applied LoRAs also increment the same usage counters shown by the **Visual LoRA Loader**.

#### Inputs & Widgets
- **`model`** (`MODEL`): Input model.
- **`clip`** (`CLIP`): Input CLIP.
- **`loras`** (`SATURN_LORA_STACK`, *Optional*): Stack output of the picker.
- **`loras_json`** (`STRING`, *Optional*): JSON stack output of the picker (used when `loras` is not connected).

#### Outputs
- **`MODEL`**: Model with every card LoRA applied in order.
- **`CLIP`**: CLIP with every card LoRA applied in order.
</details>

---

<a id="comfyui-settings-menu-reference"></a>
## ⚙️ ComfyUI Settings Menu Reference

Configure options directly under ComfyUI Settings (⚙ gear icon):

<details>
<summary><b>🎨 UI Tweaks</b></summary>

- **`Full-Width Workflow Tabs`** (`boolean`, *Default: true*): Removes the `150px` filename cap on top workflow tabs so full workflow filenames remain readable whenever space permits.
- **`Muted Pastel Workflow Tab Colors`** (`boolean`, *Default: true*): Gives each open workflow tab a distinct, theme-aware muted pastel tint so tabs stay visually separated in both Dark and Light themes.
- **`Enable Custom SaturnNodes Colors`** (`boolean`, *Default: false*): Applies custom theme colors to SaturnNodes on the canvas. When disabled (default), nodes use standard ComfyUI colors.
- **`Custom Node Title Color`** (`color`, *Default: `#6a3f20`*): Native ComfyUI color picker for SaturnNodes node headers when custom colors are enabled.
- **`Custom Node Body Color`** (`color`, *Default: `#472a15`*): Native ComfyUI color picker for SaturnNodes node bodies when custom colors are enabled.
- **`Visible Queue Items (Height)`** (`slider`, *Default: automatic per-monitor*, 1px steps, 0–1200): Limits the visible height of the queue overlay panel in pixels (`0` = native). The overlay's bottom edge can also be dragged directly on screen; sizes are remembered per monitor.
- **`Enable Assets Size Slider (Experimental)`** (`boolean`, *Default: false*): Adds a per-screen thumbnail size multiplier slider in the Assets sidebar. Disabled by default because overriding grid columns conflicts with ComfyUI's `VirtualGrid` scroll math on long asset lists.
- **`Adaptive Assets Row Aspect Ratio (Experimental)`** (`boolean`, *Default: false*): Adapts each row in the Assets sidebar to match its images' aspect ratio instead of `1:1` squares. Disabled by default because variable row heights conflict with ComfyUI's uniform-height `VirtualGrid` scroll math (can cause scroll jumps or gaps on long lists).
</details>

<details>
<summary><b>🖼️ Visual Loaders (Civitai & TMDB Duo)</b></summary>

- **`Civitai API Key`** (`secret`): Optional key for Civitai SHA256 model preview search (`Authorization: Bearer <key>`). Stored locally in `.env`, masked by default, and revealed on demand via CSRF-authenticated request.
- **`Enable Civitai Auto-Scraping`** (`boolean`, *Default: false*): Automatically download model preview images from Civitai via SHA256 file hashes. (Note: Local SHA256 hash searching always works).
- **`TMDB Access Token`** (`secret`): Optional key or v4 Read Access Token (`eyJ...`) for actor / media preview search. Stored locally in `.env`, masked by default, and revealed on demand.
- **`Enable TMDB Auto-Scraping`** (`boolean`, *Default: false*): Automatically download media preview images from TMDB.
- **`Enable LoRA Usage Tracking`** (`boolean`, *Default: true*): Toggle LoRA usage counting and visual rank badges (🔥, Gold, Silver, Bronze) in the picker.
- **`Enable Character Preset Usage Tracking`** (`boolean`, *Default: true*): Track and display Character Preset Picker usage counts, tile badges and the `Usage` sort options. Existing history is preserved when disabled.
- **`Enable Character Preset Rank Borders`** (`boolean`, *Default: true*): Add gold/silver/bronze borders for the 3 most-used Character Preset Picker cards and an animated RGB border at 1,000+ uses. These rings are 150% of the normal tile border thickness and sit alongside the always-visible usage badges.
- **`Disable Thumbnail Downscaling (Serve Raw)`** (`boolean`, *Default: false*): Serves full-resolution original preview images instead of generating downscaled WebP thumbnails in both Visual LoRA Loader and Character Preset Picker (downscaled WebP thumbnails render faster and are recommended).
- **`Reset Failed Scrapes Cache`** (*Button: `🗑️ Clear Scrapes Cache`*): Clears failed scrape history so Civitai/TMDB can retry downloading missing preview images.
</details>

<details>
<summary><b>👁️ Live Preview (Floating Latent Dock)</b></summary>

- **`Enable Floating Latent Dock`** (`boolean`, *Default: true*): Adds the floating picture-in-picture Live Latent preview dock (bottom-right corner) plus a canvas toolbar toggle button.
- **`Floating Dock Max Width`** (`slider`, *Default: 280*, 1px steps): Maximum dock width box in pixels (100–2000). Drag the dock's top-left corner to set a free-form width×height box; the dragged dimensions are saved back into this setting, and the dock then snaps to the exact latent aspect ratio without distortion.
- **`Floating Dock Max Height`** (`slider`, *Default: 280*, 1px steps): Maximum dock height box in pixels (100–2000). Drag the dock's top-left corner to set a free-form width×height box; the dragged dimensions are saved back into this setting, and the dock then snaps to the exact latent aspect ratio without distortion.
- **`Dock Mode when Idle`** (`combo`, *Default: `Auto-Hide`*): Chooses what the floating dock does between runs. `Auto-Hide` hides it while idle and reveals it on the first fresh latent. `Keep Dock Visible` leaves it on screen at all times. `View Image` keeps the last latent visible, then swaps to the decoded final output image once it is written and keeps showing it until the next run's first latent. At startup both `Auto-Hide` and `View Image` keep the dock hidden until the first latent arrives.
- **`Show Intermediate Decoded Images`** (`boolean`, *Default: false*): Off (default) only displays the final saved output image (matching the Assets pane) after the run completes, keeping live latents visible during multi-stage workflows and ignoring temporary `PreviewImage` nodes. On also displays intermediate decoded images on the dock as each stage finishes.
</details>

<details>
<summary><b>🔄 Prompt Iterator</b></summary>

- **`Clear State on Launch`** (`boolean`, *Default: false*): Privacy toggle to empty `prompt_iterator_state.json` on ComfyUI startup.
- **`Reset Active Queues State`** (*Button: `🔄 Reset Active Queues State`*): Prompts for confirmation before clearing all active prompt queues and resetting iterator state.
</details>

<details>
<summary><b>📋 Prompt Actions</b></summary>

- **`Show "Copy Prompt" Button on Images`** (`boolean`, *Default: true*): Shows the 📋 "Copy Prompt" overlay action button when hovering over generated images in the Assets / History pane and preview nodes.
- **`Show Right-Click "Copy Prompt" Menu Action`** (`boolean`, *Default: true*): Adds "📋 Copy Prompt" to node right-click context menus.
- **`Read Image Parameters Metadata`** (`boolean`, *Default: true*, `.env: COPY_PROMPT_CHECK_PARAMETERS`): Reads runtime A1111 / Image Saver `parameters` (and EXIF `UserComment`) metadata first — ideal for batch/iterator workflows where `Image Saver` records the exact single prompt generated.
- **`Read Workflow Prompt Graph`** (`boolean`, *Default: true*, `.env: COPY_PROMPT_CHECK_GRAPH`): Falls back to tracing the embedded ComfyUI API `prompt` graph when no parameters metadata is present (or when reading parameters is disabled).
</details>

<details>
<summary><b>⏸️ Pause Controls</b></summary>

- **`Default State on Launch`** (`combo`, *Default: `Running`*): Sets whether the queue starts `Paused` or `Running` on boot.
- **`Default Pause Action`** (`combo`, *Default: `Finish Active Prompt`*): Sets default pause behavior (`Pause (Finish)` / `Finish Active Prompt` vs `Pause (Instant)` / `Instant Resume Node`).
- **`Persist Pause State Across Restarts`** (`boolean`, *Default: false*): Restores the last manual Pause/Continue state and pause mode on the next start, overriding the launch defaults.
- **`Enable Top Toolbar Button`** (`boolean`, *Default: true*): Toggle top action bar Pause & Continue button group ON/OFF.
- **`Toolbar Button Unpaused Color`** (`color`, *Default: `#16a34a`*): Native color picker for the unpaused/running toolbar button and System Tray icon.
- **`Toolbar Button Paused Color`** (`color`, *Default: `#ea580c`*): Native color picker for the paused toolbar button and System Tray icon.
- **`Enable System Tray Icon (Pause Controls)`** (`boolean`, *Default: false*): Displays an OS system tray icon with real-time queue status colors and outside-browser Pause/Continue controls. On Windows 11, uses a fixed Win32 GUID so pinned taskbar placement persists across restarts. Independent from the Stealth Queue Counter tray icon.
- **`Enable Stealth Queue Counter Tray Icon`** (`boolean`, *Default: false*): Displays a separate, minimal OS system tray icon showing only the live remaining task count (`running + queued`) on a transparent background with no menu, no click action, and no ComfyUI tooltip. Uses its own fixed Win32 GUID so it stays pinned independently on the Windows 11 taskbar.
</details>

<details>
<summary><b>💾 Persistent Queue</b></summary>

- **`Enable Persistent Queue (Auto-Recovery)`** (`boolean`, *Default: true*): Automatically saves unfinished queue items and restores them after restart/crash.
- **`Recovery Launch State`** (`combo`, *Default: `Match Default`*): Override launch state when restored queue items are recovered on startup (`Match Default`, `Force Paused`, `Force Running`).
- **`Max Restore Retries`** (`number`, *Default: 0*, 0–10): How many additional launches may retry a queue item that failed to restore before it is dropped. `0` drops failures immediately.
</details>

<details>
<summary><b>🗂️ Assets Restore</b></summary>

- **`Restore Assets on Launch`** (`boolean`, *Default: true*): Automatically restores your latest generated images into `PromptQueue.history` on startup. Automatically skips startup scanning when ComfyUI's native SQLite Assets DB (`--enable-assets` / Windows portable build) is active.
- **`Restored Assets Count`** (`number`, *Default: 64*, 1–1000): The number of newest images from the output folder to populate into the Assets pane when history restore runs.
- **`Scan Output Subfolders Recursively`** (`boolean`, *Default: true*): Include images from nested output subfolders, not just the top-level output folder.
- **`Show Generation Time on Restored Assets`** (`boolean`, *Default: true*): Uses SaturnNodes' recorded generation timings (from `generation_times.json`) for real execution times on restored history entries. Images generated before this version have no recorded time: their file mtime is still used for chronology, but no duration is shown.
- **`Restore Now`** (*Button: `🖼️ Restore Now`*): Immediately rescan the output folder and add the newest assets without restarting ComfyUI.
</details>

<details>
<summary><b>🩺 Diagnostics</b></summary>

- **`Export Debug Profile`** (*Button: `📥 Export Debug Profile`*): Exports non-sensitive system environment details (OS, Python, PyTorch, SaturnNodes settings, local cache counts) to a JSON file to share when reporting bugs or requesting assistance. Sensitive API keys and tokens are never exported.
</details>

<details>
<summary><b>🧬 Batch Queue</b></summary>

- **`Show Batch Queue 1D Lines`** (`boolean`, *Default: true*): Renders a 1D git-graph style colored line on the left side of queued items in the queue list and a compact inline batch counter (`● i/N`, color dot + split-weight index/total) next to timestamps on multi-item batches.
  - **36 Cycling Colors:** Every queued batch is assigned a vibrant, high-contrast color from a 36-color sequence.
  - **Clean 1D Line:** The first item starts with a top curve (`┌`), middle items are straight lines (`│`), and the last item ends with a bottom curve (`└`). Standalone 1-item batches are rounded at both ends (`(`).
  - **In-between Infiltration Detection:** If a different prompt is queued in-between items of a batch, the interrupted batch maintains its open line ends without false curves, while the inserted item is highlighted with its own bracket.
  - **Works Standalone or with PersistentQueue:** Operates client-side via `localStorage` when standalone, and syncs with `PersistentQueue` to retain batch relationships after server restarts.
- **`Batch Graph Snapshot Guard`** (`boolean`, *Default: true*): Snapshots prompt text, LoRA selections and node inputs when you click Queue (including batches queued behind an in-flight submission), ensuring later canvas edits do not mutate queued prompts. Random seeds continue to randomize.
- **`Tab-Safe Click-Time Batch Submission`** (`boolean`, *Default: false*): Snapshots the workflow once the instant you click Run for multi-item batches (`×10`, `×100`) and submits every item directly from that frozen snapshot (stepping `randomize`/`increment`/`decrement` seeds per item, including inside subgraphs), so you can switch workflow tabs or edit the canvas immediately without ComfyUI aborting the remaining items.
- **`Block Tab Switch While Queuing Non-Tab-Safe Batch`** (`boolean`, *Default: false*): When Tab-Safe submission is disabled and a multi-item batch is actively submitting, blocks workflow tab clicks with a warning toast until submission finishes. A live floating progress pill (`Queuing batch X / Y`) always shows when it is safe to switch tabs.
</details>

<details>
<summary><b>📱 Mobile Gallery</b></summary>

- **`Enable Mobile Gallery`** (`boolean`, *Default: false*): Opt-in toggle for the self-contained Mobile Output Gallery & Queue Status PWA served at `/saturnnodes/mobile`. Disabled by default for security.
- **`Pair Phone (QR / Link)`** (*Button: `📱 Pair Phone (QR / Link)`*): Opens a local-only pairing modal displaying:
  - LAN exposure status (warns if ComfyUI is bound to `127.0.0.1` instead of `--listen 0.0.0.0`).
  - A 100% locally generated SVG QR code (zero external CDNs or APIs) plus IP selector if multiple LAN IPv4 addresses exist.
  - Copyable pairing URL, **Open Local Preview** button, and **Regenerate Token (Disconnect All Phones)** button (immediately revoking all previously paired devices).
</details>

<details>
<summary><b>🛡️ Security</b></summary>

- **`Allow Local File Execution`** (`boolean`, *Default: false*): Master toggle controlling whether the *Run Local File* node is permitted to execute local scripts or executables. Disabled by default for operator safety.
- **Strict Confinement**: Execution is strictly limited to the `ComfyUI/scripts/` directory. Absolute paths and directory traversal (`..`) are permanently blocked.
- **`Allow Process Management (Restart / Shutdown)`** (`boolean`, *Default: false*): Opt-in authorization allowing server restart and shutdown actions from the SaturnNodes power controls. Disabled by default for maximum security.
- **`Log Remote (Non-Localhost) Connections`** (`boolean`, *Default: true*): Observes incoming HTTP and WebSocket requests and logs any non-localhost IP to `ComfyUI/user/default/SaturnNodes/remote_connections.jsonl` with async reverse-DNS hostname lookup (observation only; does not block).
- **`Notify on Remote Connections`** (`boolean`, *Default: true*): Shows a warning toast in local ComfyUI browser tabs and an OS system tray notification (when the tray icon is running) whenever a non-localhost IP connects, rate-limited per IP (60s cooldown).
- **`Remote Connections Log`** (*Button: `📜 View Remote Connections Log`*): Opens a local-only viewer showing unique remote IPs, hostnames, client/browser summaries, hit counts, and recent activity.
</details>

<details>
<summary><b>🧩 Node Management</b></summary>

- One enable/disable toggle per SaturnNodes node (e.g. `Loaders / LoRA Loader (Folder)`, `Utils / Prompt Counter`): unregisters disabled nodes from `NODE_CLASS_MAPPINGS` on the next server restart so they do not appear in ComfyUI. Existing workflows that contain a disabled node will warn on load and cannot execute that node until it is re-enabled and ComfyUI is restarted.
</details>

---

## 🔒 Security & Privacy

For the comprehensive engineering standard, threat model, and review precedents enforced by the ComfyUI-Manager maintainers, see the full **[ComfyUI Custom Node Security & Compliance Rulebook](SECURITY_AUDIT_PLAYBOOK.md)**.

- **Local Runner Sandbox & Operator Authorization Gate:** The `Run Local File` node enforces single-use interactive operator authorization (`⚡ Authorize Run (5 min)`), strictly confines execution to `ComfyUI/scripts/`, never uses `shell=True`, terminates whole process trees on timeout or cancellation, and **never persists authorization inside workflow JSON or image metadata**.
- **CSRF Defense & Fetch Metadata Validation:** All administrative endpoints (`/saturnnodes/settings`, `/saturnnodes/power/*`, `/saturnnodes/local_runner/*`, `/saturnnodes/scrapes/clear`, `/saturnnodes/pause_queue/*`, `/saturnnodes/persistent_queue/*`, `/saturnnodes/character_presets/*`, `/saturnnodes/folder_lora_loader/*`, `/saturnnodes/network/*`, `/saturnnodes/mobile/pairing_info`, `/saturnnodes/mobile/regenerate_token`, `/saturnnodes/disabled_nodes`, `/saturnnodes/batch_queue/*`, `/saturnnodes/assets/*`, `/saturnnodes/prompt_iterator/*`, `/saturnnodes/auth/token`, `/saturnnodes/debug/export`) enforce loopback checks, `Sec-Fetch-Site` header checks (blocking cross-site requests from visited web pages), and cryptographic per-session `X-SaturnNodes-CSRF-Token` headers.
- **Mobile Output Gallery Opt-In & Signed Sessions:** Disabled by default (`ENABLE_MOBILE_GALLERY=false`). Non-localhost devices must pair via a 32-char URL-safe token (`hmac.compare_digest`), which exchanges for an HMAC-SHA256 signed `HttpOnly; SameSite=Lax` cookie (`saturn_mobile_session`) and immediately redirects to strip the token from the URL bar. All thumbnail, image, and prompt routes are strictly confined to ComfyUI's `output/` directory. Rotating the token invalidates both the token and signing secret immediately.
- **Two-Step Ephemeral Ticket Handshake for Power Actions:** Process restart and shutdown controls are disabled by default (`ALLOW_PROCESS_MANAGEMENT=false`), require CSRF authentication, and execute only after a single-use 30-second ephemeral ticket confirmation handshake.
- **Universal Loopback Protection:** All administrative and queue endpoints strictly verify loopback origin (`127.0.0.1` / `::1`), rejecting external network requests with `403 Forbidden`.
- **Directory Traversal Protection:** Image loading and thumbnail routes are strictly confined to ComfyUI `input`, `output`, and `temp` directories with traversal guards.
- **Optional Headless Dependencies:** System tray desktop integration (`pystray`) is an optional dependency, ensuring cloud containers (Docker, Colab, RunPod) run with zero dependency errors.
- **Opt-In Scraping:** Civitai and TMDB network scraping are opt-in and disabled by default.
- **Zero Runtime Package Installs:** No `install.py` or dynamic `pip` execution; all standard dependencies are cleanly declared in `requirements.txt`.
- **Local Environment:** All API keys and settings are stored locally in `.env` inside `user/default/SaturnNodes/`.
- **Atomic File Writes:** Safe atomic writes (`.tmp` + `os.replace`) prevent JSON corruption during sudden crashes.

---

## 🚀 Installation & Setup

**Option A — ComfyUI Manager / Registry (recommended):**

1. Open ComfyUI Manager → **Install Custom Nodes** and search for `SaturnNodes`, or run:
   ```bash
   comfy node install saturnnodes
   ```
2. Restart ComfyUI.

**Option B — Manual (git clone):**

1. Open your terminal and navigate to your ComfyUI `custom_nodes` directory:
   ```bash
   cd ComfyUI/custom_nodes
   git clone https://github.com/KOFiblto/ComfyUI-SaturnNodes.git
   ```
2. Restart ComfyUI.

**After install (either option):** open ComfyUI Settings (⚙ gear menu) to configure API keys or feature toggles if desired, and see the [Complete Walkthrough](WALKTHROUGH.md) for usage recipes.

---

## 📜 License

Distributed under the [MIT License](LICENSE).
