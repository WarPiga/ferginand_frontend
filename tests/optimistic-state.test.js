"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const optimistic = require("../static/optimistic-state.js");

const identify = (track) => track ? [String(track.id || track.url || track.title || "")].filter(Boolean) : [];

function playback() {
  return {
    status: { state: "playing" },
    now: { id: "a", title: "A", duration: 100, position: 10, paused: false },
    queue: [{ id: "b", title: "B" }, { id: "c", title: "C" }, { id: "d", title: "D" }],
    history: [],
    mostPlayed: [],
  };
}

test("latest pause/resume intent projects without mutating server state", () => {
  const server = playback();
  const paused = optimistic.projectPlayback(server, [{ id: "p", kind: "set-playing", playing: false }]);
  const resumed = optimistic.projectPlayback(server, [
    { id: "p", kind: "set-playing", playing: false },
    { id: "r", kind: "set-playing", playing: true },
  ]);
  assert.equal(paused.status.state, "paused");
  assert.equal(paused.now.paused, true);
  assert.equal(resumed.status.state, "playing");
  assert.equal(resumed.now.paused, false);
  assert.equal(server.now.paused, false);
});

test("rapid seek uses the latest projected target", () => {
  const view = optimistic.projectPlayback(playback(), [
    { id: "s1", kind: "seek", position: 30 },
    { id: "s2", kind: "seek", position: 72 },
  ]);
  assert.equal(view.now.position, 72);
  assert.equal(view.now.positionMs, 72000);
});

test("a remaining skip is replayed over authoritative playback after an earlier failure", () => {
  const server = playback();
  const skip = { id: "second", kind: "skip", dynamicQueue: true, expectedNow: server.queue[1] };
  const view = optimistic.projectPlayback(server, [skip]);
  assert.equal(view.now.id, "b");
  assert.deepEqual(view.queue.map((track) => track.id), ["c", "d"]);
  assert.strictEqual(view.mostPlayed, server.mostPlayed);
});

test("skip confirmation distinguishes two occurrences of the same track", () => {
  const server = playback();
  const first = { ...server.now, queueItemId: "first" };
  const second = { ...server.now, queueItemId: "second" };
  const skip = { kind: "skip", expectedNowKeys: [server.now.id], expectedNowQueueItemId: "second" };
  assert.equal(optimistic.operationMatches(skip, { ...server, now: first }, identify), false);
  assert.equal(optimistic.operationMatches(skip, { ...server, now: second }, identify), true);
});

test("consecutive skips advance the queue and optimistic history in order", () => {
  const view = optimistic.projectPlayback(playback(), [
    { id: "s1", kind: "skip" },
    { id: "s2", kind: "skip" },
  ]);
  assert.equal(view.now.id, "c");
  assert.deepEqual(view.queue.map((track) => track.id), ["d"]);
  assert.deepEqual(view.history.map((track) => track.id), ["b", "a"]);
});

test("stop supersedes earlier transport projections", () => {
  const view = optimistic.projectPlayback(playback(), [
    { id: "pause", kind: "set-playing", playing: false },
    { id: "seek", kind: "seek", position: 50 },
    { id: "stop", kind: "stop" },
  ]);
  assert.equal(view.now, null);
  assert.deepEqual(view.queue, []);
  assert.equal(view.status.state, "idle");
});

test("enqueue placeholders and reorder are projected", () => {
  const view = optimistic.projectPlayback(playback(), [
    { id: "enqueue", kind: "enqueue", track: { id: "e", title: "E" }, label: "Adding…" },
    { id: "move", kind: "reorder", fromIndex: 3, toIndex: 0 },
  ]);
  assert.deepEqual(view.queue.map((track) => track.id), ["e", "b", "c", "d"]);
  assert.equal(view.queue[0].__optimisticPending, true);
  assert.equal(view.queue[0].__optimisticLabel, "Adding…");
});

test("authoritative state matching covers every playback operation", () => {
  const server = playback();
  assert.equal(optimistic.operationMatches({ kind: "set-playing", playing: true }, server, identify), true);
  assert.equal(optimistic.operationMatches({ kind: "seek", position: 12 }, server, identify), true);
  assert.equal(optimistic.operationMatches({ kind: "skip", expectedNowKeys: ["a"] }, server, identify), true);
  assert.equal(optimistic.operationMatches({ kind: "enqueue", expectedTrackKeys: ["b"], expectedOccurrence: 1 }, server, identify), true);
  assert.equal(optimistic.operationMatches({ kind: "enqueue", expectedTrackKeys: ["b"], expectedOccurrence: 2 }, server, identify), false);
  assert.equal(optimistic.operationMatches({ kind: "enqueue", expectedTrackKeys: [], serverChanged: true }, server, identify), true);
  assert.equal(optimistic.operationMatches({ kind: "reorder", expectedQueueKeys: ["b", "c", "d"], serverChanged: true }, server, identify), true);
  assert.equal(optimistic.operationMatches({ kind: "stop" }, { ...server, now: null, queue: [] }, identify), true);
});

test("failed or timed-out operations roll back by removing them", () => {
  const server = playback();
  const pending = [{ id: "pause", kind: "set-playing", playing: false }];
  assert.equal(optimistic.projectPlayback(server, pending).status.state, "paused");
  assert.equal(optimistic.projectPlayback(server, []).status.state, "playing");
});

test("later pending intent replays over corrected server state", () => {
  const corrected = { ...playback(), status: { state: "paused" }, now: { ...playback().now, paused: true } };
  const view = optimistic.projectPlayback(corrected, [{ id: "resume", kind: "set-playing", playing: true }]);
  assert.equal(view.status.state, "playing");
  assert.equal(view.now.paused, false);
});

test("an observed server effect is not projected a second time before ack", () => {
  const serverAfterFirstSkip = {
    ...playback(),
    now: { id: "b", title: "B", paused: false },
    queue: [{ id: "c", title: "C" }, { id: "d", title: "D" }],
  };
  const view = optimistic.projectPlayback(serverAfterFirstSkip, [{
    id: "skip",
    kind: "skip",
    effectObserved: true,
    expectedNow: { id: "b", title: "B" },
    expectedQueue: serverAfterFirstSkip.queue,
  }]);
  assert.equal(view.now.id, "b");
  assert.deepEqual(view.queue.map((track) => track.id), ["c", "d"]);
});

test("favourite projection applies rapid latest-intent toggles everywhere", () => {
  const server = { items: [], keys: new Set() };
  const track = { id: "a", title: "A" };
  const added = optimistic.projectFavourites(server, [
    { id: "add", kind: "favourite", track, identityKeys: ["a"], favourited: true },
  ], identify);
  const removedAgain = optimistic.projectFavourites(server, [
    { id: "add", kind: "favourite", track, identityKeys: ["a"], favourited: true },
    { id: "remove", kind: "favourite", track, identityKeys: ["a"], favourited: false },
  ], identify);
  assert.deepEqual(added.items.map((item) => item.id), ["a"]);
  assert.equal(added.keys.has("a"), true);
  assert.deepEqual(removedAgain.items, []);
  assert.equal(removedAgain.keys.has("a"), false);
});

test("late or cancelled operations are ignored by projection", () => {
  const view = optimistic.projectPlayback(playback(), [
    { id: "late", kind: "stop", cancelled: true },
  ]);
  assert.equal(view.now.id, "a");
  assert.deepEqual(view.queue.map((track) => track.id), ["b", "c", "d"]);
});
