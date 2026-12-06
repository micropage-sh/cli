'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const {
  db,
  fn,
  handleAuthError,
  getValidAccessToken,
  getMaxDeployEventIdForBuild,
  streamDeployEventsUntilDone,
  uploadAssetsWithToken,
} = require('../supabase');
const { getProjectConfig, setProjectConfig } = require('../auth');
const { readPageFilesWithMap, readLlmsTxtFromDir } = require('../parser');
const {
  splitParseResponse,
  reportDiagnostics,
  strictFailureMessage,
  errorFailures,
  publishBlockedMessage,
  reportPublishRefusal,
} = require('../diagnostics');
const { BUILD_COMPILER_URL, projectUrl } = require('../config');
const { parserError } = require('../parser-error');
const { formatTable, formatDate } = require('../utils');
const {
  UNCONFIRMED_HASH,
  pageHash,
  classifyPush,
  refusalLines,
  fetchActiveBuild,
  loadPageSync,
  trySavePageSync,
} = require('../page-sync');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** CLI build version args: `16`, `v16`, ` v16 ` → build number; undefined if omitted. */
function parseOptionalBuildNumber(version) {
  if (version === undefined || version === null) return undefined;
  if (typeof version === 'number') {
    if (!Number.isFinite(version)) {
      console.error('Invalid build version. Use a number or vN (e.g. 16 or v16).');
      process.exit(1);
    }
    return version;
  }
  const s = String(version).trim();
  if (s === '') return undefined;
  const n = Number(s.replace(/^v\s*/i, ''));
  if (!Number.isFinite(n)) {
    console.error('Invalid build version. Use a number or vN (e.g. 16 or v16).');
    process.exit(1);
  }
  return n;
}

async function parseContent(rawContent, projectId, buildId) {
  const accessToken = await getValidAccessToken();

  const res = await fetch(`${BUILD_COMPILER_URL}/parse`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      text: rawContent,
      project_id: projectId,
      build_id: buildId || null,
      version: '2',
      diagnostics: true,
    }),
  });
  if (!res.ok) throw await parserError(res);
  return splitParseResponse(await res.json());
}

function requireProjectConfig(cwd) {
  const config = getProjectConfig(cwd);
  if (!config?.projectId) {
    console.error('Not in a project folder. Run from a folder with .micropage/project.json');
    process.exit(1);
  }
  return config;
}

async function setActiveBuildId(projectId, buildId) {
  await db.from('projects').eq('id', projectId).update({ active_build_id: buildId });
}

