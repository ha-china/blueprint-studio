"""SFTP Manager for Blueprint Studio."""
from __future__ import annotations

import io
import logging
import os
import posixpath
import stat
import base64
import mimetypes
import secrets
import threading
import time
from pathlib import Path
from contextlib import contextmanager
from typing import Any, Callable

_LOGGER = logging.getLogger(__name__)
PROGRESS_RETENTION_SECONDS = 300
ACTIVE_PROGRESS_RETENTION_SECONDS = 3600
MAX_PROGRESS_ENTRIES = 128
MAX_STREAM_TOKENS = 128

from ..const import BINARY_EXTENSIONS, TEXT_EXTENSIONS
from .zip_utils import is_macos_zip_metadata, safe_zip_member_path
from .operation_tracker import TransferRegistry


class ZipCancelled(Exception):
    """Raised when an SFTP ZIP producer observes a cancel request."""


def _is_text_file(filename: str) -> bool:
    """Return True if the file extension is considered a text/edit-able file."""
    ext = os.path.splitext(filename)[1].lower()
    return ext in TEXT_EXTENSIONS


# ============================================================================
# SFTP Manager - Compression utilities
# ============================================================================

def _sftp_safe_exec(operation: str, operation_func: Callable) -> dict:
    """Unified SFTP operation executor - eliminates 70+ lines of try/except/finally."""
    try:
        return operation_func()
    except ZipCancelled as exc:
        _LOGGER.debug("SFTP %s cancelled", operation)
        return {"success": False, "cancelled": True, "message": str(exc)}
    except Exception as exc:
        _LOGGER.error("SFTP %s failed: %s", operation, exc)
        return {"success": False, "message": str(exc)}


