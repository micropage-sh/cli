#!/usr/bin/env node
'use strict';

const { Command } = require('commander');
const { version } = require('../package.json');

const login = require('./commands/login');
const logout = require('./commands/logout');
const whoami = require('./commands/whoami');
const projects = require('./commands/projects');
const builds = require('./commands/builds');
const submissions = require('./commands/submissions');
const forms = require('./commands/forms');
const files = require('./commands/files');
const links = require('./commands/links');
const posts = require('./commands/posts');
const checks = require('./commands/check');

const program = new Command();

program
  .name('micropage')
  .description('Micropage CLI: keep your .page files in git and publish static sites from the terminal')
  .version(version);

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

program
  .command('login')
  .description('Authenticate via the browser')
  .option('-f, --force', 'Re-authenticate even if already logged in')
  .action((opts) => login.run(opts));

program
  .command('logout')
  .description('Clear the stored session')
  .action(() => logout.run());

program
  .command('whoami')
  .description('Show the currently logged-in user and subscription')
  .action(() => whoami.run());

// ---------------------------------------------------------------------------
// Projects  (micropage projects <subcommand>)
// ---------------------------------------------------------------------------

const projectCmd = program.command('projects').description('Manage projects');

projectCmd
  .command('list')
  .description('List your projects')
  .option('--json', 'Output as JSON')
  .action((opts) => projects.list(opts));

projectCmd
  .command('show [uuidOrDomain]')
  .description('Show project details including latest build info (UUID or domain; omit from a project folder)')
  .option('--json', 'Output as JSON')
  .action((uuidOrDomain, opts) => projects.show(uuidOrDomain, opts));

projectCmd
  .command('create <name>')
  .description('Create a new project and init local folder')
  .option(
    '-d, --domain <domain>',
    'Choose the project slug, which sets its address <domain>.micropage.live (default: server generates name-slug + 6 hex, max 58 chars)',
  )
  .action((name, opts) => projects.create(name, opts));

projectCmd
  .command('fetch <uuidOrDomain>')
  .description('Fetch an existing project by UUID or domain, init local folder')
  .action((ref) => projects.fetch(ref));

projectCmd
  .command('pull')
  .description('Pull the active build raw content → local landing.page')
  .action(() => projects.pull());

