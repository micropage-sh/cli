'use strict';
/**
 * Failed /parse and /check responses become one readable line: the server's
 * JSON `error` sentence, the Retry-After wait on a 429, and never an HTML page.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { parserError, parserErrorMessage } = require('../src/parser-error');

const NGINX_413 = '<html>\r\n<head><title>413 Request Entity Too Large</title></head>\r\n<body>\r\n<center><h1>413 Request Entity Too Large</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n';

function response(status, body, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
}

describe('parserError', () => {
  test('413 HTML body from nginx -> status line, no HTML', async () => {
    const err = await parserError(response(413, NGINX_413, { 'Content-Type': 'text/html' }));
    assert.equal(err.message, 'Parser error (HTTP 413)');
    assert.equal(err.status, 413);
  });

  test('422 JSON -> the server sentence as is', async () => {
    const err = await parserError(response(422, { error: 'This page has 21 forms; the limit is 20 per page.' }));
    assert.equal(err.message, 'This page has 21 forms; the limit is 20 per page.');
    assert.equal(err.status, 422);
  });

  test('429 with Retry-After appends the wait', async () => {
    const err = await parserError(response(429, { error: 'Too many requests.' }, { 'Retry-After': '12' }));
    assert.equal(err.message, 'Too many requests. Try again in 12 seconds.');
    assert.equal(err.status, 429);
  });

  test('429 whose message already gives the wait is not repeated', async () => {
    const err = await parserError(response(429, { error: 'Too many requests. Try again in 7 seconds.' }, { 'Retry-After': '7' }));
    assert.equal(err.message, 'Too many requests. Try again in 7 seconds.');
  });

  test('429 non-JSON with Retry-After still gives the wait', async () => {
    const err = await parserError(response(429, '<html>slow down</html>', { 'Retry-After': '1' }));
    assert.equal(err.message, 'Parser error (HTTP 429). Try again in 1 second.');
  });

  test('503 JSON -> the server sentence', async () => {
    const err = await parserError(response(503, { error: 'The database is unavailable. Try again in a moment.' }));
    assert.equal(err.message, 'The database is unavailable. Try again in a moment.');
    assert.equal(err.status, 503);
  });

  test('502 HTML from a deploy -> status line', async () => {
    const err = await parserError(response(502, '<html><body>Bad Gateway</body></html>'));
    assert.equal(err.message, 'Parser error (HTTP 502)');
  });
});

describe('parserErrorMessage', () => {
  test('JSON without a usable error field falls back to the status line', () => {
    assert.equal(parserErrorMessage(400, JSON.stringify({ message: 'x' })), 'Parser error (HTTP 400)');
    assert.equal(parserErrorMessage(400, JSON.stringify({ error: '  ' })), 'Parser error (HTTP 400)');
    assert.equal(parserErrorMessage(400, ''), 'Parser error (HTTP 400)');
  });

  test('a non-numeric Retry-After is ignored', () => {
    assert.equal(parserErrorMessage(429, JSON.stringify({ error: 'Too many requests.' }), 'soon'), 'Too many requests.');
  });

  test('Retry-After only matters on a 429', () => {
    assert.equal(parserErrorMessage(503, JSON.stringify({ error: 'Busy.' }), '5'), 'Busy.');
  });
});
