# Security Policy

## Reporting Security Issues

We take the security of ComfyUI-SaturnNodes seriously. If you discover a security vulnerability or sensitive key exposure, please **DO NOT** open a public issue.

Instead, please report security vulnerabilities directly to the maintainer via GitHub private vulnerability reporting.

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| 2.x     | :white_check_mark: |
| 1.x     | :white_check_mark: |

## Security Architecture & Best Practices

- **CSRF Defense & Fetch Metadata Validation**: All administrative endpoints under `/saturnnodes/*` enforce multi-layer CSRF protection via `is_authenticated_local_request(request)`.
  - Enforces loopback origin checks (`127.0.0.1` / `::1`), rejecting remote calls with `403 Forbidden`.
  - Rejects `cross-site` requests via `Sec-Fetch-Site` header checks, preventing external malicious web pages visited by the operator from triggering actions.
  - Verifies `Origin` and `Referer` headers against loopback hostnames.
  - Requires cryptographically random session tokens in the `X-SaturnNodes-CSRF-Token` header (`secrets.compare_digest`), prompting CORS preflight rejection if an external origin attempts unauthorized requests.
- **Two-Step Ephemeral Ticket Handshake for Power Actions**:
  - Server restart and shutdown endpoints require `ALLOW_PROCESS_MANAGEMENT=true` in settings.
  - Execution requires a two-step handshake: the client requests a single-use ephemeral ticket (`POST /saturnnodes/power/request_token`) valid for 30 seconds.
  - The confirmation endpoint (`POST /saturnnodes/power/confirm_action`) consumes the single-use ticket in server memory before executing restart or shutdown, preventing arbitrary or cross-site triggers.
- **Strict Local Script Confinement**:
  - `RunLocalFileNode` strictly confines executable scripts and binaries to `ComfyUI/scripts/`.
  - Absolute paths (e.g. `C:\`, `/etc/`, `\\server`) and directory traversal sequences (`..`) are strictly rejected.
  - Paths are verified via canonical `os.path.realpath` and `os.path.commonpath` checks against the scripts directory. Unsafe path bypasses have been completely removed.
- **In-Memory Operator Authorization Gate**:
  - Local file execution defaults to disabled (`ENABLE_LOCAL_FILE_EXECUTION = false`).
  - `security_consent` input widget was removed from `INPUT_TYPES` to ensure authorization parameters NEVER travel within workflow JSON or embedded PNG metadata.
  - Workflows loaded from the internet or images dropped onto the canvas cannot execute local scripts without explicit manual authorization.
  - Execution requires an interactive user action on the canvas node via `[⚡ Authorize Run]`, which registers single-use authorization exclusively in server RAM with a 5-minute TTL.
- **Filesystem Path Confinement**: Image loading, prompt metadata extraction, and thumbnail file streaming endpoints are strictly confined to standard ComfyUI `input`, `output`, `temp`, `models/loras`, and SaturnNodes user directories with path canonicalization and directory traversal guards.
- **Mobile Output Gallery Pairing & Session Auth**:
  - Disabled by default (`ENABLE_MOBILE_GALLERY=false`); all `/saturnnodes/mobile*` endpoints return `403 Forbidden` when disabled (except local CSRF-authenticated `/saturnnodes/mobile/pairing_info` reporting `enabled: false`).
  - Uses a persistent 32-char random pairing token and separate 256-bit HMAC signing secret stored atomically in `ComfyUI/user/default/SaturnNodes/mobile_gallery_token.json`.
  - Token verification uses `hmac.compare_digest`; successful pairing issues a signed `HttpOnly; SameSite=Lax` cookie (`saturn_mobile_session`, 30-day TTL) and immediately `302`-redirects to strip `?token=` from the URL bar.
  - Thumbnail, image, and prompt endpoints strictly confine relative paths inside ComfyUI's `output/` directory via `is_safe_path` and `os.path.realpath`.
  - Regenerating the token via `POST /saturnnodes/mobile/regenerate_token` (local + CSRF required) rotates both token and signing secret, immediately disconnecting all previously paired devices.
  - QR code rendering is 100% local (pure JS/SVG) with zero external CDN or API calls.
- **Opt-In Network Requests**: External metadata and preview scraping (Civitai / TMDB) are completely opt-in and disabled by default.
- **No Dynamic Package Installation**: Runtime `pip` execution (`install.py` / `subprocess`) is eliminated; all dependencies are transparently listed in `requirements.txt`.
- **Local Environment**: All API keys (Civitai / TMDB) are stored locally in `.env` and are strictly excluded from git tracking via `.gitignore`. Sensitive keys are masked in server log outputs.
- **Atomic File Writes**: Atomic file operations (`.tmp` + `os.replace`) prevent JSON file corruption on sudden system shutdown or crash.

