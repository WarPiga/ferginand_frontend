# filename: tests/test_app.py
from __future__ import annotations

import json
import contextlib

import app as app_module
from app import create_app


def test_health_endpoint():
    client = create_app().test_client()
    response = client.get("/health")
    assert response.status_code == 200
    assert response.get_json()["ok"] is True


def test_index_serves_frontend():
    client = create_app().test_client()
    response = client.get("/")
    assert response.status_code == 200
    html = response.get_data(as_text=True)
    assert "Ferginánd" in html
    assert "/static/app.js?v=" in html
    assert "/static/styles.css?v=" in html
    assert "Most played" in html


def test_client_config_from_env(monkeypatch):
    monkeypatch.setenv("FRONTEND_RELAY_URL", "wss://example.onrender.com/ws")
    monkeypatch.setenv("FRONTEND_USER_TOKEN", "friend-token")
    monkeypatch.setenv("FRONTEND_ROLE", "admin")
    monkeypatch.setenv("FRONTEND_CLIENT_NAME", "Gera PC")
    monkeypatch.setenv("FRONTEND_REQUESTED_BY", "Gera")
    monkeypatch.setenv("FRONTEND_SERVER_ID", "main")
    monkeypatch.setenv("FRONTEND_AUTO_CONNECT", "false")

    client = create_app().test_client()
    response = client.get("/api/client-config")
    assert response.status_code == 200
    data = response.get_json()
    assert data == {
        "relayUrl": "wss://example.onrender.com/ws",
        "token": "friend-token",
        "role": "admin",
        "clientName": "Gera PC",
        "requestedBy": "Gera",
        "serverId": "main",
        "autoConnect": False,
    }


def test_invalid_role_falls_back_to_user(monkeypatch):
    monkeypatch.setenv("FRONTEND_ROLE", "host")
    client = create_app().test_client()
    response = client.get("/api/client-config")
    assert response.status_code == 200
    assert response.get_json()["role"] == "user"


def test_favourites_are_saved_locally(monkeypatch):
    favourites_file = app_module.PROJECT_ROOT / "favourites.test.json"
    tmp_file = favourites_file.with_suffix(".json.tmp")
    with contextlib.suppress(OSError):
        favourites_file.unlink(missing_ok=True)
    with contextlib.suppress(OSError):
        tmp_file.unlink(missing_ok=True)
    monkeypatch.setattr(app_module, "FAVOURITES_FILE", favourites_file)

    client = app_module.app.test_client()
    track = {"title": "Song A", "url": "https://example.test/song-a", "uploader": "Artist"}

    try:
        response = client.post("/api/favourites", json={"track": track, "favourited": True})
        assert response.status_code == 200
        data = response.get_json()
        assert data["favourited"] is True
        assert data["items"][0]["title"] == "Song A"
        assert favourites_file.exists()
        assert json.loads(favourites_file.read_text(encoding="utf-8"))["items"][0]["url"] == track["url"]

        response = client.get("/api/favourites")
        assert response.status_code == 200
        assert response.get_json()["keys"] == [track["url"]]

        response = client.post("/api/favourites", json={"track": track, "favourited": False})
        assert response.status_code == 200
        assert response.get_json()["items"] == []
    finally:
        with contextlib.suppress(OSError):
            favourites_file.unlink(missing_ok=True)
        with contextlib.suppress(OSError):
            tmp_file.unlink(missing_ok=True)


