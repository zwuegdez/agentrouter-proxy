// Regression coverage for the "The encrypted content for item rs_… could not be
// verified. Reason: Encrypted content could not be decrypted or parsed" failure.
//
// AgentRouter spreads one conversation over several upstream resources, so a
// reasoning trace (or item reference) minted by one resource is rejected by the
// next. Every supported client — Codex CLI (Responses), Claude Code (Messages)
// and OpenCode (Chat Completions) — funnels through these helpers, so the proxy
// must strip the resource-bound fields before forwarding and must be able to
// recover if an upstream rejects the request anyway.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stripStaleRefs, stripAllReasoning, isEncryptedContentRejection } from './proxy-server.mjs';
import * as relay from './agentrouter-coding-proxy.mjs';

const OPAQUE = 'gAAAAABp encryption blob';
const conversation = () => ({
  model: 'gpt-5-codex',
  previous_response_id: 'resp_0b1c',
  include: ['reasoning.encrypted_content', 'message.output_text'],
  reasoning: { effort: 'high', context: 'encrypted' },
  input: [
    { type: 'message', id: 'msg_1', role: 'user', content: [{ type: 'input_text', text: 'fix the bug' }] },
    { type: 'reasoning', id: 'rs_041fa75449e6b514016b073dbec0488197a6c27acea3237d67', encrypted_content: OPAQUE, summary: [] },
    { type: 'reasoning', id: 'rs_second', encrypted_content: OPAQUE },
    { type: 'item_reference', id: 'ref_1' },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'shell', arguments: '{"cmd":"ls"}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'file.txt' },
    { type: 'message', id: 'msg_2', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }
  ]
});

test('resource-bound reasoning is stripped while the conversation and tool calls survive', () => {
  const out = stripStaleRefs(conversation());
  assert.equal(out.previous_response_id, undefined, 'stale response reference must be dropped');
  assert.deepEqual(out.include, ['message.output_text'], 'encrypted reasoning must not be requested');
  assert.equal(out.reasoning.context, undefined, 'reasoning.context is the same resource-bound blob');
  assert.equal(out.reasoning.effort, 'high', 'the effort setting is portable and must be kept');
  assert.deepEqual(out.input.map(i => i.type), ['message', 'function_call', 'function_call_output', 'message']);
  assert.ok(out.input.every(item => !('encrypted_content' in item)), 'no encrypted blob may be forwarded');
  assert.ok(out.input.every(item => !(typeof item.id === 'string' && /^(?:rs|ref)_/.test(item.id))), 'no opaque id may be forwarded');
  // Tool plumbing must remain intact or the model cannot resume the turn.
  const call = out.input.find(i => i.type === 'function_call');
  const result = out.input.find(i => i.type === 'function_call_output');
  assert.equal(call.call_id, 'call_1');
  assert.equal(result.call_id, 'call_1');
  assert.equal(result.output, 'file.txt');
  // Visible text is untouched.
  assert.equal(out.input[0].content[0].text, 'fix the bug');
});

test('a bare reasoning row without a type field is still recognised and dropped', () => {
  const body = { model: 'm', input: [{ id: 'rs_bare', encrypted_content: OPAQUE }, { type: 'message', role: 'user', content: 'hi' }] };
  const out = stripStaleRefs(body);
  assert.deepEqual(out.input.map(i => i.type || 'message'), ['message']);
  assert.equal(out.input.length, 1);
});

test('the last-resort pass removes every reasoning container but keeps the dialogue', () => {
  const body = conversation();
  body.input.push({ type: 'compaction', encrypted_content: OPAQUE });
  const out = stripAllReasoning(body);
  assert.equal(out.include, undefined);
  assert.deepEqual(out.input.map(i => i.type), ['message', 'function_call', 'function_call_output', 'message']);
  assert.equal(out.input.filter(i => i.type === 'message').length, 2);
});

test('the upstream rejection is detected from the real AgentRouter body', () => {
  const real = 'The encrypted content for item rs_041fa75449e6b514016b073dbec0488197a6c27acea3237d67 could not be verified. Reason: Encrypted content could not be decrypted or parsed. trace_id: 9c758146e6f7303b77e9e79a666f81e9';
  assert.equal(isEncryptedContentRejection(real), true);
  assert.equal(isEncryptedContentRejection(JSON.stringify({ error: { message: real } })), true);
  assert.equal(isEncryptedContentRejection('Encrypted content could not be decrypted or parsed.'), true);
  assert.equal(isEncryptedContentRejection('invalid_encrypted_content'), true);
  // Unrelated failures must NOT trigger a replay of the conversation.
  for (const other of ['rate limit exceeded', 'model not found', 'The request was too large', 'insufficient credits', 'context length exceeded']) {
    assert.equal(isEncryptedContentRejection(other), false, `must not retry for: ${other}`);
  }
});

test('the standalone relay applies the identical fix', () => {
  for (const mod of [relay]) {
    assert.equal(typeof mod.stripStaleRefs, 'function');
    assert.equal(typeof mod.stripAllReasoning, 'function');
    assert.equal(typeof mod.isEncryptedContentRejection, 'function');
    const out = mod.stripStaleRefs(conversation());
    assert.equal(out.previous_response_id, undefined);
    assert.deepEqual(out.include, ['message.output_text']);
    assert.equal(out.reasoning.context, undefined);
    assert.deepEqual(out.input.map(i => i.type), ['message', 'function_call', 'function_call_output', 'message']);
    assert.equal(mod.isEncryptedContentRejection('The encrypted content for item rs_x could not be verified.'), true);
  }
});

test('a client that sends no reasoning at all is forwarded byte-identically', () => {
  const body = { model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }], stream: true };
  const out = stripStaleRefs(body);
  assert.equal(out.stream, true);
  assert.equal(out.model, 'm');
  assert.deepEqual(out.input, [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }]);
});
