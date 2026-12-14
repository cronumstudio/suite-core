/**
 * The agents of Settings › Your AI and of a host's first start (web/agents.js): the same ones,
 * in the same order, as cronumstudio.com/work/ under Connect, each with its steps in words of
 * the five catalogs.
 *
 *   npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { installFakeDom } from './fake-dom.js';

installFakeDom();
const catalog = (lang) => JSON.parse(fs.readFileSync(new URL(`../i18n/${lang}.json`, import.meta.url), 'utf8'));
const english = catalog('en');
const realFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => english });
const { loadLanguage } = await import('../web/i18n.js');
await loadLanguage('en', { remember: false });
globalThis.fetch = realFetch;
const { AGENTS, LISTINGS, agentGuide, agentListing } = await import('../web/agents.js');

test('the agents are the web’s: Grok and Perplexity in, Gemini out', () => {
  assert.deepEqual(AGENTS.map((a) => a.id),
    ['claude', 'chatgpt', 'grok', 'perplexity', 'claude-code', 'codex', 'gemini-cli', 'cursor', 'vscode']);
});

test('each agent has its steps, the connector’s address among them, in words every catalog has', () => {
  const endpoint = 'https://work.example/mcp';
  for (const { id } of AGENTS) {
    const steps = agentGuide(id, { endpoint, app: 'Cronum Work' });
    assert.ok(steps.length >= 2, id);
    const parts = steps.flat();
    assert.ok(parts.some((part) => part.code?.includes(endpoint)), `${id}: the address to paste`);
    for (const part of parts) {
      const words = part.text ?? part.link;
      if (words !== undefined) assert.doesNotMatch(words, /^kit\.agents\./, `${id}: ${words} has words`);
    }
  }
  const keys = Object.keys(english).filter((key) => key.startsWith('kit.agents.'));
  for (const lang of ['es', 'fr', 'de', 'it']) {
    const other = catalog(lang);
    assert.deepEqual(keys.filter((key) => !other[key]), [], `${lang} has every step`);
  }
  assert.ok(!keys.some((key) => key.startsWith('kit.agents.gemini.')), 'nothing left of Gemini');
});

test('Claude and ChatGPT as the web gives them today, and the last words of ChatGPT the same', () => {
  const steps = (id) => agentGuide(id, { endpoint: 'https://work.example/mcp', app: 'Cronum Work' }).flat();
  assert.ok(steps('claude').some((part) => part.href === 'https://claude.ai/customize/connectors'));
  assert.ok(steps('chatgpt').some((part) => part.href === 'https://chatgpt.com/plugins'));
  assert.equal(steps('chatgpt').at(-1).text, 'Leave Authentication on OAuth, accept the warning, choose Create as a plugin and sign in '
    + 'with your Cronum Work account. Then install it, and in a new chat type @ and choose Cronum Work.');
  assert.ok(steps('grok').some((part) => part.href === 'https://grok.com/connectors'));
  assert.equal(steps('perplexity').at(-1).text, 'Add it and sign in with your Cronum Work account.');
});

test('Claude at the address its directory listing serves: the listing, nothing to paste', () => {
  const endpoint = LISTINGS.claude.endpoint;
  const steps = agentGuide('claude', { endpoint, app: 'Cronum Work' });
  const parts = steps.flat();
  assert.equal(steps.length, 2);
  assert.ok(!parts.some((part) => part.code), 'no address to paste');
  assert.deepEqual(parts.filter((part) => part.href).map((part) => [part.link, part.href]),
    [['Open in Claude', 'https://claude.ai/directory/connectors/cronum-work']]);
  assert.equal(steps[0][0].text, 'In Claude, open Plugins, search for Cronum Work and open it.');
  assert.equal(steps.at(-1).at(-1).text,
    'Choose Add, sign in with your Cronum Work account and choose Allow access. Then, in a new chat, just ask Claude for what you need.');
  for (const part of parts) assert.doesNotMatch(part.text ?? part.link, /^kit\.agents\./);
  // Claude Code is another client: it keeps its command with the address
  assert.ok(agentGuide('claude-code', { endpoint, app: 'Cronum Work' }).flat().some((part) => part.code?.includes(endpoint)));
});

test('ChatGPT at the address its directory listing serves: the listing, nothing to paste', () => {
  const endpoint = LISTINGS.chatgpt.endpoint;
  const steps = agentGuide('chatgpt', { endpoint, app: 'Cronum Work' });
  const parts = steps.flat();
  assert.equal(steps.length, 2);
  assert.ok(!parts.some((part) => part.code), 'no address to paste');
  assert.deepEqual(parts.filter((part) => part.href).map((part) => [part.link, part.href]),
    [['Open in ChatGPT', 'https://chatgpt.com/plugins/plugin_asdk_app_6af771d31e388191a577c4f6ce92fe3b']]);
  assert.equal(steps[0][0].text, 'In ChatGPT, open Plugins, search for Cronum Work and choose Install plugin.');
  assert.equal(steps.at(-1).at(-1).text,
    'Choose Connect Cronum Work and sign in with your Cronum Work account. Then, in a new chat, type @ and choose Cronum Work.');
  for (const part of parts) assert.doesNotMatch(part.text ?? part.link, /^kit\.agents\./);
  // The agents with no listing keep their steps with the address there
  assert.ok(agentGuide('grok', { endpoint, app: 'Cronum Work' }).flat().some((part) => part.code === endpoint));
});

test('Claude and ChatGPT anywhere else keep the steps that add the address by hand', () => {
  for (const id of ['claude', 'chatgpt']) {
    for (const endpoint of ['https://work.example/mcp', 'http://localhost:3000/mcp', 'http://work.cronumstudio.com/mcp',
      'https://work.cronumstudio.com/mcp/', 'https://work.cronumstudio.com.example/mcp']) {
      assert.equal(agentListing(id, endpoint), null, `${id} at ${endpoint}`);
      const parts = agentGuide(id, { endpoint, app: 'Cronum Work' }).flat();
      assert.ok(parts.some((part) => part.code === endpoint), `${id} at ${endpoint}: the address to paste`);
      assert.ok(!parts.some((part) => part.href?.startsWith(LISTINGS[id].href)), `${id} at ${endpoint}: no listing`);
    }
  }
  assert.equal(agentListing('grok', LISTINGS.chatgpt.endpoint), null, 'a listing is one agent’s');
  assert.equal(agentListing('toString', LISTINGS.chatgpt.endpoint), null);
});
