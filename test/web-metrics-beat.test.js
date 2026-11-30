/**
 * The page's beat (web/metrics-beat.js): time counts while the page is in sight and someone is at
 * it, for the module in use; an opening is told soon; what is told never says more than a beat may;
 * the phone app says so; an app without the counting is told no more. The server's side is in
 * metrics.test.js.
 *
 *   npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startUsageBeat, IDLE_MS } from '../web/metrics-beat.js';

function page({ app = false } = {}) {
  const listeners = new Map();
  const on = (target) => ({
    addEventListener: (type, fn) => listeners.set(`${target}:${type}`, fn),
    removeEventListener: (type) => listeners.delete(`${target}:${type}`),
  });
  const win = { ...on('win'), navigator: { userAgent: app ? 'Mozilla/5.0 CronumWorkApp/1.2.0' : 'Mozilla/5.0' } };
  const doc = { ...on('doc'), visibilityState: 'visible' };
  return { win, doc, fire: (key) => listeners.get(key)?.(), listeners };
}

test('time counts for the module in use while the page is in sight and someone is at it; told at most a beat at a time', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const clock = { now: 0 };
  const sent = [];
  const { win, doc, fire } = page();
  let current = 'tasks';
  const beat = startUsageBeat({
    current: () => current, now: () => clock.now, win, doc,
    send: async (url, body) => { sent.push({ url, ...body }); return { status: 204 }; },
  });
  t.after(() => beat.stop());
  const advance = (ms) => { for (let i = 0; i < ms / 5000; i += 1) { clock.now += 5000; t.mock.timers.tick(5000); } };

  advance(30 * 1000);
  current = 'notes';
  advance(30 * 1000);   // the minute's beat: tasks 30 s and notes 25-30 s
  await Promise.resolve();
  assert.deepEqual(sent.map((s) => [s.url, s.module, s.opened, s.via]), [['/api/metrics/beat', 'tasks', false, 'web'], ['/api/metrics/beat', 'notes', false, 'web']]);
  assert.ok(sent.every((s) => s.seconds > 0 && s.seconds <= 120));

  // Out of sight: nothing counts, and what was pending is told as it goes.
  sent.length = 0;
  doc.visibilityState = 'hidden';
  fire('doc:visibilitychange');
  advance(60 * 1000);
  await Promise.resolve();
  assert.ok(sent.every((s) => s.module === 'notes'));
  sent.length = 0;
  advance(60 * 1000);
  await Promise.resolve();
  assert.deepEqual(sent, [], 'nothing while hidden');

  // In sight, but nobody at it for longer than IDLE_MS: nothing counts either; a touch starts it again.
  doc.visibilityState = 'visible';
  advance(IDLE_MS + 60 * 1000);
  await Promise.resolve();
  assert.deepEqual(sent, [], 'nothing while idle');
  fire('win:pointerdown');
  advance(60 * 1000);
  await Promise.resolve();
  assert.equal(sent.length, 1);
});

test('an opening is told soon, the phone app says so, and an app without the counting is told no more', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const sent = [];
  const { win, doc } = page({ app: true });
  const beat = startUsageBeat({
    current: () => 'tasks', win, doc,
    send: async (url, body) => { sent.push(body); return { status: 404 }; },
  });
  t.after(() => beat.stop());
  beat.opened('croc');
  t.mock.timers.tick(3000);
  await Promise.resolve();
  assert.deepEqual(sent.map((s) => [s.module, s.opened, s.via]), [['croc', true, 'app']]);
  await Promise.resolve();
  beat.opened('tasks');
  t.mock.timers.tick(3000);
  await Promise.resolve();
  assert.equal(sent.length, 1, 'stopped after the 404');
});
