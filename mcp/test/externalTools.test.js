import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerTools } from '../src/tools.js';

function fakeServer() {
  const tools = new Map();
  return {
    tools,
    registerTool(name, spec, handler) {
      tools.set(name, { spec, handler, name });
    },
  };
}

function bodyOf(result) {
  return JSON.parse(result.content[0].text);
}

function api(overrides = {}) {
  const calls = [];
  const impl = {
    saveExternalPost: async (args) => { calls.push(['save', args]); return { id: 's1', existing: false, ...overrides.save }; },
    tagExternalPost: async (args) => { calls.push(['tag', args]); return { id: args.id, tags: ['chatgpt'] }; },
    updateExternalPost: async (args) => { calls.push(['update', args]); return { id: args.id, notes: args.notes }; },
    listExternalPosts: async (args) => { calls.push(['list', args]); return { items: [], hiddenTags: ['brand-deals'] }; },
    searchExternalPosts: async (args) => { calls.push(['search', args]); return { items: [{ id: 's1', snippet: 'hook' }] }; },
    getExternalPost: async (id) => { calls.push(['get', id]); return { id, transcript: { text: 'hello' } }; },
    setHiddenExternalTags: async (args) => { calls.push(['hide', args]); return { hiddenTags: ['brand-deals'] }; },
  };
  return { calls, impl };
}

const EXISTING = [
  'list_posts',
  'get_post',
  'search_transcripts',
  'get_account_insights',
];

const ADDED = [
  'save_external_post',
  'tag_external_post',
  'update_external_post',
  'list_external_posts',
  'search_external_posts',
  'get_external_post',
  'set_hidden_external_tags',
];

test('existing analytics tools are still registered', () => {
  const server = fakeServer();
  registerTools(server, { externalApi: api().impl });
  for (const name of EXISTING) assert.ok(server.tools.has(name), name);
  for (const name of ADDED) assert.ok(server.tools.has(name), name);
});

test('save, tag, list, search and hide call the backend with the tool arguments', async () => {
  const server = fakeServer();
  const { calls, impl } = api();
  registerTools(server, { externalApi: impl });

  const saved = bodyOf(await server.tools.get('save_external_post').handler({
    url: 'https://www.instagram.com/reel/AbC/',
    tags: ['brand-deals', 'chatgpt'],
    notes: 'hook',
    creatorHandle: 'creator',
  }));
  assert.equal(saved.id, 's1');
  assert.equal(saved.existing, false);
  assert.deepEqual(calls[0][1].tags, ['brand-deals', 'chatgpt']);

  const tagged = bodyOf(await server.tools.get('tag_external_post').handler({
    id: 's1', add: ['bambulab'], remove: ['chatgpt'],
  }));
  assert.deepEqual(tagged.tags, ['chatgpt']);

  bodyOf(await server.tools.get('update_external_post').handler({ id: 's1', notes: '' }));
  bodyOf(await server.tools.get('list_external_posts').handler({ tag: 'brand-deals', includeHidden: true, limit: 10 }));
  const found = bodyOf(await server.tools.get('search_external_posts').handler({ query: 'hook', includeHidden: false }));
  assert.equal(found.items[0].snippet, 'hook');
  bodyOf(await server.tools.get('get_external_post').handler({ id: 's1' }));
  const hidden = bodyOf(await server.tools.get('set_hidden_external_tags').handler({ hide: ['brand-deals'] }));
  assert.deepEqual(hidden.hiddenTags, ['brand-deals']);

  assert.deepEqual(calls.map((c) => c[0]), ['save', 'tag', 'update', 'list', 'search', 'get', 'hide']);
  assert.equal(calls[3][1].includeHidden, true);
  assert.equal(calls[5][1], 's1');
});

test('a duplicate save result is returned unchanged, including existing: true', async () => {
  const server = fakeServer();
  const { impl } = api({ save: { existing: true, id: 'already' } });
  registerTools(server, { externalApi: impl });
  const saved = bodyOf(await server.tools.get('save_external_post').handler({ url: 'https://x.com/a/status/1' }));
  assert.equal(saved.existing, true);
  assert.equal(saved.id, 'already');
});
