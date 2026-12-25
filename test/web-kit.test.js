/**
 * The web kit's moving parts, without a browser: the outbox (order,
 * idempotency keys, provisional ids, when it stops), the live channel
 * (grouping, resync, reconnection) and the new-version notice; and the
 * colours of every product, measured.
 *
 *   npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { installFakeDom } from './fake-dom.js';

installFakeDom();
const { createOutbox, sendWhileAway, tempId, isTempId } = await import('../web/outbox.js');
const { memoryLocal } = await import('../web/local.js');
const { api, setPatience, Offline, SessionExpired, ApiError, retryAfterMs } = await import('../web/api.js');
const { connectLive } = await import('../web/live.js');
const { createLive } = await import('../live.js');
const { watchUpdates, applyUpdate } = await import('../web/update.js');

/* ---------------------------------- api ----------------------------------- */

test('api: without patience it waits; with it a slow read or keyed write is no network, never a keyless write', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  // A server that never answers, unless the request gives up.
  globalThis.fetch = (path, { method, signal } = {}) => new Promise((resolve, reject) => {
    seen.push({ method, path, signal: Boolean(signal) });
    signal?.addEventListener('abort', () => reject(signal.reason));
    if (path.endsWith('/fast')) resolve({ ok: true, json: async () => ({ ok: 1 }) });
  });
  try {
    api.get('/api/slow');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(seen.at(-1).signal, false, 'without setPatience nothing gives up, as before');

    setPatience(20);
    await assert.rejects(api.get('/api/slow'), Offline);
    await assert.rejects(api.write('PATCH', '/api/slow', {}, { key: 'k1' }), Offline);
    assert.deepEqual(await api.get('/api/fast'), { ok: 1 });
    api.post('/api/slow', {});
    api.upload('/api/slow', { type: 'image/png' });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(seen.slice(-2).map((s) => s.signal), [false, false], 'a write without a key and an upload wait');
  } finally {
    setPatience(null);
    globalThis.fetch = realFetch;
  }
});

test('api: an answer whose body is cut by the wait is no network, not an empty answer', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (path, { signal } = {}) => ({
    ok: true,
    json: () => new Promise((resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason))),
  });
  try {
    setPatience(20);
    await assert.rejects(api.get('/api/notes'), Offline);
  } finally {
    setPatience(null);
    globalThis.fetch = realFetch;
  }
});

/* --------------------------------- outbox --------------------------------- */

test('the outbox sends in order, with each change’s id as its key, and swaps provisional ids', async () => {
  const sent = [];
  let next = 40;
  const created = [];
  const outbox = createOutbox({
    local: memoryLocal(), locks: null,
    send: async (op) => {
      sent.push({ method: op.method, path: op.path, body: op.body, key: op.id });
      return op.method === 'POST' && op.path === '/api/notes' ? { id: next++ } : { ok: true };
    },
    onCreated: (info) => created.push([info.tempId, info.id]),
  });
  const draft = tempId();
  assert.ok(isTempId(draft));
  await outbox.add({ method: 'POST', path: '/api/notes', body: { text: 'a', client_ref: draft }, tempId: draft });
  await outbox.add({ method: 'PATCH', path: `/api/notes/${draft}`, body: { text: 'ab' } });
  await outbox.add({ method: 'POST', path: '/api/links', body: { note: draft } });
  assert.equal(await outbox.count(), 3);

  const report = await outbox.flush();
  assert.equal(report.sent, 3);
  assert.equal(report.left, 0);
  assert.deepEqual(sent.map((s) => `${s.method} ${s.path}`), ['POST /api/notes', 'PATCH /api/notes/40', 'POST /api/links']);
  assert.deepEqual(sent[2].body, { note: '40' }, 'the body points at the real id too');
  assert.equal(new Set(sent.map((s) => s.key)).size, 3, 'a key per change');
  assert.deepEqual(created, [[draft, 40]]);
});

test('the outbox waits without a signal, a session or a server, and gives conflicts to the app', async () => {
  const local = memoryLocal();
  let mode = 'offline';
  const conflicts = [];
  const dropped = [];
  const outbox = createOutbox({
    local, locks: null,
    send: async (op) => {
      if (mode === 'offline') throw new Offline();
      if (mode === 'expired') throw new SessionExpired(401, 'unauthorized');
      if (mode === 'down') throw new ApiError(503, 'unavailable');
      if (op.path.endsWith('/1')) throw new ApiError(409, 'note_conflict', { note: { id: 1 } });
      if (op.path.endsWith('/2')) throw new ApiError(404, 'not_found');
      return {};
    },
    onConflict: ({ op, error }) => conflicts.push([op.path, error.code]),
    onDropped: ({ op, error }) => dropped.push([op.path, error.code]),
  });
  await outbox.add({ method: 'PATCH', path: '/api/notes/1', body: {} });
  await outbox.add({ method: 'PATCH', path: '/api/notes/2', body: {} });
  await outbox.add({ method: 'PATCH', path: '/api/notes/3', body: {} });
  const firstKey = (await outbox.pending())[0].id;

  for (mode of ['offline', 'expired', 'down']) {
    const report = await outbox.flush();
    assert.equal(report.sent, 0, mode);
    assert.equal(report.left, 3, `${mode}: everything waits`);
  }
  assert.equal((await outbox.pending())[0].id, firstKey, 'the same change keeps the same key');

  mode = 'up';
  const report = await outbox.flush();
  assert.equal(report.sent, 1);
  assert.deepEqual(conflicts, [['/api/notes/1', 'note_conflict']]);
  assert.deepEqual(dropped, [['/api/notes/2', 'not_found']]);
  assert.equal(report.left, 0);

  // A change that still points at something whose creation never came.
  await outbox.add({ method: 'PATCH', path: '/api/notes/tmp-gone', body: {} });
  await outbox.flush();
  assert.equal(dropped.at(-1)[1], 'lost_creation');
});

test('one flush at a time, and another tab holding the lock leaves this one alone', async () => {
  let calls = 0;
  let release;
  const outbox = createOutbox({
    local: memoryLocal(),
    locks: { request: async (name, options, fn) => fn(null) },
    send: async () => { calls++; return {}; },
  });
  await outbox.add({ method: 'POST', path: '/api/x', body: {} });
  assert.equal(await outbox.flush(), null, 'the lock is somebody else’s');
  assert.equal(calls, 0);

  const slow = createOutbox({
    local: memoryLocal(), locks: null,
    send: () => new Promise((resolve) => { calls++; release = resolve; }),
  });
  await slow.add({ method: 'POST', path: '/api/x', body: {} });
  const first = slow.flush();
  const second = slow.flush();
  await new Promise((r) => setTimeout(r, 0));
  release({});
  assert.equal((await first).sent, 1);
  assert.equal(await second, null);
  assert.equal(calls, 1);
});

/** A memoryLocal() that counts what is read from it: records whose value came back, and calls. */
function countedLocal() {
  const local = memoryLocal();
  const seen = { calls: 0, read: 0 };
  const counted = { seen };
  for (const [name, fn] of Object.entries(local)) {
    counted[name] = async (...args) => {
      seen.calls += 1;
      if (name === 'rewrite') {
        const change = args[1];
        args[1] = (value, key) => { seen.read += 1; return change(value, key); };
      }
      const out = await fn(...args);
      if (name === 'entries') seen.read += out.length;
      if ((name === 'first' || name === 'get') && out !== undefined) seen.read += 1;
      return out;
    };
  }
  return counted;
}

test('the outbox reads no queued change to add or count one, and each once to send them (it read the whole queue each time)', async () => {
  const local = countedLocal();
  const counts = [];
  let id = 100;
  const outbox = createOutbox({ local, locks: null, onCount: (n) => counts.push(n) });
  const N = 200;
  let current = '1';
  for (let i = 0; i < N; i++) {
    if (i % 4 === 0) {
      current = tempId();
      await outbox.add({ method: 'POST', path: '/api/notes', body: { text: 'x'.repeat(500) }, tempId: current });
    } else {
      await outbox.add({ method: 'PATCH', path: `/api/notes/${current}`, body: { text: 'y'.repeat(500), note: current } });
    }
  }
  assert.equal(local.seen.read, 0, 'adding 200 read none of them (it read 20,100 before)');
  assert.deepEqual(counts.slice(0, 3), [1, 2, 3]);
  assert.equal(counts.at(-1), N);

  const sends = [];
  const before = local.seen.read;
  const sender = createOutbox({ local, locks: null, send: async (op) => { sends.push(op); return op.method === 'POST' ? { id: id++ } : {}; } });
  const report = await sender.flush();
  assert.deepEqual([report.sent, report.dropped.length, report.left], [N, 0, 0]);
  assert.ok(sends.every((op) => !isTempId(op.path.split('/').pop()) && !isTempId(op.body?.note)), 'every provisional id swapped');
  assert.deepEqual(sends.map((op) => op.method).slice(0, 5), ['POST', 'PATCH', 'PATCH', 'PATCH', 'POST'], 'in order');
  // One record per change sent, plus one pass over what is left after each of the 50 creations.
  const read = local.seen.read - before;
  assert.ok(read <= N + 50 * N / 2 + 50, `${read} records read to send ${N} (it read 25,150 before)`);
});

test('memoryLocal: count, first and rewrite, as openLocal’s', async () => {
  const local = memoryLocal();
  assert.equal(await local.count('outbox'), 0);
  assert.equal(await local.first('outbox'), undefined);
  await local.put('outbox', 'b', { n: 2 });
  await local.put('outbox', 'a', { n: 1 });
  await local.put('outbox', 'c', { n: 3 });
  assert.equal(await local.count('outbox'), 3);
  assert.deepEqual(await local.first('outbox'), ['a', { n: 1 }], 'by key, not by when it was put');
  const visited = [];
  const changed = await local.rewrite('outbox', (value, key) => { visited.push(key); return value.n % 2 ? { n: value.n * 10 } : undefined; });
  assert.equal(changed, 2);
  assert.deepEqual(visited, ['a', 'b', 'c']);
  assert.deepEqual(await local.entries('outbox'), [['a', { n: 10 }], ['b', { n: 2 }], ['c', { n: 30 }]]);
});

test('the outbox still works on a store without count, first and rewrite (an app’s own)', async () => {
  const full = memoryLocal();
  const plain = { get: full.get, put: full.put, delete: full.delete, entries: full.entries, clear: full.clear };
  let id = 7;
  const draft = tempId();
  const sent = [];
  const outbox = createOutbox({ local: plain, locks: null, send: async (op) => { sent.push(op.path); return op.method === 'POST' ? { id: id++ } : {}; } });
  await outbox.add({ method: 'POST', path: '/api/notes', body: {}, tempId: draft });
  await outbox.add({ method: 'PATCH', path: `/api/notes/${draft}`, body: {} });
  assert.equal(await outbox.count(), 2);
  const report = await outbox.flush();
  assert.deepEqual([report.sent, report.left, sent], [2, 0, ['/api/notes', '/api/notes/7']]);
});

/* ---------------------------------- live ---------------------------------- */

class FakeSource {
  static last = null;
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = {};
    FakeSource.last = this;
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  emit(type, message = {}) { for (const fn of this.listeners[type] || []) fn(message); }
  close() { this.readyState = 2; this.closed = true; }
}

function fakeTimers() {
  let now = 0;
  let queue = [];
  return {
    setTimeout: (fn, ms) => { const id = Symbol('t'); queue.push({ id, at: now + ms, fn }); return id; },
    clearTimeout: (id) => { queue = queue.filter((t) => t.id !== id); },
    setInterval: () => 0,
    clearInterval: () => {},
    advance(ms) {
      now += ms;
      for (;;) {
        const due = queue.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        queue = queue.filter((t) => t !== due);
        due.fn();
      }
    },
  };
}


test('the outbox keeps a change the server answers busy (429, 408, 425) and tries again when it said', async () => {
  const realSetTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; };
  try {
    const local = memoryLocal();
    let answer = 429;
    const dropped = [];
    const sent = [];
    const outbox = createOutbox({
      local, locks: null,
      send: async (op) => {
        if (answer) {
          const error = new ApiError(answer, 'rate_limited');
          if (answer === 429) error.retryAfter = 7000;
          throw error;
        }
        sent.push(op.path);
        return {};
      },
      onDropped: ({ op }) => dropped.push(op.path),
    });
    await outbox.add({ method: 'PATCH', path: '/api/tasks/1', body: { done: true } });
    await outbox.add({ method: 'PATCH', path: '/api/tasks/2', body: { done: true } });
    for (answer of [429, 408, 425]) {
      const report = await outbox.flush();
      assert.equal(report.left, 2, `${answer}: both wait`);
    }
    assert.deepEqual(dropped, [], 'nothing dropped for a busy server');
    assert.equal(timers.length, 1, 'one try again at a time');
    assert.equal(timers[0].ms, 7000, 'when the server said');
    answer = 0;
    timers[0].fn();
    await new Promise((r) => realSetTimeout(r, 0));
    assert.deepEqual(sent, ['/api/tasks/1', '/api/tasks/2'], 'sent on the try again');
    assert.equal(await outbox.count(), 0);

    // Stopped (an app that sends itself, or off the page), it waits for the app.
    timers.length = 0;
    answer = 429;
    await outbox.add({ method: 'PATCH', path: '/api/tasks/3', body: {} });
    outbox.stop();
    await outbox.flush();
    assert.equal(timers.length, 0, 'no try again of its own once stopped');
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('Retry-After in seconds or as a date, read as milliseconds', () => {
  assert.equal(retryAfterMs('120'), 120000);
  assert.equal(retryAfterMs(new Date(10_000 + 5000).toUTCString(), 10_000), 5000);
  assert.equal(retryAfterMs(null), null);
  assert.equal(retryAfterMs('soon'), null);
});

test('the first change kept asks for the storage to be kept, once per page', async () => {
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let asked = 0;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { ...(realNavigator?.value || {}), storage: { persisted: async () => false, persist: async () => { asked += 1; return true; } } },
  });
  try {
    const outbox = createOutbox({ local: memoryLocal(), locks: null, send: async () => ({}) });
    await outbox.add({ method: 'PATCH', path: '/api/notes/1', body: {} });
    await outbox.add({ method: 'PATCH', path: '/api/notes/1', body: {} });
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(asked <= 1, 'never twice');
  } finally {
    if (realNavigator) Object.defineProperty(globalThis, 'navigator', realNavigator);
    else delete globalThis.navigator;
  }
});

test('sendWhileAway sends what goes cleanly, swaps provisional ids, and leaves the rest for the app', async () => {
  const local = memoryLocal();
  const outbox = createOutbox({ local, locks: null, owner: () => 7, send: async () => ({}) });
  outbox.stop();
  const draft = tempId();
  await outbox.add({ method: 'POST', path: '/api/notes', body: { text: 'a', client_ref: draft }, tempId: draft });
  await outbox.add({ method: 'PATCH', path: `/api/notes/${draft}`, body: { text: 'ab' } });
  await outbox.add({ method: 'PATCH', path: '/api/notes/9', body: { text: 'theirs' } });
  await outbox.add({ method: 'PATCH', path: '/api/notes/10', body: { text: 'after' } });
  const sent = [];
  const created = [];
  const send = async (op) => {
    if (op.path === '/api/notes/9') throw new ApiError(409, 'note_conflict');
    sent.push(`${op.method} ${op.path}`);
    return op.method === 'POST' ? { id: 40 } : {};
  };

  assert.equal((await sendWhileAway({ local, owner: null, send, locks: null })).stopped, 'owner', 'nobody known: nothing goes');
  assert.equal((await sendWhileAway({ local, owner: 7, send, locks: null, online: () => false })).stopped, 'offline');
  assert.deepEqual(sent, []);

  const report = await sendWhileAway({ local, owner: 7, send, locks: null, onCreated: ({ tempId: t, id }) => created.push([t, id]) });
  assert.deepEqual(sent, ['POST /api/notes', 'PATCH /api/notes/40']);
  assert.deepEqual(created, [[draft, 40]]);
  assert.equal(report.sent, 2);
  assert.equal(report.stopped.status, 409, 'a conflict stops it');
  assert.equal(report.left, 2, 'the conflict and what follows wait for the app');
  assert.deepEqual((await outbox.pending()).map((op) => op.path), ['/api/notes/9', '/api/notes/10']);

  // Another account's change, or one the app must send itself, stops it too, and stays.
  const other = memoryLocal();
  const theirs = createOutbox({ local: other, locks: null, owner: () => 8, send: async () => ({}) });
  theirs.stop();
  await theirs.add({ method: 'PATCH', path: '/api/notes/1', body: {} });
  assert.equal((await sendWhileAway({ local: other, owner: 7, send, locks: null })).stopped, 'owner');
  assert.equal((await sendWhileAway({ local: other, owner: 8, send, locks: null, skip: () => true })).stopped, 'skip');
  assert.equal(await theirs.count(), 1);

  // A tab sending the same queue holds the lock: nothing here.
  const busyLocks = { request: async (name, options, fn) => fn(null) };
  assert.equal((await sendWhileAway({ local: other, owner: 8, send, locks: busyLocks })).stopped, 'locked');
});

test('live: changes grouped, resync after a cut, reconnection with a growing wait', () => {
  const timers = fakeTimers();
  const batches = [];
  const states = [];
  let resyncs = 0;
  let accounts = 0;
  const live = connectLive({
    onChange: (events) => batches.push(events),
    onResync: () => resyncs++,
    onAccount: () => accounts++,
    onState: (s) => states.push(s),
  }, { EventSource: FakeSource, timers, events: ['note'] });

  const first = FakeSource.last;
  first.readyState = 1;
  first.emit('hello');
  assert.equal(live.state, 'open');
  assert.equal(resyncs, 0, 'the first hello is no cut');
  first.emit('change', { data: '{"list_id":1}', lastEventId: 'r.1' });
  first.emit('change', { data: '{"list_id":2}', lastEventId: 'r.2' });
  first.emit('note', { data: '{"id":9}', lastEventId: 'r.3' });
  assert.equal(batches.length, 0);
  timers.advance(300);
  assert.equal(batches.length, 1, 'three events, one reload');
  assert.deepEqual(batches[0].map((e) => [e.event, e.id]), [['change', 'r.1'], ['change', 'r.2'], ['note', 'r.3']]);
  assert.deepEqual(batches[0][0].data, { list_id: 1 });

  first.emit('resync');
  first.emit('account');
  assert.equal(resyncs, 1);
  assert.equal(accounts, 1);

  // EventSource retrying by itself: only the state changes.
  first.readyState = 0;
  first.emit('error');
  assert.equal(live.state, 'connecting');
  first.readyState = 1;
  first.emit('hello');
  assert.equal(resyncs, 2, 'back after a cut: reload what is shown');

  // Closed for good (a 401): opened again after 2 s, then 4 s.
  first.readyState = 2;
  first.emit('error');
  assert.equal(live.state, 'closed');
  timers.advance(1999);
  assert.equal(FakeSource.last, first);
  timers.advance(1);
  const second = FakeSource.last;
  assert.notEqual(second, first);
  second.readyState = 2;
  second.emit('error');
  timers.advance(3999);
  assert.equal(FakeSource.last, second);
  timers.advance(1);
  assert.notEqual(FakeSource.last, second);

  live.stop();
  assert.equal(FakeSource.last.closed, true);
  assert.equal(live.state, 'closed');
  assert.deepEqual(states.slice(0, 2), ['connecting', 'open']);
});

/**
 * A browser's EventSource on the server's real channel (live.js createLive): what the server
 * writes is parsed and handed to the listeners. `cut()` + `resume()`: EventSource coming back by
 * itself, with Last-Event-ID; `fail()`: closed for good, so the page opens a new one.
 */
function bridgedSource(channel, userId) {
  return class BridgedSource {
    static last = null;
    constructor(url) {
      Object.assign(this, { url, listeners: {}, lastEventId: '', readyState: 0 });
      BridgedSource.last = this;
      queueMicrotask(() => this.connect({}));
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    emit(type, message = {}) { for (const fn of this.listeners[type] || []) fn(message); }
    close() { this.readyState = 2; this.req?.emit('close'); }
    connect(headers) {
      if (this.readyState === 2) return;
      this.req = Object.assign(new EventEmitter(), { headers, url: this.url });
      let buffer = '';
      const res = {
        writeHead() {}, setTimeout() {}, end() {},
        write: (chunk) => {
          buffer += chunk;
          for (let i; (i = buffer.indexOf('\n\n')) >= 0;) {
            const block = buffer.slice(0, i);
            buffer = buffer.slice(i + 2);
            const data = /^data: (.*)$/m.exec(block)?.[1];
            if (data === undefined) continue;
            const id = /^id: (.*)$/m.exec(block)?.[1];
            if (id !== undefined) this.lastEventId = id;
            this.emit(/^event: (.*)$/m.exec(block)?.[1] || 'message', { data, lastEventId: this.lastEventId });
          }
          return true;
        },
      };
      this.readyState = 1;
      channel.subscribe(this.req, res, { id: userId });
    }
    cut() { this.req.emit('close'); this.readyState = 0; this.emit('error'); }
    resume() { this.connect(this.lastEventId ? { 'last-event-id': this.lastEventId } : {}); }
    fail() { this.req.emit('close'); this.readyState = 2; this.emit('error'); }
  };
}

test('live: back within what the server remembers, the page gets what it missed and reloads nothing (it reloaded everything each time)', async () => {
  const channel = createLive({ remember: 256 });
  const Source = bridgedSource(channel, 1);
  const timers = fakeTimers();
  const seen = { reloads: 0, notices: [] };
  const live = connectLive({
    onResync: () => { seen.reloads += 1; },
    onChange: (events) => seen.notices.push(events.map((e) => e.data.n)),
  }, { url: '/api/events', EventSource: Source, timers });
  const settle = async () => { await new Promise((r) => setTimeout(r, 0)); timers.advance(300); };
  await settle();
  assert.equal(live.state, 'open');

  channel.publish({ audience: [1], data: { n: 0 } });
  await settle();
  // The network goes; three notices while away; EventSource comes back by itself.
  Source.last.cut();
  for (let n = 1; n <= 3; n++) channel.publish({ audience: [1], data: { n } });
  Source.last.resume();
  await settle();
  assert.deepEqual([seen.reloads, seen.notices], [0, [[0], [1, 2, 3]]], 'what was missed, once, and no reload');

  // A cut with nothing missed: nothing at all.
  Source.last.cut();
  Source.last.resume();
  await settle();
  assert.equal(seen.reloads, 0);

  // Closed for good (a 401): the new channel says in its address where it was.
  const closed = Source.last;
  closed.fail();
  channel.publish({ audience: [1], data: { n: 4 } });
  timers.advance(2000);
  await settle();
  assert.notEqual(Source.last, closed);
  assert.match(Source.last.url, /^\/api\/events\?last=[\w-]+\.\d+$/);
  assert.deepEqual([seen.reloads, seen.notices.at(-1)], [0, [4]]);

  // Too much missed: the server says resync, and the page reloads once (it was twice: resync, then hello).
  Source.last.cut();
  for (let n = 0; n < 300; n++) channel.publish({ audience: [1], data: { n } });
  Source.last.resume();
  await settle();
  assert.equal(seen.reloads, 1);

  // Opened again by hand (Retry, signing in again): from scratch, everything reloaded.
  live.reconnect();
  await settle();
  assert.equal(Source.last.url, '/api/events');
  assert.equal(seen.reloads, 2);
  live.stop();
  channel.close();
});

test('live: a hello after a cut without `replayed` (a server that does not replay), or for someone else, reloads', () => {
  const timers = fakeTimers();
  let resyncs = 0;
  const live = connectLive({ onResync: () => resyncs++ }, { EventSource: FakeSource, timers });
  const source = FakeSource.last;
  source.emit('hello', { data: '{"user_id":1}' });
  source.emit('hello', { data: '{"user_id":1}' });
  assert.equal(resyncs, 1, 'an older server: as before');
  source.emit('hello', { data: '{"user_id":1,"replayed":true}' });
  assert.equal(resyncs, 1);
  source.emit('hello', { data: '{"user_id":2,"replayed":true}' });
  assert.equal(resyncs, 2, 'someone else signed in meanwhile');
  live.stop();
});

/** The shell's channel for every module (`workRegistry().live`), as a test sees it: who subscribed, and stopped. */
function fakeShellLive() {
  const subscriptions = [];
  return {
    subscriptions,
    subscribe(module, handlers, options) {
      const subscription = { module, handlers, options, stopped: false, stop() { this.stopped = true; } };
      subscriptions.push(subscription);
      return subscription;
    },
  };
}

test('live: in the shell’s page a module’s channel is the shell’s, with the same object back', () => {
  const REGISTRY = Symbol.for('cronum.work');
  const shared = fakeShellLive();
  globalThis.document[REGISTRY] = { live: shared };
  try {
    const before = FakeSource.last;
    const states = [];
    const changes = [];
    let resyncs = 0;
    let accounts = 0;
    const live = connectLive({
      onChange: (events) => changes.push(events), onResync: () => resyncs++, onAccount: () => accounts++, onState: (s) => states.push(s),
    }, { EventSource: FakeSource, owner: 'notes', events: ['note'] });
    assert.equal(FakeSource.last, before, 'no channel of its own');
    const [first] = shared.subscriptions;
    assert.equal(first.module, 'notes', 'the module this copy of the kit belongs to');
    assert.deepEqual(first.options, { events: ['note'] });
    assert.equal(live.state, 'closed');

    first.handlers.onState('open');
    first.handlers.onState('open');
    assert.equal(live.state, 'open');
    assert.deepEqual(states, ['open'], 'a state said once');
    first.handlers.onChange([{ event: 'change', id: 'r.1', data: { note: 5 } }]);
    first.handlers.onResync();
    first.handlers.onAccount();
    assert.deepEqual(changes, [[{ event: 'change', id: 'r.1', data: { note: 5 } }]]);
    assert.equal(resyncs, 1);
    assert.equal(accounts, 1);

    live.reconnect();
    assert.equal(first.stopped, true, 'again: the old subscription let go');
    const second = shared.subscriptions[1];
    assert.equal(second.module, 'notes');

    live.stop();
    assert.equal(second.stopped, true);
    assert.equal(live.state, 'closed');
    assert.deepEqual(states, ['open', 'closed']);
    second.handlers.onChange([{ event: 'change' }]);
    second.handlers.onResync();
    assert.equal(changes.length, 1, 'nothing reaches a module once it stopped');
    assert.equal(resyncs, 1);

    // Its own address asked for, or a kit that is no module's (the host's own pages): its own channel.
    connectLive({}, { EventSource: FakeSource, owner: 'notes', url: '/notes/api/other-events' }).stop();
    assert.notEqual(FakeSource.last, before);
    const afterOwn = FakeSource.last;
    connectLive({}, { EventSource: FakeSource }).stop();
    assert.notEqual(FakeSource.last, afterOwn, 'at the root (ownerOf() is null), its own as always');
    assert.equal(shared.subscriptions.length, 2);
  } finally {
    delete globalThis.document[REGISTRY];
  }
  // Outside the shell's page, the module's own channel, as always.
  const before = FakeSource.last;
  connectLive({}, { EventSource: FakeSource, owner: 'notes' }).stop();
  assert.notEqual(FakeSource.last, before);
});

/* --------------------------------- updates -------------------------------- */

test('update: a different fingerprint is announced; closing it keeps it quiet for one round', async () => {
  let serverVersion = 'aaa';
  let clock = 0;
  const notices = [];
  const watcher = watchUpdates({
    onUpdate: (server) => notices.push(server.version),
    fetch: async () => ({ ok: true, json: async () => ({ version: serverVersion }) }),
    loadLocal: async () => ({ version: 'aaa' }),
    timers: fakeTimers(), doc: null, now: () => clock, every: 1000,
  });
  assert.equal(await watcher.check(), false);
  serverVersion = 'bbb';
  assert.equal(await watcher.check(), true);
  assert.deepEqual(notices.slice(-1), ['bbb']);
  watcher.dismiss();
  const count = notices.length;
  await watcher.check();
  assert.equal(notices.length, count, 'closed: not again right away');
  clock += 1000;
  await watcher.check();
  assert.equal(notices.length, count + 1, 'and again on the next round, while it is still new');
  await watcher.check({ announce: true });
  assert.equal(notices.length, count + 2, 'asked by hand, always');

  const offline = watchUpdates({
    onUpdate: () => notices.push('x'),
    fetch: async () => { throw new Error('offline'); },
    loadLocal: async () => ({ version: 'aaa' }),
    timers: fakeTimers(), doc: null,
  });
  assert.equal(await offline.check(), null, 'without a server, nothing is known');
  assert.equal(offline.latest(), null);
});

test('update: quietly, no notice; the new version comes in once the page is out of sight with nothing unsaved', async () => {
  let clock = 0;
  const notices = [];
  let applied = 0;
  let listener = null;
  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => { if (type === 'visibilitychange') listener = fn; },
    removeEventListener: () => {},
  };
  const leave = () => { doc.visibilityState = 'hidden'; listener(); };
  const watcher = watchUpdates({
    onUpdate: (server) => notices.push(server.version),
    fetch: async () => ({ ok: true, json: async () => ({ version: 'bbb' }) }),
    loadLocal: async () => ({ version: 'aaa' }),
    timers: fakeTimers(), doc, now: () => clock, every: 1000, host: async () => null, framed: false,
    quietly: true, apply: () => { applied += 1; },
  });
  assert.equal(await watcher.check(), true);
  assert.deepEqual(notices, [], 'quietly: nothing to press');
  assert.equal(applied, 0, 'in sight: it waits');

  // Out of sight with text in the field that has the focus: still waits.
  doc.activeElement = { tagName: 'TEXTAREA', value: 'half a task' };
  leave();
  assert.equal(applied, 0, 'something typed: not now');
  // Out of sight with nothing typed: in.
  doc.visibilityState = 'visible';
  doc.activeElement = { tagName: 'INPUT', type: 'checkbox', value: 'on' };
  leave();
  assert.equal(applied, 1, 'out of sight, nothing unsaved: in');

  // Found by the timer while out of sight: in at once.
  await watcher.check();
  assert.equal(applied, 2);

  // Asked by hand: the notice, as always.
  await watcher.check({ announce: true });
  assert.deepEqual(notices, ['bbb']);
  // A day without a quiet moment: the notice after all.
  doc.visibilityState = 'visible';
  clock += 24 * 60 * 60 * 1000;
  await watcher.check();
  assert.deepEqual(notices, ['bbb', 'bbb'], 'a day later, the notice');
  watcher.stop();
});