// Remove a draft row created for a push that then failed, so a failed push
// leaves no empty build behind. Best-effort: the push has already failed.
async function discardBuild(buildId) {
  try {
    await fn.invoke('delete-build', { build_id: buildId });
  } catch (err) {
    console.error(`Could not remove the empty draft build (id ${buildId}): ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// build list
// ---------------------------------------------------------------------------

async function list(options = {}) {
  const cwd = process.cwd();
  const config = requireProjectConfig(cwd);

  let builds;
  try {
    builds = await db
      .from('builds')
      .select('id,number,status,updated_at,failure_reason,archive_url,archive_size_bytes')
      .eq('project_id', config.projectId)
      .order('number', 'desc')
      .get();
  } catch (err) {
    handleAuthError(err);
    console.error('Failed to list builds:', err.message);
    process.exit(1);
  }

  if (!Array.isArray(builds) || builds.length === 0) {
    console.log('No builds for this project.');
    return;
  }

  if (options.json) {
    console.log(JSON.stringify(builds, null, 2));
    return;
  }

  const rows = builds.map((b) => [
    `v${b.number}`,
    b.status,
    formatDate(b.updated_at),
    b.failure_reason ? b.failure_reason.slice(0, 40) : '',
  ]);
  formatTable(rows, ['Version', 'Status', 'Updated', 'Failure reason']);
}

// ---------------------------------------------------------------------------
// push  (merge local files → update/create draft build)
// ---------------------------------------------------------------------------

async function push(options = {}) {
  const cwd = process.cwd();
  const config = requireProjectConfig(cwd);

  let rawContent;
  let lineMap;
  try {
    lineMap = readPageFilesWithMap(cwd);
    rawContent = lineMap.text;
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  if (!rawContent.trim()) {
    console.error('No content found in .page files.');
    process.exit(1);
  }

  // Checked before any upload or insert so a refusal leaves nothing behind.
  // expectedRevision is what save_page checks the page is still at.
  const force = !!options.force;
  let expectedRevision = null;
  let checkedSourceHash = null;
  let baseline = null;
  if (!force) {
    let active;
    try {
      active = await fetchActiveBuild(db, config.projectId);
    } catch (err) {
      handleAuthError(err);
      console.error(`Could not check the remote page: ${err.message}. Nothing was pushed.`);
      process.exit(1);
    }
    if (active.pageRevision == null) {
      console.error('Could not check the remote page: the server did not report a page revision. Nothing was pushed.');
      process.exit(1);
    }
    expectedRevision = active.pageRevision;
    checkedSourceHash = active.build ? pageHash(active.build.raw_content) : null;
    baseline = loadPageSync(cwd, config.projectId);
    const verdict = classifyPush({
      localText: rawContent,
      remote: active.build,
      baseline,
      configBuildId: config.buildId,
    });
    if (!verdict.proceed) {
      const command = options.commandName || 'micropage push';
      for (const line of refusalLines({ state: verdict.state, remote: active.build, localText: rawContent, map: lineMap, command })) {
        console.error(line);
      }
      process.exit(1);
    }
    if (verdict.note) console.log(verdict.note);
  }

  // Upload new files in assets/ to project Files before parsing,
  // so `img: <- name` lookups can resolve against just-uploaded files.
  try {
    const accessToken = await getValidAccessToken();
    const uploaded = await uploadAssetsWithToken(
      accessToken,
      config.projectId,
      cwd,
      (filename) => console.log(`Uploaded asset: ${filename}`),
    );
    if (uploaded > 0) console.log(`Uploaded ${uploaded} asset(s).`);
  } catch (err) {
    handleAuthError(err);
    console.error('Asset upload failed:', err.message);
    process.exit(1);
  }

  // Pick the target build before parsing so the parser stamps that build's own
  // id into json_content: reuse a draft/failed build, otherwise create a new
  // draft row now and fill in json_content after the parse.
  let existingBuild = null;
  if (config.buildId) {
    try {
      existingBuild = await db.from('builds').select('id,number,status').eq('id', config.buildId).single();
    } catch {
      // build not found – will create new
    }
  }

  const isDraft = existingBuild && (existingBuild.status === 'draft' || existingBuild.status === 'failed');

  let build;
  if (isDraft) {
    build = existingBuild;
  } else {
    try {
      const results = await db.from('builds').insert({
        project_id: config.projectId,
        raw_content: rawContent,
        status: 'draft',
        parser_version: '2',
      });
      build = Array.isArray(results) ? results[0] : results;
    } catch (err) {
      handleAuthError(err);
      console.error('Push failed:', err.message);
      process.exit(1);
    }
    if (!build?.id) {
      console.error('Push failed: the new build was not returned by the server.');
      process.exit(1);
    }
  }

  // Parse content via parser API
  console.log('Parsing content…');
  let jsonContent;
  let diagnostics;
  try {
    ({ json: jsonContent, diagnostics } = await parseContent(rawContent, config.projectId, build.id));
  } catch (err) {
    console.error('Parse failed:', err.message);
    if (!isDraft) await discardBuild(build.id);
    process.exit(1);
  }

  const failures = reportDiagnostics(diagnostics, lineMap, { strict: !!options.strict });
  if (failures.length > 0) {
    console.error(strictFailureMessage(failures));
    if (!isDraft) await discardBuild(build.id);
    process.exit(1);
  }

  const llmsTxt = readLlmsTxtFromDir(cwd);
  if (llmsTxt != null) {
    jsonContent.site = jsonContent.site || {};
    jsonContent.site.llms_txt = llmsTxt;
    console.log(`Including llms.txt (${Buffer.byteLength(llmsTxt, 'utf8')} bytes).`);
  }

  const recordSync = (sourceHash) => trySavePageSync(cwd, {
    projectId: config.projectId,
    buildId: build.id,
    sourceHash,
    localHash: pageHash(rawContent),
  });

  // Nothing was saved and the remote has moved past what the guard read.
  // Record that remote as checked, but pair it with a local hash only when
  // the local files are known to match it; otherwise the next run would call
  // these unsynced files unchanged ("behind") and suggest a pull over them.
  function recordConflictBaseline() {
    if (force) return;
    const localHash = pageHash(rawContent);
    let syncedLocal = null;
    if (checkedSourceHash === localHash) syncedLocal = localHash;
    else if (baseline && baseline.sourceHash === checkedSourceHash) syncedLocal = baseline.localHash;
    trySavePageSync(cwd, {
      projectId: config.projectId,
      buildId: baseline?.buildId ?? config.buildId ?? null,
      sourceHash: checkedSourceHash,
      localHash: syncedLocal,
    });
  }

  // One transaction writes the content and makes the build active, provided
  // the page is still at the revision the guard read (any revision with --force).
  let saved;
  try {
    saved = await db.rpc('save_page', {
      p_project_id: config.projectId,
      p_build_id: build.id,
      p_raw_content: rawContent,
      p_json_content: jsonContent,
      p_expected_revision: force ? null : expectedRevision,
    });
  } catch (err) {
    const reason = err.data && typeof err.data === 'object' ? err.data.message : null;
    if (err.status === 409 && reason === 'page_revision_conflict') {
      if (!isDraft) await discardBuild(build.id);
      recordConflictBaseline();
      console.error('Not pushed: the page changed remotely during this push. Run the command again to see what changed.');
      process.exit(1);
    }
    if (err.status === 409 && reason === 'build_not_editable') {
      if (!isDraft) await discardBuild(build.id);
      console.error(`Not pushed: build v${build.number} started publishing during this push, so nothing was saved. Run the command again to push to a new draft.`);
      process.exit(1);
    }
    // Any other answer from PostgREST means the transaction rolled back.
    if (err.status >= 400 && err.status < 500) {
      if (!isDraft && reason !== 'build_not_found') await discardBuild(build.id);
      handleAuthError(err);
      if (err.status === 404 && err.data?.code === 'PGRST202') {
        console.error('Push failed: the server does not have the save_page function this CLI version needs. Nothing was saved.');
      } else if (err.status === 404 && reason === 'build_not_found') {
        console.error('Push failed: the build was deleted while pushing. Nothing was saved. Run the command again.');
      } else if (err.status === 404 && reason === 'project_not_found') {
        console.error('Push failed: the project was not found. Nothing was saved.');
      } else {
        console.error('Push failed:', err.message);
      }
      process.exit(1);
    }
    if (!isDraft) console.log(`Created build v${build.number}.`);
    setProjectConfig(cwd, { ...config, buildId: build.id });
    // Whether the save landed is unknown: record the remote as the guard saw
    // it, so a retry reads as unchanged (it failed) or same (it landed).
    // With --force the remote was never read, so the old record stays.
    if (!force) recordSync(checkedSourceHash);
    handleAuthError(err);
    console.error('Push failed:', err.message);
    process.exit(1);
  }

  if (saved && typeof saved === 'object') {
    build = {
      ...build,
      id: saved.build_id ?? build.id,
      number: saved.build_number ?? build.number,
      status: saved.build_status ?? build.status,
    };
  }
  console.log(`${isDraft ? 'Updated' : 'Created'} build v${build.number}.`);
  setProjectConfig(cwd, { ...config, buildId: build.id });
  recordSync(pageHash(rawContent));

  return { build, diagnostics, lineMap };
}

// ---------------------------------------------------------------------------
// publish  (push if needed, then trigger publish)
// ---------------------------------------------------------------------------

async function publish(options = {}) {
  const cwd = process.cwd();
  const config = requireProjectConfig(cwd);

  // Always push first to upload latest local content
  let pushed = null;
  if (!options.noPush) {
    console.log('Pushing local content…');
    pushed = await push({ ...options, skipPublish: true, commandName: 'micropage publish' });
  }

  // The server refuses a build whose page has errors; stop here so the errors
  // are reported against the local files rather than the merged page text.
  const errors = errorFailures(pushed?.diagnostics);
  if (errors.length > 0) {
    const number = pushed.build?.number;
    console.error(publishBlockedMessage(errors, number != null ? `Draft saved as build v${number}` : 'Draft saved'));
    process.exit(1);
  }

  // Re-read config after push (buildId may have changed)
  const updatedConfig = getProjectConfig(cwd);

  if (!updatedConfig.buildId) {
    console.error('No build ID found after push. Cannot publish.');
    process.exit(1);
  }

  // Fetch live project record to pick up custom_domain (not stored in local config).
  let customDomain = null;
  try {
    const proj = await db
      .from('projects')
      .select('custom_domain')
      .eq('id', updatedConfig.projectId)
      .single();
    customDomain = proj?.custom_domain || null;
  } catch {
    // best-effort; fall back to default domain
  }

  console.log('Publishing…');
  try {
    const eventCursor = await getMaxDeployEventIdForBuild(updatedConfig.buildId);
    await fn.invoke('publish-build', {
      buildId: updatedConfig.buildId,
      projectId: updatedConfig.projectId,
    });
    console.log('Publish triggered. The build will be deployed in a few moments.');
    const viewUrl = projectUrl(updatedConfig.domain, customDomain);
    if (viewUrl) console.log(`View at: ${viewUrl}`);
    if (options.watch) {
      console.log('');
      console.log('Build / deploy events:');
      try {
        const accessToken = await getValidAccessToken();
        const { terminalEvent } = await streamDeployEventsUntilDone(
          accessToken,
          updatedConfig.projectId,
          updatedConfig.buildId,
          { afterId: eventCursor },
        );
        if (terminalEvent?.event_type === 'build.failed') {
          const msg =
            (terminalEvent.payload && (terminalEvent.payload.error || terminalEvent.payload.message)) ||
            'Build failed';
          console.error(msg);
          process.exit(1);
        }
      } catch (streamErr) {
        console.error('Event stream failed:', streamErr.message);
        process.exit(1);
      }
    }
  } catch (err) {
    handleAuthError(err);
    if (reportPublishRefusal(err, { map: pushed?.lineMap })) process.exit(1);
    console.error('Publish failed:', err.message);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// build redeploy  (set active build + republish that snapshot, no new row)
// ---------------------------------------------------------------------------

async function redeploy(versionArg, options = {}) {
  const cwd = process.cwd();
  const config = requireProjectConfig(cwd);
  const buildNumber = parseOptionalBuildNumber(versionArg);

  // Find the build by number
  let sourceBuild;
  try {
    if (buildNumber !== undefined) {
      sourceBuild = await db
        .from('builds')
        .select('id,number,status,raw_content')
        .eq('project_id', config.projectId)
        .eq('number', buildNumber)
        .single();
    } else {
      // Default: use current build
      if (!config.buildId) {
        console.error('No build number specified and no current build ID found.');
        process.exit(1);
      }
      sourceBuild = await db
        .from('builds')
        .select('id,number,status,raw_content')
        .eq('id', config.buildId)
        .single();
    }
  } catch (err) {
    handleAuthError(err);
    console.error('Failed to find build:', err.message);
    process.exit(1);
  }

  if (!sourceBuild) {
    console.error('Build not found.');
    process.exit(1);
  }

  // Remembered so a refused publish can put the active build back.
  let previousActiveBuildId;
  try {
    const proj = await db.from('projects').select('active_build_id').eq('id', config.projectId).single();
    previousActiveBuildId = proj?.active_build_id ?? null;
  } catch (err) {
    handleAuthError(err);
    console.error('Failed to read the project:', err.message);
    process.exit(1);
  }

  console.log(`Republishing v${sourceBuild.number} (setting active build)…`);

  try {
    await setActiveBuildId(config.projectId, sourceBuild.id);
  } catch (err) {
    handleAuthError(err);
    console.error('Failed to set active build:', err.message);
    process.exit(1);
  }

  setProjectConfig(cwd, { ...config, buildId: sourceBuild.id });

  try {
    await fn.invoke('publish-build', {
      buildId: sourceBuild.id,
      projectId: config.projectId,
    });
    console.log(`Publish triggered for v${sourceBuild.number}.`);
    // Unless the local files already hold the redeployed page, an unconfirmed
    // source makes the next push from them read as "behind".
    let localHash = null;
    try {
      localHash = pageHash(readPageFilesWithMap(cwd).text);
    } catch {
      // no .page files: nothing local to compare
    }
    const matches = localHash !== null && sourceBuild.raw_content != null
      && pageHash(sourceBuild.raw_content) === localHash;
    trySavePageSync(cwd, {
      projectId: config.projectId,
      buildId: sourceBuild.id,
      sourceHash: matches ? localHash : UNCONFIRMED_HASH,
      localHash,
    });
    if (!matches) {
      console.log('Your local files are unchanged; run "micropage projects pull" before editing this version.');
    }
  } catch (err) {
    handleAuthError(err);
    if (reportPublishRefusal(err)) {
      // Nothing was published, so the refused build must not stay active.
      setProjectConfig(cwd, config);
      if (String(previousActiveBuildId) !== String(sourceBuild.id)) {
        try {
          await setActiveBuildId(config.projectId, previousActiveBuildId);
        } catch (restoreErr) {
          console.error(
            `Could not restore the previous active build (id ${previousActiveBuildId ?? 'none'}): ${restoreErr.message}. `
            + `Build v${sourceBuild.number} is still the active build, though it was not published.`,
          );
        }
      }
      process.exit(1);
    }
    console.error('Publish failed:', err.message);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// build download
// ---------------------------------------------------------------------------

async function download(versionArg, options = {}) {
  const cwd = process.cwd();
  const config = requireProjectConfig(cwd);
  const buildNumber = parseOptionalBuildNumber(versionArg);

  let build;
  try {
    if (buildNumber !== undefined) {
      build = await db
        .from('builds')
        .select('id,number,status,archive_url,project_id')
        .eq('project_id', config.projectId)
        .eq('number', buildNumber)
        .single();
    } else {
      // Download latest deployed build
      const builds = await db
        .from('builds')
        .select('id,number,status,archive_url,project_id')
        .eq('project_id', config.projectId)
        .eq('status', 'deployed')
        .order('number', 'desc')
        .limit(1)
        .get();
      build = builds?.[0] || null;
    }
  } catch (err) {
    handleAuthError(err);
    console.error('Failed to find build:', err.message);
    process.exit(1);
  }

  if (!build) {
    console.error('No matching build found.');
    process.exit(1);
  }

  if (build.status !== 'deployed') {
    console.error(`Build v${build.number} is not deployed; archives are only available for deployed builds.`);
    process.exit(1);
  }

  const projectIdForArchive = build.project_id != null ? build.project_id : config.projectId;
  const archiveEventCursor = await getMaxDeployEventIdForBuild(build.id);
  const includeData = options.data !== false;

  const requestArchive = async () => {
    try {
      return await fn.invoke(
        'request-build-archive',
        archiveRequestBody(build.id, projectIdForArchive, includeData),
      );
    } catch (err) {
      handleAuthError(err);
      console.error('Failed to invoke request-build-archive:', err.message);
      process.exit(1);
    }
  };

  // Stored archive URLs (builds table, archive.completed payload) can be expired;
  // only a fresh request-build-archive response carries a link that is valid now.
  let downloadLink = null;
  let archiveReady = false;
  let readyResponse = null;
  const data = await requestArchive();
  if (data?.already_ready && data.archive_url) {
    downloadLink = data.archive_url;
    readyResponse = data;
  } else if (data?.queued || data?.pending) {
    console.log('Archive generation queued — streaming progress (zip may take several minutes)…');
    try {
      const accessToken = await getValidAccessToken();
      const { terminalEvent } = await streamDeployEventsUntilDone(
        accessToken,
        projectIdForArchive,
        build.id,
        { afterId: archiveEventCursor, followSuperseded: false },
      );
      if (terminalEvent?.event_type === 'archive.failed') {
        const msg =
          (terminalEvent.payload && (terminalEvent.payload.error || terminalEvent.payload.message)) ||
          'Archive generation failed';
        console.error(msg);
        process.exit(1);
      }
      if (terminalEvent?.event_type === 'archive.completed') {
        archiveReady = true;
      }
    } catch (streamErr) {
      handleAuthError(streamErr);
      console.error('Event stream failed:', streamErr.message);
      process.exit(1);
    }
  } else {
    console.warn('Archive response did not include ready/queued/pending; polling builds table.');
  }

  if (!downloadLink) {
    // Poll builds table until archive_url is populated or timeout.
    const started = Date.now();
    const timeoutMs = 2 * 60 * 1000; // 2 minutes
    const pollIntervalMs = 5000;
    while (!archiveReady && Date.now() - started < timeoutMs) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      const rows = await db
        .from('builds')
        .select('id,number,status,archive_url')
        .eq('id', build.id)
        .get();
      const refreshed = rows?.[0];
      if (!refreshed) {
        console.error('Build disappeared while waiting for archive.');
        process.exit(1);
      }
      if (refreshed.status !== 'deployed') {
        console.error(`Build changed status to ${refreshed.status} while waiting for archive; aborting.`);
        process.exit(1);
      }
      build = refreshed;
      if (refreshed.archive_url) archiveReady = true;
    }

    if (!archiveReady) {
      console.error('Timed out waiting for archive to become available.');
      process.exit(1);
    }

    const ready = await requestArchive();
    if (!(ready?.already_ready && ready.archive_url)) {
      console.error('Archive is ready but no download link was returned. Run the command again.');
      process.exit(1);
    }
    downloadLink = ready.archive_url;
    readyResponse = ready;
  }

  const outFile = options.output || path.join(cwd, archiveFilename(readyResponse, build.number));
  console.log(`Downloading build v${build.number} → ${outFile}`);

  try {
    await downloadUrl(downloadLink, outFile);
  } catch (err) {
    console.error(`${err.message}. Run the command again; if it keeps failing, contact support.`);
    process.exit(1);
  }
  console.log('Download complete.');
  for (const note of downloadNotes(readyResponse)) console.log(note);
}

const SELF_HOST_FORMS_DOCS_URL = 'https://docs.micropage.sh/docs/guides/self-host-forms/';

function archiveRequestBody(buildId, projectId, includeData) {
  return {
    buildId: String(buildId),
    projectId: String(projectId),
    includeData: includeData === true,
  };
}

// The filename comes from the server; keep only a plain .zip basename so it
// can never place the file outside the current directory.
function archiveFilename(response, buildNumber) {
  const fallback = `build-v${buildNumber}.zip`;
  const name = response && typeof response.filename === 'string' ? response.filename : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.zip$/.test(name)) return fallback;
  return name;
}

// Notes reflect what the server actually returned, so an older edge function
// that ignores includeData doesn't produce a misleading private-data note.
function downloadNotes(response) {
  const notes = [];
  if (response?.includes_data === true) {
    notes.push('private-data/ contains personal data; upload only site/.');
  }
  const forms = response?.forms;
  if (forms && Number(forms.count) > 0 && !forms.endpoint) {
    notes.push(
      `Forms in this download aren't connected to a form service. Set forms_endpoint in [site] or see ${SELF_HOST_FORMS_DOCS_URL}.`,
    );
  }
  return notes;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/**
 * Streams `url` to `dest`. The file is only created once a 200 arrives, and is
 * removed if the transfer fails, so a failed download never leaves a stub file.
 */
function downloadUrl(url, dest, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let file = null;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        fs.rm(dest, { force: true }, () => reject(err));
      };
      if (file) {
        file.destroy();
        file.once('close', cleanup);
        if (file.closed) cleanup();
      } else {
        reject(err);
      }
    };

    const proto = url.startsWith('https') ? https : http;
    const req = proto.get(url, (res) => {
      if (REDIRECT_STATUSES.has(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          fail(new Error('Download failed: too many redirects'));
          return;
        }
        settled = true;
        const next = new URL(res.headers.location, url).toString();
        downloadUrl(next, dest, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        fail(new Error(`Download failed: HTTP ${res.statusCode}`));
        return;
      }
      file = fs.createWriteStream(dest);
      file.on('error', (err) => {
        res.destroy();
        fail(new Error(`Download failed: ${err.message}`));
      });
      res.on('error', (err) => fail(new Error(`Download failed: ${err.message}`)));
      res.on('aborted', () => fail(new Error('Download failed: connection closed early')));
      res.on('end', () => {
        if (!res.complete) fail(new Error('Download failed: connection closed early'));
      });
      file.on('finish', () => {
        if (settled) return;
        if (!res.complete) {
          fail(new Error('Download failed: connection closed early'));
          return;
        }
        settled = true;
        file.close(() => resolve());
      });
      res.pipe(file);
    });
    req.on('error', (err) => fail(new Error(`Download failed: ${err.message}`)));
  });
}

module.exports = {
  list,
  push,
  publish,
  redeploy,
  download,
  downloadUrl,
  archiveRequestBody,
  archiveFilename,
  downloadNotes,
};
