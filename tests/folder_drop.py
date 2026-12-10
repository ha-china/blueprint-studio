"""Run the browser-entry and transfer-controller regressions under pytest."""

import shutil
import subprocess
import json
import os
import stat
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace

import pytest
from aiohttp import FormData, web
from aiohttp.test_utils import TestClient, TestServer
from custom_components.blueprint_studio.backend import api_files, api_sftp
from custom_components.blueprint_studio.backend.api import BlueprintStudioUploadView
from custom_components.blueprint_studio.backend.file_manager import FileManager
from custom_components.blueprint_studio.backend.sftp_manager import SftpManager
from custom_components.blueprint_studio.backend.transport_contracts import ValidationError, validate_action

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize("script", [
    "folder_drop.mjs",
    "folder_drop_behavior.mjs",
    "folder_drop_controller.mjs",
    "folder_drop_event_path.mjs",
    "upload_operation.mjs",
])
def test_folder_drop_js(script):
    node = shutil.which("node")
    if not node:
        pytest.skip("Node.js is not installed")
    result = subprocess.run(
        [node, f"tests/js/{script}"], cwd=ROOT, text=True, capture_output=True, check=False
    )
    assert result.returncode == 0, result.stdout + result.stderr


class LocalHass:
    def __init__(self, path):
        self.events = []
        self.config = SimpleNamespace(path=lambda part: str(path / part))
        self.bus = SimpleNamespace(async_fire=lambda *args: self.events.append(args))

    async def async_add_executor_job(self, func, *args):
        return func(*args)

    def add_job(self, *args):
        args[0](*args[1:])


@pytest.mark.asyncio
async def test_sftp_listing_contract_reaches_frontend_symlink_guard(tmp_path):
    """Use actual SFTP manager + API response as the JS controller's input."""
    attrs = [
        SimpleNamespace(filename="link.txt", st_mode=stat.S_IFLNK | 0o777, st_size=5),
        SimpleNamespace(filename="linkdir", st_mode=stat.S_IFLNK | 0o777, st_size=5),
        SimpleNamespace(filename="regular.txt", st_mode=stat.S_IFREG | 0o644, st_size=3),
        SimpleNamespace(filename="folder", st_mode=stat.S_IFDIR | 0o755, st_size=0),
    ]
    fake_sftp = SimpleNamespace(listdir_attr=lambda path: attrs)
    manager = SftpManager()
    manager._get_connection = lambda *args: nullcontext((None, fake_sftp))
    data = {"action": "sftp_list", "path": "/dest", "show_hidden": True,
            "connection": {"host": "test", "username": "test", "auth": {}}}
    validate_action("sftp_list", data, transport="sftp")
    response = await api_sftp.sftp_action(manager, "sftp_list", data, LocalHass(tmp_path))
    assert response.status == 200
    payload = json.loads(response.body)
    assert payload["symlink_metadata"] is True
    by_name = {item["name"]: item for item in payload["files"] + payload["folders"]}
    assert by_name["link.txt"].get("isSymlink") is True
    assert by_name["linkdir"].get("isSymlink") is True
    assert by_name["regular.txt"].get("isSymlink") is False
    assert by_name["folder"].get("isSymlink") is False
    node = shutil.which("node")
    if not node:
        pytest.skip("Node.js is not installed")
    env = {**os.environ, "SFTP_ACTUAL_LISTING": json.dumps(payload)}
    result = subprocess.run([node, "tests/js/folder_drop_controller.mjs"], cwd=ROOT,
                            text=True, capture_output=True, env=env, check=False)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "Actual SFTP API listing rejected by controller" in result.stdout


