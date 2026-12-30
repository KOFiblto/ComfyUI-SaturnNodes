import os
import re
import sys
import time
import shlex
import shutil
import signal
import subprocess
import threading
from aiohttp import web
import folder_paths
import comfy.model_management
from .utils import get_env_setting, is_authenticated_local_request, parse_env_bool

AUTOMATION_CATEGORY = "🪐 SaturnNodes/Automation"

_MAX_AUTHORIZED_RUNS = 100
_CMD_METACHARS_RE = re.compile(r'[&|><^%!"\'\(\);\r\n\x00]')

def is_local_file_execution_enabled():
    """Checks whether local file execution is explicitly enabled in SaturnNodes settings (default False)."""
    return parse_env_bool(get_env_setting("ENABLE_LOCAL_FILE_EXECUTION", "false"), default=False)

def get_allowed_scripts_directory(create=False):
    """
    Returns the strict, non-bypassable scripts directory: ComfyUI/scripts/
    """
    base = folder_paths.base_path if hasattr(folder_paths, "base_path") and folder_paths.base_path else os.getcwd()
    scripts_dir = os.path.abspath(os.path.realpath(os.path.join(base, "scripts")))
    if create:
        try:
            os.makedirs(scripts_dir, exist_ok=True)
        except Exception:
            pass
    return scripts_dir

def resolve_target_path(file_path_input):
    """
    Resolves and verifies a script path strictly within ComfyUI/scripts/.
    Rejects absolute paths, path traversal ('..'), and any outside references.
    """
    clean = str(file_path_input or "").strip()
    if not clean:
        return None, "Script file path is empty."

    # 1. Strictly reject absolute paths (Windows drive letters C:\, UNC \\server, or POSIX /root)
    has_drive_letter = len(clean) >= 2 and clean[0].isalpha() and clean[1] == ":"
    if os.path.isabs(clean) or clean.startswith(("\\\\", "//", "/")) or has_drive_letter:
        return None, f"Security Restriction: Absolute paths are forbidden ('{clean}'). Place your script in ComfyUI/scripts/ and specify a relative name."

    # 2. Strictly reject directory traversal
    norm = os.path.normpath(clean)
    parts = norm.replace("\\", "/").split("/")
    if ".." in parts or norm.startswith(".."):
        return None, f"Security Restriction: Directory traversal ('..') is forbidden ('{clean}')."

    # 3. If operator wrote "scripts/run.bat" or "scripts\run.bat", normalize to relative subpath
    if parts and parts[0].lower() == "scripts":
        clean_sub = os.path.join(*parts[1:]) if len(parts) > 1 else ""
    else:
        clean_sub = norm

    if not clean_sub:
        return None, "Invalid script path."

    scripts_base = os.path.abspath(os.path.realpath(get_allowed_scripts_directory()))
    full_target = os.path.abspath(os.path.realpath(os.path.join(scripts_base, clean_sub)))

    # 4. Canonical commonpath confinement
    try:
        norm_base = os.path.normcase(scripts_base)
        norm_target = os.path.normcase(full_target)
        if os.path.commonpath([norm_base, norm_target]) != norm_base:
            return None, f"Security Restriction: Script path escapes ComfyUI/scripts/ ('{clean}')."
    except Exception as e:
        return None, f"Security Restriction: Path validation error: {e}"

    if not os.path.exists(full_target):
        return None, f"Script not found in ComfyUI/scripts/: '{clean_sub}'"

    if not os.path.isfile(full_target):
        return None, f"Target path is not a file: '{clean_sub}'"

    return full_target, "OK"


# =========================================================================
# In-Memory Operator Authorization Registry
# =========================================================================
# Does NOT travel in workflow JSON or prompt requests.
# Stored solely in memory and consumed upon execution.
_AUTHORIZED_RUNS = {}
_AUTH_LOCK = threading.Lock()

def _canonical_rel_path(path_value):
    clean = str(path_value or "").strip()
    if not clean:
        return ""
    norm = os.path.normpath(clean).replace("\\", "/")
    parts = [p for p in norm.split("/") if p and p != "."]
    if parts and parts[0].lower() == "scripts":
        parts = parts[1:]
    if not parts or ".." in parts:
        return ""
    joined = "/".join(parts)
    return joined.lower() if os.name == "nt" else joined

def authorize_node_run(node_id, file_path="", parameters="", working_directory="", ttl_seconds=300):
    rel_path = _canonical_rel_path(file_path)
    if not rel_path:
        return False
    with _AUTH_LOCK:
        now = time.time()
        expired = [k for k, v in _AUTHORIZED_RUNS.items() if v.get("expires_at", 0) < now]
        for k in expired:
            _AUTHORIZED_RUNS.pop(k, None)
        while len(_AUTHORIZED_RUNS) >= _MAX_AUTHORIZED_RUNS:
            _AUTHORIZED_RUNS.pop(next(iter(_AUTHORIZED_RUNS)), None)

        _AUTHORIZED_RUNS[str(node_id)] = {
            "expires_at": now + ttl_seconds,
            "rel_path": rel_path,
            "parameters": str(parameters or "").strip(),
            "working_directory": str(working_directory or "").strip(),
        }
    return True

