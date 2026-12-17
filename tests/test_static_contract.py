# filename: tests/test_static_contract.py
from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
APP_JS = ROOT / "static" / "app.js"
OPTIMISTIC_JS = ROOT / "static" / "optimistic-state.js"
STYLES_CSS = ROOT / "static" / "styles.css"
INDEX_HTML = ROOT / "templates" / "index.html"


def test_frontend_uses_raw_websocket_not_socketio_or_rest_commands():
    source = APP_JS.read_text(encoding="utf-8")
    assert "new WebSocket" in source
    assert "socket.io" not in source.lower()
    assert "/api/enqueue" not in source
    assert "/api/skip" not in source
    assert "/api/pause" not in source
    assert "/api/resume" not in source


def test_frontend_sends_required_phase6_commands():
    source = APP_JS.read_text(encoding="utf-8")
    for command in [
        "cmd.enqueue",
        "cmd.enqueue_random",
        "cmd.pause",
        "cmd.resume",
        "cmd.skip",
        "cmd.stop",
        "cmd.get_snapshot",
        "cmd.get_history",
        "cmd.get_most_played",
        "cmd.search_tracks",
        "cmd.seek",
        "cmd.reorder_queue",
    ]:
        assert command in source


def test_frontend_handles_required_relay_messages():
    source = APP_JS.read_text(encoding="utf-8")
    for message_type in [
        "welcome",
        "snapshot",
        "status.updated",
        "now.updated",
        "queue.updated",
        "history.snapshot",
        "most_played.snapshot",
        "track_search.snapshot",
        "ack",
    ]:
        assert message_type in source


def test_index_has_phase6_panels():
    html = INDEX_HTML.read_text(encoding="utf-8")
    for element_id in [
        "queuePanel",
        "playerPanel",
        "historyMostPanel",
        "favsPanel",
        "hostBadge",
        "relayBadge",
        "trackSearchBox",
        "trackSearchInput",
        "trackSearchLongTag",
        "trackSearchPanel",
        "trackSearchResults",
        "trackSearchStatus",
        "tabMostPlayed",
        "tabHistory",
        "favs",
    ]:
        assert f'id="{element_id}"' in html


def test_track_search_ui_contract():
    source = APP_JS.read_text(encoding="utf-8")
    html = INDEX_HTML.read_text(encoding="utf-8")

    assert "SEARCH_DEBOUNCE_MS" in source
    assert "SEARCH_RATE_WINDOW_MS" in source
    assert "SEARCH_RATE_MAX" in source
    assert "scheduleTrackSearch" in source
    assert "applySearchSnapshot" in source
    assert "requestId = options.requestId" in source
    assert 'draggable="true" data-url' in source
    assert 'addEventListener("dblclick", enqueueRenderedTrack)' in source
    assert 'inputmode="search"' in html
    assert 'type="search"' not in html
    assert "Search saved tracks or use long:" in html
    assert 'tags: state.search.tags.slice()' in source
    assert 'raw.match(/^\\s*long:(?:\\s+|$)/i)' in source
    assert "LONG_TRACK_SECONDS = 10 * 60" in source
    assert 'tagPart("long")' in source


def test_random_song_ui_contract():
    source = APP_JS.read_text(encoding="utf-8")
    html = INDEX_HTML.read_text(encoding="utf-8")

    assert 'id="btnRandom"' in html
    assert 'id="btnRandomHour"' in html
    assert 'aria-label="Queue a random song"' in html
    assert 'aria-label="Queue one hour of random songs"' in html
    assert 'function enqueueRandom(' in source
    assert '"cmd.enqueue_random"' in source
    assert '"cmd.enqueue_random_hour"' in source


def test_playhead_seek_ui_contract():
    source = APP_JS.read_text(encoding="utf-8")
    html = INDEX_HTML.read_text(encoding="utf-8")

    assert 'id="playheadSeek"' in html
    assert 'type="range"' in html
    assert 'aria-label="Seek playback position"' in html
    assert "wirePlayheadSeek" in source
    assert "seekToPosition" in source
    assert '"cmd.seek",\n      { position: target }' in source
    assert 'kind: "seek"' in source
    assert 'addEventListener("input", updateSeekPreview)' in source
    assert 'addEventListener("pointerup"' in source