def test_favourites_match_across_track_shapes_and_url_variants(monkeypatch):
    favourites_file = app_module.PROJECT_ROOT / "favourites.aliases.test.json"
    tmp_file = favourites_file.with_suffix(".json.tmp")
    favourites_file.unlink(missing_ok=True)
    tmp_file.unlink(missing_ok=True)
    monkeypatch.setattr(app_module, "FAVOURITES_FILE", favourites_file)
    client = app_module.app.test_client()

    queue_track = {
        "itemId": "queue-item-42",
        "title": "Song A",
        "uploader": "Artist",
        "url": "https://www.youtube.com/watch?v=AbC123&si=share-token",
    }
    history_track = {
        "track_id": "history-row-9",
        "title": "Song A",
        "artist": "Artist",
        "webpage_url": "https://youtu.be/AbC123",
    }

    try:
        added = client.post("/api/favourites", json={"track": queue_track, "favourited": True})
        assert added.status_code == 200
        assert "youtube:AbC123" in added.get_json()["identityKeys"]

        # Adding the same song from another column enriches the saved item instead
        # of creating a second favourite.
        added_again = client.post("/api/favourites", json={"track": history_track, "favourited": True})
        data = added_again.get_json()
        assert len(data["items"]) == 1
        assert data["items"][0]["itemId"] == "queue-item-42"
        assert data["items"][0]["track_id"] == "history-row-9"

        removed = client.post("/api/favourites", json={"track": history_track, "favourited": False})
        assert removed.status_code == 200
        assert removed.get_json()["items"] == []
    finally:
        favourites_file.unlink(missing_ok=True)
        tmp_file.unlink(missing_ok=True)


def test_favourites_deduplicate_legacy_cross_column_entries(monkeypatch):
    favourites_file = app_module.PROJECT_ROOT / "favourites.dedupe.test.json"
    try:
        favourites_file.write_text(
            json.dumps(
                {
                    "items": [
                        {"itemId": "queue-1", "title": "Shared Song", "url": "https://example.test/song"},
                        {"trackId": "history-2", "title": "Shared Song", "webpageUrl": "https://example.test/song"},
                    ]
                }
            ),
            encoding="utf-8",
        )
        monkeypatch.setattr(app_module, "FAVOURITES_FILE", favourites_file)

        data = app_module.app.test_client().get("/api/favourites").get_json()
        assert len(data["items"]) == 1
        assert data["items"][0]["itemId"] == "queue-1"
        assert data["items"][0]["trackId"] == "history-2"
    finally:
        favourites_file.unlink(missing_ok=True)


class FakeGitRoot:
    def __truediv__(self, name: str) -> "FakeGitRoot":
        return self

    def exists(self) -> bool:
        return True


def test_update_status_soft_fails_git_fetch(monkeypatch):
    calls: list[list[str]] = []

    monkeypatch.setattr(app_module.shutil, "which", lambda name: "git" if name == "git" else None)
    monkeypatch.setattr(app_module, "PROJECT_ROOT", FakeGitRoot())

    def fake_run_command(args: list[str], timeout: int = 90) -> tuple[int, str]:
        calls.append(args)
        if args[:2] == ["git", "fetch"]:
            return 128, "network unavailable"
        if args[:3] == ["git", "rev-parse", "--abbrev-ref"]:
            return 0, "origin/main\n"
        if args[:2] == ["git", "rev-list"]:
            return 0, "0\t0\n"
        if args[:3] == ["git", "rev-parse", "--short"]:
            return 0, "abc123\n"
        return 1, "unexpected command"

    monkeypatch.setattr(app_module, "_run_command", fake_run_command)

    payload, status_code = app_module._get_update_status(fetch=True, soft_fetch_error=True)

    assert status_code == 200
    assert payload["ok"] is True
    assert payload["fetchOk"] is False
    assert payload["updateAvailable"] is False
    assert payload["updateError"] == "git fetch failed"
    assert "network unavailable" in payload["log"]
    assert ["git", "fetch", "--quiet"] in calls


def test_update_status_strict_fetch_failure_still_errors(monkeypatch):
    monkeypatch.setattr(app_module.shutil, "which", lambda name: "git" if name == "git" else None)
    monkeypatch.setattr(app_module, "PROJECT_ROOT", FakeGitRoot())
    monkeypatch.setattr(app_module, "_run_command", lambda args, timeout=90: (128, "network unavailable"))

    payload, status_code = app_module._get_update_status(fetch=True)

    assert status_code == 500
    assert payload["ok"] is False
    assert payload["error"] == "git fetch failed"