def consume_node_authorization(node_id, resolved_path, parameters="", working_directory=""):
    if node_id is None:
        return False, "Missing node identifier. Workflow execution cannot be authorized."
    with _AUTH_LOCK:
        now = time.time()
        auth = _AUTHORIZED_RUNS.pop(str(node_id), None)
        if not auth:
            return False, "Node has not been authorized. Operator must click 'Authorize Run' on this node in the canvas before queueing."
        if auth.get("expires_at", 0) < now:
            return False, "Authorization has expired (5-minute timeout). Please click 'Authorize Run' again."
        expected_rel = auth.get("rel_path", "")
        if not expected_rel:
            return False, "Authorized script path is empty. Please re-authorize."
        try:
            scripts_base = os.path.abspath(os.path.realpath(get_allowed_scripts_directory(create=False)))
            target_rel = os.path.relpath(os.path.abspath(os.path.realpath(resolved_path)), scripts_base).replace("\\", "/")
            if os.name == "nt":
                target_rel = target_rel.lower()
        except Exception:
            target_rel = ""
        if target_rel != expected_rel:
            return False, f"Authorized script '{expected_rel}' does not match configured script '{target_rel or os.path.basename(resolved_path)}'. Please re-authorize."
        if auth.get("parameters", "") != str(parameters or "").strip():
            return False, "Configured script parameters do not match the authorized parameters. Please re-authorize."
        if auth.get("working_directory", "") != str(working_directory or "").strip():
            return False, "Configured working directory does not match the authorized working directory. Please re-authorize."
        return True, "Authorized"

def setup_local_runner_routes(server):
    routes = server.routes

    @routes.post("/saturnnodes/local_runner/authorize")
    async def authorize_endpoint(request):
        if not is_authenticated_local_request(request):
            return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
        if not is_local_file_execution_enabled():
            return web.json_response({
                "error": "Local file execution is disabled. Enable 'Allow Local File Execution' in SaturnNodes settings first.",
                "enabled": False
            }, status=403)
        try:
            data = await request.json()
        except Exception:
            data = {}
        node_id = data.get("node_id")
        file_path = data.get("file_path", "")
        parameters = data.get("parameters", "")
        working_directory = data.get("working_directory", "")
        if node_id is None:
            return web.json_response({"error": "Missing node_id"}, status=400)
        resolved, reason = resolve_target_path(file_path)
        if not resolved:
            return web.json_response({"error": reason}, status=400)
        if not authorize_node_run(
            node_id,
            file_path,
            parameters=parameters,
            working_directory=working_directory,
            ttl_seconds=300,
        ):
            return web.json_response({"error": "Invalid relative script path"}, status=400)
        return web.json_response({
            "success": True,
            "node_id": str(node_id),
            "expires_in": 300
        })


class AnyType(str):
    """Wildcard type for input and output passthrough wires."""
    def __ne__(self, __value: object) -> bool:
        return False

any_type = AnyType("*")


