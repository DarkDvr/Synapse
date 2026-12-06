// The caption under a provider failure. Pure, so every shape can be asked without
// a page or a server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { explainProviderError } from '../web/provider-error.js';

const glia = { name: 'Glia', baseURL: 'http://127.0.0.1:8080/v1' };

test('a refused connection says which server, and what to do', () => {
  const note = explainProviderError(
    'ECONNREFUSED: Unable to connect. Is the computer able to access the url?',
    glia,
  );
  assert.match(note, /Glia at 127\.0\.0\.1:8080 is not answering/, note);
  assert.match(note, /Start it, then send the message again/, note);
});

test('a stream that ends without finish_reason is a restart, not a mystery', () => {
  const note = explainProviderError('OpenAI Chat stream ended without finish_reason', glia);
  assert.match(note, /Glia closed the connection before the answer finished/, note);
  assert.match(note, /send the message again/i, note);
});

test('a connection dropped mid-answer is said plainly', () => {
  const note = explainProviderError('read ECONNRESET', glia);
  assert.match(note, /connection to Glia at 127\.0\.0\.1:8080 dropped/, note);
});

test('a slow server is not called broken', () => {
  const note = explainProviderError('headers timed out after 300000ms', glia);
  assert.match(note, /did not answer in time/, note);
  assert.doesNotMatch(note, /not answering/, note);
});

test('a refusal from the provider names the one action', () => {
  const note = explainProviderError('This model is not available in your country', glia);
  assert.match(note, /Pick a different model for the Architect/, note);
});

test('a sentence nobody has seen gets no invented caption', () => {
  assert.equal(explainProviderError('Unexpected reasoning effort medium.'), null);
  assert.equal(explainProviderError(''), null);
});

test('without a provider name the sentence still stands', () => {
  const note = explainProviderError('ECONNREFUSED', {});
  assert.match(note, /The model server is not answering/, note);
});