projectCmd
  .command('delete')
  .description('Delete project (remote + local .micropage/)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .action((opts) => projects.deleteProject(opts));

projectCmd
  .command('publish')
  .description('Push local content and publish it live — alias for `micropage publish`')
  .option('-w, --watch', 'Stream build/deploy events after triggering publish')
  .option('--strict', 'Fail when the parser reports errors or warnings; hints never fail')
  .option('-f, --force', 'Push even when the remote page changed since this folder last synced (overwrites it)')
  .action((opts) => builds.publish(opts));

projectCmd
  .command('deploy [projectUuid] [token]')
  .description(
    'CI publish using a deploy token (Pro+). No login required. ' +
    'projectUuid is optional when run from a project directory (reads from .micropage/project.json). ' +
    'Without --build: reads .page files in the current directory, creates a build, and publishes. ' +
    'With --build <id>: publishes an existing build by id.',
  )
  .option('-b, --build <id>', 'Publish a specific existing build id instead of creating one from .page files')
  .option('-w, --watch', 'Stream build/deploy events until finished or failed')
  .option(
    '--exchange-ttl <seconds>',
    'Exchanged access JWT lifetime in seconds (60–3600; omit for server default)',
    (v) => parseInt(String(v), 10),
  )
  .option(
    '--watch-with-deploy-token',
    'Use the deploy token for the event stream instead of the exchanged JWT',
  )
  .option('--strict', 'Fail when the parser reports errors or warnings; hints never fail')
  .action((projectUuid, token, opts) => {
    // If only one positional arg was given, it is the token; read UUID from project config.
    if (token === undefined) {
      return projects.deploy(null, projectUuid, opts);
    }
    return projects.deploy(projectUuid, token, opts);
  });

// ---------------------------------------------------------------------------
// Builds  (micropage builds <subcommand>)
// ---------------------------------------------------------------------------

const buildCmd = program.command('builds').description('Manage builds');

buildCmd
  .command('list')
  .description('List builds for the current project')
  .option('--json', 'Output as JSON')
  .action((opts) => builds.list(opts));

buildCmd
  .command('redeploy [version]')
  .description('Set active build to a version and republish (no new build row)')
  .action((version) => builds.redeploy(version));

buildCmd
  .command('download [version]')
  .description('Download a build archive (zip) locally')
  .option('-o, --output <file>', 'Output file path')
  .option('--no-data', 'Leave out form submissions and subscribers (private-data/)')
  .action((version, opts) => builds.download(version, opts));

// ---------------------------------------------------------------------------
// Top-level push / publish (most common workflow commands)
// ---------------------------------------------------------------------------

program
  .command('push')
  .description('Merge local .page files and save as a draft build')
  .option('--strict', 'Fail when the parser reports errors or warnings; hints never fail')
  .option('-f, --force', 'Push even when the remote page changed since this folder last synced (overwrites it)')
  .action((opts) => builds.push(opts));

program
  .command('publish')
  .description('Push local content and publish it live')
  .option('-w, --watch', 'Stream build/deploy events after triggering publish')
  .option('--strict', 'Fail when the parser reports errors or warnings; hints never fail')
  .option('-f, --force', 'Push even when the remote page changed since this folder last synced (overwrites it)')
  .action((opts) => builds.publish(opts));

// check and fix exit 1 only for problems found in the pages; anything
// unexpected means the command could not run, which is 2.
async function exitCodeOf(run) {
  try {
    process.exitCode = await run();
  } catch (err) {
    console.error(`micropage: ${err?.message || err}`);
    process.exitCode = 2;
  }
}

program
  .command('check [dir]')
  .description('Report problems in the local .page files without saving a build (exit 1 on errors, 2 if the check could not run)')
  .option('--strict', 'Also fail on warnings; hints never fail')
  .option('--json', 'Output diagnostics as JSON')
  .option('--diff', 'Print suggested fixes as a patch on stdout (diagnostics go to stderr)')
  .action((dir, opts) => exitCodeOf(() => checks.check(dir, opts)));

program
  .command('fix [dir]')
  .description('Check the local .page files and apply suggested fixes, asking about each one')
  .option('-y, --yes', 'Apply every suggested fix without asking')
  .action((dir, opts) => exitCodeOf(() => checks.fix(dir, opts)));

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

program
  .command('preview')
  .description('Open the project live URL in the browser')
  .action(() => links.preview());

program
  .command('copy-link')
  .description('Copy the project live URL to the clipboard')
  .action(() => links.copyLink());

program
  .command('open-pricing')
  .description('Open the pricing page in the browser')
  .action(() => links.openPricing());

// ---------------------------------------------------------------------------
// Files  (micropage files <subcommand>)
// ---------------------------------------------------------------------------

const filesCmd = program.command('files').description('Manage project files');

filesCmd
  .command('list')
  .description('List uploaded project files')
  .option('--json', 'Output as JSON')
  .action((opts) => files.list(opts));

filesCmd
  .command('url <filename>')
  .description('Get the URL for an uploaded file')
  .option('--copy', 'Copy the URL to clipboard')
  .action((filename, opts) => files.url(filename, opts));

filesCmd
  .command('sync')
  .description('Download all project files from storage into ./assets (mirrors remote list)')
  .option('-q, --quiet', 'No per-file output or summary (errors still print)')
  .action((opts) => files.sync(opts));

// ---------------------------------------------------------------------------
// Forms  (micropage forms <subcommand>)
// ---------------------------------------------------------------------------

const formCmd = program.command('forms').description('View forms for the current project');

formCmd
  .command('list')
  .description('List forms and their submission counts for the current project')
  .option('--json', 'Output as JSON')
  .action((opts) => forms.list(opts));

// ---------------------------------------------------------------------------
// Form submissions  (micropage submissions <subcommand>)
// ---------------------------------------------------------------------------

const subCmd = program.command('submissions').description('View form submissions');

subCmd
  .command('list')
  .description('List form submissions for the current project (spam excluded)')
  .option('--json', 'Output as JSON')
  .option('--spam', 'List only submissions flagged as spam')
  .action((opts) => submissions.list(opts));

subCmd
  .command('show <id>')
  .description('Show a single form submission in detail')
  .option('--json', 'Output as JSON')
  .action((id, opts) => submissions.show(id, opts));

subCmd
  .command('export')
  .description('Export form submissions for the current project to a file (Pro; spam excluded)')
  .option('--spam', 'Export only submissions flagged as spam')
  .option(
    '-f, --format <format>',
    'Output format: csv or json (default: csv)',
  )
  .option(
    '-o, --output <file>',
    'Output file path (default: submissions.<format>, or submissions-spam.<format> with --spam)',
  )
  .action((opts) => submissions.exportSubmissions(opts));

// ---------------------------------------------------------------------------
// Posts  (micropage posts <subcommand>)
// ---------------------------------------------------------------------------

const postsCmd = program.command('posts').description('Manage posts (dual-channel web + email content)');

postsCmd
  .command('push [slugs...]')
  .description('Save new and changed local posts/*.md (all, or only the given slugs) as post drafts or updates (does not publish or email). Unchanged posts are skipped; posts edited remotely since the last push or pull are not overwritten. Reports remote-only posts as drift')
  .option('-f, --force', 'Push even when the remote post changed since the last sync (overwrites it), or recreate a post deleted or renamed remotely')
  .option('-n, --dry-run', 'Show what would be created, updated or skipped without uploading or saving anything')
  .action((slugs, opts) => posts.push(slugs, opts));

postsCmd
  .command('pull [slugs...]')
  .description('Write remote posts (all, or only the given slugs) to local posts/*.md files; files that already match are left alone')
  .option('-f, --force', 'Overwrite existing local files without prompting')
  .action((slugs, opts) => posts.pull(slugs, opts));

postsCmd
  .command('list')
  .description('List posts for the current project')
  .option('--json', 'Output as JSON')
  .action((opts) => posts.list(opts));

postsCmd
  .command('publish [slug]')
  .description('Publish one post by slug, or every local post that is still a draft if omitted; sends email for email-configured posts. Auto-triggers a site rebuild so the /content archive updates')
  .option('-w, --watch', 'Stream build/deploy events until the auto-triggered site rebuild deploys')
  .option('--resend', 'Allow publishing an email post that is already published or was emailed before, which emails its list again')
  .action((slug, opts) => posts.publish(slug, opts));

postsCmd
  .command('unpublish <slug>')
  .description('Take a post off the site (does not delete it; it remains as a draft)')
  .action((slug, opts) => posts.unpublish(slug, opts));

postsCmd
  .command('rm <slug>')
  .description('Delete a post by slug (remote only; does not touch local files)')
  .action((slug, opts) => posts.rm(slug, opts));

program.parse();
