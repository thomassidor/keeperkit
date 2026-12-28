// Claude Code on the plan's login: API keys left out on request, and a reached limit told from the CLI's own fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLlm, LlmError } from '../src/llm/index.js';
import { claudeFailure } from '../src/llm/backends/cli.js';
import { withFake } from './helpers.js';

const SCHEMA = { type: 'object', additionalProperties: false, required: ['verdict'], properties: { verdict: { type: 'string' } } };
const PIXEL = { mediaType: 'image/png', data: Buffer.from('fake png bytes').toString('base64') };

test('ignoreApiKeys leaves the API keys out of the CLI\'s environment, and keeps a login token of the plan\'s', async () => {
  const f = withFake('claude', { ANTHROPIC_API_KEY: 'sk-key', ANTHROPIC_AUTH_TOKEN: 'tok', CLAUDE_CODE_OAUTH_TOKEN: 'plan' });
  try {
    await createLlm({ backend: 'claude-code', command: f.cmd }).ask({ prompt: 'x', schema: SCHEMA });
    await createLlm({ backend: 'claude-code', command: f.cmd, ignoreApiKeys: true }).ask({ prompt: 'x', schema: SCHEMA });
    const [as, without] = f.calls().map((c) => c.env);
    assert.equal(as.ANTHROPIC_API_KEY, 'sk-key', 'as before without the option');
    assert.equal(as.ANTHROPIC_AUTH_TOKEN, 'tok');
    assert.equal(without.ANTHROPIC_API_KEY, undefined);
    assert.equal(without.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(without.CLAUDE_CODE_OAUTH_TOKEN, 'plan');
    assert.equal(without.CLAUDE_CONFIG_DIR, undefined);
  } finally { f.restore(); }
});

test('a reached limit is usage_limit: by the status of the API error, or by the rate limit event', async () => {
  const f = withFake('claude', { FAKE_LIMIT: '1' });
  try {
    const llm = createLlm({ backend: 'claude-code', command: f.cmd });
    await assert.rejects(llm.ask({ prompt: 'x', schema: SCHEMA }), (e) => e instanceof LlmError && e.code === 'usage_limit');
    await assert.rejects(llm.ask({ prompt: 'x' }), (e) => e.code === 'usage_limit');
    await assert.rejects(llm.ask({ prompt: 'x', images: [PIXEL] }), (e) => e.code === 'usage_limit', 'stream-json: the event');
  } finally { f.restore(); }
});

test('what the CLI reports decides the code; the wording only for a CLI that is signed out', () => {
  assert.equal(claudeFailure({ status: 429 }), 'usage_limit');
  assert.equal(claudeFailure({ error: 'rate_limit' }), 'usage_limit');
  assert.equal(claudeFailure({ error: 'billing_error' }), 'usage_limit');
  assert.equal(claudeFailure({ rateLimit: { status: 'rejected' }, text: 'Please log in' }), 'usage_limit');
  assert.equal(claudeFailure({ rateLimit: { status: 'allowed_warning' }, text: 'It broke.' }), 'failed', 'a warning is no limit');
  assert.equal(claudeFailure({ status: 401 }), 'not_signed_in');
  assert.equal(claudeFailure({ error: 'authentication_failed' }), 'not_signed_in');
  assert.equal(claudeFailure({ text: 'Not logged in · Please run /login' }), 'not_signed_in');
  assert.equal(claudeFailure({ status: 500, text: 'You have hit your limit' }), 'failed', 'never from the wording');
  assert.equal(claudeFailure(), 'failed');
});
