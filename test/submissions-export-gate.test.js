'use strict';
/**
 * `submissions export` is gated client-side for the free plan, mirroring the
 * editor. Uses a fetch stub routed by URL; no network.
 */

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// auth.js resolves the config dir from HOME at load time, so point it at a
// throwaway dir holding a non-expired session (without a cached user, so the
// gate has to resolve the user id itself) before requiring anything.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'micropage-cli-export-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

function fakeJwt(expSecondsFromNow) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })}.sig`;
}

fs.mkdirSync(path.join(tmpHome, '.micropage'), { recursive: true });
fs.writeFileSync(
  path.join(tmpHome, '.micropage', 'config.json'),
  JSON.stringify({ access_token: fakeJwt(3600), refresh_token: 'r' }),
);

const projectDir = path.join(tmpHome, 'site');
fs.mkdirSync(path.join(projectDir, '.micropage'), { recursive: true });
fs.writeFileSync(
  path.join(projectDir, '.micropage', 'project.json'),
  JSON.stringify({ projectId: 42, domain: 'site', name: 'site' }),
);

const { exportSubmissions, EXPORT_PLAN_MESSAGE } = require('../src/commands/submissions');

const realFetch = global.fetch;
const realExit = process.exit;
const realError = console.error;
const realLog = console.log;
const realCwd = process.cwd();

let calls;
let exitCode;
let errors;
let logs;

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch({ planTier, customersStatus = 200 }) {
  global.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/auth/v1/user')) return json(200, { id: 'user-1', email: 'a@example.com' });
    if (u.includes('/rest/v1/customers')) {
      if (customersStatus !== 200) return json(customersStatus, { message: 'boom' });
      return json(200, planTier ? [{ plan_tier: planTier }] : []);
    }
    if (u.includes('/rest/v1/form_submissions')) return json(200, []);
    return json(404, { message: `unexpected ${u}` });
  };
}

before(() => {
  process.chdir(projectDir);
});

after(() => {
  process.chdir(realCwd);
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

beforeEach(() => {
  calls = [];
  exitCode = undefined;
  errors = [];
  logs = [];
  process.exit = (code) => {
    exitCode = code;
    throw new Error('__exit__');
  };
  console.error = (...args) => errors.push(args.join(' '));
  console.log = (...args) => logs.push(args.join(' '));
});

afterEach(() => {
  global.fetch = realFetch;
  process.exit = realExit;
  console.error = realError;
  console.log = realLog;
});

function submissionsRequests() {
  return calls.filter((u) => u.includes('/rest/v1/form_submissions'));
}

function exportedFiles() {
  return fs.readdirSync(projectDir).filter((f) => f.startsWith('submissions'));
}

describe('submissions export plan gate', () => {
  for (const [label, planTier] of [['free row', 'free'], ['no customers row', null]]) {
    test(`${label}: refuses with the Pro message and exits 1`, async () => {
      stubFetch({ planTier });
      await assert.rejects(exportSubmissions({}), /__exit__/);
      assert.equal(exitCode, 1);
      assert.deepEqual(errors, [EXPORT_PLAN_MESSAGE]);
      assert.equal(
        EXPORT_PLAN_MESSAGE,
        'Exporting submissions needs the Pro plan. Upgrade at https://micropage.sh/pricing',
      );
      assert.equal(submissionsRequests().length, 0);
      assert.deepEqual(exportedFiles(), []);
    });
  }

  test('free plan is refused for --format json too', async () => {
    stubFetch({ planTier: 'free' });
    await assert.rejects(exportSubmissions({ format: 'json' }), /__exit__/);
    assert.equal(exitCode, 1);
    assert.equal(submissionsRequests().length, 0);
  });

  test('resolves the user id when the session has no cached user', async () => {
    stubFetch({ planTier: 'free' });
    await assert.rejects(exportSubmissions({}), /__exit__/);
    const customers = calls.find((u) => u.includes('/rest/v1/customers'));
    assert.ok(calls.some((u) => u.includes('/auth/v1/user')));
    assert.match(customers, /user_id=eq\.user-1/);
  });

  for (const planTier of ['pro', 'pro_plus']) {
    test(`${planTier}: passes the gate and fetches submissions`, async () => {
      stubFetch({ planTier });
      await exportSubmissions({});
      assert.equal(exitCode, undefined);
      assert.deepEqual(errors, []);
      assert.equal(submissionsRequests().length, 1);
      assert.match(submissionsRequests()[0], /project_id=eq\.42/);
      assert.deepEqual(logs, ['No form submissions to export.']);
    });
  }

  test('failed plan lookup does not print the upsell', async () => {
    stubFetch({ planTier: 'pro', customersStatus: 500 });
    await assert.rejects(exportSubmissions({}), /__exit__/);
    assert.equal(exitCode, 1);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Could not check your plan/);
    assert.equal(submissionsRequests().length, 0);
  });
});
