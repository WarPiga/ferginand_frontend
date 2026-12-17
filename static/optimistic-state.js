// Pure optimistic-state helpers shared by the browser and Node tests.
(function exposeOptimisticState(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.FerginandOptimistic = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createOptimisticState() {
  "use strict";

  function clonePlayback(playback) {
    const source = playback || {};
    return {
      status: { ...(source.status || {}) },
      now: source.now ? { ...source.now } : null,
      queue: Array.isArray(source.queue) ? source.queue.map((item) => ({ ...item })) : [],
      history: Array.isArray(source.history) ? source.history.map((item) => ({ ...item })) : [],
      mostPlayed: Array.isArray(source.mostPlayed) ? source.mostPlayed.map((item) => ({ ...item })) : [],
    };
  }

  function moveQueueItem(items, fromIndex, toIndex) {
    const next = Array.isArray(items) ? items.slice() : [];
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= next.length ||
      toIndex >= next.length
    ) return next;
    const [item] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, item);
    return next;
  }

  function applyPlaybackOperation(playback, operation) {
    const op = operation || {};
    if (op.cancelled || op.effectObserved) return playback;

    if (op.kind === "set-playing") {
      const playing = !!op.playing;
      playback.status = { ...playback.status, state: playing ? "playing" : "paused" };
      if (playback.now) playback.now = { ...playback.now, paused: !playing };
    } else if (op.kind === "seek") {
      if (playback.now) {
        const position = Math.max(0, Number(op.position) || 0);
        playback.now = { ...playback.now, position, positionSeconds: position, positionMs: position * 1000 };
      }
    } else if (op.kind === "skip") {
      const previous = op.dynamicQueue ? playback.now : (op.previousNow || playback.now);
      const hasExpectedNow = !op.dynamicQueue && Object.prototype.hasOwnProperty.call(op, "expectedNow");
      const next = hasExpectedNow ? op.expectedNow : (playback.queue[0] || null);
      playback.queue = !op.dynamicQueue && Array.isArray(op.expectedQueue) ? op.expectedQueue : playback.queue.slice(1);
      if (previous) {
        const previousKey = String(previous.id || previous.itemId || previous.url || previous.title || "");
        const alreadyPresent = playback.history.some((item) => (
          String(item.id || item.itemId || item.url || item.title || "") === previousKey
        ));
        if (!alreadyPresent) playback.history = [{ ...previous, __optimisticPending: true, __optimisticId: op.id }, ...playback.history];
      }
      playback.now = next ? {
        ...next,
        paused: false,
        position: 0,
        positionSeconds: 0,
        positionMs: 0,
      } : null;
      playback.status = { ...playback.status, state: next ? "playing" : "idle" };
    } else if (op.kind === "stop") {
      const previous = op.previousNow || playback.now;
      if (previous) {
        const previousKey = String(previous.id || previous.itemId || previous.url || previous.title || "");
        const alreadyPresent = playback.history.some((item) => (
          String(item.id || item.itemId || item.url || item.title || "") === previousKey
        ));
        if (!alreadyPresent) playback.history = [{ ...previous, __optimisticPending: true, __optimisticId: op.id }, ...playback.history];
      }
      playback.now = null;
      playback.queue = [];
      playback.status = { ...playback.status, state: "idle" };
    } else if (op.kind === "enqueue") {
      playback.queue = [...playback.queue, {
        ...(op.track || {}),
        title: op.track?.title || op.label || "Adding track…",
        __optimisticPending: true,
        __optimisticId: op.id,
        __optimisticLabel: op.label || "Adding…",
      }];
    } else if (op.kind === "reorder") {
      playback.queue = moveQueueItem(playback.queue, Number(op.fromIndex), Number(op.toIndex));
    }
    return playback;
  }

  function projectPlayback(serverPlayback, operations) {
    const source = serverPlayback || {};
    const projected = {
      status: source.status || {}, now: source.now || null, queue: source.queue || [],
      history: source.history || [], mostPlayed: source.mostPlayed || [],
    };
    return (operations || []).reduce((view, op) => applyPlaybackOperation(view, op), projected);
  }

  function keysFor(track, identify) {
    if (!track) return [];
    const keys = typeof identify === "function" ? identify(track) : [];
    return Array.from(new Set((keys || []).map(String).filter(Boolean)));
  }

  function keysOverlap(left, right) {
    const lookup = new Set(left || []);
    return (right || []).some((key) => lookup.has(key));
  }

  function queueKeys(playback, identify) {
    return (playback?.queue || []).map((track) => track.queueItemId || keysFor(track, identify)[0] || "");
  }

  function operationMatches(operation, serverPlayback, identify) {
    const op = operation || {};
    const server = serverPlayback || {};
    const stateName = String(server.status?.state || "").toLowerCase();

    if (op.kind === "set-playing") {
      return op.playing
        ? stateName === "playing" || server.now?.paused === false
        : stateName === "paused" || server.now?.paused === true;
    }
    if (op.kind === "seek") {
      const raw = server.now?.positionMs !== undefined
        ? Number(server.now.positionMs) / 1000
        : Number(server.now?.positionSeconds ?? server.now?.position);
      return Number.isFinite(raw) && Math.abs(raw - Number(op.position || 0)) <= 3;
    }
    if (op.kind === "skip") {
      if (op.expectedNowQueueItemId && server.now?.queueItemId) {
        return op.expectedNowQueueItemId === server.now.queueItemId;
      }
      const actual = keysFor(server.now, identify);
      const nowMatches = !op.expectedNowKeys?.length ? !server.now : keysOverlap(op.expectedNowKeys, actual);
      if (!nowMatches) return false;
      if (!Array.isArray(op.expectedQueueKeys)) return true;
      const actualQueue = queueKeys(server, identify);
      return op.expectedQueueKeys.length === actualQueue.length &&
        op.expectedQueueKeys.every((key, index) => key === actualQueue[index]);
    }
    if (op.kind === "stop") return !server.now && (!server.queue || server.queue.length === 0);
    if (op.kind === "enqueue") {
      if (!op.expectedTrackKeys?.length) return !!op.serverChanged;
      const candidates = [server.now, ...(server.queue || [])].filter(Boolean);
      const occurrences = candidates.filter((track) => keysOverlap(op.expectedTrackKeys, keysFor(track, identify))).length;
      return occurrences >= Math.max(1, Number(op.expectedOccurrence) || 1);
    }
    if (op.kind === "reorder") {
      const expected = op.expectedQueueKeys || [];
      const actual = queueKeys(server, identify);
      return !!op.serverChanged && expected.length === actual.length && expected.every((key, index) => key === actual[index]);
    }
    return false;
  }

  function projectFavourites(serverState, operations, identify) {
    const state = serverState || {};
    let items = Array.isArray(state.items) ? state.items.slice() : [];
    const keys = new Set(Array.from(state.keys || [], String));

    for (const op of operations || []) {
      if (op.cancelled || op.kind !== "favourite") continue;
      const affected = Array.from(new Set([...(op.identityKeys || []), ...keysFor(op.track, identify)]));
      const removed = [];
      items = items.filter((item) => {
        const itemKeys = keysFor(item, identify);
        const matches = keysOverlap(affected, itemKeys);
        if (matches) removed.push(...itemKeys);
        return !matches;
      });
      [...affected, ...removed].forEach((key) => keys.delete(key));
      if (op.favourited) {
        items.unshift({ ...(op.track || {}), __optimisticPending: true, __optimisticId: op.id });
        affected.forEach((key) => keys.add(key));
      }
    }
    return { items, keys };
  }

  return {
    clonePlayback,
    moveQueueItem,
    projectPlayback,
    operationMatches,
    projectFavourites,
  };
});