class RunLocalFileNode:
    """
    Safely executes a local file (.exe, .bat, .cmd, .ps1 on Windows; .sh or binary on Linux/macOS)
    with custom parameters and configurable working directory.
    Includes strict path confinement and in-memory operator authorization.
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "file_path": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "placeholder": "Relative script path inside ComfyUI/scripts/ (e.g. run.bat or convert.sh)",
                    "tooltip": "Script or binary to execute. MUST be located inside 'ComfyUI/scripts/'. Subfolders (e.g. tools/process.bat) are permitted. Absolute paths and directory traversal ('..') are strictly blocked."
                }),
            },
            "optional": {
                "parameters": ("STRING", {
                    "default": "",
                    "multiline": True,
                    "placeholder": "Command-line arguments (e.g. --input file.png --quality 95)",
                    "tooltip": "Optional command-line arguments passed to the script. Parsed safely without shell expansion."
                }),
                "working_directory": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "placeholder": "Working directory inside ComfyUI/scripts/. Leave empty to use script directory.",
                    "tooltip": "Execution working directory. MUST be located inside 'ComfyUI/scripts/'. Leave empty to default to the script's own folder."
                }),
                "run_mode": (
                    ["Synchronous (Wait for Output)", "Asynchronous (Background)"],
                    {"default": "Synchronous (Wait for Output)"}
                ),
                "timeout": ("INT", {
                    "default": 60,
                    "min": 0,
                    "max": 3600,
                    "step": 5,
                    "tooltip": "Max execution time in seconds (0 = unlimited). Ignored in asynchronous mode."
                }),
                "trigger": (any_type, {"tooltip": "Optional passthrough wire to sequence execution in your workflow."}),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
                "extra_pnginfo": "EXTRA_PNGINFO"
            }
        }

    RETURN_TYPES = ("STRING", "STRING", "INT", "BOOLEAN", any_type)
    RETURN_NAMES = ("stdout", "stderr", "exit_code", "success", "passthrough")
    FUNCTION = "run_local_file"
    CATEGORY = AUTOMATION_CATEGORY
    DESCRIPTION = (
        "Executes a local script or executable (.bat, .ps1, .exe on Windows; .sh or binary on Linux/macOS) "
        "with parameter arguments and working directory control.\n\n"
        "Security Safeguards:\n"
        "- Strictly confined to ComfyUI/scripts/ (absolute paths and directory traversal are forbidden).\n"
        "- Requires explicit in-memory operator authorization via the '⚡ Authorize Run' button.\n"
        "- Consent cannot travel in workflow JSON or image metadata.\n"
        "- Execution is single-use: each authorization expires upon run or after 5 minutes.\n"
        "- Never uses shell=True to prevent command chaining injection.\n"
        "- Disabled globally by default for operator security."
    )

    def resolve_target_path(self, file_path_input):
        return resolve_target_path(file_path_input)[0]

    def build_command_args(self, target_path, params_str):
        """Builds a safe, non-shell command list suitable for subprocess.Popen(shell=False)."""
        parsed_args = []
        if params_str and params_str.strip():
            try:
                raw_args = shlex.split(params_str.strip(), posix=(sys.platform != "win32"))
            except Exception:
                raw_args = params_str.strip().split()
            for a in raw_args:
                if sys.platform.startswith("win") and len(a) >= 2 and a[0] == '"' and a[-1] == '"':
                    parsed_args.append(a[1:-1])
                else:
                    parsed_args.append(a)

        norm_path = os.path.normpath(target_path)
        lower_path = norm_path.lower()

        if sys.platform.startswith("win"):
            if lower_path.endswith((".bat", ".cmd")):
                if _CMD_METACHARS_RE.search(norm_path):
                    raise ValueError("Unsafe cmd.exe metacharacter detected in script path.")
                for arg in parsed_args:
                    if _CMD_METACHARS_RE.search(arg):
                        raise ValueError("Unsafe cmd.exe metacharacter detected in script arguments.")
                comspec = os.environ.get("COMSPEC", "cmd.exe")
                return [comspec, "/c", norm_path, *parsed_args]
            elif lower_path.endswith(".ps1"):
                # Security Note: -ExecutionPolicy Bypass is required on Windows to permit execution
                # of local user scripts (.ps1) which are blocked by default machine policies.
                # Security is strictly guaranteed by:
                # 1. Path confinement: target file MUST reside exclusively inside ComfyUI/scripts/
                # 2. Live in-memory operator authorization required on canvas prior to run
                # 3. -NoProfile flag ensuring no untrusted global PowerShell profiles are executed
                return ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", norm_path, *parsed_args]
            else:
                return [norm_path, *parsed_args]
        else:
            if lower_path.endswith(".sh"):
                shell_bin = shutil.which("bash") or "/bin/sh"
                return [shell_bin, norm_path, *parsed_args]
            else:
                return [norm_path, *parsed_args]

    def run_local_file(
        self,
        file_path,
        parameters="",
        working_directory="",
        run_mode="Synchronous (Wait for Output)",
        timeout=60,
        trigger=None,
        unique_id=None,
        **kwargs
    ):
        passthrough_out = trigger if trigger is not None else ""

        # Check 1: Global Security Setting (Defaults to Disabled)
        if not is_local_file_execution_enabled():
            err = (
                "Execution Blocked: Local file execution is disabled by default for security. "
                "To run local files, enable 'Allow Local File Execution' in ComfyUI Settings -> SaturnNodes -> Security."
            )
            print(f"[SaturnNodes LocalRunner] {err}")
            return ("", err, -1, False, passthrough_out)

        # Check 2: Path Resolution & Strict Confinement to ComfyUI/scripts/
        resolved_path, path_msg = resolve_target_path(file_path)
        if not resolved_path:
            err = f"Execution Error: {path_msg}"
            print(f"[SaturnNodes LocalRunner] {err}")
            return ("", err, -1, False, passthrough_out)

        # Check 3: Mandatory In-Memory Operator Authorization Gate
        node_id = unique_id if unique_id is not None else kwargs.get("node_id")
        authorized, auth_msg = consume_node_authorization(
            node_id,
            resolved_path,
            parameters=parameters,
            working_directory=working_directory,
        )
        if not authorized:
            err = f"Execution Blocked: {auth_msg}"
            print(f"[SaturnNodes LocalRunner] {err}")
            return ("", err, -1, False, passthrough_out)

        # Determine working directory (confined to ComfyUI/scripts/ or script directory)
        scripts_base = get_allowed_scripts_directory(create=True)
        cwd = os.path.dirname(resolved_path)
        if working_directory and working_directory.strip():
            cand_cwd = os.path.abspath(os.path.realpath(os.path.join(scripts_base, working_directory.strip())))
            try:
                if os.path.commonpath([scripts_base, cand_cwd]) == scripts_base and os.path.isdir(cand_cwd):
                    cwd = cand_cwd
                else:
                    print(f"[SaturnNodes LocalRunner] Warning: working_directory '{working_directory}' outside scripts folder. Defaulting to script folder.")
            except Exception:
                pass

        try:
            cmd_list = self.build_command_args(resolved_path, parameters)
        except ValueError as e:
            err = f"Execution Blocked: {e}"
            print(f"[SaturnNodes LocalRunner] {err}")
            return ("", err, -1, False, passthrough_out)

        print(f"[SaturnNodes LocalRunner] Executing '{os.path.basename(resolved_path)}' (mode: {run_mode}, cwd: '{cwd}')...")

        # Strip SaturnNodes API keys from child subprocess environment (AUD-082)
        child_env = {
            k: v for k, v in os.environ.items()
            if k not in ("CIVITAI_API_KEY", "TMDB_API_KEY")
        }

        # Mode: Asynchronous (Background Detached)
        if "Asynchronous" in run_mode:
            try:
                creationflags = 0
                if sys.platform.startswith("win"):
                    creationflags = subprocess.CREATE_NEW_CONSOLE if hasattr(subprocess, "CREATE_NEW_CONSOLE") else 0
                    subprocess.Popen(cmd_list, cwd=cwd, env=child_env, creationflags=creationflags)
                else:
                    subprocess.Popen(cmd_list, cwd=cwd, env=child_env, start_new_session=True)

                msg = f"Started in background: '{os.path.basename(resolved_path)}' (PID assigned)"
                print(f"[SaturnNodes LocalRunner] {msg}")
                return (msg, "", 0, True, passthrough_out)
            except Exception as e:
                err_msg = f"Failed to launch background process: {str(e)}"
                print(f"[SaturnNodes LocalRunner] Error: {err_msg}")
                return ("", err_msg, -1, False, passthrough_out)

        # Mode: Synchronous (Wait for Process with Output & Interrupt Polling)
        try:
            creationflags = 0
            popen_kwargs = {}
            if sys.platform.startswith("win"):
                creationflags = subprocess.CREATE_NO_WINDOW if hasattr(subprocess, "CREATE_NO_WINDOW") else 0
            else:
                popen_kwargs["start_new_session"] = True

            proc = subprocess.Popen(
                cmd_list,
                cwd=cwd,
                env=child_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                creationflags=creationflags,
                **popen_kwargs,
            )

            start_time = time.time()
            def _kill_tree():
                try:
                    if sys.platform.startswith("win"):
                        flags = subprocess.CREATE_NO_WINDOW if hasattr(subprocess, "CREATE_NO_WINDOW") else 0
                        subprocess.run(
                            ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                            capture_output=True,
                            timeout=10,
                            creationflags=flags,
                        )
                    else:
                        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                try:
                    proc.communicate(timeout=1)
                except Exception:
                    pass

            effective_timeout = timeout if timeout > 0 else None
            stdout_data = ""
            stderr_data = ""

            # Continuously drain pipes to prevent OS buffer deadlocks while honoring cancellation
            while True:
                try:
                    comfy.model_management.throw_exception_if_processing_interrupted()
                except BaseException:
                    # Catch BaseException so InterruptProcessingException(BaseException) kills child tree (AUD-009)
                    _kill_tree()
                    print(f"[SaturnNodes LocalRunner] Execution of '{os.path.basename(resolved_path)}' interrupted by user.")
                    raise

                if effective_timeout and (time.time() - start_time) > effective_timeout:
                    _kill_tree()
                    err = f"Execution timed out after {timeout} seconds."
                    print(f"[SaturnNodes LocalRunner] {err}")
                    return ("", err, -1, False, passthrough_out)

                try:
                    stdout_data, stderr_data = proc.communicate(timeout=0.1)
                    break
                except subprocess.TimeoutExpired:
                    continue

            exit_code = proc.returncode
            success = (exit_code == 0)

            print(f"[SaturnNodes LocalRunner] Completed with exit code {exit_code} (success: {success}).")
            return (stdout_data or "", stderr_data or "", exit_code, success, passthrough_out)

        except Exception as e:
            err_msg = f"Process execution error: {str(e)}"
            print(f"[SaturnNodes LocalRunner] {err_msg}")
            return ("", err_msg, -1, False, passthrough_out)