test('update: without quietly, leaving the page brings nothing in', async () => {
  let applied = 0;
  let listener = null;
  const doc = {
    visibilityState: 'visible', activeElement: null, querySelectorAll: () => [],
    addEventListener: (type, fn) => { if (type === 'visibilitychange') listener = fn; }, removeEventListener: () => {},
  };
  const watcher = watchUpdates({
    onUpdate: () => {},
    fetch: async () => ({ ok: true, json: async () => ({ version: 'bbb' }) }),
    loadLocal: async () => ({ version: 'aaa' }),
    timers: fakeTimers(), doc, host: async () => null, framed: false, apply: () => { applied += 1; },
  });
  await watcher.check();
  doc.visibilityState = 'hidden';
  listener();
  assert.equal(applied, 0);
  watcher.stop();
});

test('update: unsaved text is a module’s hold, the focused field with text, or an open dialog’s field with text, also in a frame', async () => {
  const { unsavedText, holdUpdates } = await import('../web/update.js');
  const page = (activeElement = null, fields = []) => ({ activeElement, querySelectorAll: () => fields });
  assert.equal(unsavedText(page()), false);
  assert.equal(unsavedText(null), false);
  assert.equal(unsavedText(page({ tagName: 'INPUT', type: 'text', value: '   ' })), false, 'blank');
  assert.equal(unsavedText(page({ tagName: 'INPUT', type: 'text', value: 'Pan' })), true);
  assert.equal(unsavedText(page({ tagName: 'INPUT', type: 'text', value: 'Pan', readOnly: true })), false, 'nothing written there');
  assert.equal(unsavedText(page({ tagName: 'INPUT', type: 'range', value: '5' })), false, 'not text');
  assert.equal(unsavedText(page({ tagName: 'DIV', isContentEditable: true, textContent: 'A note' })), true, 'an editor');
  assert.equal(unsavedText(page({ tagName: 'BUTTON' })), false);
  assert.equal(unsavedText(page(null, [{ tagName: 'TEXTAREA', value: 'A new task' }])), true, 'an open dialog half filled in');
  assert.equal(unsavedText(page(null, [{ tagName: 'TEXTAREA', value: '' }])), false);
  const frame = { tagName: 'IFRAME', contentDocument: page({ tagName: 'TEXTAREA', value: 'inside' }) };
  assert.equal(unsavedText(page(frame)), true, 'the focus in a frame of the page');
  const foreign = { tagName: 'IFRAME', get contentDocument() { throw new Error('another origin'); } };
  assert.equal(unsavedText(page(foreign)), false);

  let dirty = true;
  const release = holdUpdates(() => dirty);
  assert.equal(unsavedText(page()), true, 'a module says so');
  dirty = false;
  assert.equal(unsavedText(page()), false);
  const broken = holdUpdates(() => { throw new Error('no idea'); });
  assert.equal(unsavedText(page()), true, 'a hold that fails counts as unsaved');
  broken();
  release();
  dirty = true;
  assert.equal(unsavedText(page()), false, 'taken away');
});

test('update: in a host with one worker, the whole app’s version, and no notice in a frame of a host’s page', async () => {
  const asked = [];
  const notices = [];
  const server = { app: '0.3.15', name: 'Cronum Work', version: 'bbb' };
  const options = {
    onUpdate: (theirs) => notices.push(theirs.name),
    fetch: async (url) => { asked.push(url); return { ok: true, json: async () => server }; },
    loadLocal: async () => ({ app: '0.3.14', version: 'aaa', name: 'Cronum Work' }),
    timers: fakeTimers(), doc: null, host: async () => ({ worker: '/sw.js' }),
  };
  const page = watchUpdates({ ...options, framed: false });
  assert.equal(await page.check(), true);
  assert.equal(asked.at(-1), '/version', 'the host’s, at the root');
  assert.ok(notices.length >= 1 && notices.every((n) => n === 'Cronum Work'), 'named after the host');
  const frame = watchUpdates({ ...options, framed: true });
  await new Promise((done) => setTimeout(done, 10));
  notices.length = 0;
  assert.equal(await frame.check({ announce: true }), true, 'a frame knows it');
  assert.deepEqual(notices, [], 'but the host’s page says it, once');
});

test('update: a frame of a host’s page never asks /version by itself, nor on coming back', async () => {
  const asked = [];
  let listened = 0;
  const timers = { ...fakeTimers(), setInterval: () => { throw new Error('no timer in a frame'); } };
  const frame = watchUpdates({
    fetch: async (url) => { asked.push(url); return { ok: true, json: async () => ({ version: 'b' }) }; },
    loadLocal: async () => ({ version: 'a' }),
    timers, doc: { addEventListener: () => { listened += 1; } }, host: async () => ({ worker: '/sw.js' }), framed: true,
  });
  await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual(asked, [], 'the view asks, once for every frame');
  assert.equal(listened, 0);
  assert.equal(frame.loaded().version, 'a', 'its own version is read, for About');
  assert.equal(await frame.check({ announce: true }), true, 'About’s Check still asks');
  assert.deepEqual(asked, ['/version']);
  frame.stop();
});

test('base: the host’s modules are asked once per page, again when fresh, and again after a failure', async () => {
  const { hostModules } = await import('../web/base.js');
  let calls = 0;
  let fail = true;
  const fetch = async () => {
    calls += 1;
    if (fail) throw new Error('offline');
    return { ok: true, status: 200, json: async () => ({ modules: [{ mount: 'a' }] }) };
  };
  await assert.rejects(hostModules({ fetch, fresh: true }));
  fail = false;
  const one = await hostModules({ fetch });
  const two = await hostModules({ fetch });
  assert.equal(one, two);
  assert.equal(calls, 2, 'after the failure, asked again; then the same answer');
  assert.deepEqual(one, { status: 200, answer: { modules: [{ mount: 'a' }] } });
  await hostModules({ fetch, fresh: true });
  assert.equal(calls, 3);
  const missing = await hostModules({ fetch: async () => ({ ok: false, status: 404 }), fresh: true });
  assert.deepEqual(missing, { status: 404, answer: null });
});

test('links: in a frame, a chip of another module opens in the section that shows it (kit:open)', async () => {
  const { openBeside } = await import('../web/links.js');
  const { OPEN_EVENT } = await import('../web/base.js');
  const heard = [];
  const parent = {
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    dispatchEvent(ev) { heard.push(ev); if (ev.detail.mount === 'notes') ev.detail.handled = true; },
  };
  const win = { location: { href: 'https://work.example/tasks/list/1', pathname: '/tasks/list/1', origin: 'https://work.example' }, parent };
  const press = (href, extra = {}) => {
    const ev = { button: 0, currentTarget: { getAttribute: () => href }, prevented: false, ...extra };
    ev.preventDefault = () => { ev.prevented = true; };
    openBeside(ev, { framed: true, win });
    return ev;
  };
  assert.equal(press('/notes/#note=4').prevented, true, 'the view has Notes: it opens there');
  assert.equal(heard[0].type, OPEN_EVENT);
  assert.deepEqual({ ...heard[0].detail, source: null }, { url: '/notes/#note=4', mount: 'notes', source: null, handled: true });
  assert.equal(heard[0].detail.source, win);
  assert.equal(press('/projects/p/2').prevented, false, 'no section for it: the frame goes there, as before');
  heard.length = 0;
  assert.equal(press('/tasks/list/3').prevented, false, 'its own module: a link as any');
  assert.equal(press('/notes/#note=4', { metaKey: true }).prevented, false, 'a key held: the browser’s');
  assert.deepEqual(heard, []);
  const page = { button: 0, currentTarget: { getAttribute: () => '/notes/' }, preventDefault() { throw new Error('not in a page'); } };
  openBeside(page, { framed: false, win });
});

test('update: the server\'s version number is kept for About', async () => {
  let server = { app: '1.2.3', version: 'aaa' };
  const watcher = watchUpdates({
    fetch: async () => ({ ok: true, json: async () => server }),
    loadLocal: async () => ({ app: '1.2.3', version: 'aaa' }),
    timers: fakeTimers(), doc: null,
  });
  await watcher.check();
  assert.equal(watcher.latest().app, '1.2.3');
  server = { app: '1.3.0', version: 'bbb' };
  assert.equal(await watcher.check(), true);
  assert.equal(watcher.latest().app, '1.3.0');
});

test('new code: a newer worker taking over a page that had one marks it stale, once; the first worker of a page doesn’t', async () => {
  const { watchNewCode } = await import('../web/update.js');
  const worker = () => {
    const sw = new EventTarget();
    sw.change = () => sw.dispatchEvent(new Event('controllerchange'));
    return sw;
  };
  const running = worker();
  running.controller = { scriptURL: '/sw.js' };
  let told = 0;
  const watch = watchNewCode({ sw: running, onNew: () => { told += 1; } });
  assert.equal(watch.stale(), false);
  running.change();
  assert.equal(watch.stale(), true, 'what it loads now is the new copy, not what it runs');
  running.change();
  assert.equal(told, 1, 'said once');

  const first = worker();   // a first visit: the code came from the server
  const firstWatch = watchNewCode({ sw: first });
  first.change();
  assert.equal(firstWatch.stale(), false, 'its first worker brings the same code');
  first.change();
  assert.equal(firstWatch.stale(), true, 'the next one is a new release');
  assert.equal(watchNewCode({ sw: undefined }).stale(), false, 'without workers, never');
});

test('update: the button says at once that it is updating, and pressing again starts nothing new', async () => {
  const replaced = [];
  let asked = 0;
  globalThis.window = { location: { href: 'https://tasks.example/lists/3', replace: (to) => replaced.push(to) } };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    serviceWorker: { getRegistrations: async () => { asked += 1; return []; }, addEventListener() {} },
  } });
  const { el } = await import('../web/dom.js');
  const button = el('button', { class: 'kit-btn', text: 'Update' });
  const first = applyUpdate({ currentTarget: button });
  assert.equal(button.getAttribute('aria-busy'), 'true', 'busy before anything is awaited');
  assert.equal(button.find('span')[0]?.className, 'kit-spinner');
  assert.notEqual(button.textContent, 'Update');
  const second = applyUpdate({ currentTarget: button });
  assert.equal(second, first, 'the same update, not a second one');
  await first;
  assert.equal(asked, 1);
  assert.equal(replaced.length, 1);
  assert.match(replaced[0], /^\/lists\/3\?fresh=\d+$/);
  delete globalThis.window;
});

test('update: a new worker whose install fails doesn’t keep the button waiting, and the page reloads on the one it has', async () => {
  // A host's worker now fails its install when the network leaves its copy short (sw-core.js):
  // it never takes over, so there is nothing to wait for once it is redundant.
  const { applyUpdate: applyAnother } = await import('../web/update.js?install-fails');
  const replaced = [];
  globalThis.window = { location: { href: 'https://work.example/?w=tasks:', replace: (to) => replaced.push(to) } };
  const installing = { state: 'installing', heard: [], addEventListener(type, fn) { if (type === 'statechange') this.heard.push(fn); } };
  const registration = {
    installing: null, waiting: null,
    update() {
      this.installing = installing;
      setTimeout(() => { installing.state = 'redundant'; for (const fn of installing.heard) fn(); }, 20);
      return Promise.resolve(this);
    },
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    serviceWorker: { getRegistrations: async () => [registration], addEventListener() {} },
  } });
  const started = Date.now();
  await applyAnother();
  assert.ok(Date.now() - started < 1000, `reloaded once the install failed, not after the whole wait: ${Date.now() - started} ms`);
  assert.equal(replaced.length, 1, 'one reload, no more: the notice comes back at the next check');
  assert.match(replaced[0], /^\/\?w=tasks%3A&fresh=\d+$/);
  delete globalThis.window;
});

/* --------------------------------- dialogs -------------------------------- */

test('a dialog without actions has no footer, and no "null" where it would have been', async () => {
  const { openDialog } = await import('../web/ui.js');
  const { el } = await import('../web/dom.js');
  for (const actions of [undefined, [], null]) {
    let closed = 0;
    const { dialog, close } = openDialog({
      title: 'About', content: el('p', { text: 'Demo 1.0.0' }), onClose: () => { closed += 1; },
      ...(actions === undefined ? {} : { actions }),
    });
    assert.equal(dialog.open, true);
    assert.equal(dialog.find('footer').length, 0, `actions: ${actions}`);
    assert.equal(dialog.textContent, 'AboutDemo 1.0.0', `actions: ${actions}`);
    close();
    assert.equal(closed, 1);
    assert.ok(!document.body.childNodes.includes(dialog), 'gone once closed');
  }
});

test('a dialog with actions keeps its footer: a button for each, and one that is pressed closes it', async () => {
  const { openDialog } = await import('../web/ui.js');
  const { el } = await import('../web/dom.js');
  const pressed = [];
  const { dialog } = openDialog({
    title: 'Rename', content: el('p', { text: 'A new name' }),
    actions: [{ label: 'Cancel' }, { label: 'Save', primary: true, onClick: () => { pressed.push('save'); } }],
  });
  const [footer] = dialog.find('footer');
  const buttons = footer.find('button');
  assert.deepEqual(buttons.map((b) => b.textContent), ['Cancel', 'Save']);
  assert.match(buttons[0].className, /kit-btn--quiet/);
  assert.match(buttons[1].className, /kit-btn--primary/);
  await Promise.all(buttons[1].listeners.click.map((fn) => fn({ currentTarget: buttons[1] })));
  assert.deepEqual(pressed, ['save']);
  assert.equal(dialog.open, false);
});

/* --------------------------------- colours -------------------------------- */

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
};

