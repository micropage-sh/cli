'use strict';
/**
 * builds download: request body (includeData), output filename from the
 * server response, the post-download notes, and the --no-data flag wiring.
 */

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'micropage-cli-test-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

const { archiveRequestBody, archiveFilename, downloadNotes } = require('../src/commands/builds');

after(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const PRIVATE_NOTE = 'private-data/ contains personal data; upload only site/.';
const FORMS_NOTE =
  "Forms in this download aren't connected to a form service. Set forms_endpoint in [site] or see https://docs.micropage.sh/docs/guides/self-host-forms/.";

describe('archiveRequestBody', () => {
  test('stringifies ids and includes data when asked', () => {
    assert.deepEqual(archiveRequestBody(42, 7, true), { buildId: '42', projectId: '7', includeData: true });
  });

  test('sends includeData false for --no-data', () => {
    assert.deepEqual(archiveRequestBody(42, 7, false), { buildId: '42', projectId: '7', includeData: false });
  });

  test('only a strict true includes data', () => {
    assert.equal(archiveRequestBody(1, 1, 'yes').includeData, false);
    assert.equal(archiveRequestBody(1, 1, undefined).includeData, false);
  });
});

describe('archiveFilename', () => {
  test('uses the filename the server returned', () => {
    assert.equal(archiveFilename({ filename: 'build-v12.zip' }, 3), 'build-v12.zip');
  });

  test('falls back to build-v<N>.zip without a filename', () => {
    assert.equal(archiveFilename({ archive_url: 'https://x' }, 3), 'build-v3.zip');
    assert.equal(archiveFilename(null, 3), 'build-v3.zip');
    assert.equal(archiveFilename({ filename: 12 }, 3), 'build-v3.zip');
  });

  test('rejects filenames that could escape the current directory', () => {
    for (const bad of ['../evil.zip', '/etc/passwd.zip', 'a/b.zip', '..\\x.zip', '.hidden.zip', 'site.tar', '']) {
      assert.equal(archiveFilename({ filename: bad }, 5), 'build-v5.zip', bad);
    }
  });
});

describe('downloadNotes', () => {
  test('private-data note when the response includes data', () => {
    assert.deepEqual(downloadNotes({ includes_data: true, forms: { count: 0, endpoint: false } }), [PRIVATE_NOTE]);
  });

  test('no private-data note when data was left out', () => {
    assert.deepEqual(downloadNotes({ includes_data: false }), []);
  });

  test('forms note when forms exist without an endpoint', () => {
    assert.deepEqual(downloadNotes({ includes_data: false, forms: { count: 2, endpoint: false } }), [FORMS_NOTE]);
  });

  test('no forms note when an endpoint is set', () => {
    assert.deepEqual(downloadNotes({ includes_data: false, forms: { count: 2, endpoint: true } }), []);
  });

  test('both notes, private-data first', () => {
    assert.deepEqual(downloadNotes({ includes_data: true, forms: { count: 1, endpoint: false } }), [
      PRIVATE_NOTE,
      FORMS_NOTE,
    ]);
  });

  test('older servers without forms or includes_data produce no notes', () => {
    assert.deepEqual(downloadNotes({ already_ready: true, archive_url: 'https://x' }), []);
    assert.deepEqual(downloadNotes(null), []);
  });
});

describe('builds download --no-data', () => {
  test('is listed in the command help', () => {
    const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'src', 'index.js'), 'builds', 'download', '--help'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
    });
    assert.match(out, /--no-data/);
  });
});
