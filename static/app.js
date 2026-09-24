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
  const RESYNC_RETRY_DELAYS_MS = [1000, 3000, 7000];
  const FRONTEND_UPDATE_CHECK_MS = 5 * 60 * 1000;
  const SEEK_RESET_MS = 2500;
  const OPTIMISTIC_RECONCILE_MS = 7000;
  const OPTIMISTIC_SYNC_DELAYS_MS = [0, 1000, 3000];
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
    manualDisconnect: false,
    connectionSeq: 0,
    reconnectAttempt: 0,
    playheadReconnectSeq: 0,
    reconnectTimer: null,
    heartbeatTimer: null,
    playheadTimer: null,
    frontendUpdateTimer: null,
    resyncTimers: [],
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
      syncTimers: new Set(),
      lanes: new Map(),
      serverRevision: { status: 0, now: 0, queue: 0, history: 0 },
    },
    favourites: {
      items: [],
      keys: new Set(),
      lanes: new Map(),
    },
    view: {
      historyMostTab: "most",
    },
    reorder: {
      dragFromIndex: null,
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
      renderPending: false,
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
    return optimistic.projectFavourites(
      { items: state.favourites.items, keys: state.favourites.keys },
      activeOptimisticOperations("favourite"),
      getTrackIdentityKeys
    );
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
    state.optimistic.operations.push(op);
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
      if (op.kind === "favourite" || removeIds.has(op.id)) return;
      op.serverChanged = operationHasServerChange(op);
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
    OPTIMISTIC_SYNC_DELAYS_MS.forEach((delay) => {
      const timer = setTimeout(() => {
        state.optimistic.syncTimers.delete(timer);
        if (state.connected) requestFreshPlaybackState({ force: true });
      }, delay);
      state.optimistic.syncTimers.add(timer);
    });
  }

  function acknowledgeOptimisticOperation(operation, ack) {
    if (!state.optimistic.operations.includes(operation) || operation.cancelled) return;
    operation.acked = true;
    operation.ack = ack;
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
      if (!matched) toast("Server state differed; the UI was corrected.", false);
    }, OPTIMISTIC_RECONCILE_MS);
    state.optimistic.deadlines.set(operation.id, deadline);
  }

  function failOptimisticOperation(operation, error, fallbackMessage) {
    if (!state.optimistic.operations.includes(operation)) return;
    removeOptimisticOperation(operation.id);
    requestFreshPlaybackState({ force: true });
    toast(error?.message || fallbackMessage || "Change could not be synced.", false);
  }

  function queueOptimisticCommand(type, payload, operation, options = {}) {
    const op = addOptimisticOperation(operation);
    const lane = options.lane || "";
    const previous = lane ? state.optimistic.lanes.get(lane) : null;
    const run = (previous || Promise.resolve()).catch(() => {}).then(async () => {
      if (op.cancelled || !state.optimistic.operations.includes(op)) return null;
      op.sent = true;
      try {
        const ack = await sendCommand(type, payload, {
          requestId: op.requestId,
          toastAck: false,
          timeoutMs: options.timeoutMs,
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
    state.optimistic.operations
      .filter((op) => !kept.includes(op))
      .forEach((op) => { op.cancelled = true; });
    state.optimistic.operations = kept;
    state.optimistic.deadlines.forEach((timer) => clearTimeout(timer));
    state.optimistic.deadlines.clear();
    state.optimistic.syncTimers.forEach((timer) => clearTimeout(timer));
    state.optimistic.syncTimers.clear();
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
    if (crypto?.randomUUID) return crypto.randomUUID();
    return `req_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  }

  function newPlayheadSnapshotRequestId() {
    state.playheadReconnectSeq += 1;
    return `playhead-reconnect-${state.playheadReconnectSeq}`;
  }

  function getTrackUrl(t) {
    return String(t?.url || t?.webpage_url || t?.webpageUrl || t?.original_url || t?.originalUrl || "");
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

  function wireSourceIconFallbacks(root = document) {
    root.querySelectorAll(".source-mark img").forEach((img) => {
      img.onerror = () => { img.hidden = true; };
      if (img.complete && img.naturalWidth === 0) img.hidden = true;
    });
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
    const key = getFavouriteKey(track);
    if (!key) return "";

    const active = isFavourited(track);
    const identities = getTrackIdentityKeys(track);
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

  function setControlsEnabled() {
    const canUse = state.connected && !!state.relay.hostConnected;
    const isAdmin = state.profile.role === "admin";
    [
      els.q,
      els.btnAdd,
      els.btnRandom,
      els.btnRandomHour,
      els.btnPlayPause,
      els.btnSkip,
      els.trackSearchInput,
    ].forEach((el) => {
      if (el) el.disabled = !canUse;
    });
    if (els.btnRandom) els.btnRandom.disabled = !canUse || state.randomPending;
    if (els.btnRandomHour) els.btnRandomHour.disabled = !canUse || state.randomPending;
    if (els.btnStop) els.btnStop.disabled = !canUse || !isAdmin;
    const enqueuePending = activeOptimisticOperations("enqueue").length > 0;
    if (els.btnAdd) els.btnAdd.setAttribute("aria-busy", enqueuePending ? "true" : "false");
    if (els.btnRandom) els.btnRandom.setAttribute("aria-busy", state.randomPending ? "true" : "false");
    if (els.btnRandomHour) els.btnRandomHour.setAttribute("aria-busy", state.randomPending ? "true" : "false");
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
      els.connPrimary.textContent = state.connected ? "Connected" : "Disconnected";
      els.connClients.textContent = state.connected
        ? `${state.relay.connectedUsers} client${state.relay.connectedUsers === 1 ? "" : "s"}`
        : "";
      els.connSync.textContent = state.connected
        ? pending ? `Syncing ${pending} change${pending === 1 ? "" : "s"}` : "Synced"
        : "";
    }
    setControlsEnabled();
  }

  function setConnectionStatusMessage(message) {
    if (!els.connState || !els.connPrimary) return;
    els.connState.classList.add("is-message");
    els.connPrimary.textContent = message;
    if (els.connClients) els.connClients.textContent = "";
    if (els.connSync) els.connSync.textContent = "";
  }

  function clampPlayheadPosition(value, duration = playhead.duration) {
    const dur = Math.max(0, Number(duration) || 0);
    return Math.max(0, Math.min(dur || Number.MAX_SAFE_INTEGER, Number(value) || 0));
  }

  function canSeekPlayback(duration = playhead.duration) {
    const playback = getProjectedPlayback();
    return state.connected &&
      !!state.relay.hostConnected &&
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

    (Array.isArray(playback.queue) ? playback.queue : []).forEach((track) => {
      const duration = getDuration(track);
      if (duration > 0) seconds += duration;
      else hasUnknownDuration = true;
    });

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
    const key = getTrackKey(now);
    const duration = getDuration(now);
    const paused = now?.paused !== false;
    const playing = !!now && !paused;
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
    const computedElapsed = hostPosition;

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
    if (playhead.playing) {
      const dt = Math.max(0, (nowMs - playhead.lastTickMs) / 1000);
      playhead.elapsed += dt;
      if (playhead.duration > 0) playhead.elapsed = Math.min(playhead.elapsed, playhead.duration);
    }
    playhead.lastTickMs = nowMs;
    setPlayheadUI(playhead.elapsed, playhead.duration);
  }

  function getPlaceholderThumbnail() {
    return els.nowThumbLarge?.dataset?.placeholderThumbnail || "/static/ferg.png";
  }

  function setThumbImage(container, url, isPlaceholder = false) {
    if (!container) return;

    container.innerHTML = "";
    container.textContent = "";
    container.style.backgroundImage = "";
    container.classList.toggle("placeholder", isPlaceholder);

    const img = document.createElement("img");
    img.alt = "";
    img.loading = "eager";
    img.decoding = "async";
    img.onload = () => fitThumbImage(img);

    img.onerror = () => {
      const placeholder = getPlaceholderThumbnail();
      if (img.src !== placeholder) {
        img.src = placeholder;
        container.classList.add("placeholder");
      }
    };
    img.src = url;

    container.appendChild(img);
    if (img.complete) fitThumbImage(img);
  }

  function fitThumbImage(img) {
    const frame = img?.parentElement;
    if (!img || !frame) return;

    const frameRatio = frame.clientWidth && frame.clientHeight
      ? frame.clientWidth / frame.clientHeight
      : 1;
    const imageRatio = img.naturalWidth && img.naturalHeight
      ? img.naturalWidth / img.naturalHeight
      : frameRatio;

    if (imageRatio >= frameRatio) {
      img.style.width = "100%";
      img.style.height = "auto";
    } else {
      img.style.width = "auto";
      img.style.height = "100%";
    }
  }

  function fitRenderedThumbs(root = document) {
    root.querySelectorAll(".thumb-frame img, .player-thumb img").forEach((img) => {
      if (img.complete) fitThumbImage(img);
      else img.addEventListener("load", () => fitThumbImage(img), { once: true });
    });
  }

  function renderThumb(container, track) {
    if (!container) return;

    const placeholder = getPlaceholderThumbnail();
    const thumb = getThumb(track);
    setThumbImage(container, thumb || placeholder, !thumb);
  }

  function renderPlayer() {
    const playback = getProjectedPlayback();
    const now = playback.now;
    const statusName = String(playback.status?.state || (state.connected ? "idle" : "offline"));
    const playbackOps = activeOptimisticOperations();
    const playerPending = playbackOps.some((op) => ["set-playing", "seek", "skip", "stop"].includes(op.kind));
    if (els.stateLine) els.stateLine.textContent = `State: ${statusName}${playerPending ? " • syncing" : ""}`;

    if (!now) {
      if (els.nowTitle) els.nowTitle.textContent = "Nothing playing";
      if (els.nowSub) els.nowSub.textContent = "";
      renderThumb(els.nowThumbLarge, null);
      syncPlayheadFromState();
    } else {
      if (els.nowTitle) {
        const title = getTrackTitle(now);
        const url = getTrackUrl(now);
        const titleHtml = url
          ? `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(title)}</a>`
          : escapeHtml(title);
        els.nowTitle.innerHTML = `<span class="title-text">${titleHtml}</span>${favouriteButtonHtml(now, "now", 0)}`;
      }
      const bits = [];
      const source = getSourceLabel(now);
      if (source) bits.push(sourcePart(source));
      if (now.uploader) bits.push(String(now.uploader));
      const requestedBy = getRequestedBy(now);
      if (requestedBy && !["web", "web-user"].includes(requestedBy.toLowerCase())) bits.push(requestedBy);
      if (els.nowSub) els.nowSub.innerHTML = metaHtml(bits);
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
      state.connected &&
      !!state.relay.hostConnected &&
      !activeOptimisticOperations("reorder").length &&
      queue.length > 1 &&
      !queue.some((item) => item.__optimisticPending);
  }

  function rememberServerQueue(queue) {
    const nextQueue = Array.isArray(queue) ? queue : [];
    state.playback.queue = nextQueue;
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
      { oldIndex: from, newIndex: to },
      {
        id: requestId,
        requestId,
        kind: "reorder",
        fromIndex: from,
        toIndex: to,
        expectedQueueKeys: expectedQueue.map((track) => getTrackIdentityKeys(track)[0] || getTrackKey(track)),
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
    els.trackSearchInput.disabled = !usable;
    if (els.trackSearchClear) els.trackSearchClear.hidden = !query && state.search.tags.length === 0;

    if (!state.search.visible) {
      els.trackSearchPanel.hidden = true;
      return;
    }

    els.trackSearchPanel.hidden = false;

    if (!usable) {
      if (els.trackSearchStatus) els.trackSearchStatus.textContent = "Connect to host first";
      els.trackSearchResults.innerHTML = '<div class="search-empty">Search becomes available after the host is online.</div>';
      return;
    }

    if (!hasSearchCriteria()) {
      if (els.trackSearchStatus) els.trackSearchStatus.textContent = `Type at least ${SEARCH_MIN_QUERY} characters`;
      els.trackSearchResults.innerHTML = '<div class="search-empty">Start typing a title or artist, or use <strong>long: </strong> for tracks at least 10 minutes long.</div>';
      return;
    }

    if (state.search.error) {
      if (els.trackSearchStatus) els.trackSearchStatus.textContent = "Search blocked";
      els.trackSearchResults.innerHTML = `<div class="search-empty error">${escapeHtml(state.search.error)}</div>`;
      return;
    }

    const items = Array.isArray(state.search.items) ? state.search.items : [];

    if (state.search.loading && !items.length) {
      if (els.trackSearchStatus) els.trackSearchStatus.textContent = "Searching…";
      els.trackSearchResults.innerHTML = `
        <div class="search-skeleton"></div>
        <div class="search-skeleton short"></div>
        <div class="search-skeleton"></div>`;
      return;
    }

    if (els.trackSearchStatus) {
      const suffix = state.search.loading ? " • updating…" : "";
      els.trackSearchStatus.textContent = `${items.length}${state.search.hasMore ? "+" : ""} result${items.length === 1 ? "" : "s"}${suffix}`;
    }

    const scrollTop = els.trackSearchResults.scrollTop;
    els.trackSearchResults.innerHTML = items.length
      ? items.map((item, index) => renderSearchResult(item, index)).join("")
        + (state.search.hasMore && hasSearchTag("long") && !query && !state.search.loading
          ? '<button type="button" class="search-load-more" data-load-more-search>Load more</button>' : "")
      : '<div class="search-empty">No saved tracks matched that search.</div>';
    wireDynamicActions();
    els.trackSearchResults.querySelector("[data-load-more-search]")?.addEventListener("click", () => runTrackSearch(state.search.items.length));
    fitRenderedThumbs(els.trackSearchResults);
    wireSourceIconFallbacks(els.trackSearchResults);
    els.trackSearchResults.scrollTop = scrollTop;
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

    if (!state.connected || !state.relay.hostConnected) {
      resetSearchResults("Connect to the host before searching.");
      return;
    }

    if (!canSendSearchNow()) {
      resetSearchResults("Slow down a bit. Search is rate-limited to protect the host.");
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

    state.search.loading = true;
    renderSearchPanel();
    state.search.debounceTimer = setTimeout(runTrackSearch, SEARCH_DEBOUNCE_MS);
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
    state.search.visible = true;
    state.search.error = "";
    renderSearchPanel();
  }

  function renderItem(track, mode, index = 0, listLength = 0) {
    const url = getTrackUrl(track);
    const title = getTrackTitle(track);
    const thumb = getThumb(track);
    const isQueue = mode === "queue";
    const itemPending = !!track.__optimisticPending;
    const reorderPending = activeOptimisticOperations("reorder").length > 0;
    const canMove = isQueue && canReorderQueue();
    const draggable = !itemPending && !isQueue && (mode === "history" || mode === "most" || mode === "favs");
    const dragAttrs = draggable
      ? `draggable="true" data-url="${encodeURIComponent(url)}" data-source-mode="${escapeHtml(mode)}" data-source-index="${index}"`
      : "";
    const queueAttrs = isQueue
      ? `data-queue-index="${index}" data-reorderable="${canMove ? "true" : "false"}"`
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
      ? `<span class="thumb-frame"><img src="${escapeHtml(thumb)}" alt=""></span>`
      : `<span class="thumb-frame"><span class="thumb-fallback">♪</span></span>`;
    const handleHtml = canMove
      ? `<span class="queue-drag-handle" draggable="true" aria-grabbed="false" aria-label="Drag to reorder queued tracks" title="Drag to reorder queued tracks">&#9776;</span>`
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

  function renderList(el, items, mode, emptyText) {
    if (!el) return;
    const list = Array.isArray(items) ? items.slice(0, MAX_RENDERED_ITEMS) : [];
    el.innerHTML = list.length ? list.map((item, index) => renderItem(item, mode, index, list.length)).join("") : `<div class="meta">${escapeHtml(emptyText)}</div>`;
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
    if (!force && !isPageForeground()) {
      state.page.renderPending = true;
      return;
    }
    state.page.renderPending = false;
    const playback = getProjectedPlayback();
    const favourites = getProjectedFavourites();
    renderConnection();
    renderPlayer();
    renderList(els.queue, playback.queue, "queue", "Empty");
    renderList(els.history, playback.history, "history", "Empty");
    renderList(els.mostPlayed, playback.mostPlayed, "most", "Empty");
    renderList(els.favs, favourites.items, "favs", "No favourites yet");
    renderHistoryMostTabs();
    renderSearchPanel();
    wireDynamicActions();
    fitRenderedThumbs();
    wireSourceIconFallbacks();
  }

  function clearResyncTimers() {
    state.resyncTimers.forEach((timer) => clearTimeout(timer));
    state.resyncTimers = [];
  }

  function requestPlaybackSnapshot(options = {}) {
    if (!state.connected) return;
    if (!options.force && !isPageForeground()) {
      state.page.needsFreshPlaybackState = true;
      return;
    }
    sendCommand(
      "cmd.get_snapshot",
      {},
      { requestId: newPlayheadSnapshotRequestId(), toastAck: false, timeoutMs: 5000 }
    ).catch(() => {
      if (!state.connected) return;
      try {
        sendRaw({ type: "snapshot", requestId: newPlayheadSnapshotRequestId() });
      } catch (_) {}
    });
  }

  function requestFreshPlaybackState(options = {}) {
    if (!state.connected) return;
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
    clearResyncTimers();
    if (!isPageForeground()) {
      state.page.needsFreshPlaybackState = true;
      return;
    }
    requestPlaybackSnapshot();
    state.resyncTimers = RESYNC_RETRY_DELAYS_MS.map((delay) => setTimeout(requestFreshPlaybackState, delay));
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
    if (Array.isArray(p.history)) {
      state.playback.history = p.history;
      updatedDomains.push("history");
    }
    if (Array.isArray(p.mostPlayed)) state.playback.mostPlayed = p.mostPlayed;
    if (Array.isArray(p.most_played)) state.playback.mostPlayed = p.most_played;
    noteAuthoritativeUpdate(...updatedDomains);
    renderAll();
  }

  function handleMessage(message) {
    const type = message?.type;

    if (type === "welcome") {
      state.relay.hostConnected = !!message.hostConnected;
      state.relay.connectedUsers = Number(message.connectedUsers || 0) || 0;
      renderAll();
      scheduleFreshPlaybackStateRequests();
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

    if (type === "ack") {
      const reqId = message.requestId;
      const pending = reqId ? state.pending.get(reqId) : null;
      if (pending) {
        clearTimeout(pending.timer);
        state.pending.delete(reqId);
        if (message.ok) pending.resolve(message);
        else pending.reject(new Error(message.error || "Command failed"));
      }
      if (els.lastAck) {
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
    sendRaw(message);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(requestId);
        reject(new Error(`Command timeout: ${type}`));
      }, options.timeoutMs || 15000);
      state.pending.set(requestId, { resolve, reject, timer, type });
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
    clearResyncTimers();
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
        requestPlaybackSnapshot();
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
    state.relay.hostConnected = false;
    state.playback.status = preservePlayback
      ? { ...state.playback.status, hostConnected: false, voiceConnected: false }
      : { state: "offline", hostConnected: false, voiceConnected: false };
    stopHeartbeat();
    clearOptimisticState({ preserveFavourites: true });
    for (const [reqId, pending] of state.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Disconnected"));
      state.pending.delete(reqId);
    }
    state.search.loading = false;
    state.search.activeRequestId = "";
    renderAll();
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
    clearResyncTimers();
    stopHeartbeat();
    closeCurrentSocket();
    if (manual) state.connectionSeq += 1;
    markDisconnected({ preservePlayback: !manual });
  }

  async function enqueueUrl(url, track = null) {
    const cleaned = String(url || "").trim();
    if (!cleaned) return;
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
    if (els.q && els.q.value.trim() === cleaned) els.q.value = "";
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
      },
      { errorMessage: "Could not add that track." }
    );
  }

  async function enqueueRandomSong() {
    if (state.randomPending) return;
    state.randomPending = true;
    setControlsEnabled();
    try {
      const requestId = newRequestId();
      await queueOptimisticCommand(
        "cmd.enqueue_random",
        {
          requestedBy: state.profile.requestedBy || "web-user",
          clientId: state.profile.clientName || state.profile.requestedBy || "web-client",
        },
        {
          id: requestId,
          requestId,
          kind: "enqueue",
          track: { title: "Random song" },
          label: "Choosing a random song…",
          expectedTrackKeys: [],
          reconcileDomains: ["now", "queue"],
          baselineRevision: { ...state.optimistic.serverRevision },
          baselineStructure: playbackStructureSignature(),
        },
        { errorMessage: "Could not queue a random song." }
      );
    } finally {
      state.randomPending = false;
      setControlsEnabled();
    }
  }

  async function enqueueRandomHour() {
    if (state.randomPending) return;
    state.randomPending = true;
    setControlsEnabled();
    try {
      const requestId = newRequestId();
      await queueOptimisticCommand(
        "cmd.enqueue_random_hour",
        {
          requestedBy: state.profile.requestedBy || "web-user",
          clientId: state.profile.clientName || state.profile.requestedBy || "web-client",
        },
        {
          id: requestId,
          requestId,
          kind: "enqueue",
          track: { title: "Random hour" },
          label: "Adding about one hour…",
          expectedTrackKeys: [],
          reconcileDomains: ["now", "queue"],
          baselineRevision: { ...state.optimistic.serverRevision },
          baselineStructure: playbackStructureSignature(),
        },
        { errorMessage: "Could not queue one hour of random songs." }
      );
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
    const playback = getProjectedPlayback();
    const next = playback.queue[0] || null;
    const requestId = newRequestId();
    await queueOptimisticCommand(
      "cmd.skip",
      {},
      {
        id: requestId,
        requestId,
        kind: "skip",
        previousNow: playback.now ? { ...playback.now } : null,
        expectedNow: next ? { ...next } : null,
        expectedNowKeys: getTrackIdentityKeys(next),
        expectedQueue: playback.queue.slice(1).map((track) => ({ ...track })),
        expectedQueueKeys: playback.queue.slice(1).map((track) => getTrackIdentityKeys(track)[0] || getTrackKey(track)),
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
        timeoutMs: SEEK_RESET_MS,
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
    document.querySelectorAll(".favorite-toggle").forEach((node) => {
      node.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        toggleFavouriteFromButton(node);
      };
      node.ondragstart = (event) => {
        event.preventDefault();
        event.stopPropagation();
      };
    });

    document.querySelectorAll(".queue-item[draggable='true'][data-url]").forEach((node) => {
      const getNodeUrl = () => decodeURIComponent(node.getAttribute("data-url") || "");
      const getNodeTrack = () => {
        const mode = node.getAttribute("data-source-mode") || "";
        const index = Number(node.getAttribute("data-source-index") || 0);
        return getFavouriteTrack(mode, Number.isInteger(index) ? index : 0);
      };

      node.ondragstart = (event) => {
        const url = getNodeUrl();
        const track = getNodeTrack();
        event.dataTransfer.setData("text/plain", url);
        event.dataTransfer.setData("application/json", JSON.stringify({ url, track }));
        event.dataTransfer.effectAllowed = "copy";
      };

      node.ondblclick = async () => {
        const url = getNodeUrl();
        if (url) await enqueueUrl(url, getNodeTrack());
      };

      node.onkeydown = async (event) => {
        if (event.key === "Enter") {
          const url = getNodeUrl();
          if (url) await enqueueUrl(url, getNodeTrack());
        }
      };
    });
    wireQueueReorderActions();
  }

  function getQueueDragIndex(event) {
    const raw = event.dataTransfer?.getData(QUEUE_REORDER_DRAG_MIME) || "";
    if (!raw && state.reorder.dragFromIndex === null) return null;
    const index = Number(raw || state.reorder.dragFromIndex);
    return Number.isInteger(index) ? index : null;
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
    const targetIndex = Number(node.getAttribute("data-queue-index"));
    if (!Number.isInteger(targetIndex)) return fromIndex;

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

  function wireQueueReorderActions() {
    document.querySelectorAll(".queue-row").forEach((node) => {
      if (node.getAttribute("data-reorderable") !== "true") return;
      const handle = node.querySelector(".queue-drag-handle[draggable='true']");
      if (!handle) return;

      handle.ondragstart = (event) => {
        if (!canReorderQueue()) {
          event.preventDefault();
          return;
        }
        const index = Number(node.getAttribute("data-queue-index"));
        if (!Number.isInteger(index)) {
          event.preventDefault();
          return;
        }

        state.reorder.dragFromIndex = index;
        node.classList.add("dragging");
        handle.setAttribute("aria-grabbed", "true");
        event.dataTransfer.setData(QUEUE_REORDER_DRAG_MIME, String(index));
        event.dataTransfer.effectAllowed = "move";
      };

      node.ondragover = (event) => {
        const fromIndex = getQueueDragIndex(event);
        if (!canReorderQueue() || fromIndex === null) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "move";
        showQueueDropIndicator(node, event);
      };

      node.ondragleave = () => {
        node.classList.remove("drop-before", "drop-after");
      };

      node.ondrop = (event) => {
        const fromIndex = getQueueDragIndex(event);
        if (!canReorderQueue() || fromIndex === null) return;
        event.preventDefault();
        event.stopPropagation();
        const toIndex = getQueueDropIndex(node, event, fromIndex);
        clearQueueDropIndicators();
        reorderQueue(fromIndex, toIndex);
      };

      handle.ondragend = () => {
        node.classList.remove("dragging");
        handle.setAttribute("aria-grabbed", "false");
        state.reorder.dragFromIndex = null;
        clearQueueDropIndicators();
      };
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
    try {
      const data = await getLocalJson("/api/favourites");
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
    const lane = overlapping?.lane || `favourite:${affectedKeys[0]}`;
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
      lane,
    });
    const previous = state.favourites.lanes.get(lane) || Promise.resolve();
    const run = previous.catch(() => {}).then(async () => {
      if (op.cancelled || !state.optimistic.operations.includes(op)) return;
      op.sent = true;
      try {
        const response = await fetch("/api/favourites", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ track, favourited: op.favourited }),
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
    state.favourites.lanes.set(lane, run);
    run.finally(() => {
      if (state.favourites.lanes.get(lane) === run) state.favourites.lanes.delete(lane);
    });
    await run;
  }

  function getFavouriteTrack(mode, index) {
    const playback = getProjectedPlayback();
    const favourites = getProjectedFavourites();
    if (mode === "now") return playback.now;
    if (mode === "search") return state.search.items[index];
    if (mode === "queue") return playback.queue[index];
    if (mode === "history") return playback.history[index];
    if (mode === "most") return playback.mostPlayed[index];
    if (mode === "favs") return favourites.items[index];
    return null;
  }

  async function toggleFavouriteFromButton(button) {
    const mode = button.getAttribute("data-favourite-mode") || "";
    const index = Number(button.getAttribute("data-favourite-index") || 0);
    const track = getFavouriteTrack(mode, Number.isInteger(index) ? index : 0);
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
    if (els.btnRandom) els.btnRandom.onclick = enqueueRandomSong;
    if (els.btnRandomHour) els.btnRandomHour.onclick = enqueueRandomHour;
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
          els.trackSearchInput.blur();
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
        if (els.trackSearchInput) {
          els.trackSearchInput.value = "";
          els.trackSearchInput.focus();
        }
        state.search.tags = [];
        state.search.visible = true;
        resetSearchResults("");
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
      };
    }

    if (els.tabHistory) {
      els.tabHistory.onclick = () => {
        state.view.historyMostTab = "history";
        renderHistoryMostTabs();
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
      clearResyncTimers();
      state.page.needsFreshPlaybackState = true;
      return;
    }

    startForegroundTimers();
    playhead.lastTickMs = monotonicNowMs();
    renderAll(true);
    requestFreshPlaybackState({ force: true });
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
    wireDropTarget();
    wirePlayheadSeek();
    window.addEventListener("resize", () => fitRenderedThumbs());
    document.addEventListener("visibilitychange", handleVisibilityChange);
    startForegroundTimers();

    let cfg = { relayUrl: "", token: "", role: "user", requestedBy: "web-user", clientName: "web-client", serverId: "main", autoConnect: false };
    try { cfg = await loadServerConfig(); }
    catch (err) { console.warn(err); }

    state.profile = cfg;
    await loadFavourites();
    renderAll(true);
    checkFrontendUpdate(false);

    if (cfg.autoConnect !== false && cfg.relayUrl && cfg.token) connect();
  }

  window.FerginandFrontend = { connect, disconnect, sendCommand, state };
  boot();
})();
