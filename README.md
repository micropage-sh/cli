# micropage CLI

Command-line interface for [micropage.sh](https://micropage.sh): keep your `.page` files in git and create, edit, publish and manage your sites from the terminal.

## Requirements

- Node.js ≥ 18
- A micropage.sh account

## Installation

### Homebrew (macOS / Linux)

```bash
brew tap micropage-sh/tap
brew install micropage
```

### npm

```bash
npm install -g @micropage-sh/cli
```

## Authentication

Authenticate with your browser (GitHub or magic link):

```bash
micropage login        # opens browser for authentication
micropage whoami       # show the currently logged-in user and subscription
micropage logout       # clear the stored session
```

The CLI works on every plan, including Free. Some features need a paid plan: custom domains, zip downloads (`builds download`), CSV export, newsletter sending and more projects need Pro; deploy tokens need Pro+. When a command needs a higher plan, the CLI prints the reason with an upgrade link.

## Project workflow

```bash
# Create a new project and initialise a local folder
micropage projects create my-site

cd my-site

# Edit landing.page (or any *.page file) with your content
nano landing.page

# Push local content as a draft build
micropage push

# Publish the current draft (deploys it live)
micropage publish

# Pull the remote active build content to landing.page
micropage projects pull

# Open the live site in the browser
micropage preview

# Copy the live URL to clipboard
micropage copy-link
```

### Project domains

When you create a project without `-d`, the API assigns `projects.domain` as the slug of your site, which is served at `<slug>.micropage.live` (for example `my-site.micropage.live`). You can optionally attach a custom domain (such as `www.example.com`) in the web editor; when present, the CLI shows that custom domain as the site URL (otherwise the default host). Set `MICROPAGE_BASE_DOMAIN` to point the CLI at another platform domain.

### Authoring posts

Posts live in the project's `posts/` folder as Markdown files with YAML front-matter:

```markdown
---
title: Hello, world
slug: hello
date: 2026-07-07
description: A short summary for the archive, meta description, and og tags.
visibility: listed
hero: ./hello.jpg
email: true
list: newsletter
subject: Hello, world!
preview: The first post on this site.
---

Body content goes here as standard Markdown.
```

`title` is required. `slug` defaults to the filename minus a leading `YYYY-MM-DD-` date prefix. `date` is the post's public date: `YYYY-MM-DD` (midnight UTC) or a full ISO timestamp; it sets the published date of a live post, and a draft keeps it until its first publish. Omit it to use the publish time. Future dates are rejected (scheduling isn't supported); `posts pull` writes it back as the UTC day for published posts. `visibility` is `listed` (default, appears in the site's `/content` index), `unlisted`, or `none` (email only, no web page). `email: true` plus `list` (the name of a newsletter form) emails the post on publish. Local image references in the body are auto-uploaded and rewritten to hosted URLs on `push`.

`posts push` only saves posts that are new or changed, and reports each one as `created`, `updated (<fields>)` or `unchanged`. It remembers what it last pushed or pulled in `.micropage/posts-sync.json`, and won't overwrite a post that was edited remotely (for example in the web editor) since then: if only the remote changed it reports `skipped` (run `posts pull <slug>` to update your file); if both changed it reports `CONFLICT` and exits non-zero. The server also refuses the save if the post changes remotely while the push is running, which is reported as a `CONFLICT` too. Pass `--force` to overwrite the remote anyway, or `--dry-run` to see what would happen without uploading or saving anything. Posts that have no sync record yet (the first push from a checkout) are pushed when they differ, without that check. Pass slugs to push or pull only those posts.

```bash
# Save new and changed posts as drafts (or updates)
micropage posts push

# Preview what a push would do
micropage posts push --dry-run

# Publish it (and email the `list:` target, if set)
micropage posts publish hello

# Take it back down (stays as a draft)
micropage posts unpublish hello
```

See [`micropage posts`](#posts) below for the full command set.

## Commands reference

### Auth

| Command | Description |
|---|---|
| `micropage login [--force]` | Authenticate via browser |
| `micropage logout` | Clear stored session |
| `micropage whoami` | Show logged-in user and subscription/plan |

### Projects

| Command | Description |
|---|---|
| `micropage projects list [--json]` | List your projects |
| `micropage projects show [id] [--json]` | Show project + latest build details |
| `micropage projects create <name> [-d domain]` | Create a project and init local folder. Omit `-d` to let the API assign `{slugified-name}-{6 hex}` (unique `<slug>.micropage.live` label, max 58 chars). Use `-d` only to override the slug. |
| `micropage projects fetch <uuid\|domain>` | Fetch an existing project and init local folder (includes storage → `./assets` sync) |
| `micropage projects pull` | Pull the active build's raw content (or the newest build when none is active) → `landing.page`, then sync `./assets` with project storage (1:1) |
| `micropage projects delete [-y]` | Delete project (remote + local `.micropage/`) |
| `micropage projects deploy <uuid> <token> [-w]` | CI: read `.page` files, create build, and publish with a deploy token (Pro+). No login. If the page has errors, the build is saved as a draft, nothing is published and the command exits 1. |

When you create a new project, the CLI also scaffolds:

- an `examples/` directory with multiple starter `.page` files (full sites and component-only patterns),
- default `logo.svg` and `favicon.svg` under `assets/` (referenced by the examples as `logo: <- logo.svg` / `favicon: <- favicon.svg`),
- a `PROJECT_AGENT.md` file that explains the layout for local tools and agents, and links to the docs at `https://docs.micropage.sh`.

### Builds

| Command | Description |
|---|---|
| `micropage check [dir] [--strict] [--json] [--diff]` | Report problems in the local `.page` files without saving a build, uploading assets or changing anything |
| `micropage fix [dir] [-y]` | Check, then apply suggested fixes to the local `.page` files, asking about each one |
| `micropage push [-f]` | Merge local `.page` files and save as a draft build. Refused if the remote page changed since this folder last synced, unless `-f`/`--force` |
| `micropage publish [-f]` | Push then deploy the site live. If the page has errors, the draft is saved but not published. Same remote-change check and `-f`/`--force` as `push` |
| `micropage builds list [--json]` | List builds for the current project |
| `micropage builds redeploy [version]` | Re-publish an older build as a new deploy. Refused if that build's page has errors |
| `micropage builds download [version] [-o file] [--no-data]` | Download a deployed build archive as a `.zip` file. `--no-data` leaves out `private-data/` |

**Errors block publishing:**

- A page with errors cannot be published. `publish` and `projects deploy` still save the draft build, print each error as `file:line:col: error: ...`, say the draft was saved but not published, and exit 1. Fix the errors and run the command again.
- Warnings and hints never block publishing (unless you pass `--strict`). `push` always saves the draft, errors or not.
- This applies to every build, so `builds redeploy` cannot roll back to a build whose page has errors; the active build is left as it was. `projects deploy --build <id>` is refused the same way.
- If the page cannot be checked for errors at that moment, nothing is published and the command exits 1. Run it again.

**Checking and fixing pages:**

- `check` prints one line per problem, like `landing.page:14:1: warning: Image has no alt text [missing-alt]`, then a summary, or `No problems found.` It exits 0 when there are no errors, 1 when there are errors (with `--strict`, warnings too; hints never fail), and 2 when the check could not run (not logged in, no network, no `.page` files).
- `check --json` prints `{diagnostics, counts, truncated}`. `check --diff` prints only a patch of the suggested fixes on stdout, so `micropage check --diff > fixes.patch` then `git apply fixes.patch` works; the problems go to stderr.
- `fix` shows each fix as an old line and a new line and asks `Apply this fix? [y,n,a,q,?]`: `y` apply, `n` skip, `a` apply this and the rest, `q` stop and keep what you accepted. It needs a terminal; use `--yes` to apply every fix without asking. A file edited while you were answering is left alone. After writing, it checks once more and prints what is left.

**Notes:**

- Archives are only available for **deployed** builds.
- If you omit `version`, the CLI downloads the latest deployed build.
- The first time you request an archive for a build, the server may need a short time to prepare it; the CLI will wait and then download once ready.
- By default the archive is saved as `build-v<version>.zip` in the current directory; use `-o` to change the output path.
- The zip holds `site/` (the static site; upload only this folder), `private-data/` (`submissions.csv` and `subscribers.csv`, personal data that should never be published; left out with `--no-data`) and a `README.txt`.
- Forms in a download never send to Micropage. Set `forms_endpoint:` in `[site]` to point them at your own form service; see [Self-host your forms](https://docs.micropage.sh/docs/guides/self-host-forms/).

### Links

| Command | Description |
|---|---|
| `micropage preview` | Open the live site in the browser |
| `micropage copy-link` | Copy the live URL to clipboard |
| `micropage open-pricing` | Open the pricing page in the browser |

### Posts

| Command | Description |
|---|---|
| `micropage posts push [slugs...] [-f] [-n]` | Save new and changed local `posts/*.md` files as post drafts (or update already-published posts, which go live immediately). Unchanged posts are skipped; posts edited remotely since the last push or pull are not overwritten unless `-f`/`--force`. `-n`/`--dry-run` only reports what would happen. |
| `micropage posts publish [slug] [-w] [--resend]` | Publish a post, or every local post that is still a draft; sends the newsletter email if the post has `email: true` and a `list:`. Without a slug, already-live posts and already-emailed posts are skipped. Publishing an email post by slug that is already published, or was emailed before (even if since unpublished), re-sends the email and requires `--resend`. Auto-queues a rebuild of the site so the `/content` archive updates — no separate `micropage publish` needed. Use `-w` to stream the rebuild's deploy events until it's live. |
| `micropage posts unpublish <slug>` | Remove a post's `/content/<slug>` page; the post remains as a draft |
| `micropage posts pull [slugs...] [-f]` | Pull remote posts (or only the given slugs) down to local `posts/*.md` files; files that already match are left alone, others prompt before being overwritten unless `-f` |
| `micropage posts list` | List the project's posts (slug, title, visibility, published/draft, emailed, send status, created). "Send status" is the newsletter send lifecycle and shows only for email posts — it does not reflect deploy state. |
| `micropage posts rm <slug>` | Delete a post entirely (remote) |

**Note:** `micropage posts publish` publishes a single *post* and automatically rebuilds the site so the post appears on the `/content` archive — you do **not** need to run `micropage publish` afterward. `micropage publish` is for deploying changes to the *site* content (`.page` files) itself.

### Files

| Command | Description |
|---|---|
| `micropage files list [--json]` | List uploaded project files |
| `micropage files url <filename> [--copy]` | Get (and optionally copy) a file URL |
| `micropage files sync [-q]` | Download every file from project storage into `./assets` (matches remote list; removes extra local files) |

### Form submissions

| Command | Description |
|---|---|
| `micropage submissions list [--json] [--spam]` | List form submissions for the project. Spam is excluded; `--spam` lists only submissions flagged as spam, with the reason |
| `micropage submissions show <id> [--json]` | Show a single submission in detail, including a `Spam:` line with the reason when it was flagged |
| `micropage submissions export [--format csv|json] [-o file] [--spam]` | Export form submissions for the current project (Pro). Spam is excluded; `--spam` exports only flagged submissions (default file `submissions-spam.<format>`, CSV gets a trailing `spam_reason` column) |

**Examples:**

- Export to CSV in the current directory:

  ```bash
  micropage submissions export
  ```

- Export to a custom CSV path:

  ```bash
  micropage submissions export --output exports/contact-form.csv
  ```

- Export as JSON:

  ```bash
  micropage submissions export --format json --output submissions.json
  ```

- Export only submissions flagged as spam:

  ```bash
  micropage submissions export --spam
  ```

## Local content model

The CLI uses one or more `*.page` files in the working directory as the source of truth for project content.

**Merge order when pushing:**
1. `landing.page` (canonical primary file)
2. Any additional `*.page` files, sorted alphabetically
3. Files are joined with a single blank line between them

**Pulling** always writes to `landing.page` only.

### `llms.txt`

If the project folder contains a root-level `llms.txt`, its contents are published verbatim and served at `/llms.txt` (a curated map of the site for LLM agents). Remove the local file and re-publish to take it down.

## Project configuration

Each project folder has a `.micropage/project.json` file that stores:
- `projectId` — the Supabase project ID
- `buildId` — the ID of the last draft/deployed build (auto-updated by push/pull)
- `domain` — the project slug; the site lives at `<domain>.micropage.live`
- `name` — the project name

Next to it, `.micropage/page-sync.json` records what the page looked like the last time this folder synced with the project (on `projects pull`, `projects fetch`, `projects create`, `push` and `publish`): a hash of the remote active build's page and a hash of the local `.page` files. Before saving, `push`, `publish` and `projects publish` compare the project's active build against it. If the remote page changed since then (for example in the web editor), nothing is uploaded or saved: the command prints which lines and `[site]` settings differ and exits 1. Run `micropage projects pull` to take the remote version (it overwrites `landing.page`), or pass `--force` to overwrite the remote. A folder without this file falls back on `buildId`. After `builds redeploy`, a push from the unchanged local files is refused until you run `micropage projects pull` (or the files already match the redeployed page). `projects deploy` (deploy tokens, CI) does not check.

Add `.micropage/` to your `.gitignore` if you share the content folder.

## Machine-readable output

Most list and detail commands accept a `--json` flag to output raw JSON, which is useful for scripting.

```bash
micropage projects list --json | jq '.[].name'
micropage builds list --json | jq '.[] | select(.status == "deployed") | .number'
```