class SftpManager:
    """SFTP client with connection pooling.

    Reuses authenticated connections to the same (host, port, username) to
    avoid redundant SSH handshakes.  Idle connections are cleaned up after
    ``_idle_timeout`` seconds.  The pool is capped at ``_max_pool_size``.
    """

    def __init__(self, config_dir=None):
        self._config_dir = config_dir
        self._pool: dict[tuple, dict] = {}  # key → {transport, sftp, last_used}
        self._pool_lock = threading.Lock()
        self._key_locks: dict[tuple, threading.Lock] = {}  # per-host serialization
        self._key_locks_lock = threading.Lock()  # protects _key_locks dict
        self._max_pool_size = 5
        self._idle_timeout = 300  # seconds
        self._stream_tokens: dict[str, dict] = {}
        self._stream_tokens_lock = threading.Lock()
        self._stream_token_ttl = 3600  # seconds
        self._zip_progress: dict[str, dict] = {}
        self._zip_progress_lock = threading.Lock()
        self._transfers = TransferRegistry()

    # -- pool internals ------------------------------------------------------

    def _acquire(self, key: tuple, auth: dict):
        """Return a live (transport, sftp) for *key*, creating one if needed."""
        self._cleanup_stale()

        with self._pool_lock:
            entry = self._pool.pop(key, None)

        if entry is not None:
            transport = entry["transport"]
            sftp = entry["sftp"]
            if transport.is_active():
                _LOGGER.debug("SFTP pool: reusing connection to %s:%s@%s", *key)
                return transport, sftp
            # Dead connection – close quietly and fall through
            _LOGGER.debug("SFTP pool: cached connection dead, reconnecting")
            try:
                sftp.close()
            except Exception:
                pass
            try:
                transport.close()
            except Exception:
                pass

        _LOGGER.debug("SFTP pool: creating new connection to %s:%s@%s", *key)
        return self._make_client(key[0], key[1], key[2], auth)

    def _release(self, key: tuple, transport, sftp):
        """Return a healthy connection to the pool."""
        with self._pool_lock:
            if len(self._pool) >= self._max_pool_size:
                # Pool full – evict the oldest entry
                oldest_key = min(self._pool, key=lambda k: self._pool[k]["last_used"])
                evicted = self._pool.pop(oldest_key)
                _LOGGER.debug("SFTP pool: evicting connection to %s:%s@%s", *oldest_key)
                try:
                    evicted["sftp"].close()
                except Exception:
                    pass
                try:
                    evicted["transport"].close()
                except Exception:
                    pass

            self._pool[key] = {
                "transport": transport,
                "sftp": sftp,
                "last_used": time.monotonic(),
            }

    def _discard(self, key: tuple):
        """Close and remove a connection from the pool (after errors)."""
        with self._pool_lock:
            entry = self._pool.pop(key, None)
        if entry is not None:
            try:
                entry["sftp"].close()
            except Exception:
                pass
            try:
                entry["transport"].close()
            except Exception:
                pass

    def _cleanup_stale(self):
        """Close connections that have been idle longer than ``_idle_timeout``."""
        now = time.monotonic()
        stale: list[tuple] = []
        with self._pool_lock:
            for key, entry in list(self._pool.items()):
                if now - entry["last_used"] > self._idle_timeout:
                    stale.append(key)
            stale_entries = [self._pool.pop(k) for k in stale]

        for entry in stale_entries:
            _LOGGER.debug("SFTP pool: closing stale connection")
            try:
                entry["sftp"].close()
            except Exception:
                pass
            try:
                entry["transport"].close()
            except Exception:
                pass

    def close_all(self):
        """Close every pooled connection (for shutdown)."""
        with self._pool_lock:
            entries = list(self._pool.values())
            self._pool.clear()
        for entry in entries:
            try:
                entry["sftp"].close()
            except Exception:
                pass
            try:
                entry["transport"].close()
            except Exception:
                pass
        _LOGGER.info("SFTP pool: all connections closed")

    async def async_close(self, hass) -> None:
        """Stop transfers, close connections, and clear transient state."""
        workers = self._transfers.stop_all()
        await hass.async_add_executor_job(self.close_all)
        await hass.async_add_executor_job(self._transfers.join, workers)
        with self._stream_tokens_lock:
            self._stream_tokens.clear()
        with self._zip_progress_lock:
            self._zip_progress.clear()

    def diagnostics_snapshot(self) -> dict[str, object]:
        """Return safe connection and transient-state counts."""
        self._cleanup_stream_tokens()
        self._cleanup_zip_progress()
        with self._pool_lock:
            pooled_connections = len(self._pool)
        with self._stream_tokens_lock:
            stream_tokens = len(self._stream_tokens)
        with self._zip_progress_lock:
            progress = tuple(self._zip_progress.values())
        transfers = self._transfers.snapshot()
        return {
            "ready": transfers["ready"],
            "transfers": transfers,
            "pooled_connections": pooled_connections,
            "stream_tokens": stream_tokens,
            "progress": {
                "running": sum(item.get("status") in {"running", "cancelling"} for item in progress),
                "completed": sum(item.get("status") in {"done", "error", "cancelled"} for item in progress),
                "total": len(progress),
                "retention_seconds": PROGRESS_RETENTION_SECONDS,
                "maximum_entries": MAX_PROGRESS_ENTRIES,
            },
        }

    # -- streaming tokens ----------------------------------------------------

    def create_stream_token(self, host: str, port: int, username: str, auth: dict, path: str = "", stream_type: str = "file", progress_id: str | None = None, paths: list[str] | None = None) -> dict:
        """Create a short-lived opaque token for GET-based media streaming."""
        token = secrets.token_urlsafe(32)
        expires_at = time.monotonic() + self._stream_token_ttl
        with self._stream_tokens_lock:
            self._purge_stream_tokens(time.monotonic())
            while len(self._stream_tokens) >= MAX_STREAM_TOKENS:
                oldest = min(
                    self._stream_tokens,
                    key=lambda key: self._stream_tokens[key].get("expires_at", 0),
                )
                self._stream_tokens.pop(oldest, None)
            self._stream_tokens[token] = {
                "host": host,
                "port": int(port),
                "username": username,
                "auth": auth,
                "path": path,
                "paths": list(paths or []),
                "type": stream_type,
                "progress_id": progress_id,
                "expires_at": expires_at,
            }
        return {
            "success": True,
            "stream_id": token,
            "expires_in": self._stream_token_ttl,
            "mime_type": "application/zip" if stream_type in {"folder_zip", "selected_zip"} else mimetypes.guess_type(path)[0] or "application/octet-stream",
        }

    def get_stream_token(self, token: str) -> dict | None:
        """Return stream-token metadata and refresh its idle expiry."""
        now = time.monotonic()
        with self._stream_tokens_lock:
            self._purge_stream_tokens(now)

            value = self._stream_tokens.get(token)
            if not value:
                return None
            value["expires_at"] = now + self._stream_token_ttl
            return dict(value)

    def _cleanup_stream_tokens(self) -> None:
        with self._stream_tokens_lock:
            self._purge_stream_tokens(time.monotonic())

    def _purge_stream_tokens(self, now: float) -> None:
        """Remove expired tokens while the caller holds the token lock."""
        stale = [
            key for key, value in self._stream_tokens.items()
            if value.get("expires_at", 0) <= now
        ]
        for key in stale:
            self._stream_tokens.pop(key, None)

    # -- connection context manager ------------------------------------------

    def _get_key_lock(self, key: tuple) -> threading.Lock:
        """Get or create a per-host lock to serialize concurrent requests."""
        with self._key_locks_lock:
            if key not in self._key_locks:
                self._key_locks[key] = threading.Lock()
            return self._key_locks[key]

    @contextmanager
    def _get_connection(self, host: str, port: int, username: str, auth: dict):
        """Get a pooled or new SFTP connection.

        Serialized per (host, port, username) key to prevent SSH connection
        storms when the frontend fires multiple concurrent requests.
        """
        key = (host, int(port), username)
        lock = self._get_key_lock(key)
        lock.acquire()
        try:
            transport, sftp = self._acquire(key, auth)
            try:
                yield transport, sftp
            except Exception:
                # On error, destroy this connection (may be corrupted)
                self._discard(key)
                raise
            else:
                # Return to pool on success
                self._release(key, transport, sftp)
        finally:
            lock.release()

    def _known_hosts_path(self):
        """Return the path to the shared known_hosts file, or None if config_dir is unset."""
        if self._config_dir is None:
            return None
        import os
        return os.path.join(str(self._config_dir), ".ssh", "known_hosts")

    def _verify_host_key(self, transport, host: str, port: int):
        """Verify the server's host key against known_hosts (TOFU on first connect).

        Raises paramiko.SSHException if the key has changed since the last
        connection — this is the signal that a MITM may be present.
        Adds the key to known_hosts on first contact.
        """
        import paramiko

        known_hosts_path = self._known_hosts_path()
        server_key = transport.get_remote_server_key()
        host_id = f"[{host}]:{port}" if port != 22 else host

        if known_hosts_path is None:
            _LOGGER.warning(
                "SFTP: no config_dir set — cannot verify host key for %s. "
                "Proceeding without verification.",
                host_id,
            )
            return

        # Load existing known_hosts (file may not exist yet)
        host_keys = paramiko.HostKeys()
        try:
            host_keys.load(known_hosts_path)
        except FileNotFoundError:
            pass  # first run — file will be created below
        except Exception as exc:
            _LOGGER.warning("SFTP: could not load known_hosts (%s): %s", known_hosts_path, exc)

        key_type = server_key.get_name()
        existing = host_keys.lookup(host_id)

        if existing and key_type in existing:
            # Host is known — verify the key matches
            if existing[key_type] != server_key:
                raise paramiko.SSHException(
                    f"WARNING: Host key for '{host_id}' has changed! "
                    "This may indicate a man-in-the-middle attack. "
                    "If the server was legitimately re-keyed, remove its entry from "
                    f"{known_hosts_path} and reconnect."
                )
            _LOGGER.debug("SFTP: host key verified for %s", host_id)
        else:
            # First time seeing this host — trust and record (TOFU)
            _LOGGER.info(
                "SFTP: new host %s — trusting %s key (fingerprint: %s). "
                "Future connections will verify against this key.",
                host_id,
                key_type,
                server_key.get_fingerprint().hex(),
            )
            host_keys.add(host_id, key_type, server_key)
            try:
                import os
                os.makedirs(os.path.dirname(known_hosts_path), mode=0o700, exist_ok=True)
                host_keys.save(known_hosts_path)
            except Exception as exc:
                _LOGGER.warning("SFTP: could not save known_hosts: %s", exc)

    def _make_client(self, host: str, port: int, username: str, auth: dict):
        """Open and return a (transport, sftp_client) pair.

        The caller is responsible for closing both objects when done.
        Raises on connection / authentication failure.
        """
        import paramiko  # lazy import – installed by HA requirements

        _LOGGER.info(
            "Blueprint Studio SFTP: connecting to %s:%s as %s. Credentials are NOT logged.",
            host, port, username,
        )

        transport = paramiko.Transport((host, int(port)))
        transport.banner_timeout = 15
        transport.auth_timeout = 30
        transport.channel_timeout = 30
        transport.connect()  # bare TCP connect first

        # Verify host key before authenticating (TOFU on first connect, strict thereafter)
        self._verify_host_key(transport, host, int(port))

        # Authenticate
        auth_type = auth.get("type", "password")
        if auth_type == "password":
            transport.auth_password(username, auth.get("password", ""))
        else:
            key_text = auth.get("private_key", "")
            passphrase = auth.get("passphrase") or None
            # Try RSA first, then Ed25519, then ECDSA, then DSS
            pkey = None
            for key_class_name in ("RSAKey", "Ed25519Key", "ECDSAKey", "DSSKey"):
                try:
                    key_class = getattr(paramiko, key_class_name)
                    pkey = key_class.from_private_key(
                        io.StringIO(key_text), password=passphrase
                    )
                    break
                except Exception:
                    continue
            if pkey is None:
                raise ValueError("Could not parse private key (tried RSA, Ed25519, ECDSA, DSS)")
            transport.auth_publickey(username, pkey)

        sftp = paramiko.SFTPClient.from_transport(transport)
        return transport, sftp

    # -------------------------------------------------------------------------
    # Public API
    # -------------------------------------------------------------------------

    def test_connection(self, host: str, port: int, username: str, auth: dict) -> dict:
        """Test connectivity and authentication. Returns {success, message}."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                sftp.listdir("/")
                return {"success": True, "message": f"Connected to {host}:{port} as {username}"}
        return _sftp_safe_exec("test_connection", op)

    def list_directory(self, host: str, port: int, username: str, auth: dict, path: str, show_hidden: bool = False) -> dict:
        """List a remote directory. Returns {success, folders, files}."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                try:
                    entries = sftp.listdir_attr(path)
                except FileNotFoundError:
                    _LOGGER.debug("SFTP list_directory: path not found: %s", path)
                    return {"success": False, "message": f"Path not found: {path}"}
                folders, files = [], []
                for entry in sorted(entries, key=lambda e: e.filename.lower()):
                    if not show_hidden and entry.filename.startswith("."):
                        continue
                    is_dir = stat.S_ISDIR(entry.st_mode)
                    item = {
                        "name": entry.filename,
                        "path": os.path.join(path, entry.filename).replace("\\", "/"),
                        "size": entry.st_size or 0,
                        "isSymlink": stat.S_ISLNK(entry.st_mode),
                    }
                    if is_dir:
                        folders.append(item)
                    else:
                        item["is_text"] = _is_text_file(entry.filename)
                        item["is_binary"] = os.path.splitext(entry.filename)[1].lower() in BINARY_EXTENSIONS
                        files.append(item)
                return {
                    "success": True, "folders": folders, "files": files,
                    "path": path, "symlink_metadata": True,
                }
        return _sftp_safe_exec("list_directory", op)

    def read_file(self, host: str, port: int, username: str, auth: dict, path: str) -> dict:
        """Read a remote file. Returns {success, content, is_base64, mime_type}."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                ext = os.path.splitext(path)[1].lower()
                is_binary = ext in BINARY_EXTENSIONS
                with sftp.open(path, "rb" if is_binary else "r") as fh:
                    content = fh.read()
                attr = sftp.stat(path)
                mime_type = mimetypes.guess_type(path)[0]
                if is_binary:
                    return {"success": True, "content": base64.b64encode(content).decode(), "is_base64": True, "mime_type": mime_type or "application/octet-stream", "mtime": attr.st_mtime}
                if isinstance(content, bytes):
                    content = content.decode("utf-8", errors="replace")
                return {"success": True, "content": content, "is_base64": False, "mime_type": mime_type or "text/plain;charset=utf-8", "mtime": attr.st_mtime}
        return _sftp_safe_exec("read_file", op)

    def write_file(self, host: str, port: int, username: str, auth: dict, path: str, content: str) -> dict:
        """Write content to a remote file. Returns {success}."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                encoded = content.encode("utf-8") if isinstance(content, str) else content
                with sftp.open(path, "w") as fh:
                    fh.write(encoded)
                return {"success": True}
        return _sftp_safe_exec("write_file", op)

    def create_file(self, host: str, port: int, username: str, auth: dict, path: str, content: str = "", overwrite: bool = False, is_base64: bool = False) -> dict:
        """Create a new remote file. Returns {success}."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                if not overwrite:
                    try:
                        sftp.stat(path)
                        return {"success": False, "message": f"File already exists: {path}", "status_code": 409}
                    except FileNotFoundError:
                        pass

                # Determine mode and data
                mode = "wb" if is_base64 else "w"
                data = base64.b64decode(content) if is_base64 else content

                with sftp.open(path, mode) as fh:
                    fh.write(data)
                return {"success": True}
        return _sftp_safe_exec("create_file", op)

    def create_file_raw(self, host: str, port: int, username: str, auth: dict, path: str, data: bytes, overwrite: bool = False) -> dict:
        """Create a remote file from raw bytes (no base64). Used by multipart upload."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                if not overwrite:
                    try:
                        sftp.stat(path)
                        return {"success": False, "message": f"File already exists: {path}", "status_code": 409}
                    except FileNotFoundError:
                        pass
                with sftp.open(path, "wb") as fh:
                    fh.write(data)
                return {"success": True}
        return _sftp_safe_exec("create_file_raw", op)

    def create_file_from_path(self, host: str, port: int, username: str, auth: dict, path: str, source_path: Path, overwrite: bool = False) -> dict:
        """Stream a local spool to a remote sibling and commit it after close."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                if not overwrite:
                    try:
                        sftp.stat(path)
                        return {"success": False, "message": f"File already exists: {path}", "status_code": 409}
                    except FileNotFoundError:
                        pass

                remote_temp = f"{path}.blueprint-upload-{secrets.token_hex(8)}"
                try:
                    with source_path.open("rb") as source, sftp.open(remote_temp, "wb") as target:
                        while chunk := source.read(1024 * 1024):
                            target.write(chunk)
                        target.flush()
                    if overwrite and hasattr(sftp, "posix_rename"):
                        sftp.posix_rename(remote_temp, path)
                    else:
                        if overwrite:
                            try:
                                sftp.remove(path)
                            except FileNotFoundError:
                                pass
                        sftp.rename(remote_temp, path)
                except BaseException:
                    try:
                        sftp.remove(remote_temp)
                    except Exception:
                        pass
                    raise
                return {"success": True}
        return _sftp_safe_exec("create_file_from_path", op)

    def upload_folder(self, host: str, port: int, username: str, auth: dict, path: str, zip_data: str, mode: str = "merge", overwrite: bool = False) -> dict:
        """Upload base64 ZIP and extract to remote folder. Returns {success, files_extracted}."""
        try:
            zip_bytes = base64.b64decode(zip_data)
        except Exception as exc:
            return {"success": False, "message": f"Invalid ZIP data: {exc}", "status_code": 400}
        return self.upload_folder_bytes(host, port, username, auth, path, zip_bytes, mode, overwrite)

    def upload_folder_bytes(self, host: str, port: int, username: str, auth: dict, path: str, zip_bytes: bytes, mode: str = "merge", overwrite: bool = False) -> dict:
        """Compatibility wrapper for legacy in-memory ZIP uploads."""
        return self._upload_folder_source(host, port, username, auth, path, io.BytesIO(zip_bytes), mode, overwrite)

    def upload_folder_path(self, host: str, port: int, username: str, auth: dict, path: str, zip_path: Path, mode: str = "merge", overwrite: bool = False) -> dict:
        """Extract a disk-backed ZIP to SFTP with bounded buffering."""
        return self._upload_folder_source(host, port, username, auth, path, zip_path, mode, overwrite)

    def _upload_folder_source(self, host: str, port: int, username: str, auth: dict, path: str, zip_source, mode: str, overwrite: bool) -> dict:
        """Extract a seekable ZIP source to a remote folder."""
        def op():
            import zipfile
            files_extracted = 0
            skipped_members: list[str] = []
            
            with self._get_connection(host, port, username, auth) as (_, sftp):
                # If it exists and we haven't confirmed a mode yet, return 409
                if not overwrite:
                    try:
                        sftp.stat(path)
                        return {
                            "success": False, 
                            "message": "Folder already exists",
                            "folder_name": os.path.basename(path),
                            "status_code": 409
                        }
                    except FileNotFoundError:
                        pass

                # Handle Replace mode: delete existing first
                if mode == "replace":
                    try:
                        # Only try to remove if it might exist
                        sftp.stat(path)
                        self._rmtree(sftp, path)
                    except FileNotFoundError:
                        pass

                # Ensure base directory exists
                self._mkdir_recursive(sftp, path)
                
                base_path = path.rstrip("/") or "/"
                with zipfile.ZipFile(zip_source) as zf:
                    for info in zf.infolist():
                        try:
                            if is_macos_zip_metadata(info.filename):
                                continue

                            member_path = safe_zip_member_path(info.filename)
                            if not member_path:
                                _LOGGER.warning("Skipping unsafe SFTP ZIP member: %s", info.filename)
                                skipped_members.append(info.filename)
                                continue

                            remote_file_path = posixpath.normpath(posixpath.join(base_path, member_path))
                            if not remote_file_path.startswith(base_path.rstrip("/") + "/") and remote_file_path != base_path:
                                _LOGGER.warning("Skipping SFTP ZIP member outside target: %s", info.filename)
                                skipped_members.append(info.filename)
                                continue

                            if info.is_dir():
                                self._mkdir_recursive(sftp, remote_file_path)
                                continue

                            remote_parent = posixpath.dirname(remote_file_path)
                            self._mkdir_recursive(sftp, remote_parent)

                            with zf.open(info) as zf_file:
                                with sftp.open(remote_file_path, "wb") as remote_fh:
                                    while True:
                                        chunk = zf_file.read(1024 * 1024)
                                        if not chunk:
                                            break
                                        remote_fh.write(chunk)
                            files_extracted += 1
                        except Exception as member_err:
                            skipped_members.append(info.filename)
                            _LOGGER.warning(
                                "Skipping SFTP ZIP member during extraction: %s (%s)",
                                info.filename,
                                member_err,
                                exc_info=True,
                            )
                        
                response = {"success": True, "files_extracted": files_extracted}
                if skipped_members:
                    response["skipped_files"] = len(skipped_members)
                    response["skipped_examples"] = skipped_members[:10]
                    response["message"] = f"Extracted with {len(skipped_members)} skipped item(s)"
                return response
        return _sftp_safe_exec("upload_folder", op)

    def download_folder(self, host: str, port: int, username: str, auth: dict, path: str) -> dict:
        """Download a remote folder as a base64-encoded ZIP. Returns {success, data}."""
        def op():
            import zipfile
            buf = io.BytesIO()
            with self._get_connection(host, port, username, auth) as (_, sftp):
                # Verify path exists and is a directory
                attr = sftp.stat(path)
                if not stat.S_ISDIR(attr.st_mode):
                    return {"success": False, "message": "Path is not a directory", "status_code": 400}

                with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as zf:
                    self._zip_remote_dir(sftp, path, path, zf)

            zip_b64 = base64.b64encode(buf.getvalue()).decode("ascii")
            return {"success": True, "data": zip_b64}
        return _sftp_safe_exec("download_folder", op)

    def _zip_remote_dir(self, sftp, base_path: str, current_path: str, zf):
        """Recursively add remote directory contents to a ZipFile."""
        for entry in sftp.listdir_attr(current_path):
            full_path = current_path.rstrip('/') + '/' + entry.filename
            # Relative path inside the ZIP (preserves folder name)
            rel_path = os.path.relpath(full_path, os.path.dirname(base_path)).replace("\\", "/")
            if stat.S_ISDIR(entry.st_mode):
                self._zip_remote_dir(sftp, base_path, full_path, zf)
            else:
                try:
                    with sftp.open(full_path, 'rb') as fh:
                        data = fh.read()
                    zf.writestr(rel_path, data)
                except Exception as e:
                    _LOGGER.warning("Skipping file %s in download_folder: %s", full_path, e)

    def stream_folder_zip(self, host: str, port: int, username: str, auth: dict, path: str, write_chunk: Callable[[bytes], None], progress_id: str | None = None) -> dict:
        """Write a remote folder ZIP incrementally to *write_chunk*."""
        def op():
            import zipfile

            class _ChunkWriter:
                def __init__(self, callback):
                    self._callback = callback
                    self._position = 0

                def write(self, data):
                    if data:
                        self._callback(data)
                        self._position += len(data)
                    return len(data)

                def tell(self):
                    return self._position

                def flush(self):
                    return None

            with self._get_connection(host, port, username, auth) as (_, sftp):
                attr = sftp.stat(path)
                if not stat.S_ISDIR(attr.st_mode):
                    return {"success": False, "message": "Path is not a directory", "status_code": 400}

                self._start_zip_progress(progress_id, f"{os.path.basename(path.rstrip('/')) or 'download'}.zip")
                with zipfile.ZipFile(_ChunkWriter(write_chunk), "w", zipfile.ZIP_DEFLATED) as zf:
                    self._zip_remote_dir_stream(sftp, path, path, zf, progress_id)
                self._finish_zip_progress(progress_id)

            return {"success": True}
        result = _sftp_safe_exec("stream_folder_zip", op)
        if result.get("cancelled"):
            self._cancel_zip_progress(progress_id)
        elif not result.get("success"):
            self._fail_zip_progress(progress_id, result.get("message", "SFTP folder ZIP stream failed"))
        return result

    def stream_selected_zip(self, host: str, port: int, username: str, auth: dict, paths: list[str], write_chunk: Callable[[bytes], None], progress_id: str | None = None) -> dict:
        """Write selected remote files and folders to a streaming ZIP."""
        def op():
            import zipfile

            class _ChunkWriter:
                def __init__(self, callback):
                    self._callback = callback
                    self._position = 0

                def write(self, data):
                    if data:
                        self._callback(data)
                        self._position += len(data)
                    return len(data)

                def tell(self):
                    return self._position

                def flush(self):
                    return None

            normalized: list[str] = []
            for raw_path in paths:
                path = posixpath.normpath(raw_path)
                if not path.startswith("/"):
                    path = "/" + path
                if path == "/" or path in normalized:
                    continue
                if any(path.startswith(parent.rstrip("/") + "/") for parent in normalized):
                    continue
                normalized = [child for child in normalized if not child.startswith(path.rstrip("/") + "/")]
                normalized.append(path)
            if not normalized:
                return {"success": False, "message": "No remote items selected", "status_code": 400}

            common_parent = posixpath.commonpath([posixpath.dirname(path) for path in normalized])
            self._start_zip_progress(progress_id, "selected-items.zip")
            with self._get_connection(host, port, username, auth) as (_, sftp):
                with zipfile.ZipFile(_ChunkWriter(write_chunk), "w", zipfile.ZIP_DEFLATED) as zf:
                    for path in normalized:
                        attr = sftp.stat(path)
                        archive_path = posixpath.relpath(path, common_parent)
                        if archive_path in {"", "."} or archive_path.startswith("../"):
                            archive_path = posixpath.basename(path)
                        if stat.S_ISDIR(attr.st_mode):
                            self._zip_remote_entry_stream(sftp, path, archive_path, zf, progress_id)
                        else:
                            self._zip_remote_file_stream(sftp, path, archive_path, zf, progress_id)
            self._finish_zip_progress(progress_id)
            return {"success": True}

        result = _sftp_safe_exec("stream_selected_zip", op)
        if result.get("cancelled"):
            self._cancel_zip_progress(progress_id)
        elif not result.get("success"):
            self._fail_zip_progress(progress_id, result.get("message", "SFTP selected ZIP stream failed"))
        return result

    def _zip_remote_entry_stream(self, sftp, remote_path: str, archive_path: str, zf, progress_id: str | None = None) -> None:
        self._check_zip_cancelled(progress_id)
        entries = sftp.listdir_attr(remote_path)
        if not entries:
            zf.writestr(archive_path.rstrip("/") + "/", b"")
            return
        for entry in entries:
            self._check_zip_cancelled(progress_id)
            child_remote = posixpath.join(remote_path, entry.filename)
            child_archive = posixpath.join(archive_path, entry.filename)
            if stat.S_ISDIR(entry.st_mode):
                self._zip_remote_entry_stream(sftp, child_remote, child_archive, zf, progress_id)
            else:
                self._zip_remote_file_stream(sftp, child_remote, child_archive, zf, progress_id)

    def _zip_remote_file_stream(self, sftp, remote_path: str, archive_path: str, zf, progress_id: str | None = None) -> None:
        self._update_zip_progress(progress_id, current_file=archive_path)
        with sftp.open(remote_path, "rb") as remote_fh:
            with zf.open(archive_path, "w") as zip_fh:
                while True:
                    self._check_zip_cancelled(progress_id)
                    chunk = remote_fh.read(1024 * 1024)
                    if not chunk:
                        break
                    zip_fh.write(chunk)
                    self._update_zip_progress(progress_id, bytes_delta=len(chunk))
        self._update_zip_progress(progress_id, files_delta=1)

    def _zip_remote_dir_stream(self, sftp, base_path: str, current_path: str, zf, progress_id: str | None = None):
        """Recursively add remote directory contents to a streaming ZipFile."""
        self._check_zip_cancelled(progress_id)
        try:
            entries = sftp.listdir_attr(current_path)
        except Exception as e:
            _LOGGER.warning("Skipping directory %s in stream_folder_zip: %s", current_path, e)
            return

        if not entries:
            rel_dir = os.path.relpath(current_path, os.path.dirname(base_path)).replace("\\", "/").rstrip("/")
            if rel_dir and rel_dir != ".":
                zf.writestr(rel_dir + "/", b"")
            return

        for entry in entries:
            self._check_zip_cancelled(progress_id)
            full_path = current_path.rstrip("/") + "/" + entry.filename
            rel_path = os.path.relpath(full_path, os.path.dirname(base_path)).replace("\\", "/")
            if stat.S_ISDIR(entry.st_mode):
                self._zip_remote_dir_stream(sftp, base_path, full_path, zf, progress_id)
                continue

            try:
                self._update_zip_progress(progress_id, current_file=rel_path)
                with sftp.open(full_path, "rb") as remote_fh:
                    with zf.open(rel_path, "w") as zip_fh:
                        while True:
                            self._check_zip_cancelled(progress_id)
                            chunk = remote_fh.read(1024 * 1024)
                            if not chunk:
                                break
                            zip_fh.write(chunk)
                            self._update_zip_progress(progress_id, bytes_delta=len(chunk))
                self._update_zip_progress(progress_id, files_delta=1)
            except ZipCancelled:
                raise
            except Exception as e:
                _LOGGER.warning("Skipping file %s in stream_folder_zip: %s", full_path, e)

    def _cleanup_zip_progress(self) -> None:
        now = time.monotonic()
        with self._zip_progress_lock:
            stale = [
                progress_id
                for progress_id, progress in self._zip_progress.items()
                if now - progress.get("updated_at", 0) > (
                    ACTIVE_PROGRESS_RETENTION_SECONDS
                    if progress.get("status") in {"running", "cancelling"}
                    else PROGRESS_RETENTION_SECONDS
                )
            ]
            for progress_id in stale:
                self._zip_progress.pop(progress_id, None)

            while len(self._zip_progress) >= MAX_PROGRESS_ENTRIES:
                completed = {
                    key: value for key, value in self._zip_progress.items()
                    if value.get("status") not in {"running", "cancelling"}
                }
                candidates = completed or self._zip_progress
                oldest = min(candidates, key=lambda key: candidates[key].get("updated_at", 0))
                self._zip_progress.pop(oldest, None)

    def _start_zip_progress(self, progress_id: str | None, filename: str) -> None:
        if not progress_id:
            return
        self._cleanup_zip_progress()
        now = time.monotonic()
        with self._zip_progress_lock:
            existing = self._zip_progress.get(progress_id)
            cancel_requested = bool(existing and existing.get("cancel_requested"))
            self._zip_progress[progress_id] = {
                "success": True,
                "status": "cancelling" if cancel_requested else "running",
                "filename": filename,
                "files_done": 0,
                "bytes_done": 0,
                "current_file": "",
                "started_at": now,
                "updated_at": now,
                "cancel_requested": cancel_requested,
            }

    def request_zip_cancel(self, progress_id: str | None) -> dict:
        """Request cooperative cancellation, including before a stream starts."""
        if not progress_id:
            return {"success": False, "message": "Missing progress_id", "status_code": 400}
        self._cleanup_zip_progress()
        now = time.monotonic()
        with self._zip_progress_lock:
            progress = self._zip_progress.setdefault(progress_id, {
                "success": True,
                "status": "cancelling",
                "filename": "",
                "files_done": 0,
                "bytes_done": 0,
                "current_file": "",
                "started_at": now,
            })
            if progress.get("status") in {"done", "error", "cancelled"}:
                return {"success": False, "message": "ZIP transfer is no longer running", "status_code": 409}
            progress["cancel_requested"] = True
            progress["status"] = "cancelling"
            progress["message"] = "Cancelling ZIP generation..."
            progress["updated_at"] = now
        return {"success": True, "status": "cancelling"}

    def _check_zip_cancelled(self, progress_id: str | None) -> None:
        if not progress_id:
            return
        with self._zip_progress_lock:
            progress = self._zip_progress.get(progress_id)
            if progress and progress.get("cancel_requested"):
                raise ZipCancelled("ZIP generation cancelled")

    def _cancel_zip_progress(self, progress_id: str | None) -> None:
        if not progress_id:
            return
        with self._zip_progress_lock:
            progress = self._zip_progress.get(progress_id)
            if progress:
                progress["status"] = "cancelled"
                progress["message"] = "ZIP download cancelled"
                progress["current_file"] = ""
                progress["updated_at"] = time.monotonic()

    def _update_zip_progress(self, progress_id: str | None, *, current_file: str | None = None, bytes_delta: int = 0, files_delta: int = 0) -> None:
        if not progress_id:
            return
        with self._zip_progress_lock:
            progress = self._zip_progress.get(progress_id)
            if not progress:
                return
            if current_file is not None:
                progress["current_file"] = current_file
            if bytes_delta:
                progress["bytes_done"] = int(progress.get("bytes_done", 0)) + bytes_delta
            if files_delta:
                progress["files_done"] = int(progress.get("files_done", 0)) + files_delta
            progress["updated_at"] = time.monotonic()

    def _finish_zip_progress(self, progress_id: str | None) -> None:
        if not progress_id:
            return
        with self._zip_progress_lock:
            progress = self._zip_progress.get(progress_id)
            if progress:
                if progress.get("cancel_requested"):
                    progress["status"] = "cancelled"
                    progress["message"] = "ZIP download cancelled"
                else:
                    progress["status"] = "done"
                progress["current_file"] = ""
                progress["updated_at"] = time.monotonic()

    def _fail_zip_progress(self, progress_id: str | None, message: str) -> None:
        if not progress_id:
            return
        with self._zip_progress_lock:
            progress = self._zip_progress.get(progress_id)
            if progress:
                progress["status"] = "error"
                progress["message"] = message
                progress["updated_at"] = time.monotonic()

    def get_zip_progress(self, progress_id: str | None) -> dict:
        if not progress_id:
            return {"success": False, "message": "Missing progress_id", "status_code": 400}
        self._cleanup_zip_progress()
        with self._zip_progress_lock:
            progress = self._zip_progress.get(progress_id)
            if not progress:
                return {"success": True, "status": "pending", "files_done": 0, "bytes_done": 0, "current_file": ""}
            return dict(progress)

    def _mkdir_recursive(self, sftp, path):
        """Helper to create remote directory recursively."""
        if not path or path == "/": return
        parts = [p for p in path.split('/') if p]
        current = ""
        for part in parts:
            current += "/" + part
            try:
                sftp.stat(current)
            except FileNotFoundError:
                sftp.mkdir(current)

    def delete_path(self, host: str, port: int, username: str, auth: dict, path: str) -> dict:
        """Delete a remote file or directory (recursively). Returns {success}."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                attr = sftp.stat(path)
                if stat.S_ISDIR(attr.st_mode):
                    self._rmtree(sftp, path)
                else:
                    sftp.remove(path)
                return {"success": True}
        return _sftp_safe_exec("delete_path", op)

    def delete_multi(self, host: str, port: int, username: str, auth: dict, paths: list[str]) -> dict:
        """Delete multiple remote paths. Returns {success}."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                for path in paths:
                    try:
                        attr = sftp.stat(path)
                        if stat.S_ISDIR(attr.st_mode):
                            self._rmtree(sftp, path)
                        else:
                            sftp.remove(path)
                    except Exception as e:
                        logging.getLogger(__name__).error(f"SFTP delete_multi failed for {path}: {str(e)}")
                return {"success": True}
        return _sftp_safe_exec("delete_multi", op)

    def _rmtree(self, sftp, path):
        """Recursively delete a remote directory."""
        for entry in sftp.listdir_attr(path):
            full_path = os.path.join(path, entry.filename).replace("\\", "/")
            if stat.S_ISDIR(entry.st_mode):
                self._rmtree(sftp, full_path)
            else:
                sftp.remove(full_path)
        sftp.rmdir(path)

    def rename_path(self, host: str, port: int, username: str, auth: dict, src: str, dest: str, overwrite: bool = False) -> dict:
        """Rename/move a remote path. Returns {success}."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                if overwrite:
                    try:
                        attr = sftp.stat(dest)
                        if stat.S_ISDIR(attr.st_mode):
                            self._rmtree(sftp, dest)
                        else:
                            sftp.remove(dest)
                    except FileNotFoundError:
                        pass
                sftp.rename(src, dest)
                return {"success": True}
        return _sftp_safe_exec("rename_path", op)

    def copy_path(self, host: str, port: int, username: str, auth: dict, src: str, dest: str, overwrite: bool = False) -> dict:
        """Copy a remote path (file or directory). Returns {success}."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                if overwrite:
                    try:
                        attr = sftp.stat(dest)
                        if stat.S_ISDIR(attr.st_mode):
                            self._rmtree(sftp, dest)
                        else:
                            sftp.remove(dest)
                    except FileNotFoundError:
                        pass
                
                attr = sftp.stat(src)
                if stat.S_ISDIR(attr.st_mode):
                    self._copytree(sftp, src, dest)
                else:
                    self._copyfile(sftp, src, dest)
                return {"success": True}
        return _sftp_safe_exec("copy_path", op)

    def _copyfile(self, sftp, src, dest):
        """Copy a remote file."""
        with sftp.open(src, "rb") as fsrc:
            with sftp.open(dest, "wb") as fdest:
                fdest.write(fsrc.read())

    def _copytree(self, sftp, src, dest):
        """Recursively copy a remote directory."""
        try:
            sftp.mkdir(dest)
        except OSError:
            pass # Already exists
        for entry in sftp.listdir_attr(src):
            s_path = os.path.join(src, entry.filename).replace("\\", "/")
            d_path = os.path.join(dest, entry.filename).replace("\\", "/")
            if stat.S_ISDIR(entry.st_mode):
                self._copytree(sftp, s_path, d_path)
            else:
                self._copyfile(sftp, s_path, d_path)

    def read_file_raw(self, host: str, port: int, username: str, auth: dict, path: str) -> dict:
        """Read a remote file as raw bytes. Returns {success, data, size, mime_type}.

        Unlike read_file(), this returns raw bytes (no base64) for streaming.
        """
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                with sftp.open(path, "rb") as fh:
                    data = fh.read()
                mime_type = mimetypes.guess_type(path)[0] or "application/octet-stream"
                return {"success": True, "data": data, "size": len(data), "mime_type": mime_type}
        return _sftp_safe_exec("read_file_raw", op)

    def get_file_info(self, host: str, port: int, username: str, auth: dict, path: str) -> dict:
        """Return size and MIME metadata for a remote file."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                attr = sftp.stat(path)
                if stat.S_ISDIR(attr.st_mode):
                    return {"success": False, "message": "Path is a directory", "status_code": 400}
                return {
                    "success": True,
                    "size": attr.st_size or 0,
                    "mime_type": mimetypes.guess_type(path)[0] or "application/octet-stream",
                }
        return _sftp_safe_exec("get_file_info", op)

    def read_file_range(self, host: str, port: int, username: str, auth: dict, path: str,
                        start: int, length: int) -> dict:
        """Read a bounded byte range from a remote file."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                with sftp.open(path, "rb") as fh:
                    fh.seek(start)
                    data = fh.read(length)
                return {"success": True, "data": data}
        return _sftp_safe_exec("read_file_range", op)

    def make_directory(self, host: str, port: int, username: str, auth: dict, path: str) -> dict:
        """Create a remote directory (including parents). Returns {success}."""
        def op():
            with self._get_connection(host, port, username, auth) as (_, sftp):
                parts = [p for p in path.split('/') if p]
                current = ''
                for part in parts:
                    current += '/' + part
                    try:
                        sftp.stat(current)
                    except FileNotFoundError:
                        sftp.mkdir(current)
                return {"success": True}
        return _sftp_safe_exec("make_directory", op)