@pytest.mark.asyncio
async def test_local_backend_real_mkdir_listing_and_multipart_upload(tmp_path, socket_enabled):
    """Exercise actual handlers and multipart HTTP endpoint with isolated files."""
    hass = LocalHass(tmp_path)
    manager = FileManager(hass, tmp_path)
    operation_id = "9f1fb049-7697-4f4d-ab42-b57e124154ee"
    request = {"action": "create_folder", "path": "parent/empty", "operation_id": operation_id}
    with pytest.raises(ValidationError):
        validate_action("create_folder", {**request, "operation_id": "invalid"}, transport="post")
    validated = validate_action("create_folder", request, transport="post")
    created = await api_files.create_folder(manager, validated)
    assert created.status == 200 and json.loads(created.body)["success"] is True
    assert hass.events[-1][1]["operation_id"] == operation_id
    assert (tmp_path / 'parent/empty').is_dir()
    assert list((tmp_path / 'parent/empty').iterdir()) == []
    listing = await api_files.list_directory(manager, {"path": "parent", "show_hidden": "true"}, hass)
    assert [item["name"] for item in json.loads(listing.body)["folders"]] == ["empty"]
    view = BlueprintStudioUploadView(manager, SftpManager())
    @web.middleware
    async def authenticate(req, handler):
        req["hass_user"] = SimpleNamespace(is_admin=True, name="test")
        return await handler(req)
    app = web.Application(middlewares=[authenticate])
    app["hass"] = hass
    app.router.add_post('/api/blueprint_studio/upload', view.post)
    async with TestClient(TestServer(app)) as client:
        def form(overwrite=False, content=b'\x00\x01payload', op=operation_id):
            data = FormData()
            data.add_field('path', 'parent/empty/test.bin')
            data.add_field('overwrite', 'true' if overwrite else 'false')
            if op is not None:
                data.add_field('operation_id', op)
            data.add_field('file', content, filename='test.bin', content_type='application/octet-stream')
            return data
        response = await client.post('/api/blueprint_studio/upload', data=form(op='invalid'))
        assert response.status == 400
        assert not (tmp_path / 'parent/empty/test.bin').exists()
        response = await client.post('/api/blueprint_studio/upload', data=form())
        assert response.status == 200 and (await response.json())["success"] is True
        assert hass.events[-1][1]["operation_id"] == operation_id
        assert (tmp_path / 'parent/empty/test.bin').read_bytes() == b'\x00\x01payload'
        response = await client.post('/api/blueprint_studio/upload', data=form())
        assert response.status == 409
        response = await client.post('/api/blueprint_studio/upload', data=form(True, b'replaced'))
        assert response.status == 200 and (await response.json())["success"] is True
        assert (tmp_path / 'parent/empty/test.bin').read_bytes() == b'replaced'
        response = await client.post('/api/blueprint_studio/upload', data=form(True, b'single', None))
        assert response.status == 200
        assert "operation_id" not in hass.events[-1][1]
    assert not list((tmp_path / '.storage').glob('blueprint-upload-*'))
    node = shutil.which("node")
    assert node is not None
    env = {**os.environ, "BACKEND_UPLOAD_EVENTS": json.dumps([hass.events[0][1], hass.events[1][1]])}
    result = subprocess.run([node, "tests/js/folder_drop_event_path.mjs"], cwd=ROOT,
                            text=True, capture_output=True, env=env, check=False)
    assert result.returncode == 0, result.stdout + result.stderr

@pytest.mark.asyncio
async def test_filesystem_events_reach_folder_upload_event_path(tmp_path):
    """Real disk writes and Linux inotify events through FileManager and JS."""
    import ctypes
    import select
    import struct
    import sys
    if not sys.platform.startswith('linux'):
        pytest.skip('Linux inotify required')
    root = tmp_path / 'config'
    root.mkdir()
    source = tmp_path / 'source'
    source.write_bytes(b'actual upload')
    hass = LocalHass(root)
    listeners = {}
    def listen(name, callback):
        listeners[name] = callback
        return lambda: listeners.pop(name, None)
    hass.bus.async_listen = listen
    manager = FileManager(hass, root)
    manager.subscribe_to_ha_events()
    libc = ctypes.CDLL(None, use_errno=True)
    fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
    assert fd >= 0
    operation_id = '9f1fb049-7697-4f4d-ab42-b57e124154ee'
    try:
        assert (await manager.create_folder('dest', operation_id)).status == 200
        watch = libc.inotify_add_watch(fd, os.fsencode(root / 'dest'), 0x00000fff)
        assert watch >= 0
        for name in ('one.txt', 'two.txt'):
            assert (await manager.upload_file_path('dest/' + name, source, False, operation_id)).status == 200
        assert select.select([fd], [], [], 5)[0], 'filesystem did not report upload writes'
        raw = os.read(fd, 65536)
        _, _, _, length = struct.unpack_from('iIII', raw)
        filename = raw[16:16 + length].split(b'\0', 1)[0].decode()
        assert filename
        # HA folder_watcher forwards the observed path without an operation ID.
        listeners['folder_watcher'](SimpleNamespace(data={
            'path': str(root / 'dest' / filename), 'event_type': 'created'}))
        updates = [data for name, data in hass.events if name == 'blueprint_studio_update']
        own = [event for event in updates if event.get('operation_id') == operation_id]
        external = [event for event in updates if event['action'] == 'external_change']
        assert sum(event['action'] == 'upload' for event in own) == 2
        assert external and 'operation_id' not in external[0]
        env = {**os.environ, 'BACKEND_UPLOAD_EVENTS': json.dumps([own[0], own[1]]),
               'BACKEND_WATCHER_EVENT': json.dumps(external[0])}
        result = subprocess.run(['node', 'tests/js/folder_drop_event_path.mjs'], cwd=ROOT,
                                text=True, capture_output=True, env=env, check=False, timeout=30)
        assert result.returncode == 0, result.stdout + result.stderr
    finally:
        os.close(fd)