test('every product’s accent reads: 4.5:1 with its text, light and dark', () => {
  const css = fs.readFileSync(new URL('../web/tokens.css', import.meta.url), 'utf8');
  // In Work's shell the kit's accent is worked out again from the module's, inside its windows, light and dark.
  const kit = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  assert.match(kit, /:root\[data-app="work"\] :is\(\[data-module\], \[data-owner\]\) \{\n\s+--kit-hue: var\(--app, #7A7064\);\n\s+--kit-accent: var\(--app-accent, var\(--app, #16130E\)\);\n\s+--kit-on-accent: var\(--app-on, #FFFFFF\);/);
  assert.match(kit, /:root\[data-app="work"\]\[data-theme="dark"\] :is\(\[data-module\], \[data-owner\]\) \{\n\s+--kit-accent: var\(--app-accent-dark,/);
  // A product's own page and, for a module of Cronum Work, its windows and pieces in Work's shell.
  const products = [...css.matchAll(/:root\[data-app="(\w+)"\](?:, :root\[data-app="work"\] :is\(\[data-module="(\w+)"\], \[data-owner="(\w+)"\]\))?\s*\{([^}]*)\}/g)]
    .map(([, id, inWork, owner, body]) => [id, inWork ?? null, owner ?? null, body]);
  assert.deepEqual(products.map(([id]) => id), ['tasks', 'projects', 'next', 'notes', 'work']);
  assert.deepEqual([...css.matchAll(/--cr-product-(\w+):/g)].map(([, id]) => id).sort(), products.map(([id]) => id).sort(),
    'every app colour has its accent block, and no block lacks its colour');
  assert.deepEqual(products.filter(([, inWork]) => inWork).map(([id, inWork, owner]) => [id, inWork, owner]),
    ['tasks', 'projects', 'next', 'notes'].map((id) => [id, id, id]), 'each module of Work in its own accent inside Work');
  for (const [id, , , body] of products) {
    const token = (name) => new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6})`).exec(body)?.[1];
    assert.equal(token('app').toLowerCase(), new RegExp(`--cr-product-${id}:\\s*(#[0-9A-Fa-f]{6})`).exec(css)[1].toLowerCase(), `${id}: the icon's colour`);
    assert.ok(contrast(token('app-accent'), token('app-on')) >= 4.5, `${id} light: ${contrast(token('app-accent'), token('app-on')).toFixed(2)}`);
    assert.ok(contrast(token('app-accent-dark'), token('app-on-dark')) >= 4.5, `${id} dark: ${contrast(token('app-accent-dark'), token('app-on-dark')).toFixed(2)}`);
    // The accent is also the colour of links and of what is selected, on the page's ground.
    assert.ok(contrast(token('app-accent'), '#FAF8F4') >= 4.5, `${id}: a link on the light ground`);
    assert.ok(contrast(token('app-accent-dark'), '#15130F') >= 4.5, `${id}: a link on the dark ground`);
  }
});

test('the yolk is "now" only: as text it is the deep one, never the flat on white', () => {
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  assert.ok(contrast('#9A6500', '#FFFFFF') >= 4.5);
  assert.doesNotMatch(css, /color:\s*var\(--cr-yolk-(?:500|600)\)/, 'flat yolk as text does not read on light');
});

test('a state as text reads (ok, warn, danger, violet): on the page, a panel and its soft tint, light and dark', () => {
  // A module's states written in words take these (Projects' overdue, at risk and blocked, the
  // palette's violet; Next's fresh, stalled, stuck): their own vivid colours stay for bars and
  // borders.
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  const block = (re) => re.exec(css)[1];
  const themes = {
    light: { body: block(/^:root \{([\s\S]*?)\n\}/m), grounds: ['#FFFFFF', '#FAF8F4'] },
    dark: { body: block(/^:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/m), grounds: ['#1C1914', '#14120E'] },
  };
  const mix = (a, b, share) => `#${[1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * share
    + parseInt(b.slice(i, i + 2), 16) * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
  for (const [theme, { body, grounds }] of Object.entries(themes)) {
    const token = (name) => new RegExp(`--kit-${name}:\\s*(#[0-9A-Fa-f]{6})`).exec(body)?.[1];
    for (const state of ['ok', 'warn', 'danger', 'color-violet']) {
      const ink = token(state);
      // Its soft ground: the kit's own, or the 14 % tint a badge of it gets (.kit-badge--on).
      const soft = token(`${state}-soft`) || mix(ink, grounds[0], 0.14);
      for (const ground of [...grounds, soft]) {
        assert.ok(contrast(ink, ground) >= 4.5, `${theme} ${state} on ${ground}: ${contrast(ink, ground).toFixed(2)}`);
      }
    }
  }
});

test('one frame: no button for the person at the sidebar\'s foot, and no top bar with tabs', () => {
  const shell = fs.readFileSync(new URL('../web/shell.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  assert.doesNotMatch(shell, /kit-account|avatar\(/, 'the app\'s icon opens Settings instead (0.224.0)');
  assert.doesNotMatch(css, /\.kit-account/);
  // The foot is back (0.247.0) for what makes a collection and the trash, and for nothing else.
  assert.match(shell, /const footer = add \|\| trash \? el\('div', \{ class: 'kit-side__foot' \}, add, trash\) : null;/);
  const footRules = [...css.matchAll(/^[^\n]*\.kit-side__foot[^{]*\{[^}]*\}/gm)].map((m) => m[0]).join('\n');
  assert.doesNotMatch(footRules, /avatar|account|user/);
  assert.match(css, /\.kit-side__nav \{[^}]*padding: 0 8px calc\(10px \+ var\(--kit-safe-bottom\)\);/, 'what ends the sidebar keeps clear of the phone\'s bottom edge');
  assert.match(css, /\.kit-side__nav:has\(\+ \.kit-side__foot\) \{ padding-bottom: 10px; \}/, 'with a foot, the foot does');
  assert.match(css, /\.kit-side__foot \{[^}]*padding: 4px 0 calc\(6px \+ var\(--kit-safe-bottom\)\);/);
  assert.doesNotMatch(shell, /layout === 'top'|kit-bottom|kit-bar__tab/, 'the top layout was Next\'s, and Next has a sidebar now');
  assert.doesNotMatch(css, /data-layout="top"|\.kit-bottom|\.kit-bar__tab|\.kit-bar__brand/);
});

test('in a host the rail is for where the sidebar stays, the app\'s icon changes module on a phone, and the person\'s button gives way', () => {
  const shell = fs.readFileSync(new URL('../web/shell.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  const icons = fs.readFileSync(new URL('../web/icons.js', import.meta.url), 'utf8');
  // The switcher: the other modules, then Settings.
  assert.match(shell, /class: 'kit-side__app' }/);
  assert.match(shell, /switcher\.setAttribute\('aria-haspopup', 'menu'\);/, 'a menu where it has more than Settings');
  assert.match(shell, /others\.map\(\(m\) => \(\{ label: m\.name, image: m\.icon, href: m\.path \}\)\),[^]*?others\.length \|\| calendarPath \? 'separator' : null,\s*settingsItem\(\),/);
  // Only where the rail doesn't show (a phone, or no answer from the host yet beside the views),
  // and always in a frame of a host's page, which has no rail.
  // Never in a window of Work's shell, where the modules and Settings are the shell's.
  // An app on its own (no module's path) has no host to wait for.
  assert.match(shell, /const known = answered \|\| !mount;/);
  assert.match(shell, /&& \(FRAMED \|\| !beside\(\) \|\| \(known && !rail\)\);/);
  assert.match(shell, /if \(FRAMED\) \{\s*others = \[\];\s*calendarPath = null;\s*asModule\(true\);\s*return null;\s*\}/, 'no rail in a frame, nor other modules or the calendar');
  assert.match(icons, / {2}'layout-1': '[^']+',\n/, 'the frame Work\'s shell draws its layouts on');
  // The calendar, where the host has one: a link to its page, just over Settings.
  assert.match(shell, /host\.calendar \? el\('a', \{\s*class: 'kit-rail__calendar', href: host\.calendar, title: t\('kit\.calendar\.title'\)/);
  assert.ok(shell.indexOf("class: 'kit-rail__calendar'") < shell.indexOf("class: 'kit-rail__settings'"), 'over Settings');
  assert.match(css, /\.kit-rail__calendar \+ \.kit-rail__settings \{ margin-top: 0; \}/);
  assert.match(icons, /\n {2}calendar: '[^']+',\n/);
  // Settings › Modules turns its button on and off, where the host has one.
  const settings = fs.readFileSync(new URL('../web/settings.js', import.meta.url), 'utf8');
  assert.match(settings, /if \(typeof answer\.calendar_shown === 'boolean'\) \{/);
  assert.match(settings, /shownSwitch\(t\('kit\.calendar\.title'\), t\('kit\.calendar\.showHint'\), 'calendar', answer\.calendar_shown, '\/api\/me\/calendar', 'calendar_shown'\)/);
  assert.match(settings, /await sendOne\(path, \{ shown \}/);
  assert.match(settings, /keep\('PUT', path, body, \{ root: true \}\)/, 'at the host\'s root, not the module\'s path');
  // On a phone, where the rail doesn't show, the switcher's menu has it.
  assert.match(shell, /calendarPath = host\.calendar \|\| null;/);
  assert.match(shell, /calendarPath \? \{ label: t\('kit\.calendar\.title'\), iconName: 'calendar', href: calendarPath \} : null,/);
  assert.doesNotMatch(shell, /shown\.length < 2/, 'with one module too: the rail has Settings');
  assert.match(shell, /class: 'kit-rail__settings', title: settingsLabel, 'aria-label': settingsLabel,\s*onClick: \(\) => onSettings\(\),/,
    'Settings at the rail\'s foot, the same as the app\'s icon opens on its own');
  assert.doesNotMatch(shell, /accountItems|openAccountMenu|kit\.account\.(?:menu|admin)/, 'no account menu: the account is in Settings, signing out too');
  assert.match(icons, /'chevron-down': /);
  assert.match(icons, /\n  camera: '[^']+',\n/, 'the camera and the picture, for attaching (0.63.0)');
  assert.match(icons, /\n  image: '[^']+',\n/);
  // On a phone no rail: the drawer is the module's alone. Shown only from 640 px.
  assert.match(css, /\.kit-rail \{[^}]*display: none;/);
  assert.match(css, /@container kit-app \(min-width: 640px\) \{\s*\.kit-rail \{ display: flex; \}\s*\}/);
  assert.doesNotMatch(css, /\.kit-side\[data-rail\] \{[^}]*width:/, 'the drawer keeps its own width');
});

test('from one module to another: the rail of last time at once, and one page fading into the next', () => {
  const shell = fs.readFileSync(new URL('../web/shell.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  // The host's last answer, kept and drawn before asking again; only one that has this module.
  assert.match(shell, /const RAIL_KEY = 'host\.modules';/);
  assert.match(shell, /localStorage\.setItem\(RAIL_KEY, JSON\.stringify\(answer\)\)/);
  assert.match(shell, /if \(Array\.isArray\(last\?\.modules\) && last\.modules\.some\(\(m\) => m\?\.mount === mount\)\) paintRail\(last\);\s*refreshModules\(\{ fresh: false \}\);/);
  assert.match(shell, /status === 404\) \{[^}]*localStorage\.removeItem\(RAIL_KEY\)/, 'no host there: forgotten');
  // Back to the page the rail asks again, but not in a frame of a host's page: that page has the rail.
  assert.match(shell, /if \(!FRAMED\) document\.addEventListener\('visibilitychange'/);
  // A module turned on or off in Settings: the modules as they are now come with the event, the
  // device's own without a signal, and the rail is drawn from them before the host is asked.
  assert.match(shell, /addEventListener\('kit-modules', \(ev\) => \{\s*const given = ev\.detail\?\.answer;[^}]*given\.modules\.some\(\(m\) => m\?\.mount === mount\)\) paintRail\(given\);\s*refreshModules\(\);/);
  // A crossfade between pages of the site, the rail standing still; none for less motion.
  assert.match(css, /@view-transition \{ navigation: auto; \}/);
  assert.match(css, /\.kit-rail \{ view-transition-name: kit-rail; \}/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*@view-transition \{ navigation: none; \}\s*\}/);
});

test('in the installed app, going to another module takes its place in the history, and the edge is wider', () => {
  const shell = fs.readFileSync(new URL('../web/shell.js', import.meta.url), 'utf8');
  const base = fs.readFileSync(new URL('../web/base.js', import.meta.url), 'utf8');
  // The system's Back (an edge swipe on an iPhone) must not lead to the module used before.
  assert.match(base, /export const installed = \(\) => globalThis\.navigator\?\.standalone === true\s*\|\| Boolean\(globalThis\.matchMedia\?\.\('\(display-mode: standalone\)'\)\?\.matches\);/);
  assert.match(shell, /modulePaths = new Set\(modules\.map\(\(m\) => new URL\(m\.path, window\.location\.href\)\.pathname\)\);/);
  assert.match(shell, /if \(!link \|\| link\.target === '_blank' \|\| !installed\(\)\) return;/, 'a browser keeps its history');
  assert.match(shell, /ev\.preventDefault\(\);\s*window\.location\.replace\(to\.href\);\s*\}, \{ capture: true, signal \}\);/);
  assert.match(shell, /if \(FRAMED \|\| ev\.defaultPrevented \|\| ev\.button !== 0 \|\| ev\.metaKey/, 'a new tab or window as ever');
  // A swipe that opens the drawer is taken a little further from the edge than the system's strip.
  assert.match(shell, /const EDGE = 28;/);
});

test('a module installed on its own shows only itself: no rail, no other modules in the switcher', () => {
  const shell = fs.readFileSync(new URL('../web/shell.js', import.meta.url), 'utf8');
  const base = fs.readFileSync(new URL('../web/base.js', import.meta.url), 'utf8');
  // Only where the host's own app is its one-document page (`host.shell`): a module's page in an app window is then the module's install.
  assert.match(base, /export const installedAlone = \(host, \{ embedded = false \} = \{\}\) => Boolean\(host\?\.shell\) && !FRAMED && !embedded && installed\(\);/);
  assert.match(shell, /const alone = \(host\) => installedAlone\(host, \{ embedded \}\);/);
  assert.match(shell, /if \(alone\(host\)\) \{\s*others = \[\];\s*calendarPath = null;\s*modulePaths = new Set\(\);\s*dropRail\(\);\s*asModule\(true\);\s*\/\/[^\n]*\n\s*import\('\.\/worker\.js'\)\.then\(\(w\) => w\.markInstalledAlone\(mount\)\)\.catch\(\(\) => \{\}\);\s*return null;\s*\}/,
    'and the host’s worker is told, so it opens this module’s notices in this app');
  // Checked before the module is kept as the host's last: the host's own app keeps opening on its own.
  assert.ok(shell.indexOf('if (alone(host))') < shell.indexOf("localStorage.setItem('host.module', mount)"));
});

test('a module installed on its own has Settings of its own: no other modules, nor the choice of them', () => {
  const settings = fs.readFileSync(new URL('../web/settings.js', import.meta.url), 'utf8');
  // In a window of Work's shell (its registry) the module is the whole app's, never alone.
  assert.match(settings, /const alone = \(\) => Boolean\(host\) && installedAlone\(hostInfo, \{ embedded: Boolean\(workRegistry\(\)\) \}\);/);
  assert.match(settings, /!alone\(\) \? \{ group: host\.name, id: 'modules',/);
  // Its group, Your AI's words and About's cards all come from modulesHere(): only this module.
  assert.match(settings, /function modulesHere\(\) \{\s*if \(alone\(\)\) return \[inUse\.find\(\(m\) => m\.mount === host\.mount\) \|\| \{ mount: host\.mount \}\];/);
  assert.match(settings, /const list = !path \? \[\] : inUse\.length && !alone\(\) \? inUse : modulesHere\(\);/);
});

test('the sidebar folds only where it sits beside the views, and the device remembers it per app', () => {
  const shell = fs.readFileSync(new URL('../web/shell.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  assert.match(shell, /const foldKey = `\$\{app\.id \|\| app\.name\.toLowerCase\(\)\}\.sidebar`/, 'Projects\' key from before');
  assert.match(shell, /localStorage\.setItem\(foldKey, value \? 'collapsed' : 'visible'\)/);
  // Every rule for the folded frame is inside a container query from 640 px: on a phone the
  // sidebar is a drawer whatever was chosen on a computer.
  const outside = css.replace(/@container kit-app \(min-width: (?:640|960)px\) \{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
  assert.doesNotMatch(outside, /\[data-folded\]/);
  assert.match(css, /\[data-folded\] \.kit-bar__menu \{ display: inline-grid; \}/, '☰ brings it back');
  assert.doesNotMatch(`${css}\n${shell}`, /kit-bar__create/, 'what creates stays the floating button, folded or not (0.247.0)');
});

test('a module’s start leaves out of the kit what only Settings, the sign-in screen and updates use (0.285.0)', () => {
  // What a module's main.js imports of the kit (Tasks, Projects, Notes and Next), and all they import.
  const seen = new Set();
  const queue = ['shell.js', 'signin.js', 'update.js', 'share.js', 'links.js', 'i18n.js', 'ui.js', 'drag.js', 'swipe.js',
    'outbox.js', 'live.js', 'local.js', 'images.js', 'icons.js', 'keyboard.js', 'time-zone.js', 'celebrate.js', 'native.js', 'markdown.js'];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const code = fs.readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, name] of code.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+'\.\/([\w.-]+\.js)'/gm)) queue.push(name);
  }
  for (const late of ['plan.js', 'signin-form.js', 'worker.js', 'settings.js']) {
    assert.ok(!seen.has(late), `${late} is loaded when it is used, not with a module's start`);
  }
  assert.ok(seen.has('plan-return.js') && seen.has('settings-queue.js'), 'what the start needs stays');
});

test('every file the service worker caches for the kit exists', () => {
  const sw = fs.readFileSync(new URL('../web/sw-core.js', import.meta.url), 'utf8');
  const files = [.../SUITE_KIT_FILES = \[([^\]]*)\]/.exec(sw)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(files.length > 15);
  for (const file of files) assert.ok(fs.existsSync(new URL(`../web/${file.replace('/suite/', '')}`, import.meta.url)), file);
});

test('the service worker caches every kit file a cached one imports, or offline it would not load', () => {
  const sw = fs.readFileSync(new URL('../web/sw-core.js', import.meta.url), 'utf8');
  const files = new Set([.../SUITE_KIT_FILES = \[([^\]]*)\]/.exec(sw)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  for (const file of files) {
    if (!file.endsWith('.js')) continue;
    const code = fs.readFileSync(new URL(`../web/${file.replace('/suite/', '')}`, import.meta.url), 'utf8');
    for (const [, name] of code.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+'\.\/([\w.-]+\.js)'/gm)) {
      assert.ok(files.has(`/suite/${name}`), `${file} imports ./${name}, which the worker doesn't keep`);
    }
  }
});

/* ------------------------------ the app's base ----------------------------- */

test('the kit finds its base by itself: / on its own, the module’s path in a host', async () => {
  const { baseOf, pathAt, at, BASE } = await import('../web/base.js');
  assert.equal(baseOf('https://tasks.example/suite/base.js'), '/');
  assert.equal(baseOf('https://work.example/tasks/suite/base.js'), '/tasks/');
  assert.equal(baseOf('file:///C:/code/suite-core/web/base.js'), '/', 'not a web page: as on its own');
  assert.equal(baseOf('not a url'), '/');
  assert.equal(BASE, '/');
  assert.equal(at('/api/me'), '/api/me', 'on its own, every path as it always was');
  assert.equal(pathAt('/tasks/', '/api/me'), '/tasks/api/me');
  assert.equal(pathAt('/tasks/', '/i18n/es.json'), '/tasks/i18n/es.json');
  assert.equal(pathAt('/tasks/', 'icons/a.svg'), 'icons/a.svg', 'relative: already the module’s');
  assert.equal(pathAt('/tasks/', '//cdn.example/x'), '//cdn.example/x');
  assert.equal(pathAt('/tasks/', 'https://x.example/y'), 'https://x.example/y');
  // What the kit asks the server goes through it; nothing fetches a path of the site directly.
  for (const file of ['api.js', 'i18n.js', 'live.js', 'update.js', 'settings.js', 'shell.js', 'signin-form.js']) {
    const code = fs.readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8');
    assert.match(code, /import \{ at(?:, BASE)?(?:, FRAMED)?(?:, SETTINGS(?:_SHOWN)?_EVENT)?(?:, SETTINGS_GOTO_EVENT)?(?:, DRAWER_EVENT)?(?:, LOOKS)?(?:, applyLook)?(?:, LOOK_KEY)?(?:, hostModules)?(?:, installed)?(?:, installedAlone)? \} from '\.\/base\.js'/, file);
    // Only the host's own routes are asked at the root: which modules someone uses and in what order, their look and their calendar's button.
    assert.doesNotMatch(code, /fetch\(['`]\/(?!api\/(?:me\/)?modules(?:\/order)?['`]|api\/me\/look['`]|api\/me\/calendar['`])|import\(['`]\/|get\(['`]\/version/, file);
  }
});

test('a host’s look: applyLook paints Clean on <html> and keeps it for theme.js, the suite’s own needs nothing', async () => {
  const { applyLook, LOOK_KEY } = await import('../web/base.js');
  const attrs = new Map();
  const doc = { documentElement: { setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k) } };
  const kept = new Map();
  const before = globalThis.localStorage;
  globalThis.localStorage = { setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k), getItem: (k) => kept.get(k) ?? null };
  try {
    applyLook('clean', doc);
    assert.equal(attrs.get('data-look'), 'clean');
    assert.equal(kept.get(LOOK_KEY), 'clean');
    applyLook('cronum', doc);
    assert.equal(attrs.has('data-look'), false);
    assert.equal(kept.has(LOOK_KEY), false);
    applyLook('pink', doc);
    assert.equal(attrs.has('data-look'), false, 'a look it doesn’t know is the suite’s own');
  } finally {
    globalThis.localStorage = before;
  }
  // Before the first paint, the look of last time; and the Clean look's tokens, light and dark apart.
  const theme = fs.readFileSync(new URL('../web/theme.js', import.meta.url), 'utf8');
  assert.match(theme, /localStorage\.getItem\('host\.look'\) === 'clean'/);
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  assert.match(css, /:root\[data-look="clean"\]:not\(\[data-theme="dark"\]\) \{/);
  assert.match(css, /:root\[data-look="clean"\]\[data-theme="dark"\] \{/);
  const tokens = fs.readFileSync(new URL('../web/tokens.css', import.meta.url), 'utf8');
  for (const face of ['inter-latin.woff2', 'inter-latin-ext.woff2']) {
    assert.match(tokens, new RegExp(`url\\(fonts/${face.replace('.', '\\.')}\\)`));
    assert.ok(fs.existsSync(new URL(`../web/fonts/${face}`, import.meta.url)), face);
  }
});

test('theme.js paints the status bar in the page’s ground when its theme-color asks, and again as the theme changes', async () => {
  const vm = await import('node:vm');
  const code = fs.readFileSync(new URL('../web/theme.js', import.meta.url), 'utf8');
  /** theme.js in a sandbox: `asks` puts data-kit-ground on the metas; the ground is what the body's background says. */
  function run({ asks }) {
    const attrs = new Map([['data-theme', 'light']]);
    const metas = ['#7C3AED', '#16130E'].map((content) => ({ content, setAttribute(k, v) { if (k === 'content') this.content = v; } }));
    const state = { ground: 'oklab(0.98 0 0.01)', observer: null, listeners: {} };
    const pixels = { 'oklab(0.98 0 0.01)': [250, 248, 244, 255], 'oklab(0.15 0 0.01)': [20, 18, 14, 255], 'transparent': [0, 0, 0, 0] };
    const document = {
      readyState: 'complete',
      documentElement: { getAttribute: (k) => attrs.get(k) ?? null, setAttribute: (k, v) => attrs.set(k, v) },
      body: {},
      querySelectorAll: (sel) => (asks && sel.includes('[data-kit-ground]') ? metas : []),
      createElement: () => ({ getContext: () => {
        let fill = null;
        return { set fillStyle(v) { fill = v; }, fillRect() {}, getImageData: () => ({ data: pixels[fill] }) };
      } }),
      addEventListener() {},
    };
    const window = {
      MutationObserver: class { constructor(fn) { state.observer = fn; } observe() {} },
      addEventListener: (type, fn) => { state.listeners[type] = fn; },
      matchMedia: () => ({ matches: false }),
    };
    vm.runInNewContext(code, {
      document, window, MutationObserver: window.MutationObserver, localStorage: { getItem: () => null },
      getComputedStyle: () => ({ backgroundColor: state.ground }),
    });
    return { metas, state };
  }
  const page = run({ asks: true });
  assert.deepEqual(page.metas.map((m) => m.content), ['rgb(250, 248, 244)', 'rgb(250, 248, 244)'], 'the ground, as rgb(), in both');
  page.state.ground = 'oklab(0.15 0 0.01)';
  page.state.observer();
  assert.deepEqual(page.metas.map((m) => m.content), ['rgb(20, 18, 14)', 'rgb(20, 18, 14)'], 'dark now');
  page.state.ground = 'transparent';
  page.state.observer();
  assert.equal(page.metas[0].content, 'rgb(20, 18, 14)', 'no ground: the colour stays');
  assert.equal(typeof page.state.listeners.load, 'function', 'once the sheets are there too');
  // A page that doesn't ask keeps its theme-color (the shell of Cronum Work paints its own).
  const other = run({ asks: false });
  assert.deepEqual(other.metas.map((m) => m.content), ['#7C3AED', '#16130E']);
  assert.equal(other.state.observer, null);
});

test('an app’s pages reach the kit relative to their base, in Node too (tools/web-resolve.mjs)', async () => {
  await import('../tools/web-resolve.mjs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-pages-'));
  try {
    fs.mkdirSync(path.join(dir, 'public', 'js'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'public', 'js', 'page.js'),
      ["export { at } from '../suite/base.js';", "export { el } from '/suite/dom.js';", ''].join('\n'));
    const page = await import(pathToFileURL(path.join(dir, 'public', 'js', 'page.js')).href);
    assert.equal(page.at('/api/x'), '/api/x');
    assert.equal(typeof page.el, 'function');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** sw-core.js in a sandbox, as a worker registered at `scope` with these caches already there. */
async function serviceWorker(scope, cacheKeys = []) {
  const vm = await import('node:vm');
  const listeners = {};
  const deleted = [];
  const installed = [];
  const opened = [];
  const self = {
    registration: { scope },
    location: { origin: new URL(scope).origin },
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: () => Promise.resolve(),
    clients: { claim: () => Promise.resolve(), matchAll: async () => [], openWindow: async (url) => { opened.push(url); } },
  };
  const caches = {
    keys: async () => cacheKeys,
    delete: async (key) => { deleted.push(key); return true; },
    open: async () => ({ match: async () => undefined, put: async (request) => { installed.push(request.url ?? request); } }),
    match: async () => undefined,
  };
  const context = vm.createContext({
    self, caches, URL, Promise, setTimeout, clearTimeout,
    Request: class { constructor(url, init) { this.url = url; this.init = init; } },
    Response: { error: () => ({ error: true }) },
    fetch: async () => ({ ok: true, clone() { return this; } }),
  });
  vm.runInContext(fs.readFileSync(new URL('../web/sw-core.js', import.meta.url), 'utf8'), context);
  const fire = async (type, event) => {
    let waited = null;
    listeners[type]({ waitUntil: (p) => { waited = p; }, ...event });
    await waited;
  };
  /** Whether the worker answers a GET itself (cache or network first), or leaves it to the browser. */
  const answers = (url, mode = 'cors') => {
    let answered = false;
    listeners.fetch({ request: { method: 'GET', url, mode }, respondWith: () => { answered = true; }, waitUntil: () => {} });
    return answered;
  };
  /** The worker's caches from now on (sw-core.js reads `caches` when it needs them). */
  const setCaches = (next) => { context.caches = next; };
  return { self, fire, answers, deleted, installed, opened, setCaches };
}

test('the service worker of an app on its own works as it always did', async () => {
  const alone = await serviceWorker('https://tasks.example/', ['tasks-v24', 'tasks-v25']);
  alone.self.suiteWorker({ version: 'tasks-v25', shell: ['/', '/js/main.js'] });
  await alone.fire('install', {});
  assert.ok(alone.installed.includes('/suite/kit.css') && alone.installed.includes('/suite/base.js'));
  assert.ok(alone.installed.includes('/js/main.js'));
  await alone.fire('activate', {});
  assert.deepEqual(alone.deleted, ['tasks-v24'], 'the cache keeps its name; the old one goes');
  assert.equal(alone.answers('https://tasks.example/api/lists'), false);
  assert.equal(alone.answers('https://tasks.example/version'), false);
  // Where a phone's sign-in comes back: the server's answer, never the home page in its place.
  assert.equal(alone.answers('https://tasks.example/devices/connect?code_challenge=c', 'navigate'), false);
  assert.equal(alone.answers('https://tasks.example/devices/session?code=c', 'navigate'), false);
  assert.equal(alone.answers('https://tasks.example/js/main.js'), true);
});

test('a module’s service worker keeps to its path: its API, its caches, its notices', async () => {
  const keys = ['/tasks/tasks-v1', '/tasks/tasks-v2', '/notes/notes-v1', 'work-v1'];
  const tasks = await serviceWorker('https://work.example/tasks/', keys);
  tasks.self.suiteWorker({ version: 'tasks-v2', shell: ['./', 'js/main.js'], push: { title: 'Tasks' } });
  await tasks.fire('install', {});
  assert.ok(tasks.installed.includes('/tasks/suite/kit.css'), 'the kit at the module’s path');
  assert.ok(tasks.installed.includes('./'), 'the app’s own shell, relative to the worker');
  await tasks.fire('activate', {});
  assert.deepEqual(tasks.deleted, ['/tasks/tasks-v1'], 'another module’s cache, and the host’s, stay');
  assert.equal(tasks.answers('https://work.example/tasks/api/lists'), false, 'its API always reaches the server');
  assert.equal(tasks.answers('https://work.example/tasks/version'), false);
  assert.equal(tasks.answers('https://work.example/api/me'), false, 'outside its scope: not its business');
  assert.equal(tasks.answers('https://work.example/notes/js/main.js'), false);
  assert.equal(tasks.answers('https://work.example/tasks/js/main.js'), true);
  assert.equal(tasks.answers('https://work.example/tasks/list/3', 'navigate'), true);
  // A path the server wrote for a notice is the app's: it opens inside the module.
  await tasks.fire('notificationclick', { notification: { close() {}, data: { url: '/?list=3' } } });
  await tasks.fire('notificationclick', { notification: { close() {}, data: { url: '/tasks/?list=4' } } });
  await tasks.fire('notificationclick', { notification: { close() {}, data: {} } });
  assert.deepEqual(tasks.opened, ['/tasks/?list=3', '/tasks/?list=4', '/tasks/'], 'and one without a path, the app');

  const host = await serviceWorker('https://work.example/', keys);
  host.self.suiteWorker({ version: 'work-v2', shell: ['/'], skip: ['/tasks/', '/notes/'] });
  await host.fire('activate', {});
  assert.deepEqual(host.deleted, ['work-v1'], 'the host’s worker clears only its own');
  assert.equal(host.answers('https://work.example/tasks/js/main.js'), false, 'its modules’ paths are theirs');
  assert.equal(host.answers('https://work.example/tasks'), false);
  assert.equal(host.answers('https://work.example/js/shell.js'), true);
});

test('a host’s one worker serves every module’s paths as the module did, and opens a notice in its module', async () => {
  const keys = ['/tasks/tasks-v31', '/notes/notes-v5', 'work-old', 'work-new'];
  const host = await serviceWorker('https://work.example/', keys);
  host.self.suiteWorker({
    version: 'work-new', modules: ['/tasks/', '/notes/'], shell: ['/', '/tasks/', '/tasks/js/main.js'],
    push: { title: 'Cronum Work', icon: '/icons/icon-192.png', url: '/' },
  });
  // File by file: one missing file must not leave every module without its copy.
  await host.fire('install', {});
  assert.ok(host.installed.includes('/tasks/js/main.js') && host.installed.includes('/tasks/suite/kit.css'), 'each module’s, its kit too');
  await host.fire('activate', {});
  assert.deepEqual(host.deleted.sort(), ['/notes/notes-v5', '/tasks/tasks-v31', 'work-old'], 'its old copy and the modules’ workers’');
  assert.equal(host.answers('https://work.example/tasks/api/lists'), false, 'a module’s API always reaches the server');
  assert.equal(host.answers('https://work.example/tasks/version'), false);
  assert.equal(host.answers('https://work.example/notes/mcp'), false);
  assert.equal(host.answers('https://work.example/version'), false);
  assert.equal(host.answers('https://work.example/tasks/js/main.js'), true, 'a module’s code: network first');
  assert.equal(host.answers('https://work.example/notes/list/3', 'navigate'), true);
  assert.equal(host.answers('https://work.example/split/', 'navigate'), true);

  // A notice opens its module: already open there, it gets it; elsewhere, the open page goes there.
  const page = (url, frameType = 'top-level') => ({
    url, frameType, got: [], focused: 0, went: null,
    postMessage(m) { this.got.push(m); }, focus() { this.focused += 1; return Promise.resolve(this); },
    navigate(to) { this.went = to; return Promise.resolve(this); },
  });
  const notes = page('https://work.example/notes/');
  const tasks = page('https://work.example/tasks/?list=1');
  host.self.clients.matchAll = async () => [notes, tasks];
  await host.fire('notificationclick', { notification: { close() {}, data: { url: '/tasks/?list=4', module: 'tasks' } } });
  assert.equal(tasks.got[0].type, 'notification');
  assert.equal(tasks.focused, 1);
  assert.equal(notes.got.length, 0, 'never another module’s page');

  host.self.clients.matchAll = async () => [notes];
  await host.fire('notificationclick', { notification: { close() {}, data: { url: '/tasks/?list=4' } } });
  assert.equal(notes.went, '/tasks/?list=4', 'the page open goes to the module');

  const split = page('https://work.example/split/');
  const framed = page('https://work.example/tasks/', 'nested');
  host.self.clients.matchAll = async () => [split, framed];
  await host.fire('notificationclick', { notification: { close() {}, data: { url: '/tasks/?list=5' } } });
  assert.equal(framed.got.length, 1, 'in a host’s page, the module’s frame gets it');
  assert.equal(split.focused, 1, 'and the view the focus');
  assert.equal(split.went, null);

  host.self.clients.matchAll = async () => [];
  await host.fire('notificationclick', { notification: { close() {}, data: {} } });
  assert.deepEqual(host.opened, ['/'], 'without a page open, a new window');
});

test('a host whose start holds every module (Work’s shell): a notice opens in that page, never in the module on its own', async () => {
  const host = await serviceWorker('https://work.example/', []);
  host.self.suiteWorker({ version: 'work-new', modules: ['/tasks/', '/notes/'], shell: ['/'], holds: ['/', '/w/'], push: { title: 'Cronum Work', url: '/' } });
  const page = (url, frameType = 'top-level') => ({
    url, frameType, got: [], focused: 0, went: null,
    postMessage(m) { this.got.push(m); }, focus() { this.focused += 1; return Promise.resolve(this); },
    navigate(to) { this.went = to; return Promise.resolve(this); },
  });
  const shell = page('https://work.example/?w=notes:%23/n/55|tasks:list/12');
  host.self.clients.matchAll = async () => [shell];
  await host.fire('notificationclick', { notification: { close() {}, data: { url: '/tasks/?list=4', module: 'tasks' } } });
  assert.equal(shell.went, null, 'the shell stays, with every window in it');
  assert.equal(shell.focused, 1);
  assert.deepEqual(shell.got.map((m) => [m.type, m.url]), [['notification-open', '/tasks/?list=4']], 'it opens the window itself');

  const atW = page('https://work.example/w/');
  const alone = page('https://work.example/tasks/');
  host.self.clients.matchAll = async () => [alone, atW];
  await host.fire('notificationclick', { notification: { close() {}, data: { url: '/tasks/?list=5' } } });
  assert.equal(atW.got.length, 1, 'the shell at /w/ too, before a module’s page of its own');
  assert.equal(alone.got.length, 0);

  host.self.clients.matchAll = async () => [];
  await host.fire('notificationclick', { notification: { close() {}, data: { url: '/tasks/?list=6' } } });
  assert.deepEqual(host.opened, [`/?open=${encodeURIComponent('/tasks/?list=6')}`], 'a new window is the shell, with it open');
});

test('a module\'s own path opens from the copy, without waiting for the network', async () => {
  const server = { '/': 'shell', '/tasks/': 'tasks page', '/tasks/index.html': 'tasks index', '/tasks/shared.html': 'public page' };
  const { worker, fetched } = await deployedWorkers('https://work.example/', server);
  const one = await worker({ version: 'work-a', modules: ['/tasks/'], codeFirst: true, kit: false, shell: ['/', '/tasks/', '/tasks/index.html'] });
  server.down = (path) => (path === '/tasks/list/12' || path === '/tasks/list/12/' ? 'hang' : undefined);
  fetched.length = 0;
  assert.equal((await one.get('https://work.example/tasks/list/12', 'navigate')).body, 'tasks index', 'at once, on a signal that never answers');
  assert.equal((await one.get('https://work.example/tasks/list/12/', 'navigate')).body, 'tasks index');
  assert.deepEqual(fetched, []);
  // A file of the module's own is the server's: a public page is never in the copy.
  assert.equal((await one.get('https://work.example/tasks/shared.html?p=abc', 'navigate')).status, 404, 'asked of the server');
  assert.deepEqual(fetched, ['/tasks/shared.html?p=abc']);
});

test('a page the server answers with a 5xx is the copy, when there is one', async () => {
  const server = { '/': 'shell', '/index.html': 'shell', '/tasks/': 'tasks page', '/tasks/index.html': 'tasks index', quick: true };
  const { worker } = await deployedWorkers('https://work.example/', server);
  const app = await worker({ version: 'tasks-a', kit: false, shell: ['/', '/index.html'] });
  server.down = () => 502;
  assert.equal((await app.get('https://work.example/', 'navigate')).body, 'shell', 'a deploy\'s 502');
  assert.equal((await app.get('https://work.example/list/4', 'navigate')).body, 'shell');
  server.down = () => 404;
  assert.equal((await app.get('https://work.example/list/4', 'navigate')).status, 404, 'what the server says of a page is not trouble');
});

/**
 * sw-core.js in a sandbox with caches that keep what is put in them, and a server whose files
 * (`server`, `{ path: text }`, or `{ path: { body, headers } }`) can change between two releases.
 * With `server.slow`, each answer takes a moment, and `flight.most` says how many were ever asked
 * at once. `server.down(path)` is a signal that comes and goes: 'offline' (the fetch fails),
 * 'hang' (it never answers) or a status, for that one answer. With `server.quick`, the worker's
 * waits (the retry's pause, a navigation's four seconds) take a moment instead.
 * → { worker(), fetched, store, flight }
 */
async function deployedWorkers(scope, server) {
  const vm = await import('node:vm');
  const store = new Map();   // cache name → Map(path → response)
  const fetched = [];
  const flight = { now: 0, most: 0 };
  // As the Cache API matches by default: the query counts.
  const pathOf = (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url, scope);
    return url.pathname + url.search;
  };
  class Response {
    constructor(body, init = {}) {
      this.body = body; this.status = init.status ?? 200; this.statusText = init.statusText ?? ''; this.ok = this.status < 400;
      this.url = ''; this.headers = new Headers(init.headers || {});
    }
    clone() { const copy = new Response(this.body, this); copy.url = this.url; return copy; }
    async json() { return JSON.parse(this.body); }
    static error() { return { error: true }; }
  }
  const context = vm.createContext({
    URL, Promise, clearTimeout, Response, Headers,
    setTimeout: (fn, ms) => setTimeout(fn, server.quick ? Math.min(ms, 5) : ms),
    Request: class { constructor(url, init) { this.url = url; this.init = init; } },
    fetch: async (input) => {
      const pathname = pathOf(input);
      fetched.push(pathname);
      // No signal (`server.offline = true`): the browser's fetch fails.
      if (server.offline) throw new TypeError('Failed to fetch');
      const down = server.down?.(pathname);
      if (down === 'offline') throw new TypeError('Failed to fetch');
      if (down === 'hang') return new Promise(() => {});
      if (typeof down === 'number') return new Response('', { status: down });
      if (server.slow) {
        flight.most = Math.max(flight.most, ++flight.now);
        await new Promise((resolve) => setTimeout(resolve, 2));
        flight.now -= 1;
      }
      if (!(pathname in server)) return new Response('', { status: 404 });
      const file = server[pathname];
      const response = file && typeof file === 'object' ? new Response(file.body, { headers: file.headers }) : new Response(file);
      response.url = new URL(pathname, scope).href;
      return response;
    },
  });
  context.caches = {
    keys: async () => [...store.keys()],
    delete: async (name) => store.delete(name),
    open: async (name) => {
      if (!store.has(name)) store.set(name, new Map());
      const files = store.get(name);
      const cache = {
        match: async (input) => files.get(pathOf(input))?.clone(),
        put: async (input, response) => { files.set(pathOf(input), response.clone()); },
        add: async (input) => {
          const response = await context.fetch(input);
          if (!response.ok) throw new Error('missing');
          files.set(pathOf(input), response);
        },
        addAll: async (inputs) => { for (const input of inputs) await cache.add(input); },
      };
      return cache;
    },
    match: async (input) => {
      for (const files of store.values()) { const hit = files.get(pathOf(input)); if (hit) return hit.clone(); }
      return undefined;
    },
  };
  /**
   * A release of the worker: sw-core.js run afresh with these options, installed and, as a browser
   * does, active only if its install didn't fail. → { get, installed, tookOver } (`tookOver`: it
   * called skipWaiting).
   */
  const worker = async (options) => {
    const listeners = {};
    let tookOver = false;
    context.self = {
      registration: { scope },
      location: { origin: new URL(scope).origin },
      addEventListener: (type, fn) => { listeners[type] = fn; },
      skipWaiting: () => { tookOver = true; return Promise.resolve(); },
      clients: { claim: () => Promise.resolve(), matchAll: async () => [] },
    };
    vm.runInContext(fs.readFileSync(new URL('../web/sw-core.js', import.meta.url), 'utf8'), context);
    context.self.suiteWorker(options);
    const fire = (type) => {
      let waited = null;
      listeners[type]({ waitUntil: (p) => { waited = p; } });
      return waited;
    };
    const installed = await fire('install').then(() => true, () => false);
    if (installed) await fire('activate');
    /** What a page gets for a GET of `url`: the worker's answer, or null when it leaves it to the browser. */
    const get = async (url, mode = 'cors') => {
      let answer = null;
      listeners.fetch({ request: { method: 'GET', url, mode }, respondWith: (p) => { answer = p; }, waitUntil: () => {} });
      return answer;
    };
    return { get, installed, tookOver };
  };
  return { worker, fetched, store, flight };
}

test('a host’s worker installs a few files at a time, and every one of them', async () => {
  // A new device asked for Work's 200-odd files at once while its page loaded its modules, and
  // some got a 429: a module whose code was one of them didn't open.
  const server = { slow: true };
  const shell = [];
  for (let i = 0; i < 60; i++) {
    shell.push(`/tasks/js/f${i}.js`);
    server[`/tasks/js/f${i}.js`] = `file ${i}`;
  }
  for (const file of ['/suite/kit.css', '/suite/base.js']) server[file] = file;
  server['/i18n/es.json'] = '{}';
  const { worker, fetched, store, flight } = await deployedWorkers('https://work.example/', server);
  await worker({ version: 'work-a', modules: ['/tasks/'], codeFirst: true, sharedKit: true, shell, optional: ['/i18n/es.json'] });
  assert.ok(flight.most > 1 && flight.most <= 12, `at most 12 at once, not one by one: ${flight.most}`);
  const copy = store.get('work-a');
  for (const url of shell) assert.equal(copy.get(url)?.body, server[url], url);
  assert.ok(copy.has('/i18n/es.json'), 'and the files only nice to have');
  assert.ok(fetched.includes('/suite/kit.css'), 'the kit with them');

  // One that fails is left out, and the rest still come.
  delete server['/tasks/js/f7.js'];
  await worker({ version: 'work-b', modules: ['/tasks/'], codeFirst: true, sharedKit: true, shell });
  assert.equal(store.get('work-b').has('/tasks/js/f7.js'), false);
  assert.equal(store.get('work-b').get('/tasks/js/f59.js')?.body, 'file 59');
});

test('a host’s worker serves code from its copy, keeps the kit once, and a release brings only what changed', async () => {
  const server = {
    '/': 'home', '/js/home.js': 'home v1', '/tasks/': 'tasks page', '/tasks/js/main.js': 'tasks v1',
    '/notes/': 'notes page', '/notes/js/main.js': 'notes v1',
  };
  for (const file of ['/suite/kit.css', '/suite/base.js', '/suite/dom.js']) server[file] = `${file} v1`;
  const { worker, fetched, store } = await deployedWorkers('https://work.example/', server);
  const release = (version, hashes) => worker({
    version, modules: ['/tasks/', '/notes/'], codeFirst: true, sharedKit: true, hashes,
    shell: ['/', '/js/home.js', '/tasks/', '/tasks/js/main.js', '/notes/', '/notes/js/main.js'],
  });
  const first = {
    '/js/home.js': 'h1', '/tasks/js/main.js': 't1', '/notes/js/main.js': 'n1',
    '/suite/kit.css': 'k1', '/suite/base.js': 'b1', '/suite/dom.js': 'd1',
  };
  const one = await release('work-a', first);
  assert.ok(fetched.includes('/suite/kit.css'));
  assert.equal(fetched.filter((p) => /^\/(tasks|notes)\/suite\//.test(p)).length, 0, 'the kit once, at /suite/');

  // Code: the copy, without a word to the server; a module's kit from the one copy, at the path it asked.
  fetched.length = 0;
  assert.equal((await one.get('https://work.example/tasks/js/main.js')).body, 'tasks v1');
  const base = await one.get('https://work.example/notes/suite/base.js');
  assert.equal(base.body, '/suite/base.js v1');
  assert.equal(base.url, '', 'a response of its own: the page reads it at /notes/suite/, so its base stays /notes/');
  assert.deepEqual(fetched, [], 'nothing asked of the network');
  assert.equal(await one.get('https://work.example/tasks/api/lists'), null, 'data still always reaches the server');

  // A module's kit sheet scoped to its windows (Work's shell, host.js scopedSheets): its own answer,
  // never the one copy, which every module's page goes on getting as it was.
  server['/notes/suite/kit.css?scope=work'] = 'kit scoped to notes';
  fetched.length = 0;
  assert.equal((await one.get('https://work.example/notes/suite/kit.css?scope=work')).body, 'kit scoped to notes');
  assert.deepEqual(fetched, ['/notes/suite/kit.css?scope=work']);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((await one.get('https://work.example/notes/suite/kit.css')).body, '/suite/kit.css v1', 'the one copy stays the kit’s');
  assert.equal((await one.get('https://work.example/notes/suite/kit.css?scope=work')).body, 'kit scoped to notes', 'and the scoped one is kept apart');
  assert.deepEqual(fetched, ['/notes/suite/kit.css?scope=work']);

  // A release that only changes the kit: a new worker, which brings that file and takes the rest from the old copy.
  server['/suite/kit.css'] = '/suite/kit.css v2';
  fetched.length = 0;
  const two = await release('work-b', { ...first, '/suite/kit.css': 'k2' });
  assert.deepEqual(fetched.filter((p) => first[p]), ['/suite/kit.css'], 'of what has a hash, only the file that changed travels');
  assert.deepEqual([...store.keys()], ['work-b'], 'the old copy goes once the new one has what it needs');
  fetched.length = 0;
  assert.equal((await two.get('https://work.example/tasks/suite/kit.css')).body, '/suite/kit.css v2', 'the new kit, in every module');
  assert.equal((await two.get('https://work.example/notes/js/main.js')).body, 'notes v1');
  assert.deepEqual(fetched, []);

  // A file the copy lacks: from the network once, and kept.
  server['/tasks/js/late.js'] = 'late';
  assert.equal((await two.get('https://work.example/tasks/js/late.js')).body, 'late');
  await new Promise((resolve) => setTimeout(resolve, 0));
  fetched.length = 0;
  assert.equal((await two.get('https://work.example/tasks/js/late.js')).body, 'late');
  assert.deepEqual(fetched, []);
});

test('the kit a module’s page brought into the one copy is the host’s page’s at /suite/, never at the module’s address (0.267.1)', async () => {
  // Work's calendar and daily summary (at /suite/) showed their keys: their /suite/i18n.js came
  // from the copy a Projects window had kept there, with its address, /projects/suite/i18n.js. A
  // module script reads its base from the address it answers with, so the kit read Projects' base
  // and catalog (/projects/i18n/es.json), which has none of their texts .
  const server = { '/': 'shell', '/calendar/': 'calendar' };
  for (const file of ['/suite/i18n.js', '/suite/base.js']) {
    server[file] = `${file} v1`;
    server[`/projects${file}`] = `${file} v1`;
  }
  const { worker, store } = await deployedWorkers('https://work.example/', server);
  const release = (version, hashes) => worker({
    version, modules: ['/projects/'], codeFirst: true, sharedKit: true, hashes, shell: ['/', '/calendar/'],
  });
  const kit = { '/suite/i18n.js': 'i1', '/suite/base.js': 'b1' };
  const one = await release('work-a', kit);
  // The copy without that file (its caches cleared under a running worker, a file the install left out).
  store.get('work-a').delete('/suite/i18n.js');
  const asked = await one.get('https://work.example/projects/suite/i18n.js');
  assert.equal(asked.url, 'https://work.example/projects/suite/i18n.js', 'Projects gets the network’s answer');
  await new Promise((resolve) => setTimeout(resolve, 0));
  const own = await one.get('https://work.example/suite/i18n.js');
  assert.equal(own.body, '/suite/i18n.js v1');
  assert.ok(['', 'https://work.example/suite/i18n.js'].includes(own.url), `read at /suite/, its base /: ${own.url}`);

  // A copy kept that way before this release, which the next one takes as it is (same hash): healed when served.
  store.get('work-a').get('/suite/base.js').url = 'https://work.example/projects/suite/base.js';
  const two = await release('work-b', kit);
  assert.equal(store.get('work-b').get('/suite/base.js').url, 'https://work.example/projects/suite/base.js', 'the old copy, carried');
  const healed = await two.get('https://work.example/suite/base.js');
  assert.equal(healed.body, '/suite/base.js v1');
  assert.ok(['', 'https://work.example/suite/base.js'].includes(healed.url), `never Projects' address: ${healed.url}`);
});

test('offline, a navigation gets the page kept at its own path: Cronum Work opens on its shell at /, not on the home (0.203.1)', async () => {
  // The host's start is a page of its own (Work's shell, pages[].root): / answers it, and
  // /index.html is the home that chooses modules. The installed app and the phone app open /.
  const server = {
    '/': 'shell', '/index.html': 'home', '/split/': 'split', '/split/index.html': 'split index',
    '/tasks/': 'tasks page', '/tasks/index.html': 'tasks index',
  };
  const { worker } = await deployedWorkers('https://work.example/', server);
  const one = await worker({
    version: 'work-a', modules: ['/tasks/'], codeFirst: true,
    shell: ['/', '/index.html', '/split/', '/split/index.html', '/tasks/', '/tasks/index.html'], kit: false,
  });
  server.offline = true;
  assert.equal((await one.get('https://work.example/', 'navigate')).body, 'shell');
  assert.equal((await one.get('https://work.example/?w=tasks:', 'navigate')).body, 'shell', 'with the windows in its address');
  assert.equal((await one.get('https://work.example/split/', 'navigate')).body, 'split');
  assert.equal((await one.get('https://work.example/tasks/?list=4', 'navigate')).body, 'tasks page');
  assert.equal((await one.get('https://work.example/tasks/list/12', 'navigate')).body, 'tasks index', 'a route without a page of its own: its module’s index, as before');

  // An app on its own keeps one page, at / and at /index.html: the same either way, any route.
  const own = { '/': 'tasks', '/index.html': 'tasks' };
  const app = await (await deployedWorkers('https://tasks.example/', own)).worker({ version: 'tasks-v1', shell: ['/', '/index.html'], kit: false });
  own.offline = true;
  assert.equal((await app.get('https://tasks.example/?list=4', 'navigate')).body, 'tasks');
  assert.equal((await app.get('https://tasks.example/list/4', 'navigate')).body, 'tasks');
});

test('an app on its own keeps code network first', async () => {
  const server = { '/': 'page', '/js/main.js': 'v1' };
  const { worker, fetched } = await deployedWorkers('https://tasks.example/', server);
  const alone = await worker({ version: 'tasks-v1', shell: ['/', '/js/main.js'], kit: false });
  server['/js/main.js'] = 'v2';
  fetched.length = 0;
  assert.equal((await alone.get('https://tasks.example/js/main.js')).body, 'v2');
  assert.deepEqual(fetched, ['/js/main.js']);
});

test('a page asked for outside a navigation is the browser’s, so a failed fetch is not the worker’s error', async () => {
  const server = { '/': 'home', '/js/home.js': 'v1', '/tasks/': 'tasks page' };
  const { worker, fetched } = await deployedWorkers('https://work.example/', server);
  const one = await worker({ version: 'work-a', modules: ['/tasks/'], codeFirst: true, shell: ['/', '/js/home.js', '/tasks/'], kit: false });
  // Chrome checks the page before installing the app: Work's windows (`?w=`), `|` and all.
  fetched.length = 0;
  for (const page of ['https://work.example/?w=tasks:%3Flist%3D38|notes:&f=notes', 'https://work.example/w/', 'https://work.example/tasks/list/12', 'https://work.example/index.html']) {
    assert.equal(await one.get(page), null, page);
  }
  assert.deepEqual(fetched, [], 'nothing asked by the worker');
  // A navigation is still the worker's: network first, the copy offline.
  assert.equal((await one.get('https://work.example/', 'navigate')).body, 'home');
  // And a file without a copy still is: an icon, the code.
  assert.equal((await one.get('https://work.example/js/home.js')).body, 'v1');
  assert.notEqual(await one.get('https://work.example/icons/a.png'), null);
});

test('a host’s worker opens a page it holds from its copy at once: a weak signal no longer keeps the start blank', async () => {
  // Work stayed blank on a phone with weak coverage. Every start waited four seconds
  // for the network before the 2.5 KB page the copy already had, and after a deploy it gave the
  // new page with the copy's old code.
  const server = {
    quick: true, '/': 'shell v1', '/index.html': 'home', '/w/': 'shell v1', '/tasks/index.html': 'tasks index',
    '/tasks/': { body: 'tasks page', headers: { 'Content-Type': 'text/html', Link: '</tasks/api/lists>; rel=preload; as=fetch' } },
    '/?modules': 'the home asked by name',
  };
  const { worker, fetched } = await deployedWorkers('https://work.example/', server);
  const one = await worker({
    version: 'work-a', modules: ['/tasks/'], codeFirst: true, kit: false, serverQueries: { '/': ['modules'] },
    shell: ['/', '/index.html', '/w/', '/tasks/', '/tasks/index.html'],
  });
  // A deploy, and a signal that never answers.
  server['/'] = 'shell v2';
  server.down = (path) => (path.startsWith('/?modules') ? undefined : 'hang');
  fetched.length = 0;
  const pages = {
    '/': 'shell v1', '/?w=tasks:list/3': 'shell v1', '/?open=%2Ftasks%2F%3Flist%3D4': 'shell v1', '/?auth_error=failed': 'shell v1',
    '/?fresh=1731000000000': 'shell v1', '/w/': 'shell v1', '/index.html': 'home', '/tasks/?list=4': 'tasks page',
  };
  for (const [page, body] of Object.entries(pages)) {
    assert.equal((await one.get(`https://work.example${page}`, 'navigate')).body, body, `${page}: the copy's, with the copy's code`);
  }
  assert.deepEqual(fetched, [], 'not a word to the network');

  // Its hints were the install's, for whoever was signed in then: the page goes without them.
  const tasks = await one.get('https://work.example/tasks/', 'navigate');
  assert.equal(tasks.headers.get('link'), null);
  assert.equal(tasks.headers.get('content-type'), 'text/html');

  // Another page at the same path (host.js root.except): the server's, as before.
  assert.equal((await one.get('https://work.example/?modules', 'navigate')).body, 'the home asked by name');
  assert.deepEqual(fetched, ['/?modules']);
  // What the server reads first is never the worker's: sign-in, the phone's pages.
  for (const page of ['/auth/callback?code=c&state=s', '/auth/login?return=%2F', '/devices/connect?code_challenge=c', '/devices/session?code=c&next=%2F']) {
    assert.equal(await one.get(`https://work.example${page}`, 'navigate'), null, page);
  }
  // A module's own route: its page, from the copy too.
  fetched.length = 0;
  assert.equal((await one.get('https://work.example/tasks/list/12', 'navigate')).body, 'tasks index');
  assert.deepEqual(fetched, []);

  // An app on its own keeps its pages network first.
  const own = { '/': 'tasks v1' };
  const alone = await deployedWorkers('https://tasks.example/', own);
  const app = await alone.worker({ version: 'tasks-v1', shell: ['/'], kit: false });
  own['/'] = 'tasks v2';
  alone.fetched.length = 0;
  assert.equal((await app.get('https://tasks.example/', 'navigate')).body, 'tasks v2');
  assert.deepEqual(alone.fetched, ['/']);
});

test('a host’s release that loses the signal half way isn’t installed: the worker before keeps its whole copy', async () => {
  // The 32 files that always travel failed together, the install went
  // on, took over, and its activation erased the full copy; the app no longer opened offline.
  const server = {
    quick: true, '/': 'shell v1', '/w/': 'shell v1', '/tasks/': 'tasks v1', '/tasks/js/main.js': 'main v1', '/js/app-version.js': 'v1',
  };
  const shell = ['/', '/w/', '/tasks/', '/tasks/js/main.js', '/js/app-version.js'];
  const hashes = { '/tasks/js/main.js': 'm1' };
  const { worker, fetched, store } = await deployedWorkers('https://work.example/', server);
  const release = (version) => worker({ version, modules: ['/tasks/'], codeFirst: true, kit: false, hashes, shell });
  const one = await release('work-a');
  assert.equal(one.installed, true);

  // The next release starts installing; the signal goes. What has the same hash comes from the old
  // copy, what always travels doesn't come, and isn't there when it is asked again a moment later.
  server['/'] = 'shell v2';
  server['/js/app-version.js'] = 'v2';
  server.down = () => 'offline';
  fetched.length = 0;
  const two = await release('work-b');
  assert.equal(two.installed, false, 'the install fails');
  assert.equal(two.tookOver, false, 'and never takes over');
  assert.deepEqual(fetched.filter((p) => p === '/').length, 2, 'each one asked twice: once more after a moment');
  assert.equal(fetched.includes('/tasks/js/main.js'), false, 'what has the same hash never travels');
  assert.ok(store.get('work-a')?.has('/tasks/'), 'the worker before keeps its whole copy');
  assert.equal(store.get('work-b')?.has('/.suite-hashes'), false, 'a copy cut short notes nothing');
  server.offline = true;
  for (const [page, body] of [['/', 'shell v1'], ['/w/', 'shell v1'], ['/tasks/', 'tasks v1']]) {
    assert.equal((await one.get(`https://work.example${page}`, 'navigate')).body, body, `${page} still opens offline`);
  }

  // The signal comes back and the browser tries again: this time the release is whole, and the old copy goes.
  server.offline = false;
  delete server.down;
  const again = await release('work-b');
  assert.equal(again.installed, true);
  assert.equal(again.tookOver, true);
  assert.deepEqual([...store.keys()], ['work-b']);
  assert.equal(store.get('work-b').get('/').body, 'shell v2');
  assert.equal(store.get('work-b').get('/tasks/js/main.js').body, 'main v1');
  assert.ok(store.get('work-b').has('/.suite-hashes'));
});

test('an app on its own installs its shell a few files at a time, whole, and what the network refused once comes the second time', async () => {
  const code = Array.from({ length: 60 }, (_, i) => `/js/file-${i}.js`);
  const server = { quick: true, slow: true, '/': 'page v1', '/index.html': 'page v1', '/i18n/es.json': 'es v1', ...Object.fromEntries(code.map((p) => [p, `${p} v1`])) };
  const shell = ['/', '/index.html', ...code, '/js/gone.js'];
  const { worker, fetched, store, flight } = await deployedWorkers('https://notes.example/', server);
  const one = await worker({ version: 'notes-v1', kit: false, shell, optional: ['/i18n/es.json', '/i18n/fr.json'] });
  assert.equal(one.tookOver, true);
  assert.ok(flight.most > 1 && flight.most <= 12, `${flight.most} asked at once`);
  const copy = store.get('notes-v1');
  for (const path of ['/', '/index.html', '/i18n/es.json', ...code]) assert.equal(copy.get(path)?.body, server[path], path);
  assert.equal(copy.has('/js/gone.js'), false, 'what the server hasn’t is left out, and the rest stays');
  assert.equal(fetched.filter((p) => p === '/js/gone.js').length, 1, 'a 404 isn’t asked again');
  assert.equal(copy.has('/.suite-hashes'), false, 'without hashes there is nothing to note');

  // The next version, with a proxy that refuses some for going too fast, once each.
  for (const path of ['/', '/index.html', ...code]) server[path] = server[path].replace('v1', 'v2');
  const once = { '/js/file-3.js': 429, '/js/file-40.js': 429, '/index.html': 503, '/': 'offline' };
  server.down = (path) => { const verdict = once[path]; delete once[path]; return verdict; };
  fetched.length = 0;
  const two = await worker({ version: 'notes-v2', kit: false, shell });
  assert.equal(two.installed, true);
  assert.equal(two.tookOver, true);
  assert.equal(fetched.filter((p) => p === '/js/file-3.js').length, 2);
  assert.equal(fetched.filter((p) => p === '/js/file-4.js').length, 1, 'only what didn’t come is asked again');
  assert.deepEqual([...store.keys()], ['notes-v2'], 'the old copy goes once the new one is whole');
  for (const path of ['/', '/index.html', ...code]) assert.equal(store.get('notes-v2').get(path)?.body, server[path], path);
});

test('one file refused for good leaves an app on its own with the worker before and its whole copy', async () => {
  const server = { quick: true, '/': 'page v1', '/index.html': 'page v1', '/js/main.js': 'main v1', '/js/list.js': 'list v1' };
  const shell = ['/', '/index.html', '/js/main.js', '/js/list.js'];
  const { worker, fetched, store } = await deployedWorkers('https://notes.example/', server);
  const one = await worker({ version: 'notes-v1', kit: false, shell });
  assert.equal(one.installed, true);

  for (const path of shell) server[path] = server[path].replace('v1', 'v2');
  server.down = (path) => (path === '/js/list.js' ? 429 : null);
  fetched.length = 0;
  const two = await worker({ version: 'notes-v2', kit: false, shell });
  assert.equal(two.installed, false, 'the install fails');
  assert.equal(two.tookOver, false, 'and never takes over');
  assert.equal(fetched.filter((p) => p === '/js/list.js').length, 2, 'asked twice');
  assert.deepEqual([...store.get('notes-v1').keys()].sort(), [...shell].sort(), 'the worker before keeps its whole copy');
  // Without a signal, the worker before opens as it did, with its own code.
  server.offline = true;
  assert.equal((await one.get('https://notes.example/list/7', 'navigate')).body, 'page v1');
  assert.equal((await one.get('https://notes.example/js/list.js')).body, 'list v1');

  // The proxy lets it through again: the browser's next check installs it whole.
  server.offline = false;
  delete server.down;
  const again = await worker({ version: 'notes-v2', kit: false, shell });
  assert.equal(again.tookOver, true);
  assert.deepEqual([...store.keys()], ['notes-v2']);
  assert.equal(store.get('notes-v2').get('/js/list.js').body, 'list v2');

  // Something only nice to have is never a reason to fail.
  server.down = (path) => (path === '/i18n/es.json' ? 429 : null);
  const three = await worker({ version: 'notes-v3', kit: false, shell, optional: ['/i18n/es.json'] });
  assert.equal(three.tookOver, true);
  assert.deepEqual([...store.get('notes-v3').keys()].sort(), [...shell].sort());
});

test('a host’s install asks once more for what the network refused, leaves out only what the server hasn’t, and a navigation fills the hole', async () => {
  const server = {
    quick: true, '/': 'shell', '/tasks/': 'tasks', '/tasks/js/main.js': 'main', '/tasks/js/list.js': 'list', '/js/app-version.js': 'v1',
  };
  const shell = ['/', '/w/', '/tasks/', '/tasks/js/main.js', '/tasks/js/list.js', '/tasks/js/gone.js', '/js/app-version.js'];
  const hashes = { '/tasks/js/main.js': 'm1', '/tasks/js/list.js': 'l1', '/tasks/js/gone.js': 'g1' };
  // A 429 while the page loads its modules, the server in trouble, a signal that drops for a moment: once each.
  const once = { '/tasks/js/main.js': 429, '/tasks/js/list.js': 503, '/': 'offline', '/tasks/': 408 };
  server.down = (path) => {
    const verdict = once[path];
    delete once[path];
    return verdict;
  };
  const { worker, fetched, store } = await deployedWorkers('https://work.example/', server);
  const one = await worker({ version: 'work-a', modules: ['/tasks/'], codeFirst: true, kit: false, hashes, shell });
  assert.equal(one.installed, true, 'what the network refused came the second time');
  const copy = store.get('work-a');
  for (const path of ['/', '/tasks/', '/tasks/js/main.js', '/tasks/js/list.js']) assert.equal(copy.get(path)?.body, server[path], path);
  assert.equal(fetched.filter((p) => p === '/tasks/js/gone.js').length, 1, 'a 404 isn’t asked again');
  assert.equal(copy.has('/w/'), false, 'and is left out, as before');
  assert.deepEqual(JSON.parse(copy.get('/.suite-hashes').body), { '/tasks/js/main.js': 'm1', '/tasks/js/list.js': 'l1' },
    'the note of what it holds doesn’t name what it left out');

  // The page it had to leave out, once the server has it: a navigation brings it and the copy keeps it.
  server['/w/'] = 'shell at /w/';
  assert.equal((await one.get('https://work.example/w/', 'navigate')).body, 'shell at /w/');
  await new Promise((resolve) => setTimeout(resolve, 0));
  server.offline = true;
  assert.equal((await one.get('https://work.example/w/', 'navigate')).body, 'shell at /w/', 'offline too, now');
  server.offline = false;
  // Only the shell's pages, at their path: never a route of a module, nor another page at the same path.
  server['/tasks/list/12'] = 'tasks at a route';
  assert.equal((await one.get('https://work.example/tasks/list/12', 'navigate')).body, 'tasks at a route');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store.get('work-a').has('/tasks/list/12'), false);
  server['/?modules'] = 'the home asked by name';
  const host = await worker({ version: 'work-b', modules: ['/tasks/'], codeFirst: true, kit: false, serverQueries: { '/': ['modules'] }, shell: ['/'] });
  assert.equal((await host.get('https://work.example/?modules', 'navigate')).body, 'the home asked by name');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store.get('work-b').get('/').body, 'shell', 'the copy’s / is still the shell');
});

test('a host’s own files are code from its copy, and the network never replaces what the copy holds', async () => {
  // Work's /w/work.js and /w/shell.css were taken for icons: asked at every start, and the next
  // release's kept in this one's copy, so a worker that hadn't taken over yet mixed Work's new
  // shell with the old kit, and the page opened blank.
  const server = {
    '/': 'shell', '/w/work.js': 'work v1', '/w/shell.css': 'sheet v1', '/suite/update.js': 'update v1', '/icons/a.png': 'icon v1',
  };
  const { worker, fetched, store } = await deployedWorkers('https://work.example/', server);
  const one = await worker({
    version: 'work-a', modules: ['/tasks/'], codeFirst: true, sharedKit: true, kit: false,
    hashes: { '/w/work.js': 'w1', '/w/shell.css': 's1', '/suite/update.js': 'u1' },
    shell: ['/', '/w/work.js', '/w/shell.css', '/suite/update.js'],
  });
  // A deploy: the server has the next release, this worker is still the one in charge.
  for (const file of ['/w/work.js', '/w/shell.css', '/suite/update.js', '/icons/a.png']) server[file] = server[file].replace('v1', 'v2');
  fetched.length = 0;
  assert.equal((await one.get('https://work.example/w/work.js')).body, 'work v1');
  assert.equal((await one.get('https://work.example/w/shell.css')).body, 'sheet v1');
  assert.equal((await one.get('https://work.example/suite/update.js')).body, 'update v1');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(fetched, [], 'not a word to the network for what the copy holds');
  assert.equal(store.get('work-a').get('/w/work.js').body, 'work v1', 'and the copy is still this release’s');

  // A file outside the shell: from the network once, kept, and then the copy's until the next release.
  assert.equal((await one.get('https://work.example/icons/a.png')).body, 'icon v2');
  await new Promise((resolve) => setTimeout(resolve, 0));
  server['/icons/a.png'] = 'icon v3';
  fetched.length = 0;
  assert.equal((await one.get('https://work.example/icons/a.png')).body, 'icon v2');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(fetched, [], 'nothing refreshed behind the scenes into the copy');

  // An app on its own keeps refreshing its icons as it always did.
  const own = { '/': 'page', '/icons/a.png': 'icon v1' };
  const alone = await deployedWorkers('https://tasks.example/', own);
  const app = await alone.worker({ version: 'tasks-v1', shell: ['/', '/icons/a.png'], kit: false });
  own['/icons/a.png'] = 'icon v2';
  assert.equal((await app.get('https://tasks.example/icons/a.png')).body, 'icon v1', 'the copy at once');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((await app.get('https://tasks.example/icons/a.png')).body, 'icon v2', 'refreshed for next time');
});

test('what a host’s copy has only to have offline comes from the old copy while its hash is the same', async () => {
  const server = { quick: true, '/': 'shell', '/tasks/i18n/es.json?en': 'es v1', '/tasks/icons/icon-192.png': 'icon v1' };
  const optional = ['/tasks/i18n/es.json?en', '/tasks/icons/icon-192.png', '/tasks/i18n/de.json?en'];
  const { worker, fetched, store } = await deployedWorkers('https://work.example/', server);
  const release = (version, hashes) => worker({ version, modules: ['/tasks/'], codeFirst: true, kit: false, shell: ['/'], optional, hashes });
  const first = { '/tasks/i18n/es.json?en': 'e1', '/tasks/icons/icon-192.png': 'i1', '/tasks/i18n/de.json?en': 'd1' };
  const one = await release('work-a', first);
  assert.equal(one.installed, true, 'one the server hasn’t (de) never fails the install');
  assert.deepEqual(JSON.parse(store.get('work-a').get('/.suite-hashes').body), { '/tasks/i18n/es.json?en': 'e1', '/tasks/icons/icon-192.png': 'i1' },
    'and the note doesn’t name it');

  // The next release changes only the catalog: the icon stays where it was, the catalog travels.
  server['/tasks/i18n/es.json?en'] = 'es v2';
  server['/tasks/icons/icon-192.png'] = 'icon changed without a new hash';
  fetched.length = 0;
  const two = await release('work-b', { ...first, '/tasks/i18n/es.json?en': 'e2' });
  assert.equal(two.installed, true);
  assert.equal(fetched.includes('/tasks/icons/icon-192.png'), false, 'what has the same hash never travels');
  assert.ok(fetched.includes('/tasks/i18n/es.json?en'));
  assert.equal(store.get('work-b').get('/tasks/icons/icon-192.png').body, 'icon v1');
  assert.equal(store.get('work-b').get('/tasks/i18n/es.json?en').body, 'es v2');

  // A signal that goes for what is only nice to have: the install goes on without it.
  server.down = (path) => (path.startsWith('/tasks/i18n/') ? 'offline' : undefined);
  const three = await release('work-c', { ...first, '/tasks/i18n/es.json?en': 'e3' });
  assert.equal(three.installed, true);
  assert.equal(store.get('work-c').has('/tasks/i18n/es.json?en'), false);
  assert.equal(JSON.parse(store.get('work-c').get('/.suite-hashes').body)['/tasks/i18n/es.json?en'], undefined);
});

test('a notice of a module installed as an app of its own opens in that app, with no window open', async () => {
  // The mark its page leaves (worker.js markInstalledAlone, from shell.js), where the host's worker reads it.
  const { markInstalledAlone } = await import('../web/worker.js');
  const marks = new Map();
  const store = { open: async (name) => ({ put: async (key, response) => { marks.set(`${name}|${key}`, response); } }) };
  assert.equal(await markInstalledAlone('tasks', { store }), true);
  assert.deepEqual([...marks.keys()], ['/.suite-alone|/.suite-alone/tasks/']);
  const fresh = JSON.parse(await marks.get('/.suite-alone|/.suite-alone/tasks/').text());
  assert.ok(Math.abs(fresh.at - Date.now()) < 5000);

  const host = await serviceWorker('https://work.example/', []);
  host.self.suiteWorker({ version: 'work-new', modules: ['/tasks/', '/notes/'], shell: ['/'], holds: ['/', '/w/'], push: { title: 'Cronum Work', url: '/' } });
  const holding = (found) => host.setCaches({
    open: async (name) => ({ match: async (key) => (name === '/.suite-alone' && found[key] ? { json: async () => found[key] } : undefined) }),
  });
  const tap = (url) => host.fire('notificationclick', { notification: { close() {}, data: { url } } });

  holding({ '/.suite-alone/tasks/': fresh });
  await tap('/tasks/?list=4');
  assert.deepEqual(host.opened, ['/tasks/?list=4'], 'its own page, which opens in that app');
  await tap('/notes/#/n/5');
  assert.deepEqual(host.opened.slice(1), [`/?open=${encodeURIComponent('/notes/#/n/5')}`], 'another module’s: the shell, as before');
  holding({ '/.suite-alone/tasks/': { at: Date.now() - 31 * 86400000 } });
  await tap('/tasks/?list=6');
  assert.deepEqual(host.opened.slice(2), [`/?open=${encodeURIComponent('/tasks/?list=6')}`], 'a mark not renewed in a month no longer counts');
  holding({});
  await tap('/tasks/?list=7');
  assert.deepEqual(host.opened.slice(3), [`/?open=${encodeURIComponent('/tasks/?list=7')}`], 'without a mark, the shell');
});

/* ------------------------------ texts in code ----------------------------- */

test('the kit writes no text for people in its code, and every key it uses exists', async () => {
  const { hardcodedTexts, unknownKeys, catalogsOf } = await import('../tools/i18n.mjs');
  const web = new URL('../web/', import.meta.url);
  assert.deepEqual(hardcodedTexts([fs.realpathSync(web)]), []);
  assert.deepEqual(unknownKeys(catalogsOf().en, [fs.realpathSync(web)]), []);
  assert.deepEqual(hardcodedTexts([fs.realpathSync(new URL('../', import.meta.url))], { server: true }), [], 'nor its server, in another language');
});

/** Writes `files` ({ name: text }) to a folder of their own and lints it. */
async function lint(files, options) {
  const { hardcodedTexts } = await import('../tools/i18n.mjs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-lint-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  try {
    return hardcodedTexts([dir], options);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the lint catches texts in any language wherever people read them, and sentences anywhere', async () => {
  // From Tasks' own lint, which this one replaces: each line on its own, and what it must find.
  const planted = [
    ["el('button', { text: 'Guardar', title: t('common.close') });", 'Guardar'],
    ["toast('Tarea añadida', { error: false });", 'Tarea añadida'],
    ["const note = 'canción';", 'canción'],
    ["el('div', { title: open ? 'Cerrar' : 'Abrir' });", 'Abrir'],
    ["await confirmDialog('¿Borrar la lista?', { danger: true });", '¿Borrar la lista?'],
    ["button.setAttribute('aria-label', 'Cerrar ventana');", 'Cerrar ventana'],
    ["el('input', { placeholder: `Añadir a ${list.name}` });", 'Añadir a'],
    ["el('span', { 'aria-label': 'Close' });", 'Close'],
    ["const message = 'Something went wrong';", 'Something went wrong'],
    ["const label = 'Gemüse';", 'Gemüse'],
    ["node.textContent = 'Saved';", 'Saved'],
  ];
  const files = Object.fromEntries(planted.map(([line], i) => [`planted-${i}.js`, line]));
  const found = await lint(files);
  for (const [line, text] of planted) assert.ok(found.some((f) => f.includes(text)), line);
});

test('…and leaves alone comments, regular expressions, icons, names, keys, placeholders, comparisons and t()', async () => {
  const innocent = [
    '// Guardar la tarea: ¿por qué? Un comentario en español no cuenta',
    "/* title: 'Hola', toast('Adiós') */ const spanishWords = /mañana|demain|morgen/i; const half = total / 2;",
    "el('button', { class: 'icon-btn primary', type: 'button', text: '✕', 'aria-label': t('common.close') });",
    'el(\'span\', { text: `${icon} ${name} (${count})`, title: `${file.name} · ${size}` });',
    'el(\'span\', { text: `@${user.username}`, title: `#${task.number}` });',
    "el('option', { value: 'es', text: 'Español' }); el('option', { value: 'en', text: 'English' }); el('option', { value: 'fr', text: 'Français' });",
    'const key = `grupo:${group.id}`; const folded = `seccion:${list.id}:${category.id}`;',
    "if (text === 'Hola' || title !== 'Bye') { units = text === 'modals.units.factory' ? 'pc,g,kg' : text; }",
    "toast(t('app.task.moved', { list: 'Home' })); throw new Error('Something went wrong'); console.warn('Could not reach it');",
    'const row = `${items.map((item) => `${item.name}`).join(\', \')} ${cond ? `${a}` : \'\'}`; const quote = "it\'s";',
    "const url = 'https://example.com/a'; const hello = isOk ? 'ok' : 'fail'; el('p', { text: t('views.empty.generic') });",
    "el('span', { text: 'PDF' }); el('a', { title: `${a}\\n${b}` }); const stamp = `${day}Z`; const base = 'https://';",
    "el('p', { text: 'Bonjour' }); // i18n-exempt: the sample of a greeting",
  ];
  assert.deepEqual(await lint(Object.fromEntries(innocent.map((line, i) => [`innocent-${i}.js`, line]))), []);
});

test('in the HTML, the text inside an element from the catalog is the catalog’s, and each attribute needs its own key', async () => {
  const page = [
    '<!DOCTYPE html>', '<html lang="en" data-app="{{app.id}}">', '<head><title>{{app.name}}</title></head>', '<body>',
    '<button class="x">Save</button>',
    '<span data-i18n="common.cancel"><b>Cancel</b></span>',
    '<input placeholder="Search" data-i18n-attr="aria-label:common.search">',
    '<img alt="" src="x"><a title="Close" data-i18n-attr="title:common.close"></a>',
    '<p>Tasks</p><h1>&times;</h1>',
    '<p>',
    '  Two lines',
    '  of text</p>',
    '</body>',
  ].join('\n');
  assert.deepEqual(await lint({ 'page.html': page }), ['page.html:5: Save', 'page.html:7: Search', 'page.html:11: Two lines of text']);
});

test('on the server only another language counts, never for the developer, and data files can be skipped', async () => {
  const server = [
    "const tool = { title: 'Add a task', description: 'Adds a task to a list. Approximate names are fine.' };",
    "sendPush(user, { title: 'Tarea añadida', body: t('notices.task', { title }) });",
    "throw new Error('Algo falló');",
    "console.log('[db] migración hecha');",
    'const rows = db.all(`SELECT * FROM item WHERE title GLOB \'[ñ]*\'`);',
    "const ME = new Set(['me', 'yo', 'mí']); // i18n-exempt: words the server reads, in every language",
  ].join('\n');
  const files = { 'server.js': server, 'seeds.js': "export const SEEDS = { es: ['Plátanos'], fr: ['Pastèque'] };" };
  assert.deepEqual(await lint(files, { server: true, skip: ['seeds.js'] }), ['server.js:2: Tarea añadida']);
  assert.deepEqual((await lint(files, { server: true })).filter((f) => f.startsWith('seeds.js')).length, 2, 'without skip, the seeds count');
  assert.ok((await lint({ 'server.js': server })).some((f) => f.includes('Adds a task')), 'in the browser, an English sentence counts too');
});

test('the lint keeps every character in its place, so a finding says its line, and says it from the command line', async () => {
  const { scanLiterals } = await import('../tools/i18n.mjs');
  const source = "const a = /[`'\"]/g; // it's\nconst b = `one ${f({ x: 'y' })}\n${`nested`} two`;\n/* c */ const d = 'e\\'f';\n";
  assert.equal(scanLiterals(source).masked.length, source.length);
  assert.deepEqual(await lint({ 'multi.js': "\n\nel('p', {\n  text:\n    `Several\n    lines`,\n});\n" }), ['multi.js:5: Several lines']);

  const os = await import('node:os');
  const path = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-lint-'));
  fs.writeFileSync(path.join(dir, 'seeds.js'), "export const SEEDS = ['Plátanos'];");
  const tool = fileURLToPath(new URL('../tools/i18n.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [tool, 'hardcoded', ...args], { encoding: 'utf8' });
  const caught = run('--server', dir);
  const skipped = run('--server', '--skip', 'seeds.js', dir);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(caught.status, 1);
  assert.match(caught.stderr, /seeds\.js:1: Plátanos/);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stdout, /No text written in the code/);
});

test('the lint finds texts written in the code, and leaves keys, names and exemptions alone', async () => {
  const { hardcodedTexts } = await import('../tools/i18n.mjs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-lint-'));
  fs.writeFileSync(path.join(dir, 'page.html'), [
    '<!DOCTYPE html>', '<title>Notes</title>', '<!-- A comment says', 'what it likes. -->',
    '<h1 data-i18n="app.title"></h1>', '<p>Welcome back</p>', '<button title="Close the panel">×</button>',
    '<input data-i18n-attr="placeholder:x.y" placeholder="ignored">', '<span>by</span> <strong>Cronum Studio</strong>',
    '<script>const a = "<p>Not text</p>";</script>', '<p>Ok exempted</p> <!-- i18n-exempt -->',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'app.js'), [
    "el('p', { text: t('notes.empty') });", "el('p', { text: 'Nothing here yet' });", "toast('Saved!');",
    "el('div', { class: 'kit-row', title: 'notes.title' });", "el('a', { 'aria-label': 'Open the menu' });",
    "el('span', { text: 'Claude' });", "el('p', { text: 'Offline' }); // i18n-exempt: before the catalogs",
    '// text: "a comment"',
  ].join('\n'));
  const found = hardcodedTexts([dir]);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(found.sort(), [
    'app.js:2: Nothing here yet', 'app.js:3: Saved!', 'app.js:5: Open the menu',
    'page.html:6: Welcome back', 'page.html:7: Close the panel',
  ].sort());
});

test('dates from the server read the same in ISO and in SQLite’s format, and a bad one is none', async () => {
  const { instant, formatDateTime } = await import('../web/i18n.js');
  assert.equal(instant('2026-10-04 12:38:27').toISOString(), '2026-10-04T12:38:27.000Z', 'SQLite’s format is UTC');
  assert.equal(instant('2026-10-04T12:38:27.055Z').toISOString(), '2026-10-04T12:38:27.055Z');
  assert.equal(instant('not a date'), null);
  assert.equal(formatDateTime('not a date'), '');
  assert.notEqual(formatDateTime('2026-10-04 12:38:27'), '');
});

test('a session or a device without a browser to name says so, not a dash', async () => {
  const { deviceName } = await import('../web/settings.js');
  const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
  assert.equal(deviceName(chrome, 'Unidentified browser'), 'Chrome · Windows');
  assert.equal(deviceName(null, 'Unidentified browser'), 'Unidentified browser');
  assert.equal(deviceName(''), '—', 'without a text of its own, as before');
});

test('Settings offers the AI connector only where there is one; a server that says nothing keeps it', async () => {
  const { openSettings } = await import('../web/settings.js');
  const { t } = await import('../web/i18n.js');
  // Settings listens for Escape on the page; the fake page only needs to take the listener.
  Object.assign(document, { addEventListener: () => {}, removeEventListener: () => {} });
  // Your AI, opened, names the address to connect to.
  globalThis.window = { location: { origin: 'https://demo.example' } };
  // Each closed at the end: one left open would draw itself again when another test's server answers.
  const opened = [];
  try {
    const listed = (config, start = null) => {
      const root = document.createElement('div');
      opened.push(openSettings({ app: { id: 'demo', name: 'Demo' }, user: { username: 'ada', role: 'user' }, config, root, start }));
      const texts = (className) => root.all().filter((node) => node.className === className).map((node) => node.textContent);
      return { labels: texts('kit-settings__label'), groups: texts('kit-settings__group'), page: root.all().find((node) => node.className === 'kit-settings__page') };
    };
    const ai = t('kit.ai.title');
    const connections = t('kit.settings.groups.connections');
    const off = listed({ provider: 'workos', app: { id: 'demo', modules: { organizations: false, billing: false, data: false, mcp: false } } });
    assert.ok(off.labels.length + off.groups.length >= 4, 'the rest is there');
    assert.ok(!off.labels.includes(ai), 'no AI section without an MCP');
    assert.ok(off.groups.includes(connections), 'Connections stays, for where one is signed in');
    assert.equal(listed({ app: { modules: { mcp: false } } }, 'sessions').page.children.length, 1);
    assert.equal(listed({ app: { modules: { mcp: false } } }, 'ai').page.children.length, 0, 'asked for by name, nothing opens');
    assert.ok(listed({ app: { modules: { mcp: true } } }).groups.includes(connections), 'with an MCP, as always');
    assert.equal(listed({ app: { modules: { mcp: true } } }, 'ai').page.children.length, 1);
    assert.ok(listed({ app: { modules: { organizations: false, billing: false, data: false } } }).groups.includes(connections),
      'a server from before the flag keeps it');
    assert.ok(listed({}).groups.includes(connections), 'and so does a config without the app');
  } finally {
    for (const settings of opened) settings.close();
    delete globalThis.window;
    delete document.addEventListener;
    delete document.removeEventListener;
  }
});

test('in a host, Settings are one for the whole app: the account\'s, a group for each module in use, the host\'s last', async () => {
  const { openSettings } = await import('../web/settings.js');
  const { t } = await import('../web/i18n.js');
  const { el } = await import('../web/dom.js');
  const realFetch = globalThis.fetch;
  const asked = [];
  const assigned = [];
  const modules = [
    { mount: 'tasks', path: '/tasks/', name: 'Tasks', active: true, settings: { sections: [{ id: 'preferences', label: 'settings.prefs.title' }], data: true, about: true } },
    { mount: 'notes', path: '/notes/', name: 'Notes', active: true, settings: { sections: [{ id: 'templates', icon: 'copy', label: 'templates.title', hint: 'templates.short' }, { id: 'gone', label: 'no.such.key' }], data: true, about: false } },
    { mount: 'next', path: '/next/', name: 'Next', active: false, settings: { sections: [{ id: 'line', label: 'settings.line.title' }], data: true, about: false } },
  ];
  globalThis.fetch = async (path) => {
    asked.push(path);
    const data = path === '/api/modules' ? { modules }
      : path === '/notes/i18n/en.json' ? { 'templates.title': 'Templates', 'templates.short': 'Your own' } : undefined;
    return { ok: data !== undefined, status: data === undefined ? 404 : 200, json: async () => data };
  };
  globalThis.window = { location: { assign: (to) => assigned.push(to) } };
  Object.assign(document, { addEventListener: () => {}, removeEventListener: () => {} });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const root = document.createElement('div');
    openSettings({
      app: { id: 'tasks', name: 'Tasks' }, user: { username: 'ada', role: 'admin' }, root,
      config: {
        deletion_days: 30,
        app: { modules: { data: true, mcp: true }, host: { id: 'work', name: 'Cronum Work', mount: 'tasks', base: '/tasks/', push: true, plans: true } },
      },
      sections: [{ id: 'preferences', label: 'Preferences', render: () => [] }],
      aboutExtra: () => el('p', { text: 'What Tasks is' }),
    });
    for (let i = 0; i < 4; i++) await settle();
    const texts = (className) => root.all().filter((node) => node.className === className).map((node) => node.textContent);
    const groups = texts('kit-settings__group');
    const labels = texts('kit-settings__label');
    assert.deepEqual(groups, [
      'Cronum Work', 'Tasks', 'Notes', t('kit.settings.groups.account'), t('kit.about.title', { app: 'Cronum Work' }),
    ], 'the host\'s first, each module in use in the host\'s order, the account\'s, About on its own; Next is off');
    // The host's group: the modules, the language, the AI, the notices and administration, the whole app's.
    assert.deepEqual(labels.slice(0, 5), [t('kit.appearance.title'), t('kit.modules.title'), t('kit.notifications.title'), t('kit.ai.title'), t('kit.admin.title')]);
    // Password and sign-in is the account's, after the profile; where one is signed in, after them.
    assert.equal(labels[labels.indexOf(t('kit.profile.title')) + 1], t('kit.security.title'));
    assert.equal(labels[labels.indexOf(t('kit.security.title')) + 1], t('kit.security.sessions'));
    // Notices and the plan are the host's to say, the same in every module, whatever this one passed;
    // the plan is the account's.
    assert.ok(labels.includes(t('kit.notifications.title')));
    assert.equal(labels[labels.indexOf(t('kit.security.sessions')) + 1], t('kit.plan.title'));
    // This module's own, drawn here: its sections and its data; what it is goes in About's card.
    assert.deepEqual(labels.slice(labels.indexOf('Preferences'), labels.indexOf('Preferences') + 2),
      ['Preferences', t('kit.data.title')]);
    assert.equal(labels.at(labels.indexOf('Preferences') + 2), 'Templates');
    // Another's, named from its own catalog; one its catalog doesn't name is left out.
    assert.deepEqual(labels.slice(labels.indexOf('Templates'), labels.indexOf('Templates') + 2),
      ['Templates', t('kit.data.title')]);
    assert.ok(!labels.includes('no.such.key'));
    assert.ok(asked.includes('/notes/i18n/en.json'));
    assert.ok(!asked.some((path) => path.startsWith('/next/')), 'a module not in use isn\'t asked');
    // Deleting the whole account is the account's, after the plan, the last of the list's groups.
    assert.equal(labels[labels.indexOf(t('kit.plan.title')) + 1], t('kit.data.deleteTitle'));
    assert.equal(labels.at(-1), t('kit.data.deleteTitle'));
    // Choosing another module's section goes there, with Settings open on it.
    const templates = root.all().find((node) => node.className === 'kit-settings__item' && node.textContent.includes('Templates'));
    for (const fn of templates.listeners.click) fn({ currentTarget: templates });
    assert.deepEqual(assigned, ['/notes/?settings=templates']);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.window;
    delete document.addEventListener;
    delete document.removeEventListener;
  }
});

test('the list folds by group: one open at a time, the section\'s own when it opens; a group of one is its way in', async () => {
  const { openSettings } = await import('../web/settings.js');
  const { t } = await import('../web/i18n.js');
  Object.assign(document, { addEventListener: () => {}, removeEventListener: () => {} });
  try {
    const root = document.createElement('div');
    const settings = openSettings({
      app: { id: 'demo', name: 'Demo' }, user: { username: 'ada', role: 'user' }, root,
      config: { app: { modules: { mcp: false, data: true } } },
      sections: [{ id: 'mine', label: 'Mine', render: () => [] }],
    });
    const headings = () => root.all().filter((node) => node.className === 'kit-settings__group');
    const heading = (name) => headings().find((node) => node.textContent === name);
    const folder = (name) => root.all().find((node) => node.className === 'kit-settings__folder' && node.getAttribute('aria-label') === name);
    const press = (node) => { for (const fn of node.listeners.click) fn({ currentTarget: node }); };
    const account = t('kit.settings.groups.account');
    // On a phone (no width here) nothing is open at first: only the headings.
    assert.ok(headings().every((node) => node.getAttribute('aria-expanded') !== 'true'));
    assert.ok(folder(account).hasAttribute('hidden'));
    press(heading(account));
    assert.equal(heading(account).getAttribute('aria-expanded'), 'true');
    assert.ok(!folder(account).hasAttribute('hidden'));
    // Another one open folds the first.
    press(heading('Demo'));
    assert.equal(heading('Demo').getAttribute('aria-expanded'), 'true');
    assert.equal(heading(account).getAttribute('aria-expanded'), 'false');
    assert.ok(folder(account).hasAttribute('hidden'));
    // Pressed again, it folds: none open.
    press(heading('Demo'));
    assert.ok(headings().every((node) => node.getAttribute('aria-expanded') !== 'true'));
    // A section opened by name unfolds its group.
    settings.show('appearance');
    assert.equal(heading(account).getAttribute('aria-expanded'), 'true');
    // Connections with no AI connector and no notices has one section, where one is signed in: its
    // heading opens it, with no fold.
    const connections = heading(t('kit.settings.groups.connections'));
    assert.equal(connections.getAttribute('aria-expanded'), null);
    press(connections);
    assert.equal(root.all().find((node) => node.className === 'kit-settings__page').textContent.startsWith(t('kit.security.sessions')), true);
    assert.equal(heading(t('kit.settings.groups.connections')).getAttribute('aria-current'), 'page');
  } finally {
    delete document.addEventListener;
    delete document.removeEventListener;
  }
});

test('the section another module sent the person to is read off the address, and taken off it', async () => {
  const { settingsAsked } = await import('../web/settings.js');
  const replaced = [];
  const page = (href) => ({ location: { href }, history: { state: null, replaceState: (_s, _t, to) => replaced.push(to) } });
  assert.equal(settingsAsked(page('https://work.example/notes/?settings=templates#/all')), 'templates');
  assert.deepEqual(replaced, ['/notes/#/all'], 'going back or reloading doesn\'t open Settings again');
  assert.equal(settingsAsked(page('https://work.example/notes/?a=1&settings=data')), 'data');
  assert.equal(replaced.at(-1), '/notes/?a=1');
  assert.equal(settingsAsked(page('https://work.example/notes/')), null, 'nothing asked');
  assert.equal(settingsAsked(page('https://work.example/notes/?settings=%3Cscript%3E')), null, 'not a section\'s id');
  assert.equal(settingsAsked(undefined), null, 'no window: Node');
});

test('the rail\'s top is the host\'s mark, not a way out to the page that chooses the modules', () => {
  const shell = fs.readFileSync(new URL('../web/shell.js', import.meta.url), 'utf8');
  // A span; where the host's app is its one-document page, a link back to it.
  assert.match(shell, /el\(host\.shell \? 'a' : 'span', \{\n\s+class: 'kit-rail__home', \.\.\.\(host\.shell \? \{ href: '\/', title: host\.name \|\| null \} : \{ role: 'img' \}\), 'aria-label': host\.name \|\| t\('kit\.modules\.rail'\),/);
  assert.doesNotMatch(shell, /href: '\/\?modules'/);
});

/**
 * Settings on a fake page, opened at a section, with the server's answers by
 * method and path. `press(label)` clicks a button and waits for what it does;
 * `done()` gives fetch and the page back.
 */
async function settingsAt(start, config, answers) {
  const { openSettings } = await import('../web/settings.js');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (path, { method = 'GET' } = {}) => {
    const answer = answers[`${method} ${path}`];
    return { ok: answer !== undefined, status: answer === undefined ? 404 : 200, json: async () => answer ?? { error: 'not_found' } };
  };
  Object.assign(document, { addEventListener: () => {}, removeEventListener: () => {} });
  const root = document.createElement('div');
  openSettings({ app: { id: 'demo', name: 'Demo' }, user: { username: 'ada', role: 'user' }, config, root, start });
  // What the section asks the server for as it opens.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return {
    root,
    press: async (label) => {
      const target = root.find('button').find((node) => node.textContent === label);
      assert.ok(target, `a button "${label}"`);
      await Promise.all(target.listeners.click.map((fn) => fn({ currentTarget: target })));
    },
    done: () => {
      globalThis.fetch = realFetch;
      delete document.addEventListener;
      delete document.removeEventListener;
    },
  };
}
const shape = (node) => node.childNodes.map((child) => child.tagName || `text "${child.textContent}"`);

test('a copy\'s plan in Your data leaves out the lines that don\'t apply, with no "null" in their place', async () => {
  const { t } = await import('../web/i18n.js');
  const copy = { created_at: '2026-10-12T09:30:00.000Z', applied_at: null, tables: { notes: 4 } };
  const planOf = async (answer) => {
    const page = await settingsAt('data', { app: { modules: { data: true, mcp: false } } }, { 'POST /api/me/import': answer });
    try {
      page.root.all().find((node) => node.getAttribute('id') === 'kit-data-file').files = [{ name: 'copy.zip', type: 'application/zip' }];
      await page.press(t('kit.data.check'));
      return page.root.all().find((node) => node.className === 'kit-stack');
    } finally { page.done(); }
  };

  // Not brought in yet, into an account with nothing: what it brings, and the buttons.
  const fresh = await planOf({ import_id: 'i1', account: 'ada', copy, replace: {} });
  assert.deepEqual(shape(fresh), ['P', 'DIV']);
  // Into an account with data of its own: the choice of replacing it too.
  const owned = await planOf({ import_id: 'i2', account: 'ada', copy, replace: { notes: 2 } });
  assert.deepEqual(shape(owned), ['P', 'LABEL', 'DIV']);
  // Brought in already: it says so, and Apply is off.
  const applied = await planOf({ import_id: 'i3', account: 'ada', copy: { ...copy, applied_at: '2026-10-12T10:00:00.000Z' }, replace: {} });
  assert.deepEqual(shape(applied), ['P', 'P', 'DIV']);
  assert.equal(applied.find('button').find((node) => node.textContent === t('kit.data.apply')).disabled, true);
  for (const area of [fresh, owned, applied]) assert.doesNotMatch(area.textContent, /null/);
});

test('with WorkOS and Google, Password and sign-in says plainly there is no password here, and where it is', async () => {
  const { t } = await import('../web/i18n.js');
  const page = await settingsAt('security', { provider: 'workos', app: { modules: { mcp: false } } }, {
    'GET /api/me/sign-in': { method: 'google', password: false, two_factor: { available: false } },
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const text = page.root.all().find((node) => node.className === 'kit-settings__page').textContent;
    assert.ok(text.includes(t('kit.security.elsewhere.title', { provider: 'Google' })));
    assert.ok(text.includes(t('kit.security.elsewhere.body', { provider: 'Google' })));
    const link = page.root.find('a').find((node) => node.textContent === t('kit.security.elsewhere.open', { provider: 'Google' }));
    assert.equal(link.getAttribute('href'), 'https://myaccount.google.com/security');
    assert.ok(!page.root.find('input').length, 'no password to type, nor a second step to set up');
  } finally { page.done(); }
});

test('with WorkOS and a password: changing it, and a second step with no recovery codes', async () => {
  const { t } = await import('../web/i18n.js');
  const secret = 'JBSWY3DPEHPK3PXP';
  const asked = [];
  const answers = {
    'GET /api/me/sign-in': { method: 'password', password: true, two_factor: { available: true, enabled: false } },
    'POST /api/me/sign-in/password': { ok: true },
    'POST /api/me/sign-in/two-factor/setup': { secret, uri: `otpauth://totp/Demo%3Aada?secret=${secret}&issuer=Demo` },
    'POST /api/me/sign-in/two-factor/enable': { enabled: true },
  };
  const page = await settingsAt('security', { provider: 'workos', app: { modules: { mcp: false } } }, new Proxy(answers, {
    get: (target, key) => { asked.push(key); return target[key]; },
  }));
  try {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    await page.press(t('kit.security.changePassword'));
    assert.ok(asked.includes('POST /api/me/sign-in/password'));
    assert.ok(!asked.includes('POST /api/me/password'), 'not the local accounts\' route');
    assert.ok(page.root.all().some((node) => node.className === 'kit-badge' && node.textContent === t('kit.twoFactor.statusOff')));
    await page.press(t('kit.twoFactor.setUp'));
    await page.press(t('kit.twoFactor.continue'));
    const text = () => page.root.all().find((node) => node.className === 'kit-settings__page').textContent;
    assert.ok(text().includes(t('kit.twoFactor.noCodesHint', { app: 'Demo' })), 'said before it is on: no recovery codes');
    answers['GET /api/me/sign-in'] = { method: 'password', password: true, two_factor: { available: true, enabled: true } };
    await page.press(t('kit.twoFactor.turnOn'));
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(text().includes(t('kit.twoFactor.onNoCodes', { app: 'Demo' })));
    // Said in so many words, not left to the Turn off button.
    const badge = () => page.root.all().find((node) => String(node.className).startsWith('kit-badge'));
    assert.equal(badge().textContent, t('kit.twoFactor.statusOn'));
    assert.equal(badge().className, 'kit-badge kit-badge--on');
    assert.ok(!page.root.find('button').some((node) => node.textContent === t('kit.twoFactor.newCodes')), 'no recovery codes to renew');
    assert.ok(!page.root.find('ul').some((node) => node.className === 'kit-codes'));
  } finally { page.done(); }
});

test('setting up two-factor without a QR (an address too long for one) shows the key alone, with no "null" in its place', async () => {
  const { t } = await import('../web/i18n.js');
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const issuer = encodeURIComponent('An install with a name long enough that its address will not fit');
  const uri = `otpauth://totp/${issuer}%3Aada?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
  assert.ok(uri.length > 213, 'more than a QR code holds');
  const page = await settingsAt('security', { provider: 'local', two_factor: true, app: { modules: { mcp: false } } }, {
    'GET /api/me/two-factor': { enabled: false }, 'GET /api/me/sessions': [], 'POST /api/me/two-factor/setup': { secret, uri },
  });
  try {
    await page.press(t('kit.twoFactor.setUp'));
    await page.press(t('kit.twoFactor.continue'));
    const body = page.root.all().find((node) => node.className === 'kit-stack');
    assert.deepEqual(shape(body), ['P', 'DIV', 'A', 'DIV', 'DIV'], 'the key, the link, the first code and the buttons');
    assert.equal(body.firstChild.textContent, t('kit.twoFactor.typeKey'));
    assert.doesNotMatch(body.textContent, /null/);
  } finally { page.done(); }
});

test('the email in Profile: a new address asks for the current password and sends it; the same one, or no password, asks nothing', async () => {
  const { t } = await import('../web/i18n.js');
  const { openSettings } = await import('../web/settings.js');
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (path, { method = 'GET', body } = {}) => {
    const answer = method === 'PATCH' && path === '/api/me'
      ? { user: { username: 'ada', role: 'user', email: JSON.parse(body).email, has_password: true } } : undefined;
    if (answer) sent.push(JSON.parse(body));
    return { ok: answer !== undefined, status: answer === undefined ? 404 : 200, json: async () => answer ?? { error: 'not_found' } };
  };
  Object.assign(document, { addEventListener: () => {}, removeEventListener: () => {} });
  const open = async (user) => {
    const root = document.createElement('div');
    openSettings({ app: { id: 'demo', name: 'Demo' }, user, config: { provider: 'local', app: { modules: { mcp: false } } }, root, start: 'profile' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const byId = (id) => root.all().find((node) => node.getAttribute('id') === id);
    const email = byId('kit-profile-email');
    const password = byId('kit-profile-email-password');
    const asking = root.all().find((node) => node.className === 'kit-field' && node.all().includes(password));
    const save = root.all().find((node) => node.tagName === 'BUTTON' && node.textContent === t('kit.save') && node.parentNode?.parentNode?.all().includes(email));
    const type = (text) => { email.value = text; email.dispatch('input'); };
    const press = () => Promise.all(save.listeners.click.map((fn) => fn({ currentTarget: save })));
    return { email, password, asking, type, press };
  };
  try {
    const ada = await open({ username: 'ada', role: 'user', email: 'ada@example.com', has_password: true });
    assert.equal(ada.asking.hidden, true, 'the same address: not asked');
    ada.type('ADA@example.com ');
    assert.equal(ada.asking.hidden, true, 'nor in other case');
    ada.type('ada@new.example');
    assert.equal(ada.asking.hidden, false, 'a new one: asked');
    ada.password.value = 'her-password';
    await ada.press();
    assert.deepEqual(sent.pop(), { email: 'ada@new.example', current_password: 'her-password' });
    assert.equal(ada.password.value, '', 'not kept once sent');
    assert.equal(ada.asking.hidden, true, 'saved, the address is hers again');

    const cleo = await open({ username: 'cleo', role: 'user', email: null, has_password: false });
    cleo.type('cleo@example.com');
    assert.equal(cleo.asking.hidden, true, 'no password of its own: nothing to ask');
    await cleo.press();
    assert.deepEqual(sent.pop(), { email: 'cleo@example.com' });
  } finally {
    globalThis.fetch = realFetch;
    delete document.addEventListener;
    delete document.removeEventListener;
  }
});

test('every file of the web kit parses: one that does not stops the whole app before it draws', async () => {
  // Most of the kit is only run by these tests in part, through a fake DOM; a name declared twice
  // in shell.js once left every app on a blank page with nothing here noticing.
  const { spawnSync } = await import('node:child_process');
  const dir = new URL('../web/', import.meta.url);
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.js'));
  assert.ok(files.includes('shell.js') && files.includes('drag.js'));
  for (const name of files) {
    const run = spawnSync(process.execPath, ['--check', new URL(name, dir).pathname.replace(/^\/([A-Za-z]:)/, '$1')], { encoding: 'utf8' });
    assert.equal(run.status, 0, `${name}: ${run.stderr}`);
  }
});

/* ---------------------------------- links ---------------------------------- */

test('links: the row of a host module’s item, its chips in each state, hidden on its own', async () => {
  const { mountOf, chipText, linkChip, linksRow } = await import('../web/links.js');
  assert.equal(mountOf('/tasks/'), 'tasks');
  assert.equal(mountOf('/'), null);
  assert.deepEqual(chipText({ state: 'open', title: 'Review', app: 'Beta' }), { text: 'Review', note: 'Beta' });
  assert.deepEqual(chipText({ state: 'gone', app: 'Beta' }), { text: 'kit.links.goneIn', note: null }, 'gone, its title unknown');
  assert.equal(chipText({ state: 'gone', title: 'Old', app: 'Beta' }).text, 'Old', 'gone, to whoever linked it');
  assert.deepEqual(chipText({ state: 'hidden', app: 'Beta' }), { text: 'kit.links.hidden', note: 'kit.links.noAccess' });

  const done = linkChip({ id: 4, together: true, item: { ref: 'beta:item:3', state: 'done', title: 'Review', app: 'Beta', color: '#7C3AED', url: '/beta/?item=3' } },
    { onMenu: () => {} });
  assert.equal(done.getAttribute('data-state'), 'done');
  assert.equal(done.getAttribute('style'), '--module: #7C3AED');
  assert.equal(done.find('a')[0].getAttribute('href'), '/beta/?item=3', 'opens it in its module');
  assert.equal(done.find('button').length, 1, 'its "…"');
  const hidden = linkChip({ id: 5, item: { ref: 'beta:item:9', state: 'hidden', app: 'Beta', url: '/beta/?item=9' } });
  assert.equal(hidden.find('a').length, 0, 'what someone can’t open is no link');
  assert.match(hidden.textContent, /kit\.links\.hidden/);

  const asked = [];
  let modules = [
    { mount: 'alpha', name: 'Alpha', active: true, links: { item: { creates: true } } },
    { mount: 'beta', name: 'Beta', active: true, links: { item: { creates: true } } },
  ];
  const fetch = async (path) => {
    asked.push(path);
    const data = path === '/api/modules' ? { modules }
      : { links: [{ id: 4, together: true, item: { ref: 'beta:item:3', state: 'open', title: 'Review', app: 'Beta', url: '/beta/?item=3' } }] };
    return { ok: true, status: 200, json: async () => data };
  };

  const alone = linksRow({ ref: 'alpha:item:1', base: '/', fetch });
  await alone.show('alpha:item:1');
  assert.equal(alone.element.hidden, true);
  assert.deepEqual(asked, [], 'on its own it asks nothing');

  const loaded = [];
  const row = linksRow({ base: '/alpha/', fetch, onLoad: (links) => loaded.push(links.length) });
  await row.show('alpha:item:1', 'Write');
  assert.equal(row.element.hidden, false);
  assert.deepEqual(asked, ['/api/modules', '/api/links?ref=alpha%3Aitem%3A1'], 'at the host’s root, not the module’s');
  assert.equal(row.element.find('a')[0].getAttribute('href'), '/beta/?item=3');
  assert.deepEqual(loaded, [1], 'the page hears what it read');
  assert.equal(row.refresh([{ event: 'links', data: { ref: 'alpha:item:2' } }]), null, 'another item’s links: nothing to read');
  await row.refresh([{ event: 'links', data: { ref: 'alpha:item:1' } }]);
  assert.equal(asked.length, 3);
  row.destroy();
  await row.refresh();
  assert.deepEqual(loaded, [1, 1], 'a row let go reads no more');

  // Nobody to link with (only this module on): no row.
  modules = [modules[0], { ...modules[1], active: false }];
  const solo = linksRow({ base: '/alpha/', fetch });
  await solo.show('alpha:item:1');
  assert.equal(solo.element.hidden, true);
});

test('links: linking, unlinking and creating linked, at the host’s root, as the server reads them', async () => {
  const { linkItems, unlink, createLinked } = await import('../web/links.js');
  const sent = [];
  let answer = { status: 201, body: { link: { id: 9, together: true } } };
  const fetch = async (path, init) => {
    sent.push({ path, method: init.method, credentials: init.credentials, type: init.headers['Content-Type'], body: init.body && JSON.parse(init.body) });
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.body };
  };
  assert.deepEqual(await linkItems('notes:note:6', 'next:step:12', { together: true, fetch }), { link: { id: 9, together: true }, existed: false });
  assert.deepEqual(await createLinked('next:step:12', { module: 'notes', type: 'note', data: { title: 'Ship it' }, fetch }),
    { link: { id: 9, together: true } });
  answer = { status: 200, body: { ok: true } };
  assert.deepEqual(await unlink(9, { fetch }), { ok: true });
  assert.deepEqual(sent, [
    { path: '/api/links', method: 'POST', credentials: 'same-origin', type: 'application/json', body: { from: 'notes:note:6', to: 'next:step:12', together: true } },
    { path: '/api/links/new', method: 'POST', credentials: 'same-origin', type: 'application/json',
      body: { from: 'next:step:12', module: 'notes', type: 'note', data: { title: 'Ship it' }, together: false } },
    { path: '/api/links/9', method: 'DELETE', credentials: 'same-origin', type: undefined, body: undefined },
  ]);
  // The host's errors as the kit's: signed out, refused, no network.
  answer = { status: 401, body: { error: 'unauthorized' } };
  await assert.rejects(linkItems('a:b:1', 'c:d:2', { fetch }), SessionExpired);
  answer = { status: 404, body: { error: 'not_found' } };
  await assert.rejects(unlink(3, { fetch }), (err) => err instanceof ApiError && err.status === 404 && err.code === 'not_found');
  await assert.rejects(createLinked('a:b:1', { module: 'c', type: 'd', fetch: async () => { throw new TypeError('down'); } }), Offline);
});

test('links: in Work’s shell a chip opens in a window of its module, and the page stays; anywhere else as before', async () => {
  const { linkChip, linksRow, openInWork } = await import('../web/links.js');
  const WORK = Symbol.for('cronum.work');
  const chip = () => linkChip({ id: 4, item: { url: '/notes/#/n/55', state: 'open', title: 'Ideas', app: 'Notes' } }, { base: '/tasks/' })
    .find('a')[0];
  const press = (anchor, extra = {}) => {
    const pressed = { prevented: false };
    anchor.dispatch('click', { button: 0, preventDefault: () => { pressed.prevented = true; }, ...extra });
    return pressed;
  };
  assert.equal(press(chip()).prevented, false, 'no shell: a link, as today');

  const opened = [];
  document[WORK] = { open: async (url, options) => { opened.push([url, options]); return true; } };
  try {
    assert.equal(press(chip()).prevented, true);
    assert.deepEqual(opened, [['/notes/#/n/55', { from: 'tasks' }]], 'the shell opens it, from the chip’s module');
    assert.equal(press(chip(), { ctrlKey: true }).prevented, false, 'a key held: the browser’s');
    assert.equal(press(chip(), { button: 1 }).prevented, false);
    assert.equal(opened.length, 1);
    // A gone item has no link to press.
    assert.equal(linkChip({ id: 5, item: { url: '/notes/#/n/9', state: 'gone', title: 'Old' } }).find('a').length, 0);
    // The chips of an item's row come from the row's module.
    const fetch = async (path) => ({ ok: true, status: 200, json: async () => (path === '/api/modules'
      ? { modules: [{ mount: 'beta', name: 'Beta', active: true, links: { item: { creates: true } } }] }
      : { links: [{ id: 4, item: { ref: 'beta:item:3', state: 'open', title: 'Review', app: 'Beta', url: '/beta/?item=3' } }] }) });
    const row = linksRow({ base: '/alpha/', fetch });
    await row.show('alpha:item:1');
    assert.equal(press(row.element.find('a')[0]).prevented, true);
    assert.deepEqual(opened.at(-1), ['/beta/?item=3', { from: 'alpha' }]);
    row.destroy();
  } finally {
    delete document[WORK];
  }

  // A link the shell can't open goes where it points, as a link would.
  const went = [];
  const win = { location: { assign: (url) => went.push(url) } };
  const ev = { button: 0, currentTarget: { getAttribute: () => '/projects/p/2' }, preventDefault() { this.prevented = true; } };
  assert.equal(openInWork(ev, { from: 'tasks', registry: { open: async () => false }, win }), true);
  assert.equal(ev.prevented, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(went, ['/projects/p/2']);
  assert.equal(openInWork({ ...ev, prevented: false }, { registry: null, win }), false, 'no shell: not taken');
});

/* ------------------------------ the keyboard ------------------------------ */

test('keyboard: what brings it up, when it is up, and what a tap is', async () => {
  const { typesIn, keyboardFit, isTap } = await import('../web/keyboard.js');
  assert.ok(typesIn({ tagName: 'INPUT', type: 'text' }) && typesIn({ tagName: 'INPUT', type: 'search' }) && typesIn({ tagName: 'INPUT' }));
  assert.ok(typesIn({ tagName: 'TEXTAREA' }) && typesIn({ tagName: 'DIV', isContentEditable: true }));
  assert.ok(!typesIn({ tagName: 'INPUT', type: 'checkbox' }) && !typesIn({ tagName: 'BUTTON' }) && !typesIn(null));
  // The iPhone: innerHeight shrinks with the keyboard, so the full height is the root's.
  assert.deepEqual(keyboardFit({ full: 812, height: 476, typing: true }), { top: 0, height: 476 });
  assert.deepEqual(keyboardFit({ full: 812, top: 200.4, height: 476.2, typing: true }), { top: 200, height: 476 }, 'slid up');
  assert.deepEqual(keyboardFit({ full: 812, top: 40, height: 800, typing: true }), { top: 40, height: 800 }, 'only slid: a keyboard too');
  assert.equal(keyboardFit({ full: 812, height: 740, typing: true }), null, 'the browser’s bars, not a keyboard');
  assert.equal(keyboardFit({ full: 812, height: 476, typing: false }), null, 'nothing to type in');
  assert.equal(keyboardFit({ full: 812, top: 100, height: 300, scale: 2, typing: true }), null, 'a pinch-zoom');
  assert.ok(isTap({ x: 10, y: 10, at: 0 }, { x: 16, y: 14, at: 120 }));
  assert.ok(!isTap({ x: 10, y: 10, at: 0 }, { x: 10, y: 30, at: 120 }), 'scrolling');
  assert.ok(!isTap({ x: 10, y: 10, at: 0 }, { x: 10, y: 10, at: 800 }), 'a long press');
  assert.ok(!isTap(null, { x: 0, y: 0, at: 0 }));
});

test('keyboard: one that makes the page shorter is told while typing, against the tallest at each width', async () => {
  const { keyboardShortens, watchKeyboard } = await import('../web/keyboard.js');
  assert.ok(keyboardShortens({ tallest: 812, height: 476, typing: true }));
  assert.ok(!keyboardShortens({ tallest: 812, height: 740, typing: true }), 'the browser’s bars, not a keyboard');
  assert.ok(!keyboardShortens({ tallest: 812, height: 476, typing: false }), 'nothing to type in');
  assert.ok(keyboardShortens({ tallest: 812, height: 476, typing: false, up: true }), 'up, it waits for the room');
  assert.ok(!keyboardShortens({ tallest: 812, height: 812, typing: false, up: true }));
  const { FakeEventTarget } = await import('./fake-dom.js');
  const root = { clientHeight: 812 };
  const doc = Object.assign(new FakeEventTarget(), { documentElement: root, activeElement: null });
  const win = Object.assign(new FakeEventTarget(), { innerWidth: 375, document: doc });
  const told = [];
  watchKeyboard((up) => told.push(up), { win, leave: 20 });
  const field = { tagName: 'TEXTAREA' };
  doc.activeElement = field;
  doc.dispatch('focusin');
  assert.deepEqual(told, [], 'focused, the page still its height');
  root.clientHeight = 476;
  win.dispatch('resize');
  assert.deepEqual(told, [true], 'the web view stopped above the keyboard');
  root.clientHeight = 812;
  win.dispatch('resize');
  assert.deepEqual(told, [true, false], 'the keyboard gone, the field still focused');
  // Turned: the new width has a tallest of its own, so its shorter height isn't a keyboard.
  win.innerWidth = 812;
  root.clientHeight = 375;
  win.dispatch('resize');
  assert.deepEqual(told, [true, false]);
  root.clientHeight = 200;
  win.dispatch('resize');
  assert.deepEqual(told, [true, false, true]);
  // The focus leaves as the keyboard starts going down: down only once the page has its room back,
  // or the tabs sat a moment over the keyboard going down .
  doc.activeElement = null;
  doc.dispatch('focusout');
  await new Promise((done) => setTimeout(done, 0));
  assert.deepEqual(told, [true, false, true], 'the page still short');
  root.clientHeight = 375;
  win.dispatch('resize');
  assert.deepEqual(told, [true, false, true, false], 'its room back');
  await new Promise((done) => setTimeout(done, 40));
  assert.deepEqual(told, [true, false, true, false], 'and nothing more when the wait would have ended');
  // Another field while it goes down: still up.
  doc.activeElement = field;
  root.clientHeight = 200;
  win.dispatch('resize');
  doc.activeElement = null;
  doc.dispatch('focusout');
  doc.activeElement = field;
  doc.dispatch('focusin');
  await new Promise((done) => setTimeout(done, 40));
  assert.deepEqual(told, [true, false, true, false, true], 'the focus came back to a field: up all along');
  // Short a while with nothing typed in: not a keyboard's, down after the wait. Two timers in a row
  // (the focus's, then the wait's), which on a busy machine can take longer than twice the wait.
  doc.activeElement = null;
  doc.dispatch('focusout');
  for (let i = 0; i < 300 && told.length < 6; i += 1) await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual(told, [true, false, true, false, true, false]);
  // A frame with the focus: what it types in can't be seen from here.
  doc.activeElement = { tagName: 'IFRAME' };
  doc.dispatch('focusin');
  assert.deepEqual(told, [true, false, true, false, true, false, true]);
  // A page without a root to measure is left alone.
  assert.doesNotThrow(() => watchKeyboard(() => {}, { win: Object.assign(new FakeEventTarget(), { document: {} }) }));
});

test('keyboard: the page is fitted while it is up, the field kept in sight, and left alone without it', async () => {
  const { fitToKeyboard } = await import('../web/keyboard.js');
  const props = new Map();
  const root = document.documentElement;
  root.dataset = {};
  root.clientHeight = 812;
  root.style = { setProperty: (name, value) => props.set(name, value), removeProperty: (name) => props.delete(name) };
  const onDocument = {};
  document.addEventListener = (type, fn) => { (onDocument[type] ||= []).push(fn); };
  const onView = {};
  const view = { offsetTop: 0, height: 812, scale: 1, addEventListener: (type, fn) => { (onView[type] ||= []).push(fn); } };
  globalThis.window = { visualViewport: view, innerHeight: 476 };
  globalThis.requestAnimationFrame = () => 0;
  const revealed = [];
  fitToKeyboard({ reveal: (field) => { revealed.push(field.tagName); return true; } });
  const fire = (type) => onView[type].forEach((fn) => fn());
  const state = () => [root.dataset.kitKeyboard ?? '-', props.get('--kit-view-top') ?? '-', props.get('--kit-view-h') ?? '-'].join(' ');

  document.activeElement = { tagName: 'TEXTAREA' };
  fire('resize');
  assert.equal(state(), '- - -', 'typing, no keyboard yet');
  view.height = 600;
  fire('resize');
  assert.equal(state(), 'up 0px 600px');
  view.height = 476;
  fire('resize');
  assert.equal(state(), 'up 0px 476px');
  assert.deepEqual(revealed, ['TEXTAREA', 'TEXTAREA'], 'the field back in sight each time the room shrinks');
  view.offsetTop = 150;
  fire('scroll');
  assert.equal(state(), 'up 150px 476px', 'the view slid up: the frame follows it');
  view.height = 560;
  fire('resize');
  assert.equal(revealed.length, 2, 'more room: nothing to reveal');

  document.activeElement = { tagName: 'BUTTON' };
  onDocument.focusin.forEach((fn) => fn());
  assert.equal(state(), '- - -', 'nothing to type in: the frame as always');
  document.activeElement = { tagName: 'INPUT', type: 'text' };
  onDocument.focusin.forEach((fn) => fn());
  assert.equal(state(), 'up 150px 560px');
  view.offsetTop = 0;
  view.height = 812;
  fire('resize');
  assert.equal(state(), '- - -', 'the keyboard down');

  // Without an app's own reveal, a text box is scrolled into view; called again, nothing is listened to twice.
  const scrolled = [];
  fitToKeyboard();
  assert.equal(onView.resize.length, 1);
  document.activeElement = { tagName: 'INPUT', type: 'search', scrollIntoView: (how) => scrolled.push(how) };
  view.height = 476;
  fire('resize');
  assert.deepEqual(scrolled, [{ block: 'nearest' }]);
  view.height = 812;
  fire('resize');
  delete globalThis.window;
  delete globalThis.requestAnimationFrame;
});

test('keyboard: a tap focuses without the slide; scrolling, a long press, a tap while typing stay the browser’s', async () => {
  const { focusOnTap } = await import('../web/keyboard.js');
  const on = {};
  const focused = [];
  const area = {
    addEventListener: (type, fn) => { on[type] = fn; },
    contains: (node) => node === area,
    focus: (how) => { focused.push(how); document.activeElement = area; },
  };
  const nothing = { closest: () => null };
  const touch = (type, x, y, at, target = nothing) => {
    const point = { clientX: x, clientY: y };
    const ev = { touches: type === 'touchend' ? [] : [point], changedTouches: [point], timeStamp: at, target, prevented: false, preventDefault() { this.prevented = true; } };
    on[type](ev);
    return ev;
  };
  document.activeElement = null;
  focusOnTap(area, { skip: 'a[href]' });
  touch('touchstart', 50, 50, 0);
  assert.ok(touch('touchend', 52, 51, 100).prevented);
  assert.deepEqual(focused, [{ preventScroll: true }]);
  touch('touchstart', 50, 50, 200);
  assert.ok(!touch('touchend', 50, 50, 260).prevented, 'already typing: the browser places the caret');
  document.activeElement = null;
  touch('touchstart', 50, 50, 300);
  assert.ok(!touch('touchend', 50, 90, 360).prevented, 'scrolling');
  touch('touchstart', 50, 50, 400);
  assert.ok(!touch('touchend', 50, 50, 1000).prevented, 'a long press');
  touch('touchstart', 50, 50, 1100);
  assert.ok(!touch('touchend', 50, 50, 1150, { closest: (selector) => (selector === 'a[href]' ? {} : null) }).prevented, 'a link');
  assert.equal(focused.length, 1);

  // An app's own focus gets the point, and may leave the tap to the browser.
  const editor = { addEventListener: (type, fn) => { on[type] = fn; }, contains: () => false };
  const points = [];
  let accept = false;
  focusOnTap(editor, { focus: (point) => { points.push(point); return accept; } });
  touch('touchstart', 30, 40, 0);
  assert.ok(!touch('touchend', 30, 40, 50).prevented, 'declined: the browser’s tap goes on');
  accept = true;
  touch('touchstart', 30, 40, 100);
  assert.ok(touch('touchend', 31, 41, 150).prevented);
  assert.deepEqual(points, [{ x: 30, y: 40 }, { x: 31, y: 41 }]);
});

test('the drawer opened by a finger takes the focus itself, with no ring on the current entry', () => {
  const shell = fs.readFileSync(new URL('../web/shell.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  assert.match(shell, /if \(keyboard\) nav\.querySelector\('\[aria-current="page"\], a, button'\)\?\.focus\(\);\s*else nav\.focus\(\{ preventScroll: true \}\);/);
  assert.match(shell, /class: 'kit-side__nav', 'aria-label': app\.name, tabindex: '-1'/, 'the drawer can take the focus');
  assert.match(shell, /byKeys = ev\.key === 'Enter' \|\| ev\.key === ' ';/, 'the keyboard is Enter or Space on ☰, not any click without a pointer');
  assert.match(shell, /if \(showing\('\.kit-bar__menu'\)(?: \|\| \(embedded && asDrawer\(\)\))?\) return \(\) => openDrawer\(\);/, 'a swipe from the edge is a finger');
  assert.match(css, /\.kit-nav__item:focus-visible \{ outline-offset: -2px; \}/, 'the ring inside the entry: the list would cut it');
  assert.match(css, /\.kit-side__nav:focus \{ outline: none; \}/);
  assert.match(css, /\.kit-settings__page:focus \{ outline: none; \}/, 'a section of Settings takes the focus without a ring around the page');
});

test('a view\'s head: the bar\'s buttons are made for it too, and a pane showing one doesn\'t show the bar', () => {
  const shell = fs.readFileSync(new URL('../web/shell.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  assert.match(shell, /function viewHead\(\{ pane = 'list', title: text = '', lead = null, icon: glyph = null, actions: own = \[\], below = null, close = true \} = \{\}\)/);
  assert.match(shell, /if \(pane === 'detail'\) start = backToggle\(\);/, '← over a detail, ☰ over a list');
  // Its line ends with the app's «…», and a detail's with its × (0.248.0): what creates is the
  // floating button, at every width (0.247.0).
  assert.match(shell, /const end = pane === 'detail' && close \? closeToggle\(\) : null;/, 'a detail\'s ×, unless it must not close');
  assert.match(shell, /el\('div', \{ class: 'kit-head__row' \}, start, lead, mark, heading, el\('div', \{ class: 'kit-head__actions' \}, own\), end\),/);
  assert.match(shell, /let mark = glyph \? iconNode\(glyph\) : null;/, 'the collection\'s own emoji only when given: a head without one is as before');
  assert.doesNotMatch(shell, /createButton/);
  assert.match(shell, /element, nav, list, detail, actions, banners, head: viewHead,/, 'the shell gives it');
  assert.match(shell, /if \(showing\('\.kit-bar__back'\)\) return/, 'a swipe from the edge finds the button that shows, in the bar or a head');
  assert.match(css, /\.kit-app:not\(\[data-screen="detail"\]\):has\(\.kit-pane--list \.kit-head\) \.kit-bar,\s*\.kit-app\[data-screen="detail"\]:has\(\.kit-pane--detail \.kit-head\) \.kit-bar \{ display: none; \}/);
  assert.match(css, /\.kit-app\[data-panes="split"\] \.kit-head \.kit-bar__back \{ display: none; \}/, 'side by side, nothing goes back');
  assert.match(css, /\.kit-head__close \{ display: none; \}/, 'the × only where ← doesn\'t show');
  assert.match(css, /\.kit-app\[data-panes="split"\] \.kit-head \.kit-head__close \{ display: inline-grid; \}/, 'side by side, × closes the detail');
});

test('the drawer follows the finger on a phone, and opens or closes by how far it went', () => {
  const shell = fs.readFileSync(new URL('../web/shell.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  assert.match(shell, /const drawer = beside\(\) \|\| held \? null/, 'beside the views the edge unfolds the sidebar, as before');
  assert.match(shell, /dragDrawer\(swipe\.drawer, dx, swipe\.rtl\);/, 'drawn where the finger is while it moves');
  assert.match(shell, /const commitDistance = \(width\) => Math\.min\(90, width \* 0\.28\);/);
  assert.match(shell, /Math\.abs\(dx\) >= \(cancelled \? CANCEL_COMMIT : commitDistance\(width\)\)/, 'the finger\'s path decides, and less when the system takes the gesture away');
  assert.match(shell, /requestAnimationFrame\(settle\);\s*setTimeout\(settle, 80\);/, 'a page that isn\'t drawing doesn\'t leave the drawer halfway');
  assert.match(css, /\.kit-app\[data-drawer-drag\] \.kit-side, \.kit-app\[data-drawer-drag\] \.kit-scrim \{ transition: none; \}/);
});

/* ------------------------------ the frame's end ------------------------------ */

/**
 * A page for whole frames (shell.js): a fresh document, a phone-wide window without the
 * Navigation API (so the history is assumed to have somewhere to go back to, as in old Safari),
 * and what the frame asks of the browser. The previous globals come back after.
 */
async function framePage() {
  const { FakeElement, FakeEventTarget } = await import('./fake-dom.js');
  const saved = Object.fromEntries(['document', 'window', 'Element', 'getComputedStyle', 'innerWidth', 'innerHeight']
    .map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const page = installFakeDom();
  const win = Object.assign(new FakeEventTarget(), { innerWidth: 390, innerHeight: 800 });
  Object.assign(globalThis, {
    window: win, Element: FakeElement, innerWidth: 390, innerHeight: 800,
    getComputedStyle: () => ({ direction: 'ltr', display: 'inline-grid', overflowY: 'visible' }),
  });
  // menu() measures where it goes; nothing has a size here.
  FakeElement.prototype.getBoundingClientRect = () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 });
  const restore = () => {
    delete FakeElement.prototype.getBoundingClientRect;
    for (const [name, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
  return { page, win, restore };
}

const frameOptions = () => ({
  app: { id: 'notes', name: 'Notes' }, create: { label: 'New', onClick: () => {} },
  onSettings: () => {},
});

test('the frame’s destroy() takes away every listener it added, the menu it opened and its DOM; twice is harmless', async () => {
  const { page, win, restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    const before = { document: page.listenerCount(), window: win.listenerCount() };
    const shell = createShell({ ...frameOptions(), foot: { create: { items: [{ label: 'New notebook', onClick: () => {} }] } } });
    assert.ok(page.listenerCount() >= before.document + 7, 'touches, drags and the like, on the document');
    assert.equal(page.body.children.length, 1);

    // A menu open (the sidebar's +, with what it makes), as it may be when an app draws its frame
    // again: it lives in the body.
    const add = shell.foot.create;
    add.click();
    assert.equal(add.getAttribute('aria-expanded'), 'true');
    assert.equal(page.body.children.length, 2);
    const app = shell.element.querySelector('.kit-side__app');

    shell.destroy();
    assert.deepEqual({ document: page.listenerCount(), window: win.listenerCount() }, before, 'nothing left listening');
    assert.equal(page.body.children.length, 0, 'the frame and its menu left the page');
    assert.equal(add.getAttribute('aria-expanded'), 'false');
    assert.equal(app.listenerCount(), 0, 'its own nodes hold nothing either');

    shell.destroy();
    // The menu's outside-click listener comes on the next turn, and not for a menu already closed.
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual({ document: page.listenerCount(), window: win.listenerCount() }, before);
  } finally {
    restore();
  }
});

test('the drawer closes once it is left: its window out of view (a phone’s tab), or the history moved', async () => {
  const { page, win, restore } = await framePage();
  const saved = globalThis.MutationObserver;
  const observers = [];
  globalThis.MutationObserver = class {
    constructor(fn) { this.fn = fn; this.targets = []; observers.push(this); }
    observe(target, options) { this.targets.push([target, options]); }
    disconnect() { this.gone = true; }
  };
  try {
    const { createShell } = await import('../web/shell.js');
    const node = document.createElement('section');
    const body = document.createElement('div');
    node.append(body);
    page.body.append(node);
    const inWork = createShell({ ...frameOptions(), embedded: true, root: body });
    const open = () => inWork.element.hasAttribute('data-drawer');
    inWork.openDrawer();
    assert.equal(open(), true);
    // Another tab in front: windows.js hides this window.
    assert.ok(observers[0].targets.some(([target, options]) => target === node && options.attributeFilter.includes('hidden')));
    node.setAttribute('hidden', '');
    observers[0].fn([]);
    assert.equal(open(), false, 'back on its tab, the drawer isn’t there over it');
    node.removeAttribute('hidden');
    inWork.openDrawer();
    observers[0].fn([]);
    assert.equal(open(), true, 'a change elsewhere leaves it');
    // Back: Work's shell moves the window's module, and the list behind it changes.
    win.dispatch('popstate');
    assert.equal(open(), false);
    inWork.destroy();
    assert.equal(observers[0].gone, true, 'nothing left watching');

    // On its own page, Back too.
    const alone = createShell(frameOptions());
    alone.openDrawer();
    win.dispatch('popstate');
    assert.equal(alone.element.hasAttribute('data-drawer'), false);
    alone.openDrawer();
    win.dispatch('hashchange');
    assert.equal(alone.element.hasAttribute('data-drawer'), false, 'and a route in the hash (Notes, Next)');
    assert.equal(observers.length, 1, 'only a window of Work’s shell is watched');
    alone.destroy();
  } finally {
    restore();
    if (saved) globalThis.MutationObserver = saved;
    else delete globalThis.MutationObserver;
  }
});

test('an app on its own: no button for the person, and the app\'s icon at the sidebar\'s head opens Settings', async () => {
  const { page, restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    let opened = 0;
    let signedOut = 0;
    // onSignOut and setUser(), which the modules still give and call, change nothing: no menu, an
    // admin's neither, and nothing signs out from the frame.
    const shell = createShell({ app: { id: 'notes', name: 'Notes' }, onSettings: () => { opened += 1; }, onSignOut: () => { signedOut += 1; } });
    shell.setUser({ id: 1, username: 'ana', display_name: 'Ana', email: 'ana@example.com', role: 'admin' });
    assert.equal(shell.element.querySelector('.kit-account'), null);
    assert.equal(shell.element.querySelector('.kit-side__foot'), null);
    const app = shell.element.querySelector('.kit-side__app');
    assert.ok(app, 'the app\'s icon and name are a button from the start, with no host to wait for');
    assert.equal(app.dataset.opens, 'settings');
    assert.equal(app.getAttribute('aria-haspopup'), null, 'no menu: Settings alone');
    assert.equal(app.getAttribute('aria-label'), 'kit.account.settings', 'named Settings');
    app.click();
    assert.equal(opened, 1, 'straight to Settings');
    assert.equal(page.body.children.length, 1, 'no menu in the body');
    assert.equal(signedOut, 0);
    shell.destroy();
  } finally {
    restore();
  }
});

test('a frame drawn again passes a tap at the screen’s edge on once, not once per frame ever made', async () => {
  const { page, restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    const { el } = await import('../web/dom.js');
    /** A finger down and up within 20 px of the start edge, on a button in the frame's list. */
    const tapAtEdge = (shell) => {
      const button = el('button', { type: 'button' });
      shell.list.append(button);
      let clicks = 0;
      button.addEventListener('click', () => { clicks += 1; });
      page.dispatch('touchstart', { touches: [{ clientX: 5, clientY: 300 }], target: button, preventDefault: () => {} });
      page.dispatch('touchend', { touches: [], target: button });
      return clicks;
    };

    // What happened before destroy(): the old frame, still listening, passed the tap on too.
    const old = createShell(frameOptions());
    old.element.remove();
    const leaked = createShell(frameOptions());
    assert.equal(tapAtEdge(leaked), 2, 'the bug, as it was');
    old.destroy();
    leaked.destroy();

    // Drawn again the way an app does it now: the old one destroyed first.
    let shell = createShell(frameOptions());
    for (let round = 0; round < 3; round += 1) {
      shell.destroy();
      shell = createShell(frameOptions());
    }
    assert.equal(page.body.children.length, 1);
    assert.equal(tapAtEdge(shell), 1);
    shell.destroy();
  } finally {
    restore();
  }
});

test('a swipe from the start edge over Settings follows the finger and goes back as its ←: from a section to the list, then out', async () => {
  const { page, restore } = await framePage();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
  try {
    const { createShell } = await import('../web/shell.js');
    const { openSettings } = await import('../web/settings.js');
    const shell = createShell(frameOptions());
    let closed = 0;
    const settings = openSettings({
      app: { id: 'notes', name: 'Notes' }, user: { username: 'ada', role: 'user' },
      config: { app: { modules: { mcp: false } } }, onClose: () => { closed += 1; },
    });
    const overlay = page.body.all().find((node) => node.className === 'kit-settings-page');
    const grid = overlay.all().find((node) => node.className === 'kit-settings');
    const under = overlay.all().find((node) => node.className === 'kit-settings__list');
    const section = overlay.all().find((node) => node.className === 'kit-settings__page');
    const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
    /** A finger from `from`, `by` px to the end in steps `ms` apart; `lift: false` keeps it down. */
    const swipe = async (target, { from = 5, by = 150, ms = 16, lift = true } = {}) => {
      let prevented = 0;
      const preventDefault = () => { prevented += 1; };
      let time = 1000;
      page.dispatch('touchstart', { touches: [{ clientX: from, clientY: 300 }], target, preventDefault });
      for (let x = 10; x <= by; x += 10) {
        time += ms;
        page.dispatch('touchmove', { touches: [{ clientX: from + x, clientY: 301 }], target, preventDefault, timeStamp: time });
      }
      if (lift) page.dispatch('touchend', { touches: [], target });
      return prevented;
    };
    const opened = () => shell.element.hasAttribute('data-drawer');

    settings.show('profile');
    assert.ok(grid.hasAttribute('data-open'), 'a section open, on a phone its own screen');
    assert.ok(await swipe(under, { lift: false }) >= 1, 'taken from Safari');
    assert.match(section.style.transform, /translateX\(150px\)/, 'the section where the finger is');
    assert.ok(grid.hasAttribute('data-swipe'), 'with the list beneath it');
    assert.ok(grid.hasAttribute('data-open'), 'not gone back yet');
    page.dispatch('touchend', { touches: [], target: under });
    await settle();
    assert.ok(!grid.hasAttribute('data-open'), 'back to the list');
    assert.ok(!grid.hasAttribute('data-swipe'));
    assert.equal(section.style.transform, '', 'nothing left drawn by hand');
    assert.ok(overlay.parentNode, 'Settings still open');
    assert.equal(opened(), false, 'the drawer under it stays closed');

    // A little, slowly: it comes back.
    settings.show('profile');
    await swipe(under, { by: 40, ms: 200 });
    await settle();
    assert.ok(grid.hasAttribute('data-open'), 'not far nor fast enough: the section stays');
    // The same little, fast: a flick goes.
    await swipe(under, { by: 40, ms: 8 });
    await settle();
    assert.ok(!grid.hasAttribute('data-open'), 'a flick goes back');

    await swipe(under, { from: 200 });
    await settle();
    assert.ok(overlay.parentNode, 'away from the edge, nothing');
    await swipe(under, { lift: false });
    assert.match(overlay.style.transform, /translateX\(150px\)/, 'from the list, Settings themselves slide away');
    page.dispatch('touchend', { touches: [], target: under });
    await settle();
    assert.equal(overlay.parentNode, null, 'out of Settings');
    assert.equal(closed, 1);

    // Closed, it holds the edge no more.
    const row = shell.list.appendChild(page.createElement('div'));
    await swipe(row);
    await settle();
    assert.equal(closed, 1);
    shell.destroy();
  } finally {
    globalThis.fetch = realFetch;
    restore();
  }
});

test('going back from a phone’s detail, the detail follows the finger over its list', async () => {
  const { page, restore } = await framePage();
  const realStyle = globalThis.getComputedStyle;
  try {
    const { createShell } = await import('../web/shell.js');
    const shell = createShell(frameOptions());
    shell.detail.append(shell.head({ pane: 'detail', title: 'Task' }).element);
    const inside = shell.detail.appendChild(page.createElement('p'));
    shell.showDetail();
    // On a phone the list is hidden behind the detail (kit.css).
    globalThis.getComputedStyle = (node) => ({ ...realStyle(node), display: node === shell.list ? 'none' : 'block' });
    page.dispatch('touchstart', { touches: [{ clientX: 5, clientY: 300 }], target: inside, preventDefault: () => {} });
    for (let x = 10; x <= 150; x += 10) page.dispatch('touchmove', { touches: [{ clientX: 5 + x, clientY: 300 }], target: inside, preventDefault: () => {}, timeStamp: 1000 + x });
    assert.ok(shell.element.hasAttribute('data-back-swipe'), 'the list drawn beneath');
    assert.match(shell.detail.style.transform, /translateX\(150px\)/);
    assert.equal(shell.screen, 'detail');
    page.dispatch('touchend', { touches: [], target: inside });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(shell.screen, 'list');
    assert.ok(!shell.element.hasAttribute('data-back-swipe'));
    assert.equal(shell.detail.style.transform, '');
    shell.destroy();
  } finally {
    globalThis.getComputedStyle = realStyle;
    restore();
  }
});

test('a detail’s head closes it by ← or, beside its list, by its ×, the same way; `close: false` has no ×', async () => {
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  const computer = /@container kit-app \(min-width: 960px\) \{\s*\/\* The list and its detail side by side[\s\S]*?\n\}/.exec(css)[0];
  assert.match(computer, /\.kit-app\[data-panes="split"\] \.kit-head \.kit-bar__back \{ display: none; \}\s*\.kit-app\[data-panes="split"\] \.kit-head \.kit-head__close \{ display: inline-grid; \}/,
    'where ← hides, side by side, folded or not, × shows');
  const { page, restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    const closed = [];
    const shell = createShell({ ...frameOptions(), onBack: () => closed.push('closed') });
    const more = page.createElement('button');
    const row = shell.head({ pane: 'detail', title: null, actions: more }).element.querySelector('.kit-head__row');
    assert.deepEqual(row.children.map((node) => node.getAttribute('class')),
      ['kit-icon-btn kit-bar__back', 'kit-head__title', 'kit-head__actions', 'kit-icon-btn kit-head__close'], '←, the title, the item\'s «…», and × last');
    const close = row.querySelector('.kit-head__close');
    assert.equal(close.getAttribute('aria-label'), 'kit.close');
    assert.equal(close.getAttribute('title'), 'kit.close', 'its words for a pointer that rests on it');
    row.querySelector('.kit-bar__back').click();
    close.click();
    assert.deepEqual(closed, ['closed', 'closed'], 'the same way out');
    assert.equal(shell.head({ pane: 'detail', title: 'Note', close: false }).element.querySelector('.kit-head__close'), null, 'one that must not close');
    assert.equal(shell.head({ pane: 'list', title: 'All' }).element.querySelector('.kit-head__close'), null, 'a list has none');
    shell.destroy();

    // Without onBack, × goes back to the list, as ← does.
    const plain = createShell(frameOptions());
    plain.showDetail();
    plain.head({ pane: 'detail', title: 'Task' }).element.querySelector('.kit-head__close').click();
    assert.equal(plain.screen, 'list');
    plain.destroy();
  } finally {
    restore();
  }
});

test('Escape closes the detail open as ← and × do; not from a field, under a dialog, a menu or the drawer, nor once answered', async () => {
  const { page, restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    const closed = [];
    const shell = createShell({ ...frameOptions(), onBack: () => { closed.push('closed'); shell.showList(); } });
    shell.detail.append(shell.head({ pane: 'detail', title: 'Task' }).element);
    const field = shell.detail.appendChild(page.createElement('textarea'));
    const editor = shell.detail.appendChild(page.createElement('div'));
    editor.setAttribute('contenteditable', 'true');
    const button = shell.detail.appendChild(page.createElement('button'));
    let answered = false;
    const escape = (target, extra = {}) => {
      answered = false;
      page.dispatch('keydown', { key: 'Escape', target, preventDefault: () => { answered = true; }, ...extra });
    };

    escape(page.body);
    assert.deepEqual(closed, [], 'no detail open: nothing');
    shell.showDetail();
    escape(page.body, { key: 'Enter' });
    assert.deepEqual(closed, []);
    escape(page.body);
    assert.deepEqual(closed, ['closed'], 'with the focus nowhere, on its own page');
    assert.ok(answered, 'and it says the key was taken');
    shell.showDetail();
    escape(field);
    escape(editor);
    assert.deepEqual(closed, ['closed'], 'from a field or an editor Escape keeps its job: nothing typed is lost');
    escape(button);
    assert.deepEqual(closed, ['closed', 'closed'], 'from a button in it');

    shell.showDetail();
    escape(page.body, { defaultPrevented: true });
    assert.deepEqual(closed.length, 2, 'a module\'s own layer answered it');
    const realQuery = page.querySelector;
    for (const layer of ['dialog[open]', '.kit-menu', '.kit-settings-page']) {
      page.querySelector = (selector) => (selector.includes(layer) ? {} : null);
      escape(page.body);
      assert.equal(closed.length, 2, `over ${layer}, the key is that one's`);
    }
    page.querySelector = realQuery;
    shell.openDrawer();
    escape(page.body);
    assert.equal(closed.length, 2, 'the drawer open: it closes first (the frame\'s own Escape)');
    shell.closeDrawer();
    page.documentElement.setAttribute('data-kit-dragging', '');
    escape(page.body);
    page.documentElement.removeAttribute('data-kit-dragging');
    assert.equal(closed.length, 2, 'a drag takes Escape to put back what it carries');
    const elsewhere = page.body.appendChild(page.createElement('button'));
    escape(elsewhere);
    assert.equal(closed.length, 2, 'the focus in something else of the page');

    // Beside its list with no × (`close: false`): nothing shows to close it, and Escape leaves it.
    shell.detail.textContent = '';
    shell.detail.append(shell.head({ pane: 'detail', title: 'Note', close: false }).element);
    for (const back of shell.element.querySelectorAll('.kit-bar__back')) back.offsetParent = null;
    escape(page.body);
    assert.equal(closed.length, 2, 'a detail that must not close');
    shell.detail.append(shell.head({ pane: 'detail', title: 'Task' }).element);
    for (const back of shell.element.querySelectorAll('.kit-bar__back')) back.offsetParent = null;
    escape(page.body);
    assert.equal(closed.length, 3, 'with its × showing, as the × would');
    shell.showDetail();
    shell.destroy();
    escape(page.body);
    assert.equal(closed.length, 3, 'a frame taken down hears nothing');

    // In a window of Work's shell, with the focus nowhere: only the window that has the keyboard.
    let front = false;
    const inWork = createShell({ ...frameOptions(), embedded: true, active: () => front, onBack: () => { closed.push('work'); } });
    inWork.showDetail();
    inWork.detail.append(inWork.head({ pane: 'detail', title: 'Step' }).element);
    escape(page.body);
    assert.equal(closed.length, 3, 'another window has it');
    front = true;
    escape(page.body);
    assert.deepEqual(closed.slice(3), ['work']);
    inWork.destroy();
    const asked = createShell({ ...frameOptions(), embedded: true, onBack: () => { closed.push('inside'); } });
    asked.showDetail();
    const inside = asked.detail.appendChild(page.createElement('button'));
    escape(page.body);
    assert.equal(closed.length, 4, 'told nothing, and in no window marked in front, a frame acts only on a focus inside it');
    escape(inside);
    assert.deepEqual(closed.slice(4), ['inside']);
    asked.destroy();
  } finally {
    restore();
  }
});

test('every listener the frame adds goes with its one signal, or by hand with destroy()', () => {
  const shell = fs.readFileSync(new URL('../web/shell.js', import.meta.url), 'utf8');
  const added = shell.match(/\.addEventListener\(/g).length;
  // Each call ends with its options holding the signal, on its line or at the end of its block…
  const signed = shell.match(/\{ (?:[\w]+: [\w]+, )*signal \}\);/g).length;
  // …but the click swallowed after a drag of the drawer, a line Tasks' smoke test reads as it is.
  assert.match(shell, /document\.addEventListener\('click', swallow, \{ capture: true, once: true \}\);\s*setTimeout\(\(\) => document\.removeEventListener\('click', swallow, \{ capture: true \}\), 400\);/);
  assert.match(shell, /for \(const swallow of swallowing\) document\.removeEventListener\('click', swallow, \{ capture: true \}\);/);
  assert.equal(signed, added - 1);
  assert.match(shell, /const listening = new AbortController\(\);/);
  assert.match(shell, /listening\.abort\(\);/);
});

test('a frame of the host\'s own page is FRAMED; a page on its own, or framed by another site, is not', async () => {
  const { framedIn } = await import('../web/base.js');
  const page = { location: { origin: 'https://work.example' } };
  page.top = page;
  page.self = page;
  assert.equal(framedIn(page), false, 'a page on its own');
  const frame = { location: { origin: 'https://work.example' }, top: page };
  frame.self = frame;
  assert.equal(framedIn(frame), true, 'a frame of a host’s page');
  const elsewhere = { location: { origin: 'https://work.example' }, top: { get location() { throw new Error('SecurityError'); } } };
  elsewhere.self = elsewhere;
  assert.equal(framedIn(elsewhere), false, 'another site\'s page can\'t be read');
  assert.equal(framedIn(undefined), false, 'no window: Node');
});

test('in a frame, the host\'s page opens the module\'s Settings, and hears when they open and close', () => {
  const read = (file) => fs.readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8');
  assert.match(read('base.js'), /export const SETTINGS_EVENT = 'kit:settings';/);
  assert.match(read('base.js'), /export const SETTINGS_SHOWN_EVENT = 'kit:settings-shown';/);
  // The view may name the section: one of this module's, chosen in Settings in another frame.
  assert.match(read('shell.js'), /if \(FRAMED && onSettings\) \{\s*window\.addEventListener\(SETTINGS_EVENT, \(ev\) => \{\s*closeDrawer\(\);\s*const start = ev\?\.detail\?\.start;\s*if \(typeof start === 'string' && start\) onSettings\(start\);\s*else onSettings\(\);\s*\}, \{ signal \}\);/);
  assert.match(read('base.js'), /export const SETTINGS_GOTO_EVENT = 'kit:settings-goto';/);
  const settings = read('settings.js');
  assert.match(settings, /if \(!FRAMED\) return;/);
  assert.match(settings, /new window\.parent\.CustomEvent\(SETTINGS_SHOWN_EVENT, \{ detail: \{ open, source: window \} \}\)/);
  assert.match(settings, /shown\(true\);/);
  assert.match(settings, /overlay\.remove\(\);\s*layer\?\.close\(\);\s*shown\(false\);/);
});

test('in Work\'s shell, Settings cover the whole page and another module\'s section opens in its window', () => {
  const settings = fs.readFileSync(new URL('../web/settings.js', import.meta.url), 'utf8');
  // Whatever root the module gave (Projects and Next give their window, which `contain`s what it holds).
  assert.match(settings, /const place = workRegistry\(\) \? document\.body : root;\s*place\.append\(place === document\.body \? markOwned\(overlay\) : overlay\);/);
  // The shell hears it on this window (work.js), and the page stays; with nobody to hear it, the address.
  assert.match(settings, /if \(workRegistry\(\)\) \{\s*const detail = \{ mount: m\.mount, start: id, source: window, handled: false \};\s*close\(\);\s*window\.dispatchEvent\(new CustomEvent\(SETTINGS_GOTO_EVENT, \{ detail \}\)\);\s*if \(detail\.handled\) return;\s*\}\s*window\.location\.assign\(address\);/);
});

test('in a frame, signing in or out, paying and leaving with the account take the whole window', () => {
  const read = (file) => fs.readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8');
  // The sign-in screen is signin-form.js, which signin.js loads when it is drawn (0.285.0).
  assert.match(read('signin-form.js'), /href: login\(\), target: FRAMED \? '_top' : null/);
  // And back to the whole window's page, not the frame's: a module installed on its own stays in its app.
  assert.match(read('signin-form.js'), /\(FRAMED \? window\.top : window\)\.location; here = page\.pathname \+ page\.search;/);
  assert.match(read('signin-form.js'), /return=\$\{encodeURIComponent\(here\)\}/);
  assert.match(read('signin.js'), /const page = FRAMED \? window\.top : window;/);
  // Leaving with the account goes the way signing out does (signin.js leave()).
  assert.match(read('settings.js'), /await leave\(\{ answer: done \}\);/);
  assert.match(read('plan.js'), /\(FRAMED \? globalThis\.top : globalThis\)\.location\.assign\(url\)/);
});

test('signing out clears every app’s copy on this device, without waiting on a tab that holds one', async () => {
  const { clearDeviceCopies } = await import('../web/signin.js');
  const deleted = [];
  const idb = {
    databases: async () => [{ name: 'tasks-local' }, { name: 'next-local' }, { name: 'other-db' }, { name: 'notes-local' }],
    deleteDatabase(name) {
      const req = {};
      deleted.push(name);
      // notes-local is held by a tab that never lets go: its request never ends.
      if (name !== 'notes-local') setTimeout(() => req.onsuccess?.(), 5);
      return req;
    },
  };
  const started = Date.now();
  assert.deepEqual(await clearDeviceCopies({ indexedDB: idb, wait: 60 }), ['tasks-local', 'next-local', 'notes-local']);
  assert.deepEqual(deleted, ['tasks-local', 'next-local', 'notes-local'], 'only the apps’ copies (`<app>-local`)');
  assert.ok(Date.now() - started < 1000, 'a blocked one is not waited for');
  assert.deepEqual(await clearDeviceCopies({ indexedDB: {} }), [], 'a browser that can’t list them: nothing');
  const signin = fs.readFileSync(new URL('../web/signin.js', import.meta.url), 'utf8');
  assert.match(signin, /await local\?\.clearAll\?\.\(\)\.catch\(\(\) => \{\}\);\s*await clearDeviceCopies\(\)\.catch\(\(\) => \{\}\);/);
});

test('the module’s search is the sidebar’s first line: each change said, Escape empties it, Enter closes the drawer', async () => {
  const { restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    const said = [];
    const submitted = [];
    const shell = createShell({ ...frameOptions(), search: { label: 'Search notes', onInput: (text) => said.push(text), onSubmit: (text) => submitted.push(text) } });
    const side = shell.element.querySelector('.kit-side');
    assert.equal(side.querySelector('.kit-side__search').querySelector('.kit-side__search-input'), shell.search, 'in the sidebar, as `shell.search`');
    assert.equal(shell.search.getAttribute('aria-label'), 'Search notes');
    shell.search.value = 'plan';
    shell.search.dispatch('input');
    shell.openDrawer();
    shell.search.dispatch('keydown', { key: 'Enter', preventDefault: () => {} });
    assert.deepEqual(submitted, ['plan']);
    assert.equal(shell.element.hasAttribute('data-drawer'), false, 'the results are behind the drawer');
    shell.search.dispatch('keydown', { key: 'Escape', stopPropagation: () => {} });
    assert.equal(shell.search.value, '');
    assert.deepEqual(said, ['plan', '']);
    assert.equal(createShell(frameOptions()).search, null, 'none without one');
    shell.destroy();
  } finally {
    restore();
  }
});

test('the search reads the kit’s "Search" in every module, its own words name it, in the faint colour and as tall in each', async () => {
  const catalog = (lang) => JSON.parse(fs.readFileSync(new URL(`../i18n/${lang}.json`, import.meta.url), 'utf8'));
  assert.deepEqual(Object.fromEntries(['es', 'en', 'fr', 'de', 'it'].map((lang) => [lang, catalog(lang)['kit.side.search']])),
    { es: 'Buscar', en: 'Search', fr: 'Rechercher', de: 'Suchen', it: 'Cerca' });
  // Its own line height after `font: inherit`, which would give it the page's (Notes' 1.5: a pixel taller).
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  assert.match(css, /\n\.kit-side__search-input \{[^}]*font: inherit; font-size: max\(16px, var\(--look-body\)\); line-height: 1\.45;\n\}/);
  assert.match(css, /^\.kit-side__search-input::placeholder \{ color: var\(--kit-faint\); opacity: 1; \}$/m, 'not the browser\'s grey');
  // «/»'s key: hidden but on a big screen with a fine pointer and the sidebar beside the views, and
  // gone while the field has the focus or text.
  assert.match(css, /\n\.kit-side__search-key \{\n  display: none;/);
  assert.match(css, /@media \(hover: hover\) and \(pointer: fine\) \{\n  @container kit-app \(min-width: 640px\) \{\n    \.kit-app\[data-layout="side"\] \.kit-side__search-key \{ display: block; \}/);
  assert.match(css, /\.kit-app \.kit-side__search:focus-within \.kit-side__search-key,\n\.kit-app \.kit-side__search-input:not\(:placeholder-shown\) \+ \.kit-side__search-key \{ display: none; \}/);
  const { restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    const { t } = await import('../web/i18n.js');
    const shell = createShell({ ...frameOptions(), search: { label: 'Search notes', onInput: () => {} } });
    assert.equal(shell.search.getAttribute('placeholder'), t('kit.side.search'), 'the kit’s word, not the label');
    assert.equal(shell.search.getAttribute('aria-label'), 'Search notes', 'the module’s words name it');
    const kids = [...shell.search.parentNode.childNodes];
    const key = kids.find((node) => node.getAttribute?.('class') === 'kit-side__search-key');
    assert.equal(kids.indexOf(key), kids.indexOf(shell.search) + 1, '«/»\'s key after the field, not in its words');
    assert.equal(key.tagName.toLowerCase(), 'kbd');
    assert.equal(key.textContent, '/');
    assert.equal(key.getAttribute('aria-hidden'), 'true', 'a reader has the field\'s name, not the key');
    shell.destroy();
    const own = createShell({ ...frameOptions(), search: { label: 'Search notes', placeholder: 'Find', onInput: () => {} } });
    assert.equal(own.search.getAttribute('placeholder'), 'Find', 'one given replaces the word');
    own.destroy();
  } finally {
    restore();
  }
});

test('"/" goes to the search, said nowhere: not from a field, with a modifier, under a dialog, a menu, Settings or a drag, nor once answered', async () => {
  const { page, win, restore } = await framePage();
  const realStyle = globalThis.getComputedStyle;
  try {
    const { createShell } = await import('../web/shell.js');
    const shell = createShell({ ...frameOptions(), search: { label: 'Search notes', onInput: () => {} } });
    assert.doesNotMatch(shell.search.getAttribute('placeholder'), /\//, 'no «( / )» in it');
    let focused = 0;
    shell.search.focus = () => { focused += 1; };
    let typed = true;
    const slash = (target, extra = {}) => {
      typed = true;
      page.dispatch('keydown', { key: '/', target, preventDefault: () => { typed = false; }, ...extra });
    };
    const field = shell.detail.appendChild(page.createElement('textarea'));
    const editor = shell.detail.appendChild(page.createElement('div'));
    editor.setAttribute('contenteditable', 'true');
    const button = shell.list.appendChild(page.createElement('button'));

    // A phone: the sidebar is a drawer behind ☰, closed, which opens for it.
    slash(page.body);
    assert.equal(focused, 1, 'with the focus nowhere, on its own page');
    assert.equal(typed, false, 'and the «/» isn\'t typed in it');
    assert.ok(shell.element.hasAttribute('data-drawer'), 'the closed drawer opens: the search is in it');
    slash(page.body);
    assert.equal(focused, 2, 'its own drawer open is no layer over it');
    shell.closeDrawer();
    slash(button);
    assert.equal(focused, 3, 'from a button in the frame');
    for (const target of [field, editor, shell.search]) slash(target);
    assert.equal(focused, 3, 'from a field or an editor «/» is typed');
    assert.equal(typed, true);
    for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }, { defaultPrevented: true }, { key: 'a' }]) slash(page.body, extra);
    assert.equal(focused, 3, 'with Ctrl, ⌘ or Alt, composing, once answered, or another key: nothing');
    slash(page.body, { shiftKey: true });
    assert.equal(focused, 4, 'with Shift, as some keyboards type it');
    const realQuery = page.querySelector;
    for (const layer of ['dialog[open]', '.kit-menu', '.kit-settings-page']) {
      page.querySelector = (selector) => (selector.includes(layer) ? {} : null);
      slash(page.body);
    }
    page.querySelector = realQuery;
    page.documentElement.setAttribute('data-kit-dragging', '');
    slash(page.body);
    page.documentElement.removeAttribute('data-kit-dragging');
    assert.equal(focused, 4, 'under a dialog, a menu, Settings or a drag the key is theirs');
    slash(page.body.appendChild(page.createElement('button')));
    assert.equal(focused, 4, 'the focus in something else of the page');

    // Over a phone's detail the list comes back, where the results show.
    shell.showDetail();
    globalThis.getComputedStyle = (node) => ({ ...realStyle(node), display: node === shell.list ? 'none' : 'inline-grid' });
    slash(page.body);
    assert.equal(shell.screen, 'list');
    // A computer: beside its list the detail stays, and the sidebar beside the views is left as it is…
    globalThis.getComputedStyle = (node) => ({ ...realStyle(node), display: node.getAttribute?.('class')?.includes('kit-bar__menu') ? 'none' : 'block' });
    win.innerWidth = 1200;
    shell.showDetail();
    slash(page.body);
    assert.equal(shell.screen, 'detail');
    assert.equal(shell.element.hasAttribute('data-drawer'), false);
    // …and folded away, it comes back.
    shell.element.querySelector('.kit-side__fold').click();
    assert.equal(shell.folded, true);
    slash(page.body);
    assert.equal(shell.folded, false, 'the sidebar folded away comes back');
    assert.equal(focused, 7);
    shell.destroy();
    slash(page.body);
    assert.equal(focused, 7, 'a frame taken down hears nothing');
    const none = createShell(frameOptions());
    slash(page.body);
    assert.equal(typed, true, 'a frame with no search leaves «/» alone');
    none.destroy();
  } finally {
    globalThis.getComputedStyle = realStyle;
    restore();
  }
});

test('in Work’s shell "/" and Escape are the window’s in front: told nothing, the one windows.js marks (`data-focus`); `active` wins', async () => {
  const { page, restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    // A window of Work's desk (windows.js), marked in front or not, and its body, the module's root.
    const windowNode = (front) => {
      const node = page.body.appendChild(page.createElement('section'));
      node.setAttribute('data-focus', String(front));
      return { node, body: node.appendChild(page.createElement('div')) };
    };
    const went = [];
    const frame = (where, name, extra = {}) => {
      const shell = createShell({
        ...frameOptions(), embedded: true, root: where.body, search: { label: name, onInput: () => {} },
        onBack: () => went.push(`${name} back`), ...extra,
      });
      shell.search.focus = () => went.push(name);
      return shell;
    };
    const key = (name, target = page.body) => page.dispatch('keydown', { key: name, target, preventDefault: () => {} });
    const [one, two] = [windowNode(true), windowNode(false)];
    const first = frame(one, 'one');
    const second = frame(two, 'two');
    key('/');
    assert.deepEqual(went, ['one'], 'with the focus nowhere, the window in front');
    one.node.setAttribute('data-focus', 'false');
    two.node.setAttribute('data-focus', 'true');
    key('/');
    assert.deepEqual(went, ['one', 'two'], 'the other, once it is in front');
    key('/', first.list.appendChild(page.createElement('button')));
    assert.deepEqual(went, ['one', 'two', 'one'], 'with the focus inside a window, that one');
    two.node.hidden = true;
    key('/');
    assert.equal(went.length, 3, 'a window out of sight has it no more');
    two.node.hidden = false;

    // Escape too: Next passes no `active`, and the detail of its window in front closes.
    first.showDetail();
    second.showDetail();
    key('Escape');
    assert.deepEqual(went.slice(3), ['two back']);

    // `active` given wins over the mark.
    two.node.setAttribute('data-focus', 'false');
    const third = frame(windowNode(true), 'three', { active: () => false });
    key('/');
    assert.equal(went.length, 4, 'told it hasn\'t the keyboard, it hasn\'t');
    for (const shell of [first, second, third]) shell.destroy();
  } finally {
    restore();
  }
});

test('in Work’s shell the button that folds shares the search’s line; on its own the app keeps its head', async () => {
  const { restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    const search = { label: 'Search notes', onInput: () => {} };
    const inWork = createShell({ ...frameOptions(), search, embedded: true });
    const top = inWork.element.querySelector('.kit-side__top');
    assert.ok(top, 'one line for both');
    assert.deepEqual([...top.children].map((node) => node.getAttribute('class')), ['kit-side__search', 'kit-icon-btn kit-side__fold'], 'the search, then the button');
    assert.equal(inWork.element.querySelector('.kit-side__head'), null, 'no line of its own');
    inWork.destroy();
    const noSearch = createShell({ ...frameOptions(), embedded: true });
    assert.equal(noSearch.element.querySelector('.kit-side__fold').parentNode.getAttribute('class'), 'kit-side__head', 'without a search, its line as before');
    noSearch.destroy();
    const alone = createShell({ ...frameOptions(), search });
    assert.equal(alone.element.querySelector('.kit-side__top'), null);
    assert.equal(alone.element.querySelector('.kit-side__fold').parentNode.getAttribute('class'), 'kit-side__head', 'beside the app’s name');
    alone.destroy();
  } finally {
    restore();
  }
});

test('the floating button creates at every width, over the list\'s pane and never its detail; nothing else creates an item', async () => {
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  // Its grid area is its box: inside the frame (a window of Work), at the list's bottom end corner.
  assert.match(css, /\.kit-fab \{\s*position: absolute; grid-area: main; inset-inline-end: 16px; bottom: calc\(16px \+ var\(--kit-safe-bottom\)\);/);
  const computer = /@container kit-app \(min-width: 960px\) \{\s*\.kit-app\[data-layout="side"\]\[data-panes="split"\] \.kit-shell \{[\s\S]*?\n\}/.exec(css)[0];
  assert.match(computer, /\.kit-app\[data-panes="split"\] \.kit-fab \{ grid-area: list; display: grid; \}/, 'beside its detail, over the list');
  assert.match(css, /\.kit-app\[data-screen="detail"\] \.kit-fab \{ display: none; \}/, 'not over a phone\'s detail');
  assert.doesNotMatch(css, /\.kit-app \.kit-fab \{ display: none; \}/, 'not hidden beside the views any more');
  assert.doesNotMatch(css, /kit-side__create|kit-bar__create/);

  const { restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    const made = [];
    const shell = createShell({ ...frameOptions(), create: { label: 'New note', onClick: () => made.push('note') } });
    const fab = shell.element.querySelector('.kit-fab');
    assert.equal(fab.getAttribute('aria-label'), 'New note');
    assert.equal(fab.getAttribute('title'), 'New note', 'its words for a pointer that rests on it');
    fab.click();
    assert.deepEqual(made, ['note']);
    assert.equal(shell.element.querySelector('.kit-side').querySelector('.kit-btn--primary'), null, 'nothing in the sidebar');
    const head = shell.head({ pane: 'list', title: 'All notes' }).element;
    const row = head.querySelector('.kit-head__row');
    assert.deepEqual(row.children.map((node) => node.getAttribute('class')), ['kit-icon-btn kit-bar__menu', 'kit-head__title', 'kit-head__actions'], '☰, the title and the «…»');
    assert.equal(shell.element.querySelector('.kit-bar').querySelectorAll('.kit-btn').length, 0, 'nor in the bar, folded or not');
    shell.destroy();
  } finally {
    restore();
  }
});

test('the sidebar\'s foot: a + that makes a collection, its menu over the drawer, and the trash, each choice closing the drawer', async () => {
  const { page, restore } = await framePage();
  try {
    const { createShell, navItem, setCurrent } = await import('../web/shell.js');
    const done = [];
    const shell = createShell({
      ...frameOptions(),
      foot: {
        create: { items: () => [
          { label: 'New notebook', onClick: () => done.push('notebook') },
          null,
          'separator',
          { label: 'New group', onClick: () => done.push('group') },
        ] },
        trash: { onClick: () => done.push('trash') },
      },
    });
    const side = shell.element.querySelector('.kit-side');
    assert.equal(side.children.at(-1), shell.foot.element, 'after the nav: the nav scrolls above it');
    assert.equal(shell.foot.element.getAttribute('class'), 'kit-side__foot');
    const { create: add, trash } = shell.foot;
    assert.deepEqual(shell.foot.element.children, [add, trash], 'the + at its start, the trash at its end');
    assert.equal(add.getAttribute('aria-label'), 'kit.side.create', 'the kit\'s words unless given');
    assert.equal(add.getAttribute('aria-haspopup'), 'menu');
    assert.equal(trash.getAttribute('aria-label'), 'kit.side.trash');

    shell.openDrawer();
    add.click();
    const menu = page.body.children.find((node) => node.getAttribute('role') === 'menu');
    assert.ok(menu, 'its menu, asked for as it opens');
    assert.ok(shell.element.hasAttribute('data-drawer'), 'over the drawer, still open');
    assert.equal(add.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(menu.children.map((node) => node.getAttribute('role')), ['menuitem', 'separator', 'menuitem'], 'what was left out, left out');
    menu.querySelectorAll('[role="menuitem"]')[1].click();
    assert.deepEqual(done, ['group']);
    assert.ok(!shell.element.hasAttribute('data-drawer'), 'a choice closes the drawer');
    add.click();
    add.click();
    assert.equal(add.getAttribute('aria-expanded'), 'false', 'a second press closes the menu');

    shell.openDrawer();
    trash.click();
    assert.deepEqual(done, ['group', 'trash']);
    assert.ok(!shell.element.hasAttribute('data-drawer'), 'the trash closes it as an entry does');
    shell.destroy();

    // Notes' trash is a view of its own: a link, marked while it shows, as an entry of the sidebar.
    const notes = createShell({ ...frameOptions(), foot: { create: { label: 'New notebook', onClick: () => done.push('one') }, trash: { label: 'Trash', href: '#/trash', current: true } } });
    const link = notes.foot.trash;
    assert.equal(link.tagName, 'A');
    assert.equal(link.getAttribute('href'), '#/trash');
    assert.equal(link.getAttribute('aria-current'), 'page');
    assert.equal(notes.foot.create.getAttribute('aria-haspopup'), null, 'no menu: it makes one at once');
    notes.openDrawer();
    notes.foot.create.click();
    assert.equal(done.at(-1), 'one');
    assert.ok(!notes.element.hasAttribute('data-drawer'));
    const all = notes.nav.appendChild(navItem({ label: 'All notes' }));
    setCurrent(notes.nav, all);
    assert.equal(link.getAttribute('aria-current'), null, 'another place open: not the trash');
    assert.equal(all.getAttribute('aria-current'), 'page');
    setCurrent(notes.nav, link);
    assert.equal(link.getAttribute('aria-current'), 'page');
    assert.equal(all.getAttribute('aria-current'), null);
    notes.destroy();

    const bare = createShell(frameOptions());
    assert.equal(bare.foot, null, 'no foot without one');
    assert.equal(bare.element.querySelector('.kit-side__foot'), null);
    bare.destroy();
  } finally {
    restore();
  }
});

test('a group of the sidebar folds under its heading: closed until opened, remembered, open with the entry in sight', async () => {
  const { navFold } = await import('../web/shell.js');
  const before = globalThis.localStorage;
  const kept = new Map();
  globalThis.localStorage = { setItem: (k, v) => kept.set(k, v), getItem: (k) => kept.get(k) ?? null };
  try {
    const group = navFold({ label: 'Tags', key: 'demo.tags', children: [document.createElement('button')] });
    const [heading, body] = group.children;
    assert.equal(heading.getAttribute('aria-expanded'), 'false');
    assert.ok(body.hasAttribute('hidden'), 'closed at first');
    let stopped = false;
    for (const fn of heading.listeners.click) fn({ stopPropagation: () => { stopped = true; } });
    assert.equal(heading.getAttribute('aria-expanded'), 'true');
    assert.ok(!body.hasAttribute('hidden'));
    assert.ok(stopped, 'the drawer stays open');
    assert.equal(kept.get('demo.tags'), 'open');
    assert.ok(!navFold({ label: 'Tags', key: 'demo.tags' }).children[1].hasAttribute('hidden'), 'as it was left');
    kept.set('demo.tags', 'folded');
    assert.ok(!navFold({ label: 'Tags', key: 'demo.tags', keep: true }).children[1].hasAttribute('hidden'), 'the entry open stays in sight');
  } finally {
    globalThis.localStorage = before;
  }
});

test('a group of collections is the same in every module: its colour, the chevron that folds it, the name that opens its menu', async () => {
  const { navGroup, navItem } = await import('../web/shell.js');
  const toggled = [];
  const named = [];
  const notebook = navItem({ label: 'Recipes' });
  const badge = document.createElement('span');
  const group = navGroup({
    name: 'Home', color: '#C8372D', icon: '🏠', count: 12, open: true,
    onToggle: (open) => toggled.push(open), onName: (event, name) => named.push([event.key || 'click', name]),
    extra: badge, data: { group: 7 }, headData: { groupDrop: 7 }, bodyData: { notebooksOf: 7 }, children: [notebook],
  });
  assert.equal(group.getAttribute('class'), 'kit-nav-group');
  assert.equal(group.getAttribute('style'), '--group-color: #C8372D');
  // The module's own data-* on each part, for its drags: what is picked up, what takes a drop.
  const [head, body] = group.children;
  assert.equal(group.getAttribute('data-group'), '7');
  assert.equal(head.getAttribute('data-group-drop'), '7');
  assert.equal(body.getAttribute('data-notebooks-of'), '7');
  assert.deepEqual(body.children, [notebook]);
  const [toggle, name, count] = head.children;
  assert.equal(toggle.tagName, 'BUTTON');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.getAttribute('aria-label'), 'kit.side.groupFold', 'it says what it does next');
  // The name isn't a <button>, or the group couldn't be picked up by it (drag.js).
  assert.equal(name.tagName, 'SPAN');
  assert.equal(name.getAttribute('role'), 'button');
  assert.equal(name.getAttribute('tabindex'), '0');
  assert.equal(name.getAttribute('aria-haspopup'), 'menu');
  assert.equal(name.querySelector('.kit-nav-group__icon').textContent, '🏠');
  assert.equal(name.querySelector('.kit-nav-group__label').textContent, 'Home');
  assert.equal(name.children.at(-1), badge, 'a badge after the name');
  assert.equal(count.textContent, '12');
  assert.ok(count.hasAttribute('hidden'), 'how many, only while folded');

  let stopped = 0;
  const click = { stopPropagation: () => { stopped += 1; } };
  for (const fn of toggle.listeners.click) fn(click);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toggle.getAttribute('aria-label'), 'kit.side.groupUnfold');
  assert.ok(body.hasAttribute('hidden'));
  assert.ok(!count.hasAttribute('hidden'));
  assert.deepEqual(toggled, [false], 'the module keeps it its own way');
  for (const fn of toggle.listeners.click) fn(click);
  assert.deepEqual(toggled, [false, true]);
  assert.ok(!body.hasAttribute('hidden'));

  for (const fn of name.listeners.click) fn(click);
  let prevented = 0;
  for (const key of ['Enter', ' ', 'a']) {
    for (const fn of name.listeners.keydown) fn({ key, preventDefault: () => { prevented += 1; } });
  }
  assert.deepEqual(named, [['click', name], ['Enter', name], [' ', name]], 'its menu, anchored on the name; Enter and Space press it');
  assert.equal(prevented, 2);
  assert.equal(stopped, 3, 'neither closes the drawer');
  assert.deepEqual(toggled, [false, true], 'the name doesn\'t fold it');
});

test('a group folded stays open with the collection open in it; without a menu its name folds it; empty, it says so', async () => {
  const { navGroup } = await import('../web/shell.js');
  const kept = navGroup({ name: 'Work', open: false, keep: true, count: 3 });
  assert.ok(!kept.children[1].hasAttribute('hidden'), 'the collection open stays in sight');
  assert.ok(kept.querySelector('.kit-nav__count').hasAttribute('hidden'));
  const folded = navGroup({ name: 'Work', open: false, count: 0, empty: 'No notebooks yet', iconName: 'folder' });
  const [head, body] = folded.children;
  assert.ok(body.hasAttribute('hidden'));
  assert.equal(body.querySelector('.kit-nav-group__empty').textContent, 'No notebooks yet');
  assert.equal(head.querySelector('.kit-nav__count'), null, 'nothing to count');
  assert.equal(folded.getAttribute('style'), null, 'the kit\'s muted colour unless given');
  const name = head.querySelector('.kit-nav-group__name');
  assert.equal(name.getAttribute('aria-haspopup'), null);
  assert.ok(name.querySelector('.kit-nav-group__icon').querySelector('svg'), 'the kit\'s icon');
  for (const fn of name.listeners.click) fn({ stopPropagation: () => {} });
  assert.ok(!body.hasAttribute('hidden'), 'its name folds and unfolds it, as the chevron does');
  assert.equal(head.querySelector('.kit-nav-group__toggle').getAttribute('aria-expanded'), 'true');

  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  // One look: 36 px (40 in Clean), the colour's border, tint and text, the name at 650, the chevron turned, a step in.
  assert.match(css, /\.kit-nav-group__head \{[^}]*min-height: 36px;[^}]*border-inline-start: 3px solid var\(--group-color, var\(--kit-muted\)\);[^}]*background: color-mix\(in oklab, var\(--group-color, var\(--kit-muted\)\) 12%, transparent\);[^}]*color: color-mix\(in oklab, var\(--group-color, var\(--kit-muted\)\) 50%, var\(--kit-text\)\);/);
  assert.match(css, /:root\[data-theme="dark"\] \.kit-nav-group__head \{ background: color-mix\(in oklab, var\(--group-color, var\(--kit-muted\)\) 18%, transparent\); \}/);
  assert.match(css, /\.kit-nav-group__name \{[^}]*font-weight: 650;/);
  assert.match(css, /\.kit-nav-group__toggle \.kit-icon \{ width: 14px; height: 14px;/);
  assert.match(css, /\.kit-nav-group__toggle\[aria-expanded="true"\] \.kit-icon \{ transform: rotate\(90deg\); \}/);
  assert.match(css, /\.kit-nav-group__body \{[^}]*padding-inline-start: 12px; \}/);
  assert.match(css, /:root\[data-look="clean"\] \.kit-nav-group__head \{\s*min-height: 40px;[^}]*border-inline-start: 0; background: transparent; color: var\(--kit-text\);/);
});

/* ---------------------- the sidebar's entries (0.302.0) ---------------------- */

test('an entry of the sidebar: its own emoji as wide as an icon, the kit\'s one shared mark, its title, its menu', async () => {
  const { page, win, restore } = await framePage();
  try {
    const { navItem, sharedMark } = await import('../web/shell.js');
    const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
    const plain = navItem({ label: 'Inbox', iconName: 'inbox' });
    assert.equal(plain.children.length, 2, 'without the new options, as before: the icon and the label');
    assert.equal(plain.hasAttribute('data-kit-menu'), false);
    const mine = navItem({ label: 'Groceries', emoji: '🛒', count: 3, title: 'Groceries' });
    const [emoji, label] = mine.children;
    assert.equal(emoji.getAttribute('class'), 'kit-nav__emoji');
    assert.equal(emoji.textContent, '🛒');
    assert.equal(label.getAttribute('title'), 'Groceries');
    const theirs = navItem({ label: 'Trip', color: '#C8372D', shared: { owner: 'Ana' }, marks: [page.createElement('span')] });
    const lead = theirs.children[0];
    assert.equal(lead.getAttribute('class'), 'kit-nav__lead', 'the swatch and its marks in one box, as wide as an icon');
    assert.equal(lead.children[0].getAttribute('class'), 'kit-nav__swatch');
    const mark = lead.children[1];
    assert.equal(mark.getAttribute('class'), 'kit-nav__shared');
    assert.equal(mark.getAttribute('role'), 'img');
    assert.equal(mark.getAttribute('aria-label'), mark.getAttribute('title'), 'said in words, and the same to a pointer');
    assert.equal(lead.children.length, 3, 'the module\'s own marks after it (a public page\'s globe)');
    assert.equal(sharedMark().getAttribute('class'), 'kit-nav__shared');
    // Something under its name, in its column (a project's progress), and what its count means.
    const bar = page.createElement('span');
    const project = navItem({ label: 'House', emoji: '🏠', under: bar, count: 2, countTitle: '2 overdue' });
    const [, body, count] = project.children;
    assert.equal(body.getAttribute('class'), 'kit-nav__body');
    assert.deepEqual([...body.children].map((node) => node.getAttribute('class')), ['kit-nav__label', null]);
    assert.equal(body.children[1], bar);
    assert.equal(count.getAttribute('title'), '2 overdue');
    assert.equal(mine.children[2].getAttribute('title'), null, 'a count says nothing more without it');
    assert.match(css, /\.kit-nav__body \{ position: relative; flex: 1; min-width: 0; display: grid; \}/);
    assert.match(css, /\.kit-nav__swatch \{ width: 10px; height: 10px;[^}]*margin-inline: 3\.5px; \}/, 'a colour as wide as an icon: its label in line with a view’s');
    assert.match(css, /\.kit-nav-group__name > \.kit-nav__shared \{ position: static; flex: none; \}/, 'after a group’s name');
    assert.match(css, /\.kit-nav__emoji \{ display: inline-grid; place-items: center; width: 17px;/, 'as wide as a view\'s icon: every label starts in line');
    assert.match(css, /\.kit-nav__item \.kit-icon \{ color: var\(--kit-muted\); width: 17px; height: 17px; \}/);
    assert.match(css, /\.kit-nav__item \{\n[^}]*line-height: 1\.45;/, 'its own line height: 36 px in every module');
    assert.match(css, /\.kit-nav-group__head \{\n[^}]*line-height: 1\.45;/);
    assert.match(css, /\.kit-icon-btn\[aria-pressed="true"\] \{ background: var\(--kit-accent-soft\); color: var\(--kit-accent\); \}/);

    // Its menu: the same as its «…», with a right-click at the pointer, and from a long press.
    const opened = [];
    const entry = navItem({ label: 'Work', onMenu: (at, node) => opened.push([at, node]) });
    assert.equal(entry.hasAttribute('data-kit-menu'), true);
    let prevented = false;
    entry.dispatch('contextmenu', { clientX: 40, clientY: 90, preventDefault: () => { prevented = true; } });
    assert.ok(prevented, 'not the browser\'s menu');
    assert.deepEqual(opened, [[{ x: 40, y: 90 }, entry]]);
    page.documentElement.setAttribute('data-kit-dragging', '');
    entry.dispatch('contextmenu', { clientX: 40, clientY: 90, preventDefault: () => {} });
    page.documentElement.removeAttribute('data-kit-dragging');
    assert.equal(opened.length, 1, 'not while something is carried');
    entry.dispatch('kit:hold');
    assert.equal(opened.length, 2, 'a drag held and let go where it was tells the entry, which opens it');
    // A finger: held still for HOLD_MS and let go opens it; moved, it was a scroll.
    const { HOLD_MS } = await import('../web/drag.js');
    const realNow = performance.now;
    let now = 1000;
    performance.now = () => now;
    try {
      const touch = { pointerType: 'touch', button: 0, isPrimary: true, pointerId: 3, clientX: 10, clientY: 10 };
      entry.dispatch('pointerdown', touch);
      now += HOLD_MS + 20;
      win.dispatch('pointerup', { pointerId: 3 });
      assert.equal(opened.length, 3, 'a long press opens it under the entry');
      entry.dispatch('pointerdown', touch);
      win.dispatch('pointermove', { pointerId: 3, clientX: 10, clientY: 60 });
      now += HOLD_MS + 20;
      win.dispatch('pointerup', { pointerId: 3 });
      assert.equal(opened.length, 3, 'moved: a scroll, no menu');
      entry.dispatch('pointerdown', touch);
      now += 100;
      win.dispatch('pointerup', { pointerId: 3 });
      assert.equal(opened.length, 3, 'a tap opens the entry, not its menu');
      entry.dispatch('pointerdown', touch);
      page.dispatch('kit-dragstart');
      now += HOLD_MS + 20;
      win.dispatch('pointerup', { pointerId: 3 });
      assert.equal(opened.length, 3, 'picked up by the hold: the drag answers it (kit:hold), not twice');
      entry.dispatch('pointerdown', { ...touch, pointerType: 'mouse' });
      now += HOLD_MS + 20;
      win.dispatch('pointerup', { pointerId: 3 });
      assert.equal(opened.length, 3, 'a mouse held is no long press: its right button is');
    } finally {
      performance.now = realNow;
    }
  } finally {
    restore();
  }
});

test('a group\'s head opens its menu with a right-click too, as its name does', async () => {
  const { restore } = await framePage();
  try {
    const { navGroup } = await import('../web/shell.js');
    const named = [];
    const group = navGroup({ name: 'Home', onName: (event, name) => named.push([event.clientX, name]) });
    const head = group.children[0];
    head.dispatch('contextmenu', { clientX: 12, clientY: 30, preventDefault: () => {} });
    assert.equal(named.length, 1);
    assert.equal(named[0][0], 12);
    assert.equal(named[0][1].getAttribute('class'), 'kit-nav-group__name', 'told the name, as a tap on it does');
    // Held by a finger and let go where it was, the drag of groups tells the group (kit:hold).
    group.dispatch('kit:hold');
    assert.equal(named.length, 2, 'a long press on a group picked up by its head opens its menu too');
    group.dispatch('kit:hold', { target: head });
    assert.equal(named.length, 2, 'not for an event of something inside it');
    assert.equal(navGroup({ name: 'Plain' }).children[0].hasAttribute('data-kit-menu'), false, 'without a menu, the browser\'s');
  } finally {
    restore();
  }
});

test('a sidebar\'s order after a drop is the kit\'s, the same in every module', async () => {
  const { orderAfterDrop } = await import('../web/drag.js');
  assert.deepEqual(orderAfterDrop([1, 2, 3], 3, 1, 'before'), [3, 1, 2]);
  assert.deepEqual(orderAfterDrop([1, 2, 3], 1, 3, 'after'), [2, 3, 1]);
  assert.equal(orderAfterDrop([1, 2, 3], 1, 2, 'before'), null, 'nothing changes');
  assert.equal(orderAfterDrop([1, 2, 3], 1, 9, 'before'), null, 'the target isn\'t there');
  const drag = fs.readFileSync(new URL('../web/drag.js', import.meta.url), 'utf8');
  assert.match(drag, /if \(onHold\) \{ onHold\(item\); return; \}\s*item\.dispatchEvent\?\.\(new CustomEvent\('kit:hold'\)\);/, 'without onHold the entry is told');
});

test('"n" makes a new item in every module (`onNew`), under the same conditions as "/"', async () => {
  const { page, restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    let made = 0;
    const shell = createShell({ ...frameOptions(), onNew: () => { made += 1; } });
    const field = shell.detail.appendChild(page.createElement('input'));
    const press = (target, extra = {}) => page.dispatch('keydown', { key: 'n', target, preventDefault: () => {}, ...extra });
    press(page.body);
    assert.equal(made, 1);
    press(field);
    for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }, { defaultPrevented: true }, { key: 'm' }]) press(page.body, extra);
    assert.equal(made, 1, 'typed in a field; with a modifier, composing, answered or another key, nothing');
    shell.destroy();
    press(page.body);
    assert.equal(made, 1, 'gone with the frame');
    const quiet = createShell(frameOptions());
    press(page.body);
    assert.equal(made, 1, 'without onNew «n» is the page\'s');
    quiet.destroy();
  } finally {
    restore();
  }
});

test('the search waits the same in every module (`onSearch`, `wait`, `min`), Enter runs it at once, and clearSearch() empties it', async () => {
  const { restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    const runs = [];
    const shell = createShell({ ...frameOptions(), search: { label: 'Search', onSearch: (text) => runs.push(text), wait: 5, min: 2 } });
    const type = (value) => { shell.search.value = value; shell.search.dispatch('input'); };
    const pause = () => new Promise((done) => { setTimeout(done, 25); });
    type('a');
    await pause();
    assert.deepEqual(runs, [], 'shorter than min: no search, and nothing to tell');
    type('ab');
    type('abc');
    await pause();
    assert.deepEqual(runs, ['abc'], 'once, a moment after the last key');
    type('abcd');
    shell.search.dispatch('keydown', { key: 'Enter', preventDefault: () => {} });
    assert.deepEqual(runs, ['abc', 'abcd'], 'Enter at once');
    await pause();
    assert.equal(runs.length, 2, 'and not again when the wait ends');
    type('');
    assert.equal(runs.at(-1), '', 'emptied, at once');
    type('xyz');
    shell.clearSearch();
    await pause();
    assert.equal(shell.search.value, '');
    assert.equal(runs.at(-1), '', 'cleared before its wait ended: nothing runs');
    // A module that writes the field itself away from the results (Notes, Next): the same words
    // typed again are searched again.
    type('abc');
    await pause();
    assert.equal(runs.at(-1), 'abc');
    shell.search.value = '';
    shell.search.dispatch('focus');
    type('abc');
    await pause();
    assert.deepEqual(runs.slice(-2), ['abc', 'abc'], 'emptied by the module, then the same search again');
    shell.destroy();
  } finally {
    restore();
  }
});

test('an invitation waiting marks every ☰ of the frame, and says so; none, no mark', async () => {
  const css = fs.readFileSync(new URL('../web/kit.css', import.meta.url), 'utf8');
  assert.match(css, /\.kit-app\[data-mark\] \.kit-bar__menu::after \{/, 'a dot at its corner');
  const { restore } = await framePage();
  try {
    const { createShell } = await import('../web/shell.js');
    const { t } = await import('../web/i18n.js');
    const shell = createShell(frameOptions());
    shell.head({ pane: 'list', title: 'All notes' });
    shell.setMark(2);
    assert.equal(shell.element.hasAttribute('data-mark'), true);
    const later = shell.head({ pane: 'list', title: 'Pinned' }).element.querySelector('.kit-bar__menu');
    const label = `${t('kit.menu')} · ${t('kit.invite.mark', { n: 2 })}`;
    assert.equal(shell.element.querySelector('.kit-bar__menu').getAttribute('aria-label'), label);
    assert.equal(later.getAttribute('aria-label'), label, 'a head made afterwards too');
    shell.setMark(0);
    assert.equal(shell.element.hasAttribute('data-mark'), false);
    assert.equal(shell.element.querySelector('.kit-bar__menu').getAttribute('aria-label'), t('kit.menu'));
    shell.destroy();
  } finally {
    restore();
  }
});

test('in Work\'s shell, its ☰ folds the sidebar where it sits beside the views, and opens the drawer on a phone', async () => {
  const { page, win, restore } = await framePage();
  const realLocal = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  try {
    const { createShell } = await import('../web/shell.js');
    const { DRAWER_EVENT } = await import('../web/base.js');
    const phone = createShell({ ...frameOptions(), embedded: true });
    page.body.dispatch(DRAWER_EVENT);
    assert.ok(phone.element.hasAttribute('data-drawer'), 'a phone: the drawer');
    phone.destroy();
    globalThis.innerWidth = 700;
    win.innerWidth = 700;
    const tablet = createShell({ ...frameOptions(), embedded: true });
    page.body.dispatch(DRAWER_EVENT);
    assert.ok(tablet.element.hasAttribute('data-folded'), '700 px: folded away');
    assert.ok(!tablet.element.hasAttribute('data-drawer'));
    page.body.dispatch(DRAWER_EVENT);
    assert.ok(!tablet.element.hasAttribute('data-folded'), 'and back');
    tablet.destroy();
    // A module in Work's shell without a search keeps its sidebar's head, with the button that folds it.
    const bare = createShell({ ...frameOptions(), embedded: true });
    assert.equal(bare.element.querySelector('.kit-side__fold')?.parentElement?.getAttribute('class'), 'kit-side__head', 'no search: the fold has its own line');
    bare.destroy();
  } finally {
    globalThis.localStorage = realLocal;
    restore();
  }
});

test('the key a shortcut takes is the device\'s: ⌘ on Apple\'s, Ctrl elsewhere; Settings › About lists the keys', async () => {
  const { modKey } = await import('../web/keyboard.js');
  assert.equal(modKey({ platform: 'MacIntel' }), '⌘');
  assert.equal(modKey({ userAgentData: { platform: 'macOS' } }), '⌘');
  assert.equal(modKey({ platform: 'iPhone' }), '⌘');
  assert.equal(modKey({ platform: 'Win32' }), 'Ctrl');
  assert.equal(modKey({}), 'Ctrl');
  const settings = fs.readFileSync(new URL('../web/settings.js', import.meta.url), 'utf8');
  assert.match(settings, /block\(t\('kit\.about\.keys'\), shortcuts\(\)\),/);
});