def test_playhead_typed_seek_is_discoverable_and_validated():
    source = APP_JS.read_text(encoding="utf-8")
    html = INDEX_HTML.read_text(encoding="utf-8")

    assert 'id="playheadText"' in html
    assert 'title="Click to type a seek time"' in html
    assert 'id="playheadTimeForm"' in html
    assert 'id="playheadTimeInput"' in html
    assert 'placeholder="1:30 or 90s"' in html
    assert "function parseSeekTime(value)" in source
    assert "function wireTypedSeek()" in source
    assert "Use seconds, M:SS, H:MM:SS" in source
    assert "const target = clampPlayheadPosition(parsed);" in source
    assert 'event.key !== "Escape"' in source
    assert 'els.playheadTimeForm.addEventListener("submit", submitTypedSeek)' in source


def test_playhead_uses_host_position_anchor_not_started_at():
    source = APP_JS.read_text(encoding="utf-8")

    assert "getHostPosition" in source
    assert "getPlayheadAnchorSignature" in source
    assert "setPlaybackNowFromHost" in source
    assert "anchorSignature" in source
    assert "anchorUpdatedAt" in source
    assert "positionMs" in source
    assert "positionUpdatedAt" in source
    assert "now?.paused !== false" in source
    assert "startedAt" not in source.split("function syncPlayheadFromState", 1)[1].split("function tickPlayhead", 1)[0]


def test_playhead_does_not_mix_browser_and_host_wall_clocks():
    source = APP_JS.read_text(encoding="utf-8")

    assert "function monotonicNowMs()" in source
    assert "const hostPosition = getHostPosition(now);" in source
    assert "currentUnix - positionUpdatedAt" not in source
    assert "const nowMs = monotonicNowMs();" in source


def test_reconnect_requests_playhead_snapshot_immediately():
    source = APP_JS.read_text(encoding="utf-8")

    assert "function requestPlaybackSnapshot" in source
    assert "newPlayheadSnapshotRequestId" in source
    assert "playhead-reconnect-" in source
    assert '"cmd.get_snapshot"' in source
    assert 'sendRaw({ type: "snapshot", requestId: newPlayheadSnapshotRequestId() })' in source
    assert '{ playbackOnly: true }' in source
    assert 'if (state.snapshotRequest) return state.snapshotRequest;' in source
    assert 'if (state.relay.hostConnected) scheduleFreshPlaybackStateRequests();' in source


def test_relay_update_handlers_accept_payload_wrapped_messages():
    source = APP_JS.read_text(encoding="utf-8")

    assert "getMessageStatus" in source
    assert "getMessageNow" in source
    assert "getMessageQueue" in source
    assert "getMessageItems" in source
    assert 'ownProp(payload, "now")' in source
    assert 'ownProp(p.status, "hostConnected")' in source
    assert 'ownProp(nextStatus, "hostConnected")' in source
    assert "messageLooksLikeNowPayload(payload)" in source
    assert "Array.isArray(payload.queue)" in source
    assert "Array.isArray(payload.items)" in source
    assert 'getMessageItems(message, ["items", "history", "tracks"])' in source
    assert 'getMessageItems(message, ["items", "mostPlayed", "most_played", "tracks"])' in source


def test_enqueue_payload_includes_url_and_query_aliases():
    source = APP_JS.read_text(encoding="utf-8")

    assert '"cmd.enqueue",\n      {' in source
    assert 'kind: "enqueue"' in source
    assert "url: cleaned" in source
    assert "query: cleaned" in source
    assert "clientId: state.profile.clientName" in source


def test_now_playing_metadata_does_not_duplicate_duration():
    source = APP_JS.read_text(encoding="utf-8")

    assert "bits.push(fmtDur(getDuration(now)))" not in source


def test_player_queue_remaining_counter_contract():
    source = APP_JS.read_text(encoding="utf-8")
    html = INDEX_HTML.read_text(encoding="utf-8")

    assert 'id="queueRemaining"' in html
    assert "fmtClockDur" in source
    assert "getQueueRemaining" in source
    assert "updateQueueRemainingUI(el)" in source
    assert "Queue finishes around" in source


