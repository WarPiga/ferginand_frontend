// filename: static/app.js
(() => {
  "use strict";

  const PROTOCOL_VERSION = 1;
  const MAX_RENDERED_ITEMS = 100;
  const SEARCH_MIN_QUERY = 2;
  const SEARCH_LIMIT = 24;
  const SEARCH_DEBOUNCE_MS = 240;
  const SEARCH_RATE_WINDOW_MS = 2000;
  const SEARCH_RATE_MAX = 7;
  const LONG_TRACK_SECONDS = 10 * 60;
  const FRONTEND_UPDATE_CHECK_MS = 5 * 60 * 1000;
  const OPTIMISTIC_RECONCILE_MS = 7000;
  const COMPLETION_TIMEOUT_MS = 5 * 60 * 1000;
  const QUEUE_REORDER_DRAG_MIME = "application/x-ferginand-queue-index";
  const optimistic = window.FerginandOptimistic;
  if (!optimistic) throw new Error("Optimistic state helper failed to load");
  const SOURCE_FAVICONS = {
    YT: { name: "YouTube", url: "https://www.youtube.com/favicon.ico" },
    SC: { name: "SoundCloud", url: "https://soundcloud.com/favicon.ico" },
  };
  const $ = (id) => document.getElementById(id);

  const els = {
    relayBadge: $("relayBadge"),
    hostBadge: $("hostBadge"),
    roleBadge: $("roleBadge"),
    connState: $("connState"),
    connPrimary: $("connPrimary"),
    connClients: $("connClients"),
    connSync: $("connSync"),
    lastAck: $("lastAck"),
    btnDisconnect: $("btnDisconnect"),
    q: $("q"),
    btnAdd: $("btnAdd"),
    btnRandom: $("btnRandom"),
    btnRandomHour: $("btnRandomHour"),
    btnPlayPause: $("btnPlayPause"),
    btnSkip: $("btnSkip"),
    btnStop: $("btnStop"),
    btnUpdateFrontend: $("btnUpdateFrontend"),
    btnRestartFrontend: $("btnRestartFrontend"),
    btnShutdownFrontend: $("btnShutdownFrontend"),
    trackSearchBox: $("trackSearchBox"),
    trackSearchInput: $("trackSearchInput"),
    trackSearchLongTag: $("trackSearchLongTag"),
    trackSearchClear: $("trackSearchClear"),
    trackSearchPanel: $("trackSearchPanel"),
    trackSearchResults: $("trackSearchResults"),
    trackSearchStatus: $("trackSearchStatus"),
    queuePanel: $("queuePanel"),
    queue: $("queue"),
    history: $("history"),
    mostPlayed: $("mostPlayed"),
    favs: $("favs"),
    tabMostPlayed: $("tabMostPlayed"),
    tabHistory: $("tabHistory"),
    stateLine: $("stateLine"),
    queueRemaining: $("queueRemaining"),
    nowThumbLarge: $("nowThumbLarge"),
    nowTitle: $("nowTitle"),
    nowSub: $("nowSub"),
    playhead: $("playhead"),
    playheadFill: $("playheadFill"),
    playheadSeek: $("playheadSeek"),
    playheadText: $("playheadText"),
    playheadTimeForm: $("playheadTimeForm"),
    playheadTimeInput: $("playheadTimeInput"),
    playheadTimeCancel: $("playheadTimeCancel"),
    toast: $("toast"),
  };

  const state = {
    ws: null,
    connected: false,
    connectionMessage: "Disconnected",
    manualDisconnect: false,
    connectionSeq: 0,
    reconnectAttempt: 0,
    reconnectTimer: null,
    heartbeatTimer: null,
    playheadTimer: null,
    frontendUpdateTimer: null,
    snapshotRequest: null,
    pending: new Map(),
    profile: {
      relayUrl: "",
      token: "",
      role: "user",
      requestedBy: "web-user",
      clientName: "web-client",
      serverId: "main",
    },
    relay: {
      hostConnected: false,
      hostReady: false,
      connectedUsers: 0,
    },
    playback: {
      status: { state: "offline", hostConnected: false, voiceConnected: false },
      now: null,
      queue: [],
      history: [],
      mostPlayed: [],
    },
    optimistic: {
      operations: [],
      deadlines: new Map(),
      syncTimer: null,
      lanes: new Map(),
      serverRevision: { status: 0, now: 0, queue: 0, history: 0 },
    },
    favourites: {
      items: [],
      keys: new Set(),
      writeQueue: Promise.resolve(),
      writeVersion: 0,
    },
    view: {
      historyMostTab: "most",
    },
    reorder: {
      dragFromIndex: null,
      dragItemId: "",
    },
    search: {
      query: "",
      items: [],
      hasMore: false,
      requestOffset: 0,
      loading: false,
      visible: false,
      activeRequestId: "",
      debounceTimer: null,
      sentAt: [],
      error: "",
      tags: [],
    },
    randomPending: false,
    queueInputVersion: 0,
    frontend: {
      checkingUpdate: false,
      updateAvailable: false,
      updateError: "",
      ahead: 0,
      behind: 0,
      localSha: "",
      remoteSha: "",
    },
    page: {
      visible: document.visibilityState !== "hidden",
      renderFrame: null,
      needsFreshPlaybackState: false,
      needsFrontendUpdateCheck: false,
    },
  };

  const playhead = {
    key: "",
    duration: 0,
    elapsed: 0,
    previewElapsed: 0,
    playing: false,
    seeking: false,
    pointerSeeking: false,
    ignoreNextSeekChange: false,
    lastCommittedSeek: null,
    anchorSignature: "",
    anchorUpdatedAt: 0,
    lastTickMs: 0,
  };
  let favouriteProjection = null;
  const renderedRows = new WeakMap();
  const renderedTracks = new WeakMap();
  let renderedNow = null;
  const listInputs = new WeakMap();
  const renderedThumbnails = new WeakMap();
  const renderedContent = new WeakMap();
  const queueDurations = new WeakMap();

  function activeOptimisticOperations(kind = "") {
    return state.optimistic.operations.filter((op) => !op.cancelled && (!kind || op.kind === kind));
  }

  function getProjectedPlayback() {
    return optimistic.projectPlayback(
      state.playback,
      activeOptimisticOperations().filter((op) => op.kind !== "favourite")
    );
  }

  function getProjectedFavourites() {
    const operations = activeOptimisticOperations("favourite");
    if (favouriteProjection?.items === state.favourites.items &&
        operations.length === favouriteProjection.operations.length &&
        operations.every((op, index) => op === favouriteProjection.operations[index])) {
      return favouriteProjection.value;
    }
    const value = optimistic.projectFavourites(
      { items: state.favourites.items, keys: state.favourites.keys },
      operations,
      getTrackIdentityKeys
    );
    favouriteProjection = { items: state.favourites.items, operations, value };
    return value;
  }

  function clearOptimisticDeadline(operationId) {
    const timer = state.optimistic.deadlines.get(operationId);
    if (timer) clearTimeout(timer);
    state.optimistic.deadlines.delete(operationId);
  }

  function removeOptimisticOperation(operationId, options = {}) {
    const before = state.optimistic.operations.length;
    state.optimistic.operations = state.optimistic.operations.filter((op) => op.id !== operationId);
    clearOptimisticDeadline(operationId);
    if (before !== state.optimistic.operations.length && options.render !== false) renderAll();
  }

  function addOptimisticOperation(operation) {
    const generatedId = operation.id || operation.requestId || newRequestId();
    const op = {
      id: generatedId,
      requestId: operation.requestId || generatedId,
      createdAt: monotonicNowMs(),
      acked: false,
      sent: false,
      cancelled: false,
      ...operation,
    };
    state.optimistic.operations = [...state.optimistic.operations, op];
    renderAll();
    return op;
  }

  function cancelUnsentOptimisticOperations(predicate) {
    const cancelledIds = [];
    state.optimistic.operations.forEach((op) => {
      if (!op.sent && !op.acked && predicate(op)) {
        op.cancelled = true;
        cancelledIds.push(op.id);
      }
    });
    cancelledIds.forEach((id) => removeOptimisticOperation(id, { render: false }));
    if (cancelledIds.length) renderAll();
  }

  function playbackStructureSignature(playback = state.playback) {
    const identity = (track) => getTrackIdentityKeys(track)[0] || getTrackKey(track) || "";
    return JSON.stringify({
      now: identity(playback.now),
      queue: (playback.queue || []).map(identity),
    });
  }

  function operationHasServerChange(op) {
    if (op.kind === "enqueue" && !op.expectedTrackKeys?.length && op.baselineStructure) {
      return playbackStructureSignature() !== op.baselineStructure;
    }
    const baseline = op.baselineRevision || {};
    const current = state.optimistic.serverRevision;
    const domains = op.reconcileDomains || [];
    return domains.some((domain) => Number(current[domain] || 0) > Number(baseline[domain] || 0));
  }

  function reconcileOptimisticOperations() {
    const operations = state.optimistic.operations;
    const removeIds = new Set();

    operations.forEach((op) => {
      if (op.kind !== "favourite") op.effectObserved = false;
    });

    operations.forEach((op, index) => {
      if (op.kind === "favourite" || removeIds.has(op.id) || !op.sent) return;
      op.serverChanged = operationHasServerChange(op);
      if (op.kind === "enqueue" && !op.acked) return;
      if (!op.serverChanged && !op.acked) return;
      if (!optimistic.operationMatches(op, state.playback, getTrackIdentityKeys)) return;
      op.effectObserved = true;
      if (op.sequentialLane && op.lane) {
        operations.slice(0, index).forEach((earlier) => {
          if (earlier.lane === op.lane) earlier.effectObserved = true;
        });
      }
      if (op.acked) {
        removeIds.add(op.id);
        if (op.sequentialLane && op.lane) {
          operations.slice(0, index).forEach((earlier) => {
            if (earlier.acked && earlier.lane === op.lane) removeIds.add(earlier.id);
          });
        }
      }
    });

    if (!removeIds.size) return false;
    removeIds.forEach((id) => {
      clearOptimisticDeadline(id);
      state.optimistic.operations = state.optimistic.operations.filter((op) => op.id !== id);
    });
    return true;
  }

  function noteAuthoritativeUpdate(...domains) {
    domains.forEach((domain) => {
      state.optimistic.serverRevision[domain] = Number(state.optimistic.serverRevision[domain] || 0) + 1;
    });
    reconcileOptimisticOperations();
  }

  function scheduleOptimisticSync() {
    if (state.optimistic.syncTimer !== null) return;
    state.optimistic.syncTimer = setTimeout(() => {
      state.optimistic.syncTimer = null;
      if (state.relay.hostConnected) requestPlaybackSnapshot();
    }, 750);
  }

  function acknowledgeOptimisticOperation(operation, ack) {
    if (!state.optimistic.operations.includes(operation) || operation.cancelled) return;
    operation.acked = true;
    operation.ack = ack;
    if (operation.kind === "enqueue" && (ack?.type === "command.completed" || ack?.payload?.queued)) {
      const { queueItemId, randomHour } = ack.payload || {};
      const found = queueItemId && [state.playback.now, ...state.playback.queue].some((track) => track?.queueItemId === queueItemId);
      const queueChanged = state.optimistic.serverRevision.queue > operation.baselineRevision.queue;
      removeOptimisticOperation(operation.id);
      if (!found && !(randomHour && queueChanged)) scheduleOptimisticSync();
      return;
    }
    if (reconcileOptimisticOperations()) renderAll();
    if (!state.optimistic.operations.includes(operation)) return;

    scheduleOptimisticSync();
    const deadline = setTimeout(() => {
      if (!state.optimistic.operations.includes(operation)) return;
      const matched = optimistic.operationMatches(
        { ...operation, serverChanged: operationHasServerChange(operation) },
        state.playback,
        getTrackIdentityKeys
      );
      removeOptimisticOperation(operation.id);
      if (!matched) {
        scheduleOptimisticSync();
        toast("Could not confirm the change. Showing the latest host state.", false);
      }
    }, ack?.payload?.deferred ? COMPLETION_TIMEOUT_MS : OPTIMISTIC_RECONCILE_MS);
    state.optimistic.deadlines.set(operation.id, deadline);
  }

  function failOptimisticOperation(operation, error, fallbackMessage) {
    if (!state.optimistic.operations.includes(operation)) return;
    removeOptimisticOperation(operation.id);
    restoreQueueInput(operation);
    scheduleOptimisticSync();
    toast(error?.message || fallbackMessage || "Change could not be synced.", false);
  }

  function queueOptimisticCommand(type, payload, operation, options = {}) {
    if (!canUseHost()) {
      toast("Connect to the host to make changes.", false);
      return Promise.resolve(null);
    }
    const op = addOptimisticOperation(operation);
    const lane = options.lane || "";
    const previous = lane ? state.optimistic.lanes.get(lane) : null;
    const run = (previous || Promise.resolve()).catch(() => {}).then(async () => {
      if (op.cancelled || !state.optimistic.operations.includes(op)) return null;
      op.baselineRevision = { ...state.optimistic.serverRevision };
      if (op.dynamicQueue) {
        const earlier = activeOptimisticOperations();
        const playback = optimistic.projectPlayback(state.playback, earlier.slice(0, earlier.indexOf(op)));
        const next = playback.queue[0];
        op.expectedNowKeys = getTrackIdentityKeys(next);
        op.expectedNowQueueItemId = next?.queueItemId;
        op.expectedQueueKeys = playback.queue.slice(1).map(queueMatchKey);
      }
      op.sent = true;
      try {
        const ack = await sendCommand(type, payload, {
          requestId: op.requestId,
          toastAck: false,
          timeoutMs: options.timeoutMs,
          onAccepted: () => {
            if (op.kind === "enqueue" && op.label === "Adding…") op.label = "Waiting for playback…";
            renderAll();
          },
        });
        acknowledgeOptimisticOperation(op, ack);
        return ack;
      } catch (err) {
        failOptimisticOperation(op, err, options.errorMessage);
        return null;
      }
    });

    if (lane) {
      state.optimistic.lanes.set(lane, run);
      run.finally(() => {
        if (state.optimistic.lanes.get(lane) === run) state.optimistic.lanes.delete(lane);
      });
    }
    return run;
  }

  function clearOptimisticState(options = {}) {
    const preserveFavourites = !!options.preserveFavourites;
    const kept = preserveFavourites
      ? state.optimistic.operations.filter((op) => op.kind === "favourite")
      : [];
    const removed = state.optimistic.operations.filter((op) => !kept.includes(op));
    for (const op of removed.slice().reverse()) {
      op.cancelled = true;
      restoreQueueInput(op);
    }
    if (removed.some((op) => op.sent)) toast("Connection lost before changes could be confirmed.", false);
    state.optimistic.operations = kept;
    state.optimistic.deadlines.forEach((timer) => clearTimeout(timer));
    state.optimistic.deadlines.clear();
    clearTimeout(state.optimistic.syncTimer);
    state.optimistic.syncTimer = null;
    state.optimistic.lanes.clear();
  }

  function monotonicNowMs() {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function fmtDur(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return (h ? `${h}:` : "") + String(m).padStart(2, "0") + ":" + String(sec).padStart(2, "0");
  }

  function fmtClockDur(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  }

  function fmtDate(unix) {
    const n = Number(unix || 0);
    if (!Number.isFinite(n) || n <= 0) return "";
    return new Date(n * 1000).toLocaleString();
  }

  function newRequestId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `req_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  }

  function newPlayheadSnapshotRequestId() {
    return `playhead-reconnect-${newRequestId()}`;
  }

  function getTrackUrl(t) {
    const url = String(t?.url || t?.webpage_url || t?.webpageUrl || t?.original_url || t?.originalUrl || "").trim();
    return /^https?:\/\//i.test(url) ? url : "";
  }

  function getTrackTitle(t) {
    return String(t?.title || t?.name || "Track");
  }

  function getRequestedBy(t) {
    return String(t?.requestedBy || t?.requested_by || t?.who || "web");
  }

  function getTrackSourceLabel(t) {
    const raw = String(
      t?.source ||
      t?.provider ||
      t?.platform ||
      t?.extractor ||
      t?.sourceType ||
      t?.source_type ||
      ""
    ).toLowerCase();

    const url = getTrackUrl(t).toLowerCase();

    if (
      raw.includes("youtube") ||
      raw === "yt" ||
      url.includes("youtube.com") ||
      url.includes("youtu.be") ||
      url.startsWith("y:")
    ) {
      return "YT";
    }

    if (
      raw.includes("soundcloud") ||
      raw === "sc" ||
      url.includes("soundcloud.com") ||
      url.startsWith("s:")
    ) {
      return "SC";
    }

    return "";
  }

  function sourcePart(label) {
    return label ? { sourceLabel: label } : "";
  }

  function tagPart(label) {
    return label ? { tagLabel: label } : "";
  }

  function tagBadgeHtml(label) {
    return `<span class="track-tag">${escapeHtml(label)}</span>`;
  }

  function sourceBadgeHtml(label) {
    const info = SOURCE_FAVICONS[label];
    if (!info) return escapeHtml(label);

    return `<span class="source-mark" title="${escapeHtml(info.name)}">
      <img src="${escapeHtml(info.url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">
    </span>`;
  }

  function metaHtml(parts) {
    return parts
      .filter(Boolean)
      .map((part) => {
        if (part?.sourceLabel) return sourceBadgeHtml(part.sourceLabel);
        if (part?.tagLabel) return tagBadgeHtml(part.tagLabel);
        return escapeHtml(part);
      })
      .join('<span class="meta-sep"> • </span>');
  }

  function secondsFromTimestamp(value) {
    if (value === null || value === undefined || value === "") return 0;
    if (typeof value === "string" && Number.isNaN(Number(value))) {
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed / 1000 : 0;
    }

    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n > 100000000000 ? n / 1000 : n;
  }

  function getDuration(t) {
    const durationMs = Number(t?.durationMs ?? t?.lengthMs);
    if (Number.isFinite(durationMs) && durationMs > 0) return durationMs / 1000;
    return Number(t?.duration || t?.durationSeconds || 0) || 0;
  }

  function getHostPosition(t) {
    const positionMs = Number(t?.positionMs);
    if (Number.isFinite(positionMs) && positionMs >= 0) return positionMs / 1000;

    const position = Number(t?.position ?? t?.positionSeconds ?? 0);
    return Number.isFinite(position) && position >= 0 ? position : 0;
  }

  function getPositionUpdatedAt(t) {
    return secondsFromTimestamp(t?.positionUpdatedAt ?? t?.position_updated_at ?? t?.updatedAt ?? t?.updated_at);
  }

  function getPlayheadAnchorSignature(t, key) {
    if (!t) return "";
    return [
      key,
      t?.positionMs ?? "",
      t?.position ?? t?.positionSeconds ?? "",
      t?.positionUpdatedAt ?? t?.position_updated_at ?? t?.updatedAt ?? t?.updated_at ?? "",
      t?.paused === false ? "playing" : "paused",
    ].join("|");
  }

  function getPlayCount(t) {
    return Number(t?.play_count ?? t?.playCount ?? 0) || 0;
  }

  function getTrackKey(t) {
    return String(t?.itemId || t?.trackId || t?.track_id || t?.id || t?.sourceId || t?.source_id || getTrackUrl(t) || getTrackTitle(t));
  }

  function normaliseIdentityText(value) {
    return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  }

  function getUrlIdentityKeys(value) {
    const raw = String(value || "").trim();
    if (!raw) return [];

    try {
      const url = new URL(raw);
      url.hash = "";
      url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
      for (const key of Array.from(url.searchParams.keys())) {
        if (["fbclid", "gclid", "si"].includes(key.toLowerCase()) || key.toLowerCase().startsWith("utm_")) {
          url.searchParams.delete(key);
        }
      }
      url.searchParams.sort();
      url.pathname = url.pathname.replace(/\/$/, "") || "/";

      const keys = [`url:${url.toString()}`];
      const youtubeId = extractYouTubeId(raw);
      if (youtubeId) keys.push(`youtube:${youtubeId}`);
      if (url.hostname === "soundcloud.com" || url.hostname.endsWith(".soundcloud.com")) {
        keys.push(`soundcloud:${url.pathname.toLowerCase()}`);
      }
      return keys;
    } catch (_) {
      return [`url:${raw}`];
    }
  }

  function getTrackIdentityKeys(t) {
    const keys = [];
    for (const field of [
      "itemId",
      "trackId",
      "track_id",
      "id",
      "sourceId",
      "source_id",
    ]) {
      const value = String(t?.[field] || "").trim();
      if (value) keys.push(`id:${value}`);
    }

    for (const field of [
      "url",
      "webpage_url",
      "webpageUrl",
      "original_url",
      "originalUrl",
    ]) {
      keys.push(...getUrlIdentityKeys(t?.[field]));
    }

    const title = normaliseIdentityText(t?.title || t?.name);
    const artist = normaliseIdentityText(t?.uploader || t?.artist || t?.channel);
    if (title && artist) keys.push(`meta:${title}|${artist}`);
    else if (title && !keys.length) keys.push(`meta:${title}|`);
    return Array.from(new Set(keys));
  }

  function getFavouriteKey(t) {
    return getTrackIdentityKeys(t)[0] || "";
  }

  function isFavourited(track) {
    const projected = getProjectedFavourites();
    return getTrackIdentityKeys(track).some((key) => projected.keys.has(key));
  }

  function favouriteButtonHtml(track, mode, index = 0) {
    const identities = getTrackIdentityKeys(track);
    if (!identities.length) return "";
    const active = identities.some((key) => getProjectedFavourites().keys.has(key));
    const saving = activeOptimisticOperations("favourite")
      .some((op) => identities.some((identity) => op.identityKeys?.includes(identity)));
    const label = active ? "Remove from favourites" : "Add to favourites";
    return `<button
      class="favorite-toggle${active ? " active" : ""}"
      type="button"
      data-favourite-mode="${escapeHtml(mode)}"
      data-favourite-index="${index}"
      aria-label="${label}"
      aria-pressed="${active ? "true" : "false"}"
      title="${label}"
      aria-busy="${saving ? "true" : "false"}"
    >${active ? "&#9829;" : "&#9825;"}</button>`;
  }

  function extractYouTubeId(url) {
    try {
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      if (host === "youtu.be") return u.pathname.replace(/^\//, "").split("/")[0] || "";
      if (host.includes("youtube.com")) {
        const v = u.searchParams.get("v");
        if (v) return v;
        const shorts = u.pathname.match(/\/shorts\/([^/?#]+)/i);
        if (shorts) return shorts[1];
        const embed = u.pathname.match(/\/embed\/([^/?#]+)/i);
        if (embed) return embed[1];
        const live = u.pathname.match(/\/live\/([^/?#]+)/i);
        if (live) return live[1];
      }
    } catch (_) {}
    return "";
  }

  function getSourceLabel(t) {
    const explicit = String(t?.source || t?.platform || t?.extractor || "").toLowerCase();
    if (explicit.includes("soundcloud")) return "SC";
    if (explicit.includes("youtube") || explicit === "yt") return "YT";

    const url = getTrackUrl(t);
    if (!url) return "";

    try {
      const host = new URL(url).hostname.toLowerCase();
      if (host.includes("soundcloud.com")) return "SC";
      if (host.includes("youtube.com") || host.includes("youtu.be") || host.includes("music.youtube.com")) return "YT";
    } catch (_) {}

    return "";
  }

  function getThumb(t) {
    const direct = t?.thumbnail || t?.thumb || t?.artwork_url || t?.artworkUrl || "";
    if (direct) return direct;
    const ytid = extractYouTubeId(getTrackUrl(t));
    return ytid ? `https://i.ytimg.com/vi/${encodeURIComponent(ytid)}/mqdefault.jpg` : "";
  }

  function setBadge(el, ok, textOk, textNo) {
    if (!el) return;
    el.textContent = ok ? textOk : textNo;
    el.className = `badge ${ok ? "ok" : "no"}`;
  }

  function toast(message, ok = true) {
    if (!els.toast) return;
    els.toast.textContent = message;
    els.toast.className = `toast ${ok ? "ok" : "err"}`;
    els.toast.hidden = false;
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => { els.toast.hidden = true; }, 4200);
  }

  function getActiveProfile() {
    return {
      relayUrl: state.profile.relayUrl || "",
      token: state.profile.token || "",
      role: state.profile.role || "user",
      requestedBy: state.profile.requestedBy || "web-user",
      clientName: state.profile.clientName || state.profile.requestedBy || "web-client",
      serverId: state.profile.serverId || "main",
      autoConnect: state.profile.autoConnect !== false,
    };
  }

  function buildWsUrl(profile) {
    const base = profile.relayUrl;
    const url = new URL(base);
    url.searchParams.set("role", profile.role);
    url.searchParams.set("token", profile.token);
    url.searchParams.set("serverId", profile.serverId || "main");
    url.searchParams.set("clientName", profile.clientName || "web-client");
    return url.toString();
  }

  function canUseHost() {
    return state.connected && state.relay.hostConnected && state.relay.hostReady;
  }

  function setControlsEnabled() {
    const canUse = canUseHost();
    const isAdmin = state.profile.role === "admin";
    [
      els.q,
      els.btnAdd,
      els.btnRandom,
      els.btnRandomHour,
      els.btnPlayPause,
      els.btnSkip,
    ].forEach((el) => {
      if (el) el.disabled = !canUse;
    });
    if (els.btnRandom) els.btnRandom.disabled = !canUse || state.randomPending;
    if (els.btnRandomHour) els.btnRandomHour.disabled = !canUse || state.randomPending;
    if (els.btnStop) els.btnStop.disabled = !canUse || !isAdmin;
    const enqueuePending = activeOptimisticOperations("enqueue").length > 0;
    if (els.btnAdd) els.btnAdd.setAttribute("aria-busy", enqueuePending ? "true" : "false");
    if (els.btnRandom) els.btnRandom.setAttribute("aria-busy", state.randomPending === "song" ? "true" : "false");
    if (els.btnRandomHour) els.btnRandomHour.setAttribute("aria-busy", state.randomPending === "hour" ? "true" : "false");
  }

  function renderConnection() {
    setBadge(els.relayBadge, state.connected, "Relay online", "Relay offline");
    setBadge(els.hostBadge, !!state.relay.hostConnected, "Host online", "Host offline");
    if (els.roleBadge) {
      els.roleBadge.textContent = state.profile.role || "user";
      els.roleBadge.className = "badge neutral";
    }
    if (els.connState && els.connPrimary && els.connClients && els.connSync) {
      const pending = activeOptimisticOperations().length;
      els.connState.classList.toggle("is-message", !state.connected);
      els.connPrimary.textContent = state.connected ? "Connected" : state.connectionMessage;
      els.connClients.textContent = state.connected
        ? `${state.relay.connectedUsers} client${state.relay.connectedUsers === 1 ? "" : "s"}`
        : "";
      els.connSync.textContent = state.connected
        ? pending ? `Syncing ${pending} change${pending === 1 ? "" : "s"}` : canUseHost() ? "Synced" : ""
        : "";
    }
    setControlsEnabled();
  }

  function setConnectionStatusMessage(message) {
    state.connectionMessage = message;
    renderAll();
  }

  function clampPlayheadPosition(value, duration = playhead.duration) {
    const dur = Math.max(0, Number(duration) || 0);
    return Math.max(0, Math.min(dur || Number.MAX_SAFE_INTEGER, Number(value) || 0));
  }

  function canSeekPlayback(duration = playhead.duration) {
    const playback = getProjectedPlayback();
    return canUseHost() && isAdmin() &&
      !!playback.now &&
      Number(duration) > 0;
  }

  function setPlayheadUI(elapsed, duration) {
    const dur = Math.max(0, Number(duration) || 0);
    const displayElapsed = playhead.seeking ? playhead.previewElapsed : elapsed;
    const el = clampPlayheadPosition(displayElapsed, dur);
    const canSeek = canSeekPlayback(dur);
    if (els.playheadFill) els.playheadFill.style.width = dur > 0 ? `${(el / dur) * 100}%` : "0%";
    if (els.playheadText) {
      els.playheadText.textContent = dur > 0 ? `${fmtDur(el)} / ${fmtDur(dur)}` : "";
      els.playheadText.disabled = !canSeek;
      els.playheadText.title = canSeek ? "Click to type a seek time" : "Load a track to seek";
    }
    if (!canSeek && els.playheadTimeForm && !els.playheadTimeForm.hidden) closeTypedSeek();
    updateQueueRemainingUI(el);
    if (els.playhead) {
      els.playhead.classList.toggle("seek-disabled", !canSeek);
      els.playhead.title = canSeek ? "Drag to seek" : "Seek is available while a track is loaded";
    }
    if (els.playheadSeek) {
      const max = dur > 0 ? Math.max(1, Math.round(dur)) : 0;
      els.playheadSeek.max = String(max);
      els.playheadSeek.value = String(Math.round(clampPlayheadPosition(el, max)));
      els.playheadSeek.disabled = !canSeek;
      els.playheadSeek.setAttribute("aria-valuemax", String(max));
      els.playheadSeek.setAttribute("aria-valuenow", String(Math.round(el)));
      els.playheadSeek.setAttribute("aria-valuetext", dur > 0 ? `${fmtDur(el)} of ${fmtDur(dur)}` : "No track loaded");
    }
  }

  function getQueueRemaining(elapsed = playhead.elapsed) {
    let seconds = 0;
    let hasUnknownDuration = false;
    const playback = getProjectedPlayback();
    const now = playback.now;

    if (now) {
      const duration = getDuration(now);
      if (duration > 0) {
        seconds += Math.max(0, duration - clampPlayheadPosition(elapsed, duration));
      } else {
        hasUnknownDuration = true;
      }
    }

    const queue = playback.queue;
    let queued = queueDurations.get(queue);
    if (!queued) {
      queued = { seconds: 0, hasUnknownDuration: false };
      for (const track of queue) {
        const duration = getDuration(track);
        if (duration > 0) queued.seconds += duration;
        else queued.hasUnknownDuration = true;
      }
      queueDurations.set(queue, queued);
    }
    seconds += queued.seconds;
    hasUnknownDuration ||= queued.hasUnknownDuration;

    return { seconds, hasUnknownDuration };
  }

  function updateQueueRemainingUI(elapsed = playhead.elapsed) {
    if (!els.queueRemaining) return;

    const { seconds, hasUnknownDuration } = getQueueRemaining(elapsed);
    const suffix = hasUnknownDuration ? "+" : "";
    els.queueRemaining.textContent = `Queue: ${fmtClockDur(seconds)}${suffix}`;

    if (seconds <= 0 && !hasUnknownDuration) {
      els.queueRemaining.title = "Queue is empty.";
      return;
    }

    const finishAt = new Date(Date.now() + Math.max(0, seconds) * 1000).toLocaleString();
    const stateName = String(getProjectedPlayback().status?.state || "").toLowerCase();
    const timingPrefix = stateName === "playing"
      ? "Queue finishes around"
      : "If playback starts now, queue finishes around";
    const unknownNote = hasUnknownDuration ? " Known total only; at least one track has no duration." : "";
    els.queueRemaining.title = `${timingPrefix} ${finishAt}.${unknownNote}`;
  }

  function syncPlayheadFromState() {
    const now = getProjectedPlayback().now;
    const key = now?.queueItemId || getTrackKey(now);
    const duration = getDuration(now);
    const paused = now?.paused !== false;
    const playing = canUseHost() && !!now && !paused;
    const hostPosition = getHostPosition(now);
    const positionUpdatedAt = getPositionUpdatedAt(now);
    const nowMs = monotonicNowMs();

    playhead.duration = duration;
    playhead.playing = playing;
    playhead.lastTickMs = nowMs;

    if (!now) {
      playhead.key = "";
      playhead.elapsed = 0;
      playhead.previewElapsed = 0;
      playhead.seeking = false;
      playhead.pointerSeeking = false;
      playhead.anchorSignature = "";
      playhead.anchorUpdatedAt = 0;
      setPlayheadUI(0, 0);
      return;
    }

    const anchorSignature = getPlayheadAnchorSignature(now, key);
    const hasNewHostAnchor = anchorSignature !== playhead.anchorSignature;
    // The host timestamp is useful for ordering anchors, but it is not safe for
    // calculating elapsed time: the browser and playback host can have clocks
    // that differ by many seconds. Anchor at receipt and advance locally using
    // the monotonic clock instead.
    const previewingPlayState = activeOptimisticOperations("set-playing").some((op) => !op.effectObserved);
    const computedElapsed = previewingPlayState && now !== state.playback.now && key === playhead.key &&
      !activeOptimisticOperations("seek").some((op) => !op.effectObserved) ? playhead.elapsed : hostPosition;

    if (key !== playhead.key) {
      playhead.key = key;
      playhead.anchorSignature = anchorSignature;
      playhead.anchorUpdatedAt = positionUpdatedAt;
      playhead.elapsed = computedElapsed;
      playhead.previewElapsed = computedElapsed;
      playhead.seeking = false;
      playhead.pointerSeeking = false;
    } else if (hasNewHostAnchor && (
      !playing ||
      positionUpdatedAt <= 0 ||
      playhead.anchorUpdatedAt <= 0 ||
      positionUpdatedAt >= playhead.anchorUpdatedAt
    )) {
      playhead.anchorSignature = anchorSignature;
      playhead.anchorUpdatedAt = positionUpdatedAt;
      playhead.elapsed = computedElapsed;
      if (!playhead.seeking) playhead.previewElapsed = computedElapsed;
    }

    setPlayheadUI(playhead.elapsed, playhead.duration);
  }

  function tickPlayhead() {
    const nowMs = monotonicNowMs();
    if (!playhead.playing) return;
    const dt = Math.max(0, (nowMs - playhead.lastTickMs) / 1000);
    playhead.elapsed += dt;
    if (playhead.duration > 0) playhead.elapsed = Math.min(playhead.elapsed, playhead.duration);
    playhead.lastTickMs = nowMs;
    setPlayheadUI(playhead.elapsed, playhead.duration);
  }

  function getPlaceholderThumbnail() {
    return els.nowThumbLarge?.dataset?.placeholderThumbnail || "/static/ferg.png";
  }

  function setThumbImage(container, url, isPlaceholder = false) {
    if (!container) return;
    if (renderedThumbnails.get(container) === url) return;
    renderedThumbnails.set(container, url);

    container.innerHTML = "";
    container.textContent = "";
    container.style.backgroundImage = "";
    container.classList.toggle("placeholder", isPlaceholder);

    const img = document.createElement("img");
    img.alt = "";
    img.loading = "eager";
    img.decoding = "async";
    img.onerror = () => {
      const placeholder = getPlaceholderThumbnail();
      if (img.getAttribute("src") !== placeholder) {
        img.src = placeholder;
        container.classList.add("placeholder");
      }
    };
    img.src = url;

    container.appendChild(img);
  }

  function renderThumb(container, track) {
    if (!container) return;

    const placeholder = getPlaceholderThumbnail();
    const thumb = getThumb(track);
    setThumbImage(container, thumb || placeholder, !thumb);
  }

  function renderPlayer(playback) {
    const now = playback.now;
    renderedNow = now;
    const statusName = String(playback.status?.state || (state.connected ? "idle" : "offline"));
    const playbackOps = activeOptimisticOperations();
    const playerPending = playbackOps.some((op) => ["set-playing", "seek", "skip", "stop"].includes(op.kind));
    if (els.stateLine) els.stateLine.textContent = `State: ${statusName}${playerPending ? " • syncing" : ""}`;

    if (!now) {
      renderContent(els.nowTitle, "Nothing playing");
      renderContent(els.nowSub, "");
      renderThumb(els.nowThumbLarge, null);
      syncPlayheadFromState();
    } else {
      if (els.nowTitle) {
        const title = getTrackTitle(now);
        const url = getTrackUrl(now);
        const titleHtml = url
          ? `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(title)}</a>`
          : escapeHtml(title);
        renderContent(els.nowTitle, `<span class="title-text">${titleHtml}</span>${favouriteButtonHtml(now, "now", 0)}`);
      }
      const bits = [];
      const source = getSourceLabel(now);
      if (source) bits.push(sourcePart(source));
      if (now.uploader) bits.push(String(now.uploader));
      const requestedBy = getRequestedBy(now);
      if (requestedBy && !["web", "web-user"].includes(requestedBy.toLowerCase())) bits.push(requestedBy);
      renderContent(els.nowSub, metaHtml(bits));
      renderThumb(els.nowThumbLarge, now);
      syncPlayheadFromState();
    }

    if (els.btnPlayPause) {
      const pending = playbackOps.some((op) => op.kind === "set-playing");
      els.btnPlayPause.textContent = statusName.toLowerCase() === "playing" ? "⏸" : "▶";
      els.btnPlayPause.classList.toggle("sync-pending", pending);
      els.btnPlayPause.setAttribute("aria-busy", pending ? "true" : "false");
    }
    [[els.btnSkip, "skip"], [els.btnStop, "stop"], [els.playhead, "seek"]].forEach(([el, kind]) => {
      if (!el) return;
      const pending = playbackOps.some((op) => op.kind === kind);
      el.classList.toggle("sync-pending", pending);
      el.setAttribute("aria-busy", pending ? "true" : "false");
    });
  }

  function itemMeta(track, mode) {
    const bits = [];

    const source = getTrackSourceLabel(track);
    if (source) bits.push(sourcePart(source));

    if (track.uploader) bits.push(String(track.uploader));
    if (getDuration(track)) bits.push(fmtDur(getDuration(track)));
    if (getDuration(track) >= LONG_TRACK_SECONDS) bits.push(tagPart("long"));

    // History intentionally does not show:
    // - who added it
    // - played datetime
    // - completion / skipped / stopped status
    if (mode === "history") {
      return metaHtml(bits);
    }

    // Most played intentionally does not show:
    // - who added it
    // - last played datetime
    if (mode === "most") {
      bits.push(`${getPlayCount(track)} play(s)`);
    }

    return metaHtml(bits);
  }

  function searchMeta(track) {
    const bits = [];
    const source = getTrackSourceLabel(track);
    const uploader = track?.uploader || track?.artist || track?.channel || "";

    if (source) bits.push(sourcePart(source));
    if (uploader) bits.push(String(uploader));
    if (getDuration(track)) bits.push(fmtDur(getDuration(track)));
    if (getDuration(track) >= LONG_TRACK_SECONDS) bits.push(tagPart("long"));
    if (getPlayCount(track)) bits.push(`${getPlayCount(track)} play(s)`);

    return metaHtml(bits);
  }

  function renderSearchResult(track, index = 0) {
    const url = getTrackUrl(track);
    const title = getTrackTitle(track);
    const thumb = getThumb(track);
    const draggable = !!url;
    const dragAttrs = draggable
      ? `draggable="true" data-url="${encodeURIComponent(url)}" data-source-mode="search" data-source-index="${index}"`
      : "";
    const thumbHtml = thumb
      ? `<span class="thumb-frame"><img src="${escapeHtml(thumb)}" alt="" loading="lazy" decoding="async"></span>`
      : `<span class="thumb-frame"><span class="thumb-fallback">♪</span></span>`;
    const linkHtml = url
      ? `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(title)}</a>`
      : escapeHtml(title);

    return `
      <div class="queue-item search-result" ${dragAttrs} tabindex="0" title="Drag this track into the Queue panel, or double-click it to queue instantly.">
        ${thumbHtml}
        <div class="item-main">
          <div class="item-title">${linkHtml}</div>
          <div class="meta">${searchMeta(track)}</div>
        </div>
        <div class="item-actions">
          ${favouriteButtonHtml(track, "search", index)}
          ${draggable ? '<span class="drag-pill">Drag</span>' : ''}
        </div>
      </div>`;
  }

  function isAdmin() {
    return state.profile.role === "admin";
  }

  function canReorderQueue() {
    const queue = getProjectedPlayback().queue;
    return isAdmin() &&
      canUseHost() &&
      !activeOptimisticOperations("reorder").length &&
      queue.length > 1 &&
      !queue.some((item) => item.__optimisticPending);
  }

  function rememberServerQueue(queue) {
    const nextQueue = Array.isArray(queue) ? queue : [];
    state.playback.queue = nextQueue;
  }

  function queueMatchKey(track) {
    return track.queueItemId || getTrackIdentityKeys(track)[0] || getTrackKey(track);
  }

  async function reorderQueue(fromIndex, toIndex) {
    const queue = getProjectedPlayback().queue;
    const from = Number(fromIndex);
    const to = Number(toIndex);

    if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return;
    if (!canReorderQueue()) {
      if (!isAdmin()) toast("Only admins can reorder the queue.", false);
      return;
    }
    if (from < 0 || to < 0 || from >= queue.length || to >= queue.length) return;

    state.reorder.dragFromIndex = null;
    const expectedQueue = optimistic.moveQueueItem(queue, from, to);
    const requestId = newRequestId();
    await queueOptimisticCommand(
      "cmd.reorder_queue",
      {
        oldIndex: from, newIndex: to,
        ...(queue[from].queueItemId && { sourceQueueItemId: queue[from].queueItemId }),
        ...(queue[to].queueItemId && { targetQueueItemId: queue[to].queueItemId }),
      },
      {
        id: requestId,
        requestId,
        kind: "reorder",
        fromIndex: from,
        toIndex: to,
        expectedQueueKeys: expectedQueue.map(queueMatchKey),
        reconcileDomains: ["queue"],
        baselineRevision: { ...state.optimistic.serverRevision },
        baselineStructure: playbackStructureSignature(),
      },
      { lane: "queue-reorder", errorMessage: "Queue reorder failed." }
    );
  }

  function getSearchQuery() {
    return String(els.trackSearchInput?.value || "").trim();
  }

  function hasSearchTag(tag) {
    return state.search.tags.includes(tag);
  }

  function hasSearchCriteria() {
    return getSearchQuery().length >= SEARCH_MIN_QUERY || state.search.tags.length > 0;
  }

  function removeSearchTag(tag) {
    state.search.tags = state.search.tags.filter((item) => item !== tag);
    state.search.error = "";
    renderSearchPanel();
    scheduleTrackSearch();
  }

  function consumeSearchTags() {
    if (!els.trackSearchInput) return;
    const raw = String(els.trackSearchInput.value || "");
    const longMatch = raw.match(/^\s*long:(?:\s+|$)/i);
    if (!longMatch) return;

    if (!hasSearchTag("long")) state.search.tags.push("long");
    els.trackSearchInput.value = raw.slice(longMatch[0].length);
  }

  function renderSearchTags() {
    const longActive = hasSearchTag("long");
    if (els.trackSearchLongTag) els.trackSearchLongTag.hidden = !longActive;
    if (els.trackSearchInput) {
      els.trackSearchInput.closest(".search-input-wrap")?.classList.toggle("has-tag", longActive);
      els.trackSearchInput.placeholder = longActive
        ? "Search within long tracks…"
        : "Search saved tracks or use long: …";
    }
  }

  function renderSearchPanel() {
    if (!els.trackSearchInput || !els.trackSearchPanel || !els.trackSearchResults) return;

    const query = getSearchQuery();
    const usable = state.connected && !!state.relay.hostConnected;
    renderSearchTags();
    if (els.trackSearchClear) els.trackSearchClear.hidden = !query && state.search.tags.length === 0;

    if (!state.search.visible) {
      els.trackSearchPanel.hidden = true;
      return;
    }

    els.trackSearchPanel.hidden = false;

    const items = state.search.items;
    const count = `${items.length}${state.search.hasMore ? "+" : ""} result${items.length === 1 ? "" : "s"}`;
    let status = count;
    let empty = "No saved tracks matched that search.";
    if (!usable) {
      status = items.length ? `${count} · offline` : "Host offline";
      empty = "Search resumes when the host is online.";
    } else if (!hasSearchCriteria()) {
      status = `Type at least ${SEARCH_MIN_QUERY} characters`;
      empty = "Search by title or artist, or use long: for tracks at least 10 minutes long.";
    } else if (state.search.error) {
      status = state.search.error;
      empty = state.search.error;
    } else if (state.search.loading) {
      status = items.length ? `${count} · loading more…` : "Searching…";
      empty = "";
    }
    if (els.trackSearchStatus?.textContent !== status) els.trackSearchStatus.textContent = status;
    const footer = usable && items.length && state.search.hasMore && hasSearchTag("long") && !query
      ? `<button type="button" class="search-load-more" data-load-more-search aria-disabled="${state.search.loading}">${state.search.loading ? "Loading…" : "Load more"}</button>`
      : "";
    const inputs = [items, footer, empty, getProjectedFavourites()];
    if (inputs.every((input, index) => input === listInputs.get(els.trackSearchResults)?.[index])) return;
    listInputs.set(els.trackSearchResults, inputs);
    renderKeyedRows(els.trackSearchResults, items, "search", renderSearchResult, empty
      ? `<div class="search-empty">${escapeHtml(empty)}</div>`
      : '<div aria-hidden="true"><div class="search-skeleton"></div><div class="search-skeleton short"></div></div>', footer);
  }

  function resetSearchResults(message = "") {
    state.search.items = [];
    state.search.hasMore = false;
    state.search.requestOffset = 0;
    state.search.loading = false;
    state.search.error = message;
    state.search.activeRequestId = "";
    renderSearchPanel();
  }

  function canSendSearchNow() {
    const now = Date.now();
    state.search.sentAt = state.search.sentAt.filter((ts) => now - ts < SEARCH_RATE_WINDOW_MS);
    if (state.search.sentAt.length >= SEARCH_RATE_MAX) return false;
    state.search.sentAt.push(now);
    return true;
  }

  async function runTrackSearch(offset = 0) {
    const query = getSearchQuery();
    if (offset && (!hasSearchTag("long") || query || state.search.loading || !state.search.hasMore)) return;
    if (!hasSearchCriteria()) {
      resetSearchResults("");
      return;
    }

    if (!state.connected || !state.relay.hostConnected) return;

    if (!canSendSearchNow()) {
      state.search.loading = false;
      state.search.error = "Too many searches. Try again shortly.";
      renderSearchPanel();
      return;
    }

    const requestId = newRequestId();
    state.search.query = query;
    if (!offset) {
      state.search.items = [];
      state.search.hasMore = false;
    }
    state.search.requestOffset = offset;
    state.search.loading = true;
    state.search.visible = true;
    state.search.activeRequestId = requestId;
    state.search.error = "";
    renderSearchPanel();

    try {
      await sendCommand(
        "cmd.search_tracks",
        {
          query,
          tags: state.search.tags.slice(),
          limit: SEARCH_LIMIT,
          offset,
          clientId: state.profile.clientName || state.profile.requestedBy || "web-client",
        },
        { requestId, toastAck: false, timeoutMs: 10000 }
      );
      if (state.search.activeRequestId === requestId) {
        state.search.loading = false;
        renderSearchPanel();
      }
    } catch (err) {
      if (state.search.activeRequestId === requestId) {
        state.search.loading = false;
        state.search.error = err.message || "Search failed.";
        renderSearchPanel();
      }
    }
  }

  function scheduleTrackSearch() {
    if (!els.trackSearchInput) return;

    consumeSearchTags();
    const query = getSearchQuery();
    state.search.visible = true;
    state.search.query = query;
    state.search.items = [];
    state.search.hasMore = false;
    state.search.activeRequestId = "";
    state.search.error = "";
    els.trackSearchResults.scrollTop = 0;

    if (state.search.debounceTimer) clearTimeout(state.search.debounceTimer);

    if (!hasSearchCriteria()) {
      resetSearchResults("");
      return;
    }

    state.search.loading = state.connected && state.relay.hostConnected;
    renderSearchPanel();
    if (state.search.loading) state.search.debounceTimer = setTimeout(runTrackSearch, SEARCH_DEBOUNCE_MS);
  }

  function applySearchSnapshot(message) {
    const requestId = message?.requestId || "";
    const query = String(message?.query || message?.payload?.query || state.search.query || "");

    if (requestId && requestId !== state.search.activeRequestId) return;
    const offset = Number(message?.offset ?? message?.payload?.offset ?? 0);
    if (offset !== state.search.requestOffset) return;

    if (query && query !== getSearchQuery()) {
      return;
    }

    const page = Array.isArray(message?.items)
      ? message.items
      : Array.isArray(message?.payload?.items)
        ? message.payload.items
        : [];
    state.search.items = offset ? state.search.items.concat(page) : page;
    state.search.hasMore = Boolean(message?.hasMore ?? message?.payload?.hasMore);
    state.search.query = query;
    state.search.loading = false;
    state.search.error = "";
    renderSearchPanel();
  }

  function renderItem(track, mode, index, listLength, canMove, reorderPending) {
    const url = getTrackUrl(track);
    const title = getTrackTitle(track);
    const thumb = getThumb(track);
    const isQueue = mode === "queue";
    const itemPending = !!track.__optimisticPending;
    const draggable = !!url && !itemPending && !isQueue;
    const dragAttrs = draggable
      ? `draggable="true" tabindex="0" data-url="${encodeURIComponent(url)}" data-source-mode="${escapeHtml(mode)}" data-source-index="${index}"`
      : "";
    const queueAttrs = isQueue
      ? `data-queue-index="${index}" data-queue-id="${escapeHtml(track.queueItemId || "")}" data-reorderable="${canMove}"`
      : "";
    const queueClass = isQueue
      ? ` queue-row${canMove ? " reorderable" : " reorder-disabled"}${reorderPending ? " reorder-pending" : ""}${itemPending ? " optimistic-pending" : ""}`
      : itemPending ? " optimistic-pending" : "";
    const queueTitle = isQueue
      ? canMove
        ? "Drag the hamburger handle to reorder queued tracks."
        : reorderPending
          ? "Queue reorder is pending."
          : isAdmin()
            ? listLength > 1 ? "Connect to the host to reorder." : ""
            : "Only admins can reorder the queue."
      : "";
    const thumbHtml = thumb
      ? `<span class="thumb-frame"><img src="${escapeHtml(thumb)}" alt="" loading="lazy" decoding="async"></span>`
      : `<span class="thumb-frame"><span class="thumb-fallback">♪</span></span>`;
    const handleHtml = isQueue && isAdmin() && listLength > 1 && !itemPending
      ? `<button class="queue-drag-handle" type="button" draggable="${canMove}" aria-disabled="${!canMove}" aria-label="Move track with the arrow keys or drag to reorder" title="Drag or use the arrow keys to reorder">&#9776;</button>`
      : "";
    return `
      <div class="queue-item${queueClass}" ${dragAttrs} ${queueAttrs} title="${escapeHtml(queueTitle)}" ${itemPending ? 'aria-busy="true"' : ""}>
        ${thumbHtml}
        <div class="item-main">
          <div class="item-title">${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(title)}</a>` : escapeHtml(title)}</div>
          <div class="meta">${itemMeta(track, mode)}${itemPending ? `<span class="sync-label">${escapeHtml(track.__optimisticLabel || "Syncing…")}</span>` : ""}</div>
        </div>
        <div class="item-actions">
          ${itemPending && mode !== "favs" ? "" : favouriteButtonHtml(track, mode, index)}
        </div>
        ${handleHtml}
      </div>`;
  }

  function parseMarkup(html) {
    const template = document.createElement("template");
    template.innerHTML = html.trim();
    return template.content;
  }

  function patchNode(current, fresh) {
    if (current.nodeName !== fresh.nodeName) {
      current.replaceWith(fresh);
      return fresh;
    }
    if (current.nodeType !== Node.ELEMENT_NODE) {
      if (current.nodeValue !== fresh.nodeValue) current.nodeValue = fresh.nodeValue;
      return current;
    }
    if (current.tagName === "IMG" &&
        (current.dataset.failedSource || current.getAttribute("src")) === fresh.getAttribute("src")) return current;
    for (const attr of Array.from(current.attributes)) {
      if (!fresh.hasAttribute(attr.name)) current.removeAttribute(attr.name);
    }
    for (const attr of fresh.attributes) {
      if (current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
    }
    patchContent(current, fresh);
    return current;
  }

  function patchContent(container, fresh) {
    const children = Array.from(fresh.childNodes);
    children.forEach((child, index) => {
      const current = container.childNodes[index];
      if (current) patchNode(current, child);
      else container.append(child);
    });
    while (container.childNodes.length > children.length) container.lastChild.remove();
  }

  function renderContent(container, html) {
    if (!container || renderedContent.get(container) === html) return;
    renderedContent.set(container, html);
    patchContent(container, parseMarkup(html));
  }

  function rowKey(item, mode) {
    if (item.__optimisticId) return `pending:${item.__optimisticId}`;
    if (mode === "queue" && item.queueItemId) return `queue:${item.queueItemId}`;
    if (mode === "history" && item.eventId != null) return `event:${item.eventId}`;
    return `${getFavouriteKey(item) || getTrackTitle(item)}|${item.startedAt || item.queuedAt || ""}`;
  }

  function renderKeyedRows(container, items, mode, rowHtml, emptyHtml, footer = "") {
    const previous = renderedRows.get(container) || new Map();
    const rows = new Map();
    const occurrences = new Map();
    function addRow(key, html, track) {
      const existing = previous.get(key);
      const node = existing?.html === html ? existing.node
        : existing ? patchNode(existing.node, parseMarkup(html).firstElementChild)
          : parseMarkup(html).firstElementChild;
      rows.set(key, { node, html });
      if (track) renderedTracks.set(node, track);
    }
    items.forEach((item, index) => {
      const base = rowKey(item, mode);
      const occurrence = (occurrences.get(base) || 0) + 1;
      occurrences.set(base, occurrence);
      addRow(`item:${base}:${occurrence}`, rowHtml(item, index), item);
    });
    if (!items.length && emptyHtml) addRow("empty", emptyHtml);
    if (footer) addRow("footer", footer);

    const focused = container.contains(document.activeElement) ? document.activeElement : null;
    const oldOrder = [...previous.keys()];
    const orderChanged = oldOrder.length !== rows.size || [...rows.keys()].some((key, index) => key !== oldOrder[index]);
    const scrollTop = orderChanged ? container.scrollTop : 0;
    const anchor = scrollTop > 0
      ? Array.from(container.children).find((row) => row.offsetTop + row.offsetHeight > scrollTop) : null;
    const anchorTop = anchor?.offsetTop;
    for (const [key, entry] of previous) {
      if (!rows.has(key)) entry.node.remove();
    }
    let cursor = container.firstElementChild;
    for (const { node } of rows.values()) {
      if (node !== cursor) container.insertBefore(node, cursor);
      cursor = node.nextElementSibling;
    }
    if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
    if (anchor?.isConnected && scrollTop > 0) container.scrollTop = scrollTop + anchor.offsetTop - anchorTop;
    renderedRows.set(container, rows);
  }

  function renderList(el, items, mode, emptyText) {
    if (!el || (mode === "queue" && state.reorder.dragFromIndex !== null)) return;
    const canMove = mode === "queue" && canReorderQueue();
    const pending = mode === "queue" && !!activeOptimisticOperations("reorder").length;
    const inputs = [items, canMove, pending, getProjectedFavourites(), isAdmin()];
    if (inputs.every((input, index) => input === listInputs.get(el)?.[index])) return;
    listInputs.set(el, inputs);
    const list = Array.isArray(items) ? items.slice(0, MAX_RENDERED_ITEMS) : [];
    renderKeyedRows(el, list, mode, (item, index) => renderItem(item, mode, index, list.length, canMove, pending),
      `<div class="meta">${escapeHtml(emptyText)}</div>`);
  }

  function renderHistoryMostTabs() {
    const activeTab = state.view.historyMostTab === "history" ? "history" : "most";
    if (els.tabMostPlayed) {
      const active = activeTab === "most";
      els.tabMostPlayed.classList.toggle("active", active);
      els.tabMostPlayed.setAttribute("aria-selected", active ? "true" : "false");
    }
    if (els.tabHistory) {
      const active = activeTab === "history";
      els.tabHistory.classList.toggle("active", active);
      els.tabHistory.setAttribute("aria-selected", active ? "true" : "false");
    }
    if (els.mostPlayed) {
      els.mostPlayed.hidden = activeTab !== "most";
      els.mostPlayed.classList.toggle("active", activeTab === "most");
    }
    if (els.history) {
      els.history.hidden = activeTab !== "history";
      els.history.classList.toggle("active", activeTab === "history");
    }
  }

  function isPageForeground() {
    return document.visibilityState !== "hidden";
  }

  function renderAll(force = false) {
    if (!force && !isPageForeground()) return;
    if (state.page.renderFrame !== null) return;
    state.page.renderFrame = requestAnimationFrame(renderFrame);
  }

  function renderFrame() {
    state.page.renderFrame = null;
    if (!isPageForeground()) return;
    const playback = getProjectedPlayback();
    const favourites = getProjectedFavourites();
    renderConnection();
    renderPlayer(playback);
    renderList(els.queue, playback.queue, "queue", "Empty");
    if (state.view.historyMostTab === "history") renderList(els.history, playback.history, "history", "Empty");
    else renderList(els.mostPlayed, playback.mostPlayed, "most", "Empty");
    renderList(els.favs, favourites.items, "favs", "No favourites yet");
    renderHistoryMostTabs();
    renderSearchPanel();
  }

  function requestPlaybackSnapshot(options = {}) {
    if (!state.connected || !state.relay.hostConnected) return;
    if (!options.force && !isPageForeground()) {
      state.page.needsFreshPlaybackState = true;
      return;
    }
    if (state.snapshotRequest) return state.snapshotRequest;
    const connection = state.connectionSeq;
    const request = sendCommand(
      "cmd.get_snapshot",
      { playbackOnly: true },
      { requestId: newPlayheadSnapshotRequestId(), toastAck: false, timeoutMs: 5000 }
    ).catch(() => {
      if (!state.connected || !state.relay.hostConnected || state.connectionSeq !== connection) return;
      try {
        sendRaw({ type: "snapshot", requestId: newPlayheadSnapshotRequestId() });
      } catch (_) {}
    }).finally(() => {
      if (state.snapshotRequest === request) state.snapshotRequest = null;
    });
    state.snapshotRequest = request;
    return request;
  }

  function requestFreshPlaybackState(options = {}) {
    if (!state.connected || !state.relay.hostConnected) return;
    if (!options.force && !isPageForeground()) {
      state.page.needsFreshPlaybackState = true;
      return;
    }
    state.page.needsFreshPlaybackState = false;
    requestPlaybackSnapshot({ force: options.force });
    sendCommand("cmd.get_history", { limit: MAX_RENDERED_ITEMS }, { toastAck: false }).catch(() => {});
    sendCommand("cmd.get_most_played", { limit: MAX_RENDERED_ITEMS }, { toastAck: false }).catch(() => {});
  }

  function scheduleFreshPlaybackStateRequests() {
    if (!isPageForeground()) {
      state.page.needsFreshPlaybackState = true;
      return;
    }
    requestFreshPlaybackState();
  }

  function setPlaybackNowFromHost(now) {
    state.playback.now = now;
    playhead.anchorSignature = "";
    playhead.anchorUpdatedAt = 0;
  }

  function ownProp(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function objectPayload(message) {
    return message?.payload && typeof message.payload === "object" ? message.payload : {};
  }

  function messageLooksLikeNowPayload(value) {
    return !!value && typeof value === "object" && (
      ownProp(value, "position") ||
      ownProp(value, "positionMs") ||
      ownProp(value, "positionUpdatedAt") ||
      ownProp(value, "paused") ||
      ownProp(value, "trackStartedAt") ||
      ownProp(value, "title")
    );
  }

  function getMessageStatus(message) {
    const payload = objectPayload(message);
    if (message?.status) return message.status;
    if (payload.status) return payload.status;
    if (ownProp(payload, "state") || ownProp(payload, "hostConnected")) return payload;
    return {};
  }

  function getMessageNow(message) {
    const payload = objectPayload(message);
    if (ownProp(message, "now")) return message.now;
    if (ownProp(payload, "now")) return payload.now;
    if (messageLooksLikeNowPayload(payload)) return payload;
    return null;
  }

  function getMessageQueue(message) {
    const payload = objectPayload(message);
    if (Array.isArray(message?.queue)) return message.queue;
    if (Array.isArray(payload.queue)) return payload.queue;
    if (Array.isArray(payload.items)) return payload.items;
    return [];
  }

  function getMessageItems(message, keys = ["items"]) {
    const payload = objectPayload(message);
    for (const key of keys) {
      if (Array.isArray(message?.[key])) return message[key];
      if (Array.isArray(payload[key])) return payload[key];
    }
    return [];
  }

  function applySnapshot(payload) {
    const p = payload || {};
    const updatedDomains = [];
    const hasStatus = !!p.status;
    const statusHasHostConnected = hasStatus && ownProp(p.status, "hostConnected");
    const snapshotHostConnected = hasStatus
      ? (statusHasHostConnected ? !!p.status.hostConnected : !!state.relay.hostConnected)
      : !!state.relay.hostConnected;
    const hasNow = ownProp(p, "now");
    const hasQueue = Array.isArray(p.queue);
    const snapshotLooksLikeHostGap = !snapshotHostConnected &&
      hasNow &&
      !p.now &&
      hasQueue &&
      p.queue.length === 0 &&
      (!!state.playback.now || state.playback.queue.length > 0);

    if (p.status) {
      state.playback.status = snapshotLooksLikeHostGap
        ? { ...state.playback.status, hostConnected: false, voiceConnected: !!p.status.voiceConnected }
        : p.status;
      if (statusHasHostConnected) state.relay.hostConnected = !!p.status.hostConnected;
      if (!state.relay.hostConnected) state.relay.hostReady = false;
      updatedDomains.push("status");
    }
    if (hasNow && !snapshotLooksLikeHostGap) {
      setPlaybackNowFromHost(p.now);
      updatedDomains.push("now");
    }
    if (hasQueue && !snapshotLooksLikeHostGap) {
      rememberServerQueue(p.queue);
      updatedDomains.push("queue");
    }
    const becameReady = snapshotHostConnected && hasNow && hasQueue && !state.relay.hostReady;
    if (becameReady) state.relay.hostReady = true;
    if (Array.isArray(p.history) && !state.playback.history.length) {
      state.playback.history = p.history;
      updatedDomains.push("history");
    }
    const mostPlayed = p.mostPlayed || p.most_played;
    if (Array.isArray(mostPlayed) && !state.playback.mostPlayed.length) state.playback.mostPlayed = mostPlayed;
    noteAuthoritativeUpdate(...updatedDomains);
    renderAll();
    if (becameReady && state.search.visible && !state.search.items.length && !state.search.loading && hasSearchCriteria()) {
      runTrackSearch();
    }
  }

  function handleMessage(message) {
    const type = message?.type;

    if (type === "welcome") {
      state.relay.hostConnected = !!message.hostConnected;
      state.relay.connectedUsers = Number(message.connectedUsers || 0) || 0;
      renderAll();
      if (state.relay.hostConnected) scheduleFreshPlaybackStateRequests();
      return;
    }

    if (type === "snapshot") {
      applySnapshot(message.payload || message.snapshot || {});
      return;
    }

    if (type === "status.updated") {
      const wasHostConnected = !!state.relay.hostConnected;
      const nextStatus = getMessageStatus(message);
      const statusHasHostConnected = ownProp(nextStatus, "hostConnected");
      const hostConnected = statusHasHostConnected ? !!nextStatus.hostConnected : wasHostConnected;
      const preservePlaybackStatus = statusHasHostConnected &&
        !hostConnected &&
        (!!state.playback.now || state.playback.queue.length > 0);
      state.playback.status = preservePlaybackStatus
        ? { ...state.playback.status, hostConnected: false, voiceConnected: !!nextStatus.voiceConnected }
        : nextStatus;
      if (statusHasHostConnected) state.relay.hostConnected = hostConnected;
      if (wasHostConnected && !state.relay.hostConnected) {
        state.relay.hostReady = false;
        endQueueDrag();
        if (state.search.debounceTimer) clearTimeout(state.search.debounceTimer);
        state.search.loading = false;
        state.search.activeRequestId = "";
        clearOptimisticState({ preserveFavourites: true });
        rejectPendingCommands("Host disconnected");
      }
      noteAuthoritativeUpdate("status");
      renderAll();
      if (!wasHostConnected && state.relay.hostConnected) {
        scheduleFreshPlaybackStateRequests();
      }
      return;
    }

    if (type === "now.updated") {
      const nextNow = getMessageNow(message);
      if (!state.relay.hostConnected && !nextNow && state.playback.now) {
        renderAll();
        return;
      }
      setPlaybackNowFromHost(nextNow);
      noteAuthoritativeUpdate("now");
      renderAll();
      return;
    }

    if (type === "queue.updated") {
      const nextQueue = getMessageQueue(message);
      if (!state.relay.hostConnected && nextQueue.length === 0 && state.playback.queue.length > 0) {
        renderAll();
        return;
      }
      rememberServerQueue(nextQueue);
      noteAuthoritativeUpdate("queue");
      renderAll();
      return;
    }

    if (type === "history.snapshot") {
      state.playback.history = getMessageItems(message, ["items", "history", "tracks"]);
      noteAuthoritativeUpdate("history");
      renderAll();
      return;
    }

    if (type === "most_played.snapshot") {
      state.playback.mostPlayed = getMessageItems(message, ["items", "mostPlayed", "most_played", "tracks"]);
      renderAll();
      return;
    }

    if (type === "track_search.snapshot") {
      applySearchSnapshot(message);
      return;
    }

    if (type === "ack" || type === "command.completed" || type === "event.error") {
      const reqId = message.requestId;
      const pending = reqId ? state.pending.get(reqId) : null;
      if (!pending) {
        if (type === "event.error" && reqId) {
          const op = activeOptimisticOperations().find((item) => item.requestId === reqId);
          if (op) failOptimisticOperation(op, new Error(message.error || "Command failed"));
        }
        return;
      }
      clearTimeout(pending.timer);
      if (message.ok && message.payload?.completionExpected && pending.onAccepted) {
        pending.timer = setTimeout(pending.timeout, COMPLETION_TIMEOUT_MS);
        pending.onAccepted();
        return;
      }
      state.pending.delete(reqId);
      if (message.ok) pending.resolve(message);
      else pending.reject(new Error(message.error || "Command failed"));
      if (els.lastAck && pending.onAccepted) {
        els.lastAck.textContent = message.ok ? "Last command OK" : `Error: ${message.error || "command failed"}`;
      }
      return;
    }

    if (type === "ping") {
      sendRaw({ type: "pong", ts: message.ts || Math.floor(Date.now() / 1000) });
    }
  }

  function sendRaw(obj) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) throw new Error("WebSocket is not connected");
    state.ws.send(JSON.stringify(obj));
  }

  function sendCommand(type, payload = {}, options = {}) {
    const requestId = options.requestId || newRequestId();
    const message = { type, requestId, payload };
    return new Promise((resolve, reject) => {
      const timeout = () => {
        state.pending.delete(requestId);
        reject(new Error("Could not confirm the command. Showing the latest host state."));
      };
      const timer = setTimeout(timeout, options.timeoutMs || 15000);
      state.pending.set(requestId, { resolve, reject, timer, timeout, onAccepted: options.onAccepted });
      try {
        sendRaw(message);
      } catch (error) {
        clearTimeout(timer);
        state.pending.delete(requestId);
        reject(error);
      }
    }).then((ack) => {
      if (options.toastAck !== false && type !== "cmd.get_snapshot") toast("Command accepted.");
      return ack;
    }).catch((err) => {
      if (options.toastAck !== false) toast(err.message, false);
      throw err;
    });
  }

  function startHeartbeat() {
    stopHeartbeat();
    state.heartbeatTimer = setInterval(() => {
      if (state.connected) {
        try { sendRaw({ type: "ping", ts: Math.floor(Date.now() / 1000) }); }
        catch (_) {}
      }
    }, 20000);
  }

  function stopHeartbeat() {
    if (state.heartbeatTimer) clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
  }

  function closeCurrentSocket() {
    const ws = state.ws;
    state.ws = null;
    if (ws) {
      try { ws.close(); } catch (_) {}
    }
  }

  function connect() {
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    closeCurrentSocket();
    markDisconnected({ preservePlayback: true });
    const profile = getActiveProfile();
    if (!profile.relayUrl || !profile.token) {
      toast("Relay URL or token is missing. Check the local .env file.", false);
      return;
    }

    state.profile = profile;
    state.manualDisconnect = false;

    let url;
    try {
      url = buildWsUrl(profile);
    } catch (err) {
      toast(`Invalid relay URL: ${err.message}`, false);
      return;
    }

    try {
      const ws = new WebSocket(url);
      const connectionSeq = ++state.connectionSeq;
      state.ws = ws;
      setConnectionStatusMessage("Connecting…");

      ws.addEventListener("open", () => {
        if (ws !== state.ws || connectionSeq !== state.connectionSeq) {
          try { ws.close(); } catch (_) {}
          return;
        }
        state.connected = true;
        state.reconnectAttempt = 0;
        state.reconnectTimer = null;
        sendRaw({ type: "hello", role: profile.role, clientName: profile.clientName, serverId: profile.serverId, protocol: PROTOCOL_VERSION });
        startHeartbeat();
        renderAll();
        toast("Connected to relay.");
      });

      ws.addEventListener("message", (event) => {
        if (ws !== state.ws || connectionSeq !== state.connectionSeq) return;
        try {
          const message = JSON.parse(event.data);
          handleMessage(message);
        } catch (err) {
          console.error("Invalid relay message", err, event.data);
        }
      });

      ws.addEventListener("close", () => {
        if (ws !== state.ws || connectionSeq !== state.connectionSeq) return;
        state.ws = null;
        markDisconnected({ preservePlayback: true });
        scheduleReconnect();
      });

      ws.addEventListener("error", () => {
        // close will usually follow; keep this quiet to avoid duplicate noise
      });
    } catch (err) {
      markDisconnected({ preservePlayback: true });
      toast(`Connection failed: ${err.message}`, false);
      scheduleReconnect();
    }
  }

  function markDisconnected(options = {}) {
    const preservePlayback = !!options.preservePlayback;
    state.connected = false;
    state.connectionMessage = "Disconnected";
    state.relay.hostConnected = false;
    state.relay.hostReady = false;
    state.snapshotRequest = null;
    state.playback.status = preservePlayback
      ? { ...state.playback.status, hostConnected: false, voiceConnected: false }
      : { state: "offline", hostConnected: false, voiceConnected: false };
    stopHeartbeat();
    endQueueDrag();
    clearOptimisticState({ preserveFavourites: true });
    rejectPendingCommands("Disconnected");
    if (state.search.debounceTimer) clearTimeout(state.search.debounceTimer);
    state.search.loading = false;
    state.search.activeRequestId = "";
    renderAll();
  }

  function rejectPendingCommands(reason) {
    for (const [reqId, pending] of state.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      state.pending.delete(reqId);
    }
  }

  function scheduleReconnect() {
    if (state.manualDisconnect) return;
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    const delay = Math.min(30000, 1000 * Math.pow(2, state.reconnectAttempt++));
    setConnectionStatusMessage(`Disconnected. Reconnecting in ${Math.round(delay / 1000)}s…`);
    state.reconnectTimer = setTimeout(connect, delay);
  }

  function disconnect(manual = true) {
    if (manual) state.manualDisconnect = true;
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    stopHeartbeat();
    closeCurrentSocket();
    if (manual) state.connectionSeq += 1;
    markDisconnected({ preservePlayback: !manual });
  }

  async function enqueueUrl(url, track = null) {
    const cleaned = String(url || "").trim();
    if (!cleaned) return;
    if (!canUseHost()) {
      toast("Connect to the host before adding a track.", false);
      return;
    }
    const knownTrack = track && typeof track === "object" ? { ...track } : null;
    const isUrl = /^https?:\/\//i.test(cleaned);
    const optimisticTrack = knownTrack
      ? { ...knownTrack, url: getTrackUrl(knownTrack) || cleaned }
      : isUrl ? { title: cleaned, url: cleaned } : { title: cleaned };
    const expectedTrackKeys = (knownTrack || isUrl) ? getTrackIdentityKeys(optimisticTrack) : [];
    const existingCandidates = [state.playback.now, ...state.playback.queue].filter(Boolean);
    const baselineMatchCount = expectedTrackKeys.length
      ? existingCandidates.filter((item) => getTrackIdentityKeys(item).some((key) => expectedTrackKeys.includes(key))).length
      : 0;
    const earlierPendingMatches = activeOptimisticOperations("enqueue")
      .filter((op) => expectedTrackKeys.length && op.expectedTrackKeys?.some((key) => expectedTrackKeys.includes(key))).length;
    const requestId = newRequestId();
    let inputVersion;
    if (!knownTrack && els.q?.value.trim() === cleaned) {
      els.q.value = "";
      inputVersion = ++state.queueInputVersion;
    }
    await queueOptimisticCommand(
      "cmd.enqueue",
      {
        url: cleaned,
        query: cleaned,
        requestedBy: state.profile.requestedBy || "web-user",
        clientId: state.profile.clientName || state.profile.requestedBy || "web-client",
      },
      {
        id: requestId,
        requestId,
        kind: "enqueue",
        track: optimisticTrack,
        label: "Adding…",
        expectedTrackKeys,
        expectedOccurrence: baselineMatchCount + earlierPendingMatches + 1,
        reconcileDomains: ["now", "queue"],
        baselineRevision: { ...state.optimistic.serverRevision },
        baselineStructure: playbackStructureSignature(),
        ...(inputVersion !== undefined && { inputVersion, inputText: cleaned }),
      },
      { errorMessage: "Could not add that track." }
    );
  }

  function restoreQueueInput(op) {
    if (els.q && !els.q.value && op.inputText && op.inputVersion === state.queueInputVersion) {
      els.q.value = op.inputText;
    }
  }

  async function enqueueRandom(hour = false) {
    if (state.randomPending) return;
    state.randomPending = hour ? "hour" : "song";
    setControlsEnabled();
    try {
      const requestId = newRequestId();
      const ack = await queueOptimisticCommand(
        hour ? "cmd.enqueue_random_hour" : "cmd.enqueue_random",
        {
          requestedBy: state.profile.requestedBy || "web-user",
          clientId: state.profile.clientName || state.profile.requestedBy || "web-client",
        },
        {
          id: requestId,
          requestId,
          kind: "enqueue",
          track: { title: hour ? "Random hour" : "Random song" },
          label: hour ? "Adding about one hour…" : "Choosing a random song…",
          expectedTrackKeys: [],
          reconcileDomains: ["now", "queue"],
          baselineRevision: { ...state.optimistic.serverRevision },
          baselineStructure: playbackStructureSignature(),
        },
        { errorMessage: "Could not queue random songs." }
      );
      if (hour && ack?.payload?.targetReached === false) {
        const { queuedCount, addedDuration } = ack.payload;
        toast(`Added ${queuedCount} tracks (${fmtDur(addedDuration)}). The hour was only partially filled.`);
      }
    } finally {
      state.randomPending = false;
      setControlsEnabled();
    }
  }

  async function setPlaybackPlaying(playing) {
    cancelUnsentOptimisticOperations((op) => op.kind === "set-playing");
    const requestId = newRequestId();
    await queueOptimisticCommand(
      playing ? "cmd.resume" : "cmd.pause",
      {},
      {
        id: requestId,
        requestId,
        kind: "set-playing",
        playing: !!playing,
        lane: "playback-control",
        sequentialLane: true,
        reconcileDomains: ["status", "now"],
        baselineRevision: { ...state.optimistic.serverRevision },
      },
      { lane: "playback-control", errorMessage: playing ? "Resume failed." : "Pause failed." }
    );
  }

  async function skipPlayback() {
    const requestId = newRequestId();
    await queueOptimisticCommand(
      "cmd.skip",
      {},
      {
        id: requestId,
        requestId,
        kind: "skip",
        dynamicQueue: true,
        lane: "playback-control",
        sequentialLane: true,
        reconcileDomains: ["status", "now", "queue", "history"],
        baselineRevision: { ...state.optimistic.serverRevision },
      },
      { lane: "playback-control", errorMessage: "Skip failed." }
    );
  }

  async function stopPlayback() {
    cancelUnsentOptimisticOperations((op) => ["set-playing", "seek", "stop"].includes(op.kind));
    const playback = getProjectedPlayback();
    const requestId = newRequestId();
    await queueOptimisticCommand(
      "cmd.stop",
      {},
      {
        id: requestId,
        requestId,
        kind: "stop",
        previousNow: playback.now ? { ...playback.now } : null,
        lane: "playback-control",
        sequentialLane: true,
        reconcileDomains: ["status", "now", "queue", "history"],
        baselineRevision: { ...state.optimistic.serverRevision },
      },
      { lane: "playback-control", errorMessage: "Stop failed." }
    );
  }

  function getSeekInputPosition() {
    return clampPlayheadPosition(Number(els.playheadSeek?.value || 0), playhead.duration);
  }

  function parseSeekTime(value) {
    const raw = String(value || "").trim().toLowerCase();
    if (!raw) return null;

    if (/^\d+(?:\.\d+)?$/.test(raw)) {
      const seconds = Number(raw);
      return Number.isFinite(seconds) ? seconds : null;
    }

    const colonParts = raw.split(":");
    if (colonParts.length === 2 || colonParts.length === 3) {
      const validParts = colonParts.every((part, index) => (
        (index === colonParts.length - 1 ? /^\d+(?:\.\d+)?$/ : /^\d+$/).test(part)
      ));
      if (!validParts) return null;

      const numbers = colonParts.map(Number);
      const secondsPart = numbers[numbers.length - 1];
      const minutesPart = numbers[numbers.length - 2];
      if (secondsPart >= 60 || (numbers.length === 3 && minutesPart >= 60)) return null;
      return numbers.length === 3
        ? numbers[0] * 3600 + minutesPart * 60 + secondsPart
        : minutesPart * 60 + secondsPart;
    }

    const units = raw.match(/^(?:(\d+)\s*h\s*)?(?:(\d+)\s*m\s*)?(?:(\d+(?:\.\d+)?)\s*s\s*)?$/);
    if (!units || !units.slice(1).some((part) => part !== undefined)) return null;
    const seconds = Number(units[1] || 0) * 3600 + Number(units[2] || 0) * 60 + Number(units[3] || 0);
    return Number.isFinite(seconds) ? seconds : null;
  }

  function setTypedSeekValidity(message = "") {
    if (!els.playheadTimeInput) return;
    els.playheadTimeInput.setCustomValidity(message);
    els.playheadTimeInput.setAttribute("aria-invalid", message ? "true" : "false");
  }

  function openTypedSeek() {
    if (!canSeekPlayback() || !els.playheadTimeForm || !els.playheadTimeInput) return;
    setTypedSeekValidity();
    els.playheadTimeInput.value = fmtDur(playhead.elapsed);
    els.playheadTimeForm.hidden = false;
    els.playheadText.hidden = true;
    els.playheadText.setAttribute("aria-expanded", "true");
    requestAnimationFrame(() => {
      els.playheadTimeInput.focus();
      els.playheadTimeInput.select();
    });
  }

  function closeTypedSeek() {
    setTypedSeekValidity();
    if (els.playheadTimeForm) els.playheadTimeForm.hidden = true;
    if (els.playheadText) {
      els.playheadText.hidden = false;
      els.playheadText.setAttribute("aria-expanded", "false");
    }
  }

  function submitTypedSeek(event) {
    event.preventDefault();
    const entered = String(els.playheadTimeInput?.value || "");
    const parsed = parseSeekTime(entered);
    if (parsed === null) {
      setTypedSeekValidity("Use seconds, M:SS, H:MM:SS, or a value such as 2m 15s.");
      els.playheadTimeInput.reportValidity();
      return;
    }

    const target = clampPlayheadPosition(parsed);
    const wasClamped = target !== parsed;
    closeTypedSeek();
    if (wasClamped) toast(`Time is past the end; seeking to ${fmtDur(target)}.`);
    seekToPosition(target);
  }

  function wireTypedSeek() {
    if (!els.playheadText || !els.playheadTimeForm || !els.playheadTimeInput) return;
    els.playheadText.addEventListener("click", openTypedSeek);
    els.playheadTimeForm.addEventListener("submit", submitTypedSeek);
    els.playheadTimeCancel?.addEventListener("click", closeTypedSeek);
    els.playheadTimeInput.addEventListener("input", () => setTypedSeekValidity());
    els.playheadTimeInput.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeTypedSeek();
      els.playheadText.focus();
    });
  }

  async function seekToPosition(position) {
    if (!canSeekPlayback()) return;

    const target = Math.round(clampPlayheadPosition(position));
    cancelUnsentOptimisticOperations((op) => op.kind === "seek");
    const requestId = newRequestId();
    playhead.lastCommittedSeek = target;
    await queueOptimisticCommand(
      "cmd.seek",
      { position: target },
      {
        id: requestId,
        requestId,
        kind: "seek",
        position: target,
        lane: "playback-control",
        sequentialLane: true,
        reconcileDomains: ["now"],
        baselineRevision: { ...state.optimistic.serverRevision },
      },
      {
        lane: "playback-control",
        errorMessage: "Seek failed.",
      }
    );
  }

  function beginSeekPreview() {
    if (!canSeekPlayback()) return false;
    playhead.seeking = true;
    playhead.previewElapsed = getSeekInputPosition();
    setPlayheadUI(playhead.previewElapsed, playhead.duration);
    return true;
  }

  function updateSeekPreview() {
    if (!playhead.seeking && !beginSeekPreview()) return;
    playhead.previewElapsed = getSeekInputPosition();
    setPlayheadUI(playhead.previewElapsed, playhead.duration);
  }

  function finishSeekPreview(commit = true) {
    if (!playhead.seeking) return;
    const target = getSeekInputPosition();
    playhead.seeking = false;
    playhead.pointerSeeking = false;
    setPlayheadUI(commit ? target : playhead.elapsed, playhead.duration);
    if (commit) seekToPosition(target);
  }

  function wirePlayheadSeek() {
    wireTypedSeek();
    if (!els.playheadSeek) return;

    els.playheadSeek.addEventListener("pointerdown", (event) => {
      if (!beginSeekPreview()) return;
      playhead.pointerSeeking = true;
      try { els.playheadSeek.setPointerCapture(event.pointerId); } catch (_) {}
    });

    els.playheadSeek.addEventListener("input", updateSeekPreview);

    els.playheadSeek.addEventListener("pointerup", () => {
      if (!playhead.pointerSeeking) return;
      playhead.ignoreNextSeekChange = true;
      finishSeekPreview(true);
    });

    els.playheadSeek.addEventListener("pointercancel", () => {
      finishSeekPreview(false);
    });

    els.playheadSeek.addEventListener("change", () => {
      const target = Math.round(getSeekInputPosition());
      if (playhead.ignoreNextSeekChange && target === playhead.lastCommittedSeek) {
        playhead.ignoreNextSeekChange = false;
        return;
      }
      playhead.ignoreNextSeekChange = false;
      playhead.seeking = false;
      playhead.pointerSeeking = false;
      seekToPosition(target);
    });
  }

  function wireDynamicActions() {
    document.addEventListener("click", (event) => {
      const button = event.target.closest?.(".favorite-toggle");
      if (button) {
        event.preventDefault();
        toggleFavouriteFromButton(button);
      } else if (event.target.closest?.("[data-load-more-search]")) {
        runTrackSearch(state.search.items.length);
      }
    });
    document.addEventListener("dragstart", (event) => {
      if (event.target.closest?.(".favorite-toggle")) {
        event.preventDefault();
        return;
      }
      const row = event.target.closest?.(".queue-item[draggable='true'][data-url]");
      if (!row || !event.dataTransfer) return;
      const track = renderedTracks.get(row);
      const url = getTrackUrl(track);
      if (!canUseHost() || !url) {
        event.preventDefault();
        return;
      }
      event.dataTransfer.setData("text/plain", url);
      event.dataTransfer.setData("application/json", JSON.stringify({ url, track }));
      event.dataTransfer.effectAllowed = "copy";
    });
    function enqueueRenderedTrack(event) {
      if (event.target.closest?.(event.type === "keydown" ? "button, a" : "button")) return;
      const row = event.target.closest?.(".queue-item[draggable='true'][data-url]");
      const track = row && renderedTracks.get(row);
      const url = getTrackUrl(track);
      if (url) enqueueUrl(url, track);
    }
    document.addEventListener("dblclick", enqueueRenderedTrack);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Enter") enqueueRenderedTrack(event);
    });
    document.addEventListener("error", (event) => {
      const img = event.target;
      if (img.matches?.(".source-mark img")) img.hidden = true;
      if (img.matches?.(".thumb-frame img") && !img.dataset.failedSource) {
        img.dataset.failedSource = img.getAttribute("src");
        img.src = getPlaceholderThumbnail();
      }
    }, true);
    wireQueueReorderActions();
  }

  function getQueueRowIndex(node) {
    const id = node.dataset.queueId;
    return id ? getProjectedPlayback().queue.findIndex((track) => track.queueItemId === id)
      : Number(node.dataset.queueIndex);
  }

  function getQueueDragIndex(event) {
    if (!isQueueReorderDrag(event) || state.reorder.dragFromIndex === null) return null;
    if (!state.reorder.dragItemId) return state.reorder.dragFromIndex;
    const index = getProjectedPlayback().queue.findIndex((track) => track.queueItemId === state.reorder.dragItemId);
    return index >= 0 ? index : null;
  }

  function isQueueReorderDrag(event) {
    return Array.from(event.dataTransfer?.types || []).includes(QUEUE_REORDER_DRAG_MIME);
  }

  function clearQueueDropIndicators() {
    document.querySelectorAll(".queue-row.drop-before, .queue-row.drop-after").forEach((node) => {
      node.classList.remove("drop-before", "drop-after");
    });
  }

  function getQueueDropIndex(node, event, fromIndex) {
    const targetIndex = getQueueRowIndex(node);
    if (!Number.isInteger(targetIndex) || targetIndex < 0) return -1;

    const rect = node.getBoundingClientRect();
    const afterTarget = event.clientY > rect.top + (rect.height / 2);
    const targetPosition = targetIndex + (afterTarget ? 1 : 0);
    const adjusted = fromIndex < targetPosition ? targetPosition - 1 : targetPosition;
    return Math.max(0, Math.min(getProjectedPlayback().queue.length - 1, adjusted));
  }

  function showQueueDropIndicator(node, event) {
    clearQueueDropIndicators();
    const rect = node.getBoundingClientRect();
    const afterTarget = event.clientY > rect.top + (rect.height / 2);
    node.classList.add(afterTarget ? "drop-after" : "drop-before");
  }

  function endQueueDrag() {
    els.queue?.querySelector(".dragging")?.classList.remove("dragging");
    state.reorder.dragFromIndex = null;
    state.reorder.dragItemId = "";
    clearQueueDropIndicators();
    renderAll();
  }

  function wireQueueReorderActions() {
    if (!els.queue) return;
    els.queue.addEventListener("dragstart", (event) => {
      const handle = event.target.closest?.(".queue-drag-handle");
      if (!handle) return;
      const row = handle.closest(".queue-row");
      const index = getQueueRowIndex(row);
      if (!canReorderQueue() || index < 0 || !event.dataTransfer) {
        event.preventDefault();
        return;
      }
      state.reorder.dragFromIndex = index;
      state.reorder.dragItemId = row.dataset.queueId;
      row.classList.add("dragging");
      event.dataTransfer.setData(QUEUE_REORDER_DRAG_MIME, String(index));
      event.dataTransfer.effectAllowed = "move";
    });
    els.queue.addEventListener("dragover", (event) => {
      const row = event.target.closest?.(".queue-row");
      if (!row || !canReorderQueue() || getQueueDragIndex(event) === null) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      showQueueDropIndicator(row, event);
    });
    els.queue.addEventListener("dragleave", (event) => {
      const row = event.target.closest?.(".queue-row");
      if (row && !row.contains(event.relatedTarget)) row.classList.remove("drop-before", "drop-after");
    });
    els.queue.addEventListener("drop", (event) => {
      const row = event.target.closest?.(".queue-row");
      const fromIndex = getQueueDragIndex(event);
      if (!row || fromIndex === null || !canReorderQueue()) return;
      event.preventDefault();
      event.stopPropagation();
      const toIndex = getQueueDropIndex(row, event, fromIndex);
      endQueueDrag();
      if (toIndex >= 0) reorderQueue(fromIndex, toIndex);
    });
    els.queue.addEventListener("dragend", endQueueDrag);
    els.queue.addEventListener("keydown", (event) => {
      const handle = event.target.closest?.(".queue-drag-handle");
      if (!handle || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      const index = getQueueRowIndex(handle.closest(".queue-row"));
      event.preventDefault();
      reorderQueue(index, index + (event.key === "ArrowUp" ? -1 : 1));
    });
  }

  function wireDropTarget() {
    if (!els.queuePanel) return;
    els.queuePanel.addEventListener("dragstart", (event) => {
      const dragSource = event.target?.closest ? event.target : event.target?.parentElement;
      const queueRow = dragSource?.closest(".queue-row");
      const dragHandle = dragSource?.closest(".queue-drag-handle[draggable='true']");
      if (queueRow && (!dragHandle || !queueRow.contains(dragHandle))) {
        event.preventDefault();
        event.stopPropagation();
      }
    });
    els.queuePanel.addEventListener("dragover", (event) => {
      if (isQueueReorderDrag(event)) return;
      event.preventDefault();
      els.queuePanel.classList.add("drop-target");
    });
    els.queuePanel.addEventListener("dragleave", () => {
      els.queuePanel.classList.remove("drop-target");
    });
    els.queuePanel.addEventListener("drop", async (event) => {
      if (isQueueReorderDrag(event)) return;
      event.preventDefault();
      els.queuePanel.classList.remove("drop-target");
      let url = event.dataTransfer.getData("text/plain") || "";
      let track = null;
      try {
        const obj = JSON.parse(event.dataTransfer.getData("application/json") || "{}");
        if (obj.url) url = obj.url;
        if (obj.track && typeof obj.track === "object") track = obj.track;
      } catch (_) {}
      if (url) await enqueueUrl(url, track);
    });
  }

  async function getLocalJson(url) {
    const response = await fetch(url, { cache: "no-store" });
    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.ok === false) {
      throw new Error(data.error || `Request failed: ${response.status}`);
    }

    return data;
  }

  async function postLocalAction(url, confirmMessage) {
    if (confirmMessage && !window.confirm(confirmMessage)) {
      return null;
    }

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
    });

    let data = {};
    try {
      data = await response.json();
    } catch (_) {}

    if (!response.ok || data.ok === false) {
      const error = data.error || `Request failed: ${response.status}`;
      throw new Error(error);
    }

    return data;
  }

  function setFavourites(items, identityKeys = null) {
    const nextItems = Array.isArray(items) ? items.filter((item) => !!getFavouriteKey(item)) : [];
    state.favourites.items = nextItems;
    const itemKeys = nextItems.flatMap(getTrackIdentityKeys);
    const serverKeys = Array.isArray(identityKeys) ? identityKeys.map(String) : [];
    state.favourites.keys = new Set([...itemKeys, ...serverKeys]);
  }

  async function loadFavourites() {
    const version = state.favourites.writeVersion;
    try {
      const data = await getLocalJson("/api/favourites");
      if (version !== state.favourites.writeVersion || activeOptimisticOperations("favourite").length) return;
      setFavourites(data.items, data.identityKeys);
      renderAll(true);
    } catch (err) {
      toast(err.message || "Could not load favourites.", false);
    }
  }

  async function updateFavourite(track, favourited) {
    const identityKeys = getTrackIdentityKeys(track);
    if (!identityKeys.length) return;

    const identitySet = new Set(identityKeys);
    const projected = getProjectedFavourites();
    const relatedKeys = projected.items
      .filter((item) => getTrackIdentityKeys(item).some((key) => identitySet.has(key)))
      .flatMap(getTrackIdentityKeys);
    const overlapping = activeOptimisticOperations("favourite")
      .find((op) => op.identityKeys?.some((key) => identitySet.has(key)));
    const affectedKeys = Array.from(new Set([
      ...identityKeys,
      ...relatedKeys,
      ...(overlapping?.identityKeys || []),
    ]));
    state.favourites.writeVersion += 1;
    cancelUnsentOptimisticOperations((op) => (
      op.kind === "favourite" && op.identityKeys?.some((key) => affectedKeys.includes(key))
    ));

    const requestId = newRequestId();
    const op = addOptimisticOperation({
      id: requestId,
      requestId,
      kind: "favourite",
      track,
      favourited: !!favourited,
      identityKeys: affectedKeys,
    });
    const run = state.favourites.writeQueue.then(async () => {
      if (op.cancelled || !state.optimistic.operations.includes(op)) return;
      op.sent = true;
      try {
        const response = await fetch("/api/favourites", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ track, favourited: op.favourited }),
          signal: AbortSignal.timeout(15000),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.ok === false) {
          throw new Error(data.error || `Request failed: ${response.status}`);
        }
        setFavourites(data.items, data.identityKeys);
        removeOptimisticOperation(op.id);
      } catch (err) {
        removeOptimisticOperation(op.id);
        toast(err.message || "Could not update favourites.", false);
      }
    });
    state.favourites.writeQueue = run.catch(() => {});
    await run;
  }

  async function toggleFavouriteFromButton(button) {
    const track = button.dataset.favouriteMode === "now" ? renderedNow : renderedTracks.get(button.closest(".queue-item"));
    if (!track) return;
    await updateFavourite(track, !isFavourited(track));
  }

  function renderUpdateButton() {
    const btn = els.btnUpdateFrontend;
    if (!btn) return;

    btn.classList.toggle("update-ready", !!state.frontend.updateAvailable);

    if (state.frontend.checkingUpdate) {
      btn.disabled = true;
      btn.textContent = "⟳ Checking…";
      btn.title = "Checking GitHub for frontend updates";
      return;
    }

    if (state.frontend.updateAvailable) {
      btn.disabled = false;
      const count = state.frontend.behind || 1;
      btn.textContent = `⬇ Update UI (${count})`;
      btn.title = state.frontend.remoteSha
        ? `Update available: ${state.frontend.localSha} → ${state.frontend.remoteSha}`
        : "Frontend update available";
      return;
    }

    btn.disabled = true;
    btn.textContent = "✓ UI up to date";
    btn.title = state.frontend.updateError || "No frontend update available";
  }

  async function checkFrontendUpdate(showToast = false, options = {}) {
    if (!options.force && !showToast && !isPageForeground()) {
      state.page.needsFrontendUpdateCheck = true;
      return;
    }

    try {
      state.page.needsFrontendUpdateCheck = false;
      state.frontend.checkingUpdate = true;
      state.frontend.updateError = "";
      renderUpdateButton();

      const data = await getLocalJson("/api/frontend/update-status");

      state.frontend.updateAvailable = !!data.updateAvailable;
      state.frontend.ahead = Number(data.ahead || 0) || 0;
      state.frontend.behind = Number(data.behind || 0) || 0;
      state.frontend.localSha = data.localSha || "";
      state.frontend.remoteSha = data.remoteSha || "";
      state.frontend.updateError = data.updateError || "";

      if (showToast) {
        toast(state.frontend.updateError || (state.frontend.updateAvailable ? "Frontend update available." : "Frontend is already up to date."), !state.frontend.updateError);
      }
    } catch (err) {
      state.frontend.updateAvailable = false;
      state.frontend.updateError = err.message || "Could not check frontend update status.";
      if (showToast) toast(state.frontend.updateError, false);
    } finally {
      state.frontend.checkingUpdate = false;
      renderUpdateButton();
    }
  }

  async function updateFrontend() {
    if (!state.frontend.updateAvailable) {
      toast("No frontend update available.");
      return;
    }

    try {
      if (els.btnUpdateFrontend) els.btnUpdateFrontend.disabled = true;

      const data = await postLocalAction(
        "/api/frontend/update-and-restart",
        "Update frontend from Git and restart the local UI server?"
      );

      if (!data) return;

      toast(data.message || "Frontend update started. Reloading soon…");

      setTimeout(() => {
        window.location.reload();
      }, 5500);
    } catch (err) {
      toast(err.message || "Frontend update failed.", false);
      await checkFrontendUpdate(false);
    }
  }

  async function restartFrontend() {
    try {
      await postLocalAction(
        "/api/frontend/restart",
        "Restart the local Ferdinand frontend server?"
      );

      toast("Frontend server restarting…");

      setTimeout(() => {
        window.location.reload();
      }, 3000);
    } catch (err) {
      toast(err.message || "Restart failed.", false);
    }
  }

  async function shutdownFrontend() {
    try {
      const data = await postLocalAction(
        "/api/frontend/shutdown",
        "Shutdown the local Ferdinand frontend server on this PC?"
      );

      if (!data) return;

      toast("Frontend server shutting down…");

      setTimeout(() => {
        document.body.innerHTML = `
          <div style="padding:32px;font-family:system-ui;color:#e5e7eb;background:#0b1220;min-height:100vh">
            <h1>Ferginánd frontend stopped</h1>
            <p>The local frontend server has been shut down.</p>
            <p>You can start it again from Windows Startup on next login, or run <code>start_ferginand_frontend.bat</code>.</p>
          </div>
        `;
      }, 800);
    } catch (err) {
      toast(err.message || "Shutdown failed.", false);
    }
  }

  function wireStaticActions() {
    if (els.btnDisconnect) els.btnDisconnect.onclick = () => disconnect(true);
    els.btnAdd.onclick = () => enqueueUrl(els.q.value);
    if (els.btnRandom) els.btnRandom.onclick = () => enqueueRandom();
    if (els.btnRandomHour) els.btnRandomHour.onclick = () => enqueueRandom(true);
    els.q.addEventListener("input", () => { state.queueInputVersion += 1; });
    els.q.addEventListener("keydown", (event) => {
      if (event.key === "Enter") enqueueUrl(els.q.value);
    });

    if (els.trackSearchInput) {
      els.trackSearchInput.addEventListener("input", scheduleTrackSearch);
      els.trackSearchInput.addEventListener("focus", () => {
        state.search.visible = true;
        renderSearchPanel();
        if (hasSearchCriteria() && !state.search.items.length) {
          scheduleTrackSearch();
        }
      });
      els.trackSearchInput.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          state.search.visible = false;
          renderSearchPanel();
        } else if (event.key === "Backspace" && !els.trackSearchInput.value && state.search.tags.length) {
          event.preventDefault();
          removeSearchTag(state.search.tags[state.search.tags.length - 1]);
        }
      });
    }

    if (els.trackSearchLongTag) {
      els.trackSearchLongTag.onclick = () => {
        removeSearchTag("long");
        els.trackSearchInput?.focus();
      };
    }

    if (els.trackSearchClear) {
      els.trackSearchClear.onclick = () => {
        if (state.search.debounceTimer) clearTimeout(state.search.debounceTimer);
        els.trackSearchInput.value = "";
        state.search.tags = [];
        state.search.visible = true;
        resetSearchResults("");
        els.trackSearchInput.focus();
      };
    }

    document.addEventListener("pointerdown", (event) => {
      if (!state.search.visible || !els.trackSearchBox) return;
      if (!els.trackSearchBox.contains(event.target)) {
        state.search.visible = false;
        renderSearchPanel();
      }
    });
    els.btnPlayPause.onclick = () => {
      const statusName = String(getProjectedPlayback().status?.state || "idle").toLowerCase();
      setPlaybackPlaying(statusName !== "playing");
    };
    els.btnSkip.onclick = skipPlayback;
    els.btnStop.onclick = stopPlayback;

    if (els.btnUpdateFrontend) {
      els.btnUpdateFrontend.onclick = () => updateFrontend();
    }

    if (els.btnRestartFrontend) {
      els.btnRestartFrontend.onclick = () => restartFrontend();
    }

    if (els.btnShutdownFrontend) {
      els.btnShutdownFrontend.onclick = () => shutdownFrontend();
    }

    if (els.tabMostPlayed) {
      els.tabMostPlayed.onclick = () => {
        state.view.historyMostTab = "most";
        renderHistoryMostTabs();
        renderAll();
      };
    }

    if (els.tabHistory) {
      els.tabHistory.onclick = () => {
        state.view.historyMostTab = "history";
        renderHistoryMostTabs();
        renderAll();
      };
    }
  }

  function startForegroundTimers() {
    if (!isPageForeground()) return;
    if (!state.playheadTimer) {
      playhead.lastTickMs = monotonicNowMs();
      state.playheadTimer = setInterval(tickPlayhead, 250);
    }
    if (!state.frontendUpdateTimer) {
      state.frontendUpdateTimer = setInterval(() => checkFrontendUpdate(false), FRONTEND_UPDATE_CHECK_MS);
    }
  }

  function stopForegroundTimers() {
    if (state.playheadTimer) clearInterval(state.playheadTimer);
    if (state.frontendUpdateTimer) clearInterval(state.frontendUpdateTimer);
    state.playheadTimer = null;
    state.frontendUpdateTimer = null;
  }

  function handleVisibilityChange() {
    const visible = isPageForeground();
    state.page.visible = visible;

    if (!visible) {
      stopForegroundTimers();
      return;
    }

    startForegroundTimers();
    playhead.lastTickMs = monotonicNowMs();
    renderAll(true);
    if (state.page.needsFreshPlaybackState) requestFreshPlaybackState({ force: true });
    else requestPlaybackSnapshot({ force: true });
    checkFrontendUpdate(false, { force: true });
  }

  async function loadServerConfig() {
    const response = await fetch("/api/client-config", { cache: "no-store" });
    if (!response.ok) throw new Error(`Config load failed: ${response.status}`);
    const cfg = await response.json();
    return {
      relayUrl: cfg.relayUrl || "",
      token: cfg.token || "",
      role: cfg.role || "user",
      requestedBy: cfg.requestedBy || "web-user",
      clientName: cfg.clientName || cfg.requestedBy || "web-client",
      serverId: cfg.serverId || "main",
      autoConnect: !!cfg.autoConnect,
    };
  }

  async function boot() {
    wireStaticActions();
    wireDynamicActions();
    wireDropTarget();
    wirePlayheadSeek();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    startForegroundTimers();
    loadFavourites();

    let cfg = { relayUrl: "", token: "", role: "user", requestedBy: "web-user", clientName: "web-client", serverId: "main", autoConnect: false };
    try { cfg = await loadServerConfig(); }
    catch (err) { console.warn(err); }

    state.profile = cfg;
    renderAll(true);
    checkFrontendUpdate(false);

    if (cfg.autoConnect !== false && cfg.relayUrl && cfg.token) connect();
  }

  window.FerginandFrontend = { connect, disconnect, sendCommand, state };
  boot();
})();