def test_queue_reorder_ui_contract():
    source = APP_JS.read_text(encoding="utf-8")

    assert "QUEUE_REORDER_DRAG_MIME" in source
    assert "canReorderQueue" in source
    assert "wireQueueReorderActions" in source
    assert 'data-queue-index="${index}"' in source
    assert 'data-queue-id=' in source
    assert 'class="queue-drag-handle"' in source
    assert 'sourceQueueItemId: queue[from].queueItemId' in source
    assert 'targetQueueItemId: queue[to].queueItemId' in source
    assert 'activeOptimisticOperations("reorder")' in source
    assert 'els.queue.addEventListener("dragstart"' in source
    assert '"ArrowUp", "ArrowDown"' in source


def test_favourites_ui_contract():
    source = APP_JS.read_text(encoding="utf-8")
    html = INDEX_HTML.read_text(encoding="utf-8")

    assert 'id="favsPanel"' in html
    assert 'id="favs"' in html
    assert 'id="tabMostPlayed"' in html
    assert 'id="tabHistory"' in html
    assert "favorite-toggle" in source
    assert "favouriteButtonHtml" in source
    assert "getTrackIdentityKeys" in source
    assert "getUrlIdentityKeys" in source
    assert "data.identityKeys" in source
    assert 'fetch("/api/favourites"' in source
    assert "state.favourites.items" in source


def test_optimistic_ui_contract():
    source = APP_JS.read_text(encoding="utf-8")
    helper = OPTIMISTIC_JS.read_text(encoding="utf-8")
    styles = STYLES_CSS.read_text(encoding="utf-8")
    html = INDEX_HTML.read_text(encoding="utf-8")

    assert '/static/optimistic-state.js?v={{ static_version }}' in html
    assert html.index("optimistic-state.js") < html.index("app.js")
    assert "window.FerginandOptimistic" in source
    assert "OPTIMISTIC_RECONCILE_MS = 7000" in source
    assert 'type === "command.completed"' in source
    assert 'message.payload?.completionExpected' in source
    assert 'requestAnimationFrame(renderFrame)' in source
    assert 'function renderKeyedRows' in source
    assert "queueOptimisticCommand" in source
    assert "reconcileOptimisticOperations" in source
    assert "noteAuthoritativeUpdate" in source
    assert "Could not confirm the change. Showing the latest host state." in source
    assert 'aria-busy="${saving ? "true" : "false"}"' in source
    assert 'aria-busy="true"' in source
    assert "projectPlayback" in helper
    assert "operationMatches" in helper
    assert "projectFavourites" in helper
    assert ".queue-item.optimistic-pending" in styles
    assert ".sync-pending" in styles
    assert "prefers-reduced-motion" in styles


def test_connection_sync_status_uses_fixed_tabular_columns():
    source = APP_JS.read_text(encoding="utf-8")
    styles = STYLES_CSS.read_text(encoding="utf-8")
    html = INDEX_HTML.read_text(encoding="utf-8")

    for element_id in ["connState", "connPrimary", "connClients", "connSync"]:
        assert f'id="{element_id}"' in html
    assert "grid-template-columns:9ch 11ch 20ch" in styles
    assert "font-variant-numeric:tabular-nums" in styles
    assert "setConnectionStatusMessage" in source
    assert 'els.connSync.textContent = state.connected' in source


def test_mutating_relay_commands_use_optimistic_dispatch():
    source = APP_JS.read_text(encoding="utf-8")

    for command in [
        "cmd.enqueue",
        "cmd.enqueue_random",
        "cmd.enqueue_random_hour",
        "cmd.pause",
        "cmd.resume",
        "cmd.skip",
        "cmd.stop",
        "cmd.seek",
        "cmd.reorder_queue",
    ]:
        command_at = source.index(f'"{command}"')
        dispatcher_at = source.rfind("queueOptimisticCommand(", 0, command_at)
        assert dispatcher_at != -1
        assert command_at - dispatcher_at < 120
