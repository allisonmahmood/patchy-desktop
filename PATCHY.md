# Patchy Desktop

A person signs in, names an assistant and starts working. They can ask about sales, check
the underlying deals beside the conversation and schedule a follow-up. An agent can build
a tool when the team needs one. Everyday use starts with the work, with projects and source
control available in Developer mode.

## Desktop and Cloud

This is the standalone Desktop repository. Start product work from `main`. Keep the imported
app on `desktop-base`. [Updating the base app](#updating-the-base-app) describes the merge.
A desktop change never needs to live in a Cloud worktree.

- **Desktop** runs the person's agents on their own computer and subscription. It owns
  conversations, assistant files, schedules and the window that shows tools. Local schedules
  need a running computer. Today shows missed runs.
- **[Cloud](https://github.com/allisonmahmood/patchy-cloud)** owns the account, company, access
  rules, published patches and hosted data. A patch is a company tool with a page. Its builder
  chooses which operations agents may use. A patch can have a page without agent tools.
- **Between them**, Desktop discovers the instance's sign-in capabilities. It lists patches with
  `find_patches` and uses the returned addresses for the sidebar and the embedded pages. Agents
  use `open_patch`, `read_patch` and `change_patch` through Patchy MCP. Building and publishing use
  the instance's CLI with its own machine login. Keep page access, agent access and building
  distinct when diagnosing a problem.

## Try it

Use the Node and pnpm versions in `package.json` and run `pnpm install --frozen-lockfile`.
Rust is optional for process telemetry. `pnpm patchy:desktop` starts the Electron app and
`pnpm patchy:web` starts its browser client. Either can start disconnected. A live agent
conversation needs a configured provider.

Run `node scripts/patchy-dev-root.mjs` to print the dev root for this checkout. It lives under
`~/.local/share/patchy-desktop-dev/<hash of checkout path>/` so New chat and new patch folders
stay outside the Git repository. The data survives worktree removal. Use separate worktrees
for simultaneous sessions. The editor and Patchy project manifests both install pinned dependencies
on worktree creation and expose Desktop and Web actions. Setup leaves the parent checkout's
environment files alone. Existing shared dev data is left in place and is no longer loaded by default.

### Check against local Cloud

Use a separate Cloud checkout for a disposable test company. In that checkout follow its
[development guide](https://github.com/allisonmahmood/patchy-cloud/blob/main/docs/DEVELOPMENT.md)
and start `pnpm dev up brightline`. Wait for `pnpm dev status` to succeed. The scenario loads
sample data using Chromium. It needs no personal account.

Run the following from the Desktop root. Replace the first path with the Cloud checkout.
The connection helper calls Cloud's dev runner, so run that line with Cloud's Node and pnpm
versions on PATH. Use Desktop's versions for the test and app.

```sh
cloud="$HOME/Dev/patchy-cloud"
check_dir="$(mktemp -d)"
scripts/patchy-dev-connection.sh "$cloud" jordan "$check_dir/connection.json"
PATCHY_TEST_BRIGHTLINE="$check_dir/connection.json" pnpm exec vp test run apps/server/src/patchy/PatchyCloud.integration.test.ts
```

The helper signs in the isolated CLI as Jordan Lee and checks who it acts for. The opt-in
test checks discovery, the sidebar's New Business entry, its agent tools and a read of
Brightline's deals through Desktop's MCP client. It accepts a local instance only and skips
when `PATCHY_TEST_BRIGHTLINE` is unset. It doesn't need an agent subscription or exercise
the interactive browser login. To use the same test account in a separate window, run

```sh
PATCHY_DESKTOP_CONNECTION="$check_dir/connection.json" PATCHY_DESKTOP_HOME="$check_dir/home" \
  PATCHY_DESKTOP_PROJECTS="$check_dir/projects" pnpm patchy:desktop
```

Keep the connection file and CLI state outside Git. When finished, close the test app,
run `pnpm dev down` in the disposable Cloud checkout you started and discard the temporary
directory. Leave shared dev instances alone.

### Try sign-in and the app

To try the real sign-in instead, against a local instance
that serves the app's client metadata document (Signing in to Patchy, below, says what a dev
instance needs), start with no file and point the app at the instance:

```sh
PATCHY_DESKTOP_CONNECTION= PATCHY_DESKTOP_INSTANCE=http://<label>.localhost:<port> \
PATCHY_DESKTOP_CLIENT_ID=<the document's https URL> PATCHY_DESKTOP_HOME=<empty folder> pnpm patchy:desktop
```

Desktop uses the person's usual browser only when Cloud advertises this app's client id in
its OAuth metadata. Other instances open sign-in in the app. The Cloud side of the browser
handoff is tracked in [Cloud PR #1787](https://github.com/allisonmahmood/patchy-cloud/pull/1787).
On a build that supports it, set `PATCHY_DESKTOP_CLIENT_ID=https://patchyhq.com/desktop/client.json`
when starting local Cloud. The default Desktop client id already matches.
A test run points `PATCHY_DESKTOP_BROWSER` at its own script (Signing in to Patchy › Test runs), so
the desktop's real browser is never opened.

For real use, `pnpm patchy:app` runs the app on its own home (`~/.patchy-desktop-app`), with patches'
repos in `~/Patchy` and Patchy at `https://cloud.patchyhq.com`. Its Sign in to Patchy is a sign-in
to production, as the person at the keyboard: never press it in a test run.

For a file someone downloads and opens, `pnpm patchy:dist` builds a Linux AppImage, or on a Mac a dmg
(The downloadable build, below).

Six things to try:

1. On the first open, name your assistant and Open Today. Your agent and Patchy already say signed
   in. The app opens on Today.
2. Open your assistant from the sidebar (or New chat) and ask "How are sales doing?". The agent
   reads Brightline's patches as Jordan and opens one beside the chat.
3. Open a tool from the sidebar, or press Ctrl/Cmd+K and type its name: it fills the window.
   Its header switches it to beside the chat and back; Ctrl/Cmd+Enter opens it beside the chat.
4. Click New patch (beside New chat), name it and describe the tool you want. When the preview
   looks right, say "publish it": it appears under Tools. Publishing only reaches your local
   instance.
5. Open Settings › Connections and add an outside tool (an MCP server) for every agent: sign in
   through the app, and each assistant's profile switches it on or off.
6. Turn on Settings › General › Patchy › Developer mode to see everything the base app has.

To see the first open again, start with a new home: `PATCHY_DESKTOP_HOME=<empty folder> pnpm patchy:desktop`.

### What the scripts do

`scripts/patchy-dev-connection.sh <patchy-cloud checkout> [person] [output file]` reads the running
environment's address and folder from the checkout (`pnpm dev --dry-run --json`), mints an agent
connection for the person (`pnpm dev mcp-token`), signs the environment's CLI in as them in its own
state folder (`cli-state-<person>/` beside the file), and writes the connection file, by default
`<dev root>/connection.json`. It refuses any address that is not on a
`.localhost` host. If the checkout's `pnpm dev` commands fail, check that the Node its `mise.toml`
pins comes first on `PATH`.

`scripts/patchy-dev.sh desktop|web` (`pnpm patchy:desktop`, `pnpm patchy:web`) sets:

- the app's home to `<dev root>/home` (`PATCHY_DESKTOP_HOME` overrides),
- `PATCHY_DESKTOP_CONNECTION` to `<dev root>/connection.json` (set it empty for
  none),
- `PATCHY_DESKTOP_PROJECTS`, the projects folder, to `<dev root>/Patchy`, so
  dev runs never touch the real `~/Patchy`,
- `PATCHY_DESKTOP_INSTANCE` to `none` unless it is set, so a development run never signs in to
  production: without a local instance named, sign-in says it isn't available,
- `PATCHY_DESKTOP_USER_DATA`, Electron's profile (cookies, local storage), to `<home>/electron`, so a
  fresh home is a real first open,
- no database seeding and no project bootstrapped from the working folder.

`scripts/patchy-dev.sh app` (`pnpm patchy:app`) is the real use: home `~/.patchy-desktop-app` (not
`~/.patchy-desktop`, which the dev runner drops as the installed app's, putting the server in
`~/.patchy-desktop/dev` beside a plain dev launch), the server's state and the Electron profile both
under it, no connection file, the projects folder and the instance left at their defaults (`~/Patchy`,
`https://cloud.patchyhq.com`), and the same Electron profile, seeding and bootstrap rules. It runs
the app from this checkout, as the dev launch does. The [installer](#the-downloadable-build)
keeps its own home.

Each variable can be set before the command to override it. Extra arguments go to
`scripts/dev-runner.ts` (for example `--port`). Without a connection file the app starts "not
connected" and behaves like the plain shell with a "Sign in to Patchy" row.
`PATCHY_DESKTOP_DESKTOP_EXTRA_ELECTRON_ARGS` adds Chromium switches to the dev Electron (for example the
no-background-throttling switches used to film it on a hidden workspace). A dev run restarts
Electron when the desktop bundle rebuilds, and the bundle's watcher also fires on git writes in the
repo, so don't commit while an agent turn you care about is running.

### The connection file

```json
{
  "instanceUrl": "http://<instance>",
  "homeUrl": "http://<instance>/",
  "person": { "email": "...", "name": "...", "company": "..." },
  "mcp": { "url": "http://<instance>/mcp", "token": "<bearer token>" },
  "cli": { "binDir": "<dir with the patchy CLI>", "stateDir": "<its signed-in state>" },
  "devSignInUrl": "http://<instance>/dev/sign-in?as=...&return=/"
}
```

`devSignInUrl` is optional; without it, the window's sign-in opens `homeUrl`. The file is the
test-only path: with one named, the app uses its bearer (no refresh; a refusal ends it), offers no
sign-in, and gives agents its signed-in CLI. Without one, the app signs in for real (below).

### Screenshot helpers

- `pnpm patchy:shot <url> <out.png> [--steps steps.mjs]`: headless Chromium against the
  browser client (persistent profile under `<dev root>/browser-profile`;
  `CHROMIUM_PATH` names the browser, default `/usr/bin/chromium`).
- `pnpm patchy:cdp-shot <out.png> [--steps steps.mjs]`: attaches to a running Electron
  started with `PATCHY_DESKTOP_DESKTOP_REMOTE_DEBUGGING_PORT=9339`.

Run both commands from the repo root. On a window parked on a hidden Hyprland
workspace, forced captures (`page.screenshot`, `Page.captureScreenshot`) hang once a `<webview>` is
showing and a special workspace stalls everything; on a regular hidden workspace, with
`PATCHY_DESKTOP_DESKTOP_EXTRA_ELECTRON_ARGS` switching off background throttling, `Page.startScreencast` still
delivers every repaint, webview content included.

## What it does

**Its own identity.** Home `~/.patchy-desktop` by default (the run script uses its own), Electron
userData `patchy-desktop-dev` / `patchy-desktop`, recovery folder
`patchy-desktop-backend-recovery`, compile cache `~/.cache/patchy-desktop`, Linux app id
`com.patchyhq.PatchyDesktop[.Development]`, URL schemes `patchy-desktop[-dev]`. It never reads
another install's profiles or database (legacy-profile imports and dev seeding point nowhere).
Named "Patchy" in the window, title, welcome page and Settings › About;
Patchy's mark replaces the base app's logos and wordmark; a light paper/ink/yellow palette in the default
light theme; Remote access, the phone and project-import sections are hidden.

**Usage data and feedback come to Patchy.** Released builds send the base's events, and feedback a
person approved, to our PostHog project (`apps/server/src/patchy/PatchyIngest.ts`). Their names start
with `desktop.`. The base decides what is collected: Minimal by default (counts, versions, agents and
models), Full to add error and crash reports, or Off, in Settings › General. `DO_NOT_TRACK`,
`PATCHY_DESKTOP_TELEMETRY_ENABLED=false` and CI turn it off. Development builds send nothing.

**Every agent session is connected to Patchy** (`apps/server/src/patchy/`), through the app's live
connection: the sign-in (Signing in to Patchy, below), or the test file. When connected:

- how a session reaches Patchy is decided once, in `PatchyReach.ts`, from the thread's reach (`off`,
  `read` or `all`: an assistant's record, or for any other thread its own switch, everything unless
  off) and what its agent can take. A server handed to an agent can't be limited to reads, so Patchy
  is the agent's own `patchy` server only at `all` on an agent that takes outside servers; below that,
  and on Pi and Muse, which get only the app's own server, it goes through the **apps door** (below).
  The session's tools, its instructions, its terminals and every door listing and call ask that one
  decision;
- a session Patchy reaches natively gets Patchy MCP as an MCP server named `patchy`, through the base
  app's shared tools layer: `PatchyAgentTools.ts` adds it to the servers resolved from settings, the
  project and the thread. No agent holds a Patchy token: the entry carries only a marker, which
  `McpProviderSessions` turns into the app's own `/patchy/mcp` endpoint with the session's own
  credential (provider-core's `withLocalPatchy`) where every adapter's config is stored, and the
  app's server forwards each request to Patchy (`PatchyForward.ts`), so Patchy's own wire reaches the
  agent unchanged. It forwards only as the sign-in the session's MCP credential was issued under:
  setup stamps the connection generation its tools were resolved under on the credential, when that
  setup gave the session Patchy (a session without Patchy stays unstamped), for the credential's
  life. It issues a new credential when the stamp it would keep has moved (the old one revoked),
  except while another live runtime still holds the old one, as in a shared provider's handoff:
  that credential stays valid for the base's own `/mcp`, and its old stamp keeps it from Patchy and
  the browser until its client is replaced. This endpoint and the apps door both read the generation
  from the credential that authenticated the request, never from the thread, and the owner refuses
  a credential bound to another sign-in before any token is read or refreshed. A refresh keeps the
  generation. The app's browser (the base's preview tools, which run on the profile that holds the
  window's Patchy session) refuses a credential stamped with an earlier sign-in the same way, with
  "the account in this app changed" (`PatchyBrowser.ts`), until the session is set up again; an
  unstamped credential is unaffected. The local endpoint is guarded as the base's `/mcp`
  is: no browser `Origin` (refused before credentials), outside the browser API's CORS, only at the
  `host:port` the app gave that session, and bodies read as bytes up to Patchy's own caps both ways
  (an answer that couldn't be read whole is refused, never passed on empty; `Retry-After` is kept;
  the three-minute deadline covers the answer's body). A lost answer is worded by what was asked:
  a read, or anything but a tool call, can be asked again; a tool that may change something (any
  not known to only read, from the listings the endpoint passed on) may already have happened, so
  its result is unknown and the agent is told to check before repeating it. A `change_patch` with its
  change key may be retried with the same key, but only as the same sign-in (Patchy keeps a key per
  connection) and within a day of the first try. A server error (Patchy's, or a gateway's in front
  of it) answering a tool call reads as a lost answer too, since it can't say whether a change ran.
  It answers only a session whose live route is still native; a signed-out, ended or unreachable
  connection, or a call from a session set up as an earlier sign-in, is answered in Patchy's own shapes (a
  refused tool call in plain words, never Patchy's 401 or its OAuth challenge). Ours outranks a same-named server from the person's own agent config where the agent lets
  a session's servers win (Claude's SDK option, Codex's per-thread config), and a `patchy` entry
  stored in this app's own settings, globally or in a project (that one contributes only its on/off
  switch). Settings never fail to load over such an entry, and while connected it is ignored;
  saving a new one is refused (Connections, below). Short of native (read-only, off, through the
  door, or the app signed out) a session gets no `patchy` at all: a stored one isn't passed on, and
  on Claude and Codex one in the agent's own config is switched off for the session, never edited
  in its file. Both use `disabledAgentServers` in provider-core's `patchy.ts`. Claude combines the
  session's `deniedMcpServers` with the person's own list. Codex sets `enabled = false` for
  either transport when it finds the entry in its config. Otherwise `codexFallback` provides a
  complete disabled entry because Codex requires a command or URL. With Patchy on, Claude
  pre-approves its tools (`mcp__patchy__*`). An ACP agent without
  HTTP MCP reaches it through the app's own stdio bridge (`acp-mcp-bridge`), which opens the local
  endpoint with the session's credential in its environment, not its arguments;
- while the company's Brain is on, Patchy lists two more tools, `search_company_knowledge` and
  `save_company_knowledge`. The apps door's tool list, the one it judges calls by, says whether it is
  (`noteListedTools` in `PatchyReach.ts`, bound to its sign-in); until the first one it counts as off. An open app asks when it comes to the front and after a turn, at most every five minutes, and
  the server asks by itself at start and about as often, for a host with no window, so it can follow the switch a few minutes late. Four things follow it, none of them where it is off:
  the standing instructions say to look there first and to save what the person states, without
  asking (read-only only looks); an assistant that may change things keeps only its own working notes
  in `MEMORY.md`, so a fact or a preference has one home, which its other assistants and colleagues
  share (an open Claude conversation, which keeps the instructions it started with, is told of the new
  rule once, as it is of a changed file); a conversation set up before the app heard it go on or off is
  detached before its next message, like one from an earlier sign-in (`PatchyFollow.ts`); and Codex runs those two tools without its
  automatic review (`codexApprovals` in provider-core), as Claude's `mcp__patchy__*` and
  Antigravity's list already do for every Patchy tool. The review reads a tool's own instructions as
  untrusted and refused about 1 save in 15 that the person had just asked for;
- the resolver decides, once per session, whether its agent may receive Patchy at all:
  - an agent server the person runs themselves (an OpenCode instance with a `serverUrl`, either
    generation) must not: it would be sent our server entry and its bearer, and it doesn't get the
    app's own server either. It gets no Patchy MCP, no door, no CLI environment and no instructions
    that mention any of them;
  - Pi and Muse can't take it as their own server: the shared tools layer doesn't reach them. They
    reach Patchy through the apps door. Muse's instructions describe the door; Pi gets no standing
    instructions, so the door's tools are among those Pi lists directly and describe themselves;
  - `tools.list` follows the same answer: while ours reaches the thread's agent, natively or through
    the door, one built-in `patchy` row, on unless the thread's reach is off (a stored `patchy` is
    folded into it); otherwise, or while not connected, the base's listing, where a stored
    `patchy` is the person's own server, shown off since no session gets it. For an assistant's family the row says what its sessions
    get from the record (read-only is on, "read-only, through the apps door"), not the mirrored
    switch;
  - OpenCode 2 registers ours as `<digest of the thread id>-patchy`, beside any literal `patchy` of
    the person's, so its instructions describe only the CLI (the server's own instructions describe
    it). This closes properly with the connections ticket (#1647), which serves tools through the
    app's own MCP server that every agent already gets;
- one switch per conversation: the thread's tool overrides (`thread.tool-overrides.set` with
  `mcpServers: { patchy: false }`) turn Patchy off from the next turn; on (everything) is the default.
  Off takes away the MCP server, the door, the standing instructions and the CLI. An assistant's
  conversation follows its record instead (below). The CLI can change things, so it is on only at
  `all`: a read-only session gets the CLI's off values where the agent can switch them. A terminal
  decides as the thread's sessions do (settings, project, agent and record), so it keeps the CLI only
  at `all`, and a thread that can't be read opens without it;
- only while the app provides a signed-in CLI (its own, once building is ready; or the test file's):
  every provider and terminal gets `PATCHY_API_URL`, `PATCHY_STATE_DIR`, the CLI's `binDir` first on
  `PATH`, and an empty `PATCHY_API_TOKEN` (the CLI reads an empty variable as unset). Otherwise none
  of this is set and the person's own environment is left alone. The base app
  replaces `PATH` after startup (the desktop's shell snapshot, login-shell re-reads); each time, the
  Patchy environment is applied again. Where the base app gives a session its own environment, the
  session sets the CLI's variables for its switch (on, the values above; off, emptied) and the CLI's
  folder is added to or removed from the `PATH` that session already has, every other entry kept in
  place: Claude (per query), Codex (per-thread shell settings over its app-server's own
  environment, since one app-server serves every thread; they also reach a person whose Codex config
  passes only core variables to its shells), the ACP family (the runtime's spawn, so an ACP Registry
  agent's own install folder stays, and terminals an ACP agent opens), local OpenCode 1 (its server
  is started per session) and terminals;
- can't be switched off per conversation: Cursor and local OpenCode 2 run one process for every
  conversation, so off leaves their CLI. OpenCode 2's instructions follow the switch per turn (CLI
  only while on, none while off); Cursor's describe only the CLI, the door below `all`, and nothing
  while off;
- every session gets standing instructions built from the person, the company and the session's
  working folder, unless Patchy is off for it. Building is described only when the app provides the
  `patchy` command, with the path of the CLI's own skill to read first; until then they say building
  isn't set up in this app yet. Their wording is chosen in one place (provider-core's
  `wording`, keyed on the same route as the tools): the `patchy` server's tools for a native session,
  the door's tools for one through the door (read-only says plainly that it can read but not change
  anything, and leaves building out), the CLI only where the harness describes only the CLI, and
  nothing while off, whatever the harness would say, except on an agent that keeps the CLI, which is
  told Patchy is off and not to use the command (likewise at read-only): in a patch's project the folder is that patch's repo
  and `patchy init` runs in place (it needs an empty folder and names the patch after it); elsewhere
  a new patch goes in `<projects folder>/<name>`. They also ask the agent to open a patch beside the
  chat rather than draw its data, to reply in a few plain sentences, and to point to Tools in the
  sidebar once a patch is published. Claude passes the folder already; Codex now passes it too;
  harnesses that don't get the generic wording;
- `patchy.subscribeStatus` and `patchy.listPatches` feed the UI. The status is live: the server
  pushes it whenever it changes and at no other time (`PatchyAccount.statusChanges`, through the
  base's subscriptions), so nothing ticks while the app sits idle. The client asks for the list
  again when the connection's generation moves, on a reconnection, when a turn settles (it may have
  published), when the window regains focus, when leaving the icon editor and on the sidebar's refresh,
  never on a timer. The list comes from Patchy MCP's `find_patches`, every page, keyed by address,
  so using tools never waits on a CLI. When the instance offers the `icons` detail mode, Desktop
  asks for the drawings Cloud uses. Change icon on a tool or page opens Cloud's picker in the
  signed-in browser, where Cloud checks edit access. The whole walk
  goes as one generation and says which (`makeCatalogue`): one a sign-in or sign-out overtook is
  dropped, and every screen shows a list only while its generation is the status's
  (`usePatchyPatches`). A patch with tools
  for agents counts as tier 2, any other as a page. The server joins calls within 2 s. Every Patchy call is declared in `packages/contracts/src/patchy*.ts` and
  spread into the base's RPC group, method list, scopes and aggregates, so a new one needs no line
  in a base file.

Agent browser tools were already on by default in the base app, so `preview_open` works.

**The apps door** (`PatchyAppsTools.ts`, `PatchyApps.ts`): three tools of the app's own MCP server,
registered with `report`, which every agent the app's server reaches gets:

- `apps_search {query?, app?}`: the apps the conversation may use, each with its access (`read only`
  or `read and change`), and their tools within its reach, best matches first, each with a short
  description, whether it changes anything and what it takes (`patch, args?`);
- `apps_describe {tools: [{app, tool}]}` (up to 10): each tool's full description and input schema;
  one it may not use is listed under `missing` with why;
- `apps_call {app, tool, input}`: runs it as the person and hands back the app's own text unchanged.
  A change below `all` is refused before anything is sent, in a sentence the agent passes on ("…can
  read your company's tools in Patchy but not change anything…"); a result over 40 KB is refused
  with a plain "ask for less".

Every listing and call goes only as the sign-in the caller's MCP credential was issued under:
Patchy's app behind the door keeps one MCP client per connection generation (`makePatchyDoor`),
made for the generation now, and refuses a caller bound to another before anything is sent. Its
answers come through the same `forward` as the local endpoint, so they get the same bound and
deadline; a lost answer to a change is worded the same way.

They are offered only to a thread whose last session setup goes through the door, so a conversation
with Patchy off, one where Patchy is the agent's own server, an outside client and an agent server
the person runs never see them. The calling thread comes from the session's credential, as for
`report`; a worker, run thread or fork follows its assistant's record. A thread bound to an assistant
stays bound for the server's life: once that assistant is gone it reaches nothing, never its own
switch's reach. Every handler decides from the live thread (the projection's record and the
settings now, through `DoorRoutes`), before it lists and again after, and refuses anything but an
explicit allow, so a switch to read-only or off while it waited never lets a call through; a thread
that can't be read counts as off. A tool that doesn't declare itself read-only counts as a change,
and under read-only a call is judged against a listing fetched in the last 30 seconds (fetched again
when older; refused if it can't be). The entry a call was authorised from is the entry sent, with no
second lookup (the 30 seconds can lapse by the moment between check and send). Behind the door is
one app, `patchy`: Patchy Cloud's MCP endpoint, called from the server over Effect's MCP client
through `PatchyAccount`, which adds the current access token as a request header only and refreshes
once on a refusal. The client is kept open and dropped only once it
has closed, and only if it is still the one in use, so one call's failure never cuts off the others;
nothing is retried by itself. A full-reach listing is cached for
five minutes. Every string that comes back (tool names, descriptions and schemas, answers, error
answers) has the token replaced by `[hidden]`, and a failure says only what kind it was ("couldn't
be reached", "turned this app's sign-in down"), never the error's own text.

**The shell.** A Developer mode switch (Settings › General › Patchy, off by default). Off:

- home is Today (below); New chat starts a no-project conversation straight away; no project picker,
  no branch toolbar;
- the sidebar opens with a Today row and the assistants, then Recent: conversations listed plainly,
  without assistants' conversations or run threads, no Working shelf, and settled ones left out but
  the open one (Recent tidies itself, below);
- hidden: thread details card and its toggles, terminal toggle and drawers, sidebar Pull requests
  and Issues, the project scope picker, project/machine/branch/PR details on sidebar rows (rows are
  one line), the project crumb, and the Diffs, Projects, Source control and Worktrees settings;
- composer placeholder "Ask, or describe a tool to build"; model, permission and thinking pickers
  unchanged;
- Settings' Tools page is Connections, in plain words, and the base's Connections heading is hidden
  (Connections, below).

On: everything the base app shows.

The sidebar lists tier 2 tools by name. **Pages** switches the list to tier 1 pages and
**All patches** opens the portal's Home. Pin either kind from its row or context menu. Pinned
tiles wrap above the list and can be reordered by dragging or with Space, arrow keys and Space.
Hover or focus a tile to unpin it. Drag the divider to resize the list, or double-click it to
collapse and restore the list while keeping pins visible. The divider also accepts arrow keys,
Home, End and Enter. Pin order, list height and collapse state are local to the account on this
computer. Desktop uses the connection's instance, company and email or reported name. When only
a name is available, a rename can reset the layout and matching names can share preferences.
Only patches in the current catalog appear. The command palette still searches them all.

Clicking a patch opens it full-window at `/patchy?url=…`, because a
tool is opened to be used; the open one is marked in the sidebar and Close returns to where you
were. In Electron this is a `<webview>` on the default browser profile's partition. The browser
client shows a fallback ("Open a conversation to see it beside it", "Open in a new tab").

A Patchy page has a reduced header (name, reload, open in your browser, close) in both views, with
one button to switch: "Beside the chat" from the full-window view (it returns to the conversation
you came from, with the page beside it) and "Full view" from beside the chat. Other addresses keep
the normal browser toolbar.

**One sign-in.** Every Patchy page, opened by the person or the agent, uses the default browser
profile, which the sign-in signs in: through the address the code exchange hands over when the
sign-in went through the person's own browser (Signing in to Patchy › The window's sign-in), else as
a side effect of the embedded consent page, which asks the person to sign in there. Either way
`PatchySessionHost` checks it rather than assuming it, whenever an instance is set up
(connected or not): an unseen view loads Patchy's Home and reads the page it landed on, by how
Patchy served it (that page's own navigation status: a fetch would be refused by the CSP of most of
Patchy's doors) and what it is (`windowCheckOf`): the door (401) is signed out; Home with the
account menu (200) is signed in, and who comes from the menu; Join (`/join`, after Home's
redirect) or the terms prompt (its form posting to `/auth/terms`) is a step left; a 403 carrying
Patchy's sign-out form is deactivated, a session still there. Anything else, or no page within
eight seconds, is unknown, and the line offers to check again. The view unmounts once its check settles, and a check superseded
by a newer one is dropped. It checks whenever the connection changes or a sign-in attempt ends, when a tool lands on Patchy's
sign-in, and when the window comes back after five minutes; a page opened during the first check
waits for it, and a later check never takes a page away. With the test file, its dev sign-in link
signs the window in first.
When the agent calls `preview_open` on a Patchy address, the page appears beside the conversation
as an automatic panel change, so focus stays in the composer.

**Patches live in the projects folder.** One setting, `PATCHY_DESKTOP_PROJECTS`, default
`~/Patchy`. While connected, the base app's named projects (`projects.createNew`) are patches: an empty
folder `<projects folder>/<slug>` (at most 32 characters, like patch names), with no git scaffold so
`patchy init` can fill it. Existing folders there are listed as projects at server startup (the
folder is created if missing). "New patch" (a button beside New chat in the sidebar, and the
palette) asks for a name, makes the project and opens a conversation in it with the composer
focused; its empty chat asks "What should <patch> do?" and the header names the patch. A plain new
chat is still a no-project conversation. A conversation in a patch's project shows the patch's name
quietly on its sidebar row; the base app's project picker and grouping stay hidden.

**Command palette.** Patchy's group leads: New chat, New patch…, the tier 2 tools, All patches;
then recent conversations, then the base app's actions. Pages (tier 1) join once you type; a patch
matches by name, description or owner and shows its mark, name and owner. Enter opens it full-window;
Ctrl/Cmd+Enter opens it beside the open conversation, and the footer says so when a patch row is
highlighted. The rows come from the list the sidebar already loaded.

**The tool list follows publishes.** The sidebar refreshes the list when an agent turn settles,
when the window regains focus and every 30 s, without flicker. A patch that was not in an earlier
list gets a small static dot until it is first opened in the app (stored in local storage). Opening
a patch that is already open beside the conversation, by you or the agent, shows that tab.

**Agent pages beside the chat.** Outside developer mode every page the agent opens with
`preview_open` sits beside the conversation, a patch's dev preview (`127.0.0.1`, headed "Preview")
included; with developer mode on, only Patchy addresses do.

**Branches.** Worktree branches and folders are `patchy/<hex>` and `patchy-<hex>`
(`WORKTREE_BRANCH_PREFIX`); pull request checkouts are `patchy-desktop/pr-…`.

**First open.** The welcome page says Patchy, keeps the base app's agent rows, drops the phone and
project-import sections, and has a Patchy row: one line for where the connection stands, with its one
way out (Signing in to Patchy, below), and "Signed in" once the app is connected and its window is
checked signed in as the connection's person. Sign in opens Patchy's consent page in the person's
own browser where Patchy offers it (the row then says sign-in continues there, with Open again and
Cancel), else in an embedded Patchy view right in the row, which folds once that is true. The
machine-name line ("Setting up <host>") shows only in developer mode. Outside developer mode a
person can pair a host and finish setup without a local agent. Once a local agent is ready, the
welcome page is Patchy's own card (`PatchyFirstOpen.tsx`). A linked computer can use the same
card to create its first assistant. Only conversations count as signs the home was used before.

**Moving a chat.** Continue on another machine… moves any chat to a linked computer with its files,
the base's way. Its agent then works as that computer: the MCP gateway there decides its tools under
that computer's own sign-in, and the chat's tool switches start fresh, so a chat with Patchy off has
it on after a move. An assistant's conversation and its scheduled runs stay where they are.

**Connected computers.** See [Run agents on another computer](docs/user/patchy-host.md) for pairing,
services, schedules and agent links. Each assistant, draft, run and proposal is identified by its
own computer and local ID. Today combines live results. Only navigation retains disconnected
assistants and run thread IDs. A preferred host that goes offline or is removed never silently
redirects new work to another computer. The window uses its own company account for tools when
connected, otherwise the selected host's catalog. The host keeps its own Patchy connection. Desktop
forwards the browser callback to the host without transferring a browser session.

## Signing in to Patchy

The app is an OAuth client of Patchy, as any connected agent is (`PatchySignIn.ts`,
`PatchyCredentials.ts`, `PatchyAccount.ts`; the client's `patchySignIn.ts`, `patchySignIn.logic.ts`
and `PatchySessionHost.tsx`). Where the instance offers it, consent goes through the person's own
browser and the code exchange gives the app's window a one-use sign-in. Otherwise consent
opens in the app's embedded view.

- **Where.** `https://cloud.patchyhq.com` unless `PATCHY_DESKTOP_INSTANCE` names another (an https
  origin, or plain http only on a loopback dev origin, `localhost`, `*.localhost`, `127.0.0.1` or
  `[::1]`; anything else, such as the dev launch's `none` or plain http elsewhere, means sign-in
  isn't available). The app
  names itself with a Client ID Metadata Document: `PATCHY_DESKTOP_CLIENT_ID`, or
  `PRODUCTION_CLIENT_ID` in `PatchySignIn.ts`, `https://patchyhq.com/desktop/client.json`, a static
  file on Patchy's website (the website's repo holds it and says why it can't move).
- **The document** must be served at a stable public https URL with a non-root path, as JSON with
  `client_id` equal to that exact URL, `client_name` "Patchy Desktop", `redirect_uris`
  `["http://127.0.0.1/callback"]` (only the port varies), `token_endpoint_auth_method` `"none"`,
  `grant_types` `["authorization_code", "refresh_token"]`, `response_types` `["code"]` and
  `application_type` `"native"`, at most 5 KB, answered 200 with no redirect. A dev instance fetches it
  with production's rules (https, public addresses), so a local run uses the real one at patchyhq.com
  (its only fetch from the internet); `pnpm dev mcp-token` skips consent.
- **The flow.** Sign in reserves an attempt (with an id) and discovers the instance's metadata,
  following no redirect and within ten seconds. Nothing is asked of an authorization server other
  than the instance itself, and every advertised address must keep credentials with it
  (`endpointsAllowed`): the issuer is the instance, consent is on its origin, the door is exactly its
  `/mcp`, and the token endpoint is on its origin or, for a dev instance only, exactly
  `http://127.0.0.1:<its port>/oauth/token`; a stored pair is held to the same rules when it loads.
  The route comes from the same metadata (`signInRoute`): the person's own browser only when
  `patchy_browser_sign_in_client_id` equals this app's client id exactly, else the embedded view.
  It then starts a one-shot listener on `127.0.0.1:<any port>/callback` and hands the client Patchy's
  consent page and its route. On the browser route the client opens it through the desktop's own
  way of opening a link (`shell.openExternal`), and the line says "Sign-in continues in your browser."
  with Open again (the same page) and Cancel (this attempt); no view shows. On the embedded route it
  opens as a top-level page in the embedded Patchy view on the shared profile: Patchy's own sign-in
  if the window isn't signed in, then consent. The listener takes only an answer
  with this attempt's random `state` (another is refused and the attempt keeps waiting) and Patchy's
  exact `iss`, and exchanges the code at once (no redirect, within twenty seconds, its answer's body
  included) with the PKCE S256
  verifier, the exact redirect and `resource`. An exchange that fails is never retried, since a
  replayed code ends its connection: the person starts again. The embedded view then lands on
  Patchy's Home; the person's browser gets a page saying "Signed in. Go back to the Patchy app.", and
  the app's window comes forward (the base's `revealWindow`, where the platform lets it).
  The person and company shown are what the connection reports (`find_patches`' `actingFor`). An
  attempt waits ten minutes, as long as the consent page lasts. A newer start or a sign-out ends the
  attempt before it (its listener closes); Close cancels only the attempt its view was opened for
  (the client holds its id); only the current attempt may commit its pair or clear itself
  (`makeAttempts`), so overlapping starts, cancels and finishes never act for one another. A sign-in
  waits for a sign-out that is under way or didn't finish: Sign in is disabled, and the server
  refuses to start over a cleanup that is still pending.
- **The window's sign-in.** On the browser route the exchange's answer may carry
  `patchy_browser_sign_in`, an address that signs a browser in once, within a minute, and lands on
  Home, or `patchy_browser_sign_in_error` (`unavailable`, `rate_limited`) instead (`handoffOf`; never
  on a refresh). The address is used only when it comes alone and only as https, or plain http on
  the instance's own loopback dev origin, with nothing before its host. It is a credential: the
  server keeps it in memory only, for at most its minute, and hands it once to the client that started
  the attempt (`patchy.takeWindowSignIn`, scoped as credentials are, `providers:manage`), then forgets
  it; nothing logs it (the server logs only `handed`, `unavailable`, `rate_limited`, `refused` or
  `none`). The client opens it at once in an unseen view on the shared profile (not one of the
  panel's tabs, which are what an agent's browser tools address, and kept in no history), drops it
  once a page of the instance loads or after twenty seconds, and checks the window afresh: only that
  check, signed in as the connection's person, counts. Adding this computer opens its approval page
  in the app by itself only then, already signed in (`computerStepMayOpen`: approving it adds the
  computer as whoever the window is); otherwise Finish setting up opens it. A window that isn't
  signed in (an error, no address, an address refused, used or run out, or a check that disagrees)
  leaves the person connected, agents working, and the line says "Connected. Tools in this app need
  one more sign-in." with Sign in: the embedded window sign-in below, the fallback. If the window is
  signed in as someone else, there or afterwards in that sign-in (its view folds once checked), the
  line names them with Sign out, which signs the window alone out through Patchy's own logout (the
  connection stays), then offers the same. Once the check has seen the window signed in from it, the
  hand-off is over (`confirmed`), so a session ending later is not read as its failure; a sign-out or
  a new sign-in forgets a hand-off outright, an unopened address included. Later, when the window's session ends while the connection lives, its Sign in
  goes through the browser again where Patchy offers it (the server learns the route from the metadata
  once while connected; `browserSignIn` in the status): a whole new sign-in, since only a code
  exchange hands the window a sign-in. Nothing renews silently.
- **Test runs.** `PATCHY_DESKTOP_BROWSER`, an absolute path, makes the desktop open every outside link
  with that command (the link its one argument) instead of the desktop's opener
  (`apps/desktop/src/patchy/patchyBrowser.ts`, hooked into `ElectronShell.openExternal`), so a run
  can hand consent to a headless browser it drives. A run against a local instance always sets it.
- **One owner.** The server owns its home (the base's ownership lock), so it alone holds the pair
  (`PatchyCredentials.ts`). Refresh is one at a time and re-reads what is held first; every change is
  fenced by a generation, so a sign-out (or a sign-out and a new sign-in) while Patchy is answering
  a refresh drops the late reply. The new pair is stored before the old one leaves memory; a crash
  between Patchy rotating and the store finishing is recovered at the next start within Patchy's
  one-minute replay window, and past it ends in Reconnect. An access token is refreshed a minute
  before it expires, and a 401 gets one refresh and one retry (Patchy refuses a token before it
  runs anything); a second 401, or a refresh token Patchy refuses, ends the connection here too.
  A token goes only to a caller bound to the sign-in held now (`access(bound)`, the credential's own
  generation, above): one set up as one person never calls as the next, and is refused before a
  token is read or a refresh is asked for; a call refused under one sign-in is never retried with
  another's token. The agent is told the person's next message continues as whoever is signed in.
- **Forgetting.** The store keeps one record, replaced whole: a pair, or "signed out" (noting, after a
  sign-out, that the window's logout is still to finish). Sign-out and an ending replace it with
  "signed out" (or, failing that, remove it), so there is no second file to disagree with and an
  older sign-in can't come back. A cleanup that could do neither, after a sign-out or an ending,
  leaves calls stopped (the pair is gone from memory at once), and the status says so whichever way
  it came (`cleanupPending`): "Sign-out didn't finish on this computer. Quitting now can bring the
  sign-in back.", with Try again, and no sign-in (or Reconnect) starts until it finishes. When the
  disk refuses writes there is nowhere durable to note it, hence that line. Only once the pair can
  no longer load does the app say signed out and go on to the window's logout.
- **Storage.** The pair is in the server's own secret store (0600 in a 0700 folder, replaced
  atomically), sealed with AES-256-GCM under a key the desktop keeps in the OS's encrypted storage
  through Electron's `safeStorage` and hands the server over the bootstrap file descriptor
  (`apps/desktop/src/patchy/patchyCredentialKey.ts`). Fallback: with no OS store (Electron reports
  none, or Linux has only its plain-text backend) and in the browser client, there is no key and
  the pair is the permission-protected file alone. A sealed pair this run can't open reads as
  signed out and is left in place.
- **Live.** Every change moves the connection's generation and is mirrored to the connection every
  synchronous reader sees (`setPatchyConnection`): new sessions, the standing instructions, the door
  and the local endpoint follow at once, and the client's status poll brings it to the screens. A
  conversation whose session was set up under an earlier generation, with Patchy then or now (opened
  before a sign-in, or holding Patchy before a sign-out), follows at its next message; one that had
  no Patchy and gains none, Patchy switched off say, is left alone (`PatchyFollow.ts`, from
  `patchyDispatch`): its sessions are detached in one command, the base's own detach for a tools
  change asked for with the switches unchanged (`detach` on `thread.tool-overrides.set`, which leaves
  the stored switches alone inside the serialized command, so a change made meanwhile stands), which
  the base refuses while the thread has unfinished work; its next turn is set up with the tools,
  instructions, connection and a new MCP credential of now. Until then its Patchy calls are refused. Live route checks
  (`PatchyAgentTools.routeNow`) only read: nothing but a session's setup records what it was set up
  with.
- **States**, each one line where the row, the sidebar or Settings already speaks, with its way out,
  taken from what Patchy itself answered (the callback, a structured refusal, its signed-out
  signal), never guessed from a page title: not signed in (Sign in); signing in, while Patchy's own
  page in the view says whatever else it needs (agent access off, no company yet, terms, deactivated,
  run out); sign-in continuing in the person's browser (Open again, Cancel); connected with the
  window needing one more sign-in after a browser sign-in (Sign in, embedded); connected as the
  person at the company; agent access off once connected, naming the
  admins Patchy names (All patches still opens); turned down, ran out, or a callback or exchange that
  failed (Sign in); Patchy unreachable (Try again, which asks Patchy for the tool list); the
  connection ended (Reconnect, and a session's call is refused in plain words); the window signed out
  (Sign in, for the window alone, at the address Patchy's door advertises in `x-patchy-sign-in-url`,
  which the server asks the instance for), signed in under another name (Sign out), with a step left
  in Patchy (All patches opens it), deactivated (Sign out), or not checkable (Try again, connected
  or not); signing out, a sign-out
  that didn't finish here, or a window that couldn't sign out (each Try again); signed out here, with
  where the connection stays listed; and sign-in not available. Turned down is all the callback
  says: the person's Deny and Back from Patchy's agent-access-off page answer the same.
- **The window apart from the pair.** The window's sign-in is checked whenever an instance is set
  up, connected or not, so a person signed in to Patchy whose consent was refused (agent access off
  at their company) still gets All patches and Sign out, as does one with a step left or a
  deactivated account.
- **Sign out** (Settings › General › Patchy › Account, or the sidebar's line) drops the pair on the
  server at once, then, once its saved pair can no longer load, loads Patchy's Home in an unseen
  view. Served as the door, the window is already signed out; otherwise it submits Patchy's own
  same-origin logout form from that page (every page for someone with a session carries one, Home,
  the terms prompt, Join and the deactivated page; a form, unlike a fetch, is allowed by all their
  CSPs; script runs only on the configured instance's origin). Wherever that answer lands, Home is
  loaded afresh, and only Patchy's door answering there says done. Patchy's own failure (a 5xx that
  clears nothing), any other answer, or none within fifteen seconds says the window couldn't sign
  out, with Try again, and always beside it a second way out, Sign out here: it deletes the cookies
  Patchy's site is sent in the app's profile by name, domain and path, its host-only ones at any
  path and its parents' domain-scoped ones as Patchy's own logout expires them, and nothing else of
  the profile (`patchy/siteCookies.ts`), then finishes the sign-out locally, saying in one line that
  Patchy couldn't confirm it. The window's logout is pending with
  the server, in the one record, with the Patchy origin it belongs to and an id, until a client
  reports that id done (`patchy.windowLoggedOut`, idempotent: an older id changes nothing). An app
  quit mid-way resumes it at the next launch against that origin only, whatever instance is set up
  then. Until it is done no sign-in starts, from this client or another on the same server. A lost
  acknowledgement, confirmed or finished here, is sent again while the server is connected; with
  the server gone the retries stop, and its return starts them again. A window still showing an old
  failure drops it once the server has let go of the id. The browser client, with no window of its own, reports it done at once. It clears Patchy's
  cookies and nothing else in the shared profile. Patchy keeps listing the connection on Your agents
  until the person disconnects it there or it idles out; the app says so.

## Building

Sign in goes straight on to building (`PatchyBuilding.ts`, owned by `PatchyAccount.ts`): the app keeps
its own copy of the `patchy` CLI and adds this computer to Patchy itself. Nothing touches a CLI the
person installed, its login, `~/.patchy` or `~/.local/bin`; Patchy's public `install.mjs` and
`patchy setup` never run.

- **This computer.** Once consent finishes, the app starts Patchy's device login
  (`POST /api/login/device`, named after the computer), opens Patchy's approval page in the same view,
  and shows the code in the view's own header (`Add this computer · ABCD-EFGH`) with one line beneath:
  Patchy's page says a terminal ran `patchy login`, and it was this app. It polls
  `POST /api/login/device/token` at Patchy's interval, five seconds more on `slow_down`, until
  approved, denied, expired, or an answer was lost (`unknown`: Patchy may list the computer with no
  login here, and the line says it can be removed on Your agents). The machine login goes into the
  CLI's own state dir (`<home>/patchy/cli/state`, `credentials.json` keyed by instance, owner-only,
  as `patchy login` writes it). Closing the view while it waits for approval stops that wait,
  full-window too, where it starts while the view still holds the consent attempt: using tools still
  works and building says Finish setting up. A CLI install under way is never stopped by closing:
  approved with the download still running, building goes on to ready, or to Try again.
- **The CLI.** `GET /api/release`; the tarball is checked against its SHA-512, unpacked (plain files
  and folders under `package/` only) into `<home>/patchy/cli/releases/<release>-<digest>`, probed
  (`--version` must print the release), and only then is the launcher switched to it; the one before
  stays for a command that started on it. Archive paths are refused under either slash, and each file
  is checked inside its folder before it is written. It runs on the app's own runtime: the server's
  executable with `ELECTRON_RUN_AS_NODE=1`, through `bin/patchy-node`, whose preload points
  `process.execPath` at itself, so what the CLI starts again (its dev loop keeps only `PATH` and
  `HOME`) runs as Node too.
  `bin/patchy` pins the instance with `--api-url` (a worktree's dev config and `PATCHY_API_URL` don't
  win), sets the state dir and unsets `PATCHY_API_TOKEN`. A release already staged works at launch,
  offline included; a newer one is fetched when the app starts and when the person sends a message
  (at most every ten minutes), never on a timer. `bin/patchy-update` does the same from a session,
  when the CLI says its release doesn't match: it runs the server's own entry again
  (`__patchy-update-cli`, dispatched in `binMain.ts`), and a failure keeps the CLI it had. The two
  take `<home>/patchy/cli/stage.lock` in turn around stage, switch and prune (a lock whose process
  is gone is taken over); the second waits, then finds the release staged.
- **Sessions** get the launcher folder first on `PATH`, a fallback folder last (`fallback/`: the
  app's runtime as `node`, through `patchy-node`, and a downloadable build's own `pnpm`, so a
  computer with neither can build while a person's own come first), the CLI's variables and, in the
  standing
  instructions, the path of the release's own skill (`global-skill/SKILL.md`), which `patchy setup`
  would have linked into every agent's home. That skill's examples save pages to `~/Patchy`, so the
  instructions say a page goes in the app's projects folder too, wherever the skill says
  `~/Patchy`. They also say never to run Patchy's install line or `patchy login` here: on a release
  mismatch, `patchy-update` for the app's own `patchy`, `pnpm patchy refresh` for a repo's pinned
  CLI; when a login is missing or refused (told to log in, or "Missing or invalid API token"), tell
  the person to press New patch and Reconnect. New patch works from the sidebar, and decides its
  folder when it makes it, so the first sign-in after launch gets an empty patch folder.
- **Who it acts as.** `/api/me` with the machine login, shown in Settings › Patchy › Building beside
  the connection's person; when the names plainly differ, one line says so with Sign out. It is asked
  at launch, at sign-in and when New patch opens. New patch says it is checking until Patchy
  answers, and shows the form only once building is ready: a login Patchy ended (say, disconnected
  on Your agents) shows Reconnect, a pushed status that moved on since the answer replaces it, and a
  check that failed offers Try again. Nothing asks on a timer.
- **States**, one line each with a way out, in the Patchy row of the first open and welcome page and
  in Settings: not set up (Finish setting up, with why the last try stopped), setting up (the code
  while it waits), ready, this computer's login ran out (Reconnect, using tools still works), the CLI
  couldn't be set up (Try again), offline (Try again).
- **Sign out** also ends this computer's login (`POST /api/logout` with it) at the origin saved with
  it, even when the connection had already ended, so it leaves Your agents, and removes it here
  (`credentials.json`, `device-login.json`). Unconfirmed, the "couldn't confirm" line says so, as it
  does for a login file that can't be read (only a missing one means no login); a login the disk
  wouldn't remove says sign-out didn't finish. The rest of the CLI's state stays:
  `patches.json` (which page is which patch) and publishes to recover, so a page published again
  after signing back in updates its patch. The staged release and launchers stay too.
- RPCs: `patchy.setUpBuilding`, `patchy.cancelBuildingSetup`, `patchy.recheckBuilding` (New patch);
  the status carries `building`.

## The downloadable build

**Arch Linux and Omarchy**. [Set up pacman once](docs/user/patchy-arch.md) and open Patchy
from the app menu. Quit it before `sudo pacman -Syu` and reopen it afterward.

For other systems, open [the latest release](https://github.com/allisonmahmood/patchy-desktop/releases/latest).

**Mac**. Drag Patchy into Applications or your own `~/Applications` folder. The app checks
at startup, hourly and on wake, then downloads a new stable release for your chip in the
background. No GitHub login is needed.
Choose Install when you're ready to restart. Patchy checks and prepares the app before
quitting, which can take a minute. Running local tasks will be interrupted.
**Check for Updates** in the app menu or Settings › About checks immediately.
If the app can't update, choose **Open GitHub** in the notification or **Open releases**
in the app menu's error dialog and replace it manually.

You can still confirm a Mac update from a paired computer. Only do that when you can
get back to the Mac if needed. macOS may ask you to approve the new build or grant
keychain access again. A standalone host installed with `patchy-host.sh` updates separately.

**AppImage and manual installs**. Check for Updates opens the release page. Compare its
version with the one in About. Quit Patchy before replacing the app. Conversations,
assistants and settings stay in place.

| Computer           | Latest installer                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Mac, Apple silicon | [Patchy-arm64.dmg](https://github.com/allisonmahmood/patchy-desktop/releases/latest/download/Patchy-arm64.dmg)             |
| Mac, Intel         | [Patchy-x64.dmg](https://github.com/allisonmahmood/patchy-desktop/releases/latest/download/Patchy-x64.dmg)                 |
| Linux, x86-64      | [Patchy-x86_64.AppImage](https://github.com/allisonmahmood/patchy-desktop/releases/latest/download/Patchy-x86_64.AppImage) |

On a Mac, [replace the app in Applications](#first-open-on-a-mac). On Linux, replace the
[AppImage](#first-open-on-linux) and mark it executable again. Local voice cleanup has no
native ONNX binding on Intel Macs.

### Cut a release

Run [Patchy installers](https://github.com/allisonmahmood/patchy-desktop/actions/workflows/patchy-release.yml)
on `main`. The workflow assigns `0.2.<run number>` to the app, client and server. Pull requests
that change packaging exercise the builds and leave five-day artifacts. Those runs use numbers
too, so published versions can skip numbers. Only a manual run on `main` publishes.
On each platform the workflow builds the matching standalone host from the installer stage,
installs it in a temporary home and pairs with it on loopback. After verifying the downloads and
checking that the commit is still current, it tags the commit and publishes all three installers,
the three host archives, `patchy-host.sh`, the signed pacman repository and `SHA256SUMS` together.
The Linux job packages the same Electron bundle for Arch. The publish job needs the
`PATCHY_ARCH_SIGNING_KEY` secret (an armored OpenPGP signing key) in the `pacman` environment,
restricted to the `main` branch. Its fingerprint must match the one pinned in
[setup](scripts/patchy/arch/install.sh). Losing the key requires enrolling a new one on each
computer. Pull requests test with disposable keys.

Keep the repository public and never mark a hand-created release as latest. Every latest release
must include the signed pacman database or system upgrades can fail on every enrolled machine.
When changing the setup script, update its SHA-256 checksum in the [Arch guide](docs/user/patchy-arch.md).

If `main` moved, start a new run. Earlier releases keep their files at their versioned tags.
The Mac updater trusts this repository's latest stable release and the SHA-256 digest GitHub
reports for each DMG. An ad hoc signature checks the bundle's integrity but cannot identify its
publisher. Keep release access restricted and ship fixes as new versions. The installer checks
the image again and verifies the staged app before stopping work. It keeps the old app until
macOS accepts the launch and attempts to restore it if the launch is refused. A crash
after macOS accepts the launch requires manual recovery from a known good release.

### Build locally

`pnpm patchy:dist` (`scripts/patchy-dist.ts`) builds an app someone downloads and opens, on the
computer it is for. It uses the release tag at HEAD or the server manifest version. Set
`PATCHY_RELEASE_VERSION` to build a specific `X.Y.Z` locally.

- **Linux**: `release/Patchy-<version>-x86_64.AppImage`, about 280 MB, in about three and a half
  minutes from cold (a minute warm).
- **Mac**: `release/Patchy-<version>-arm64.dmg` for Apple silicon, about 260 MB, in about five
  minutes from cold on an M-series Mac mini (two warm). `--x64` builds `Patchy-<version>-x64.dmg`
  for Intel Macs instead.

It:

- refuses a checkout with uncommitted changes (`--allow-dirty` builds one anyway) and any `.env`
  file a build would read (the repo root's, or an app's), clears the old output, and builds with
  only the environment the tools need: the app is what the commit says;
- builds the production bundles: the desktop's main process, and the server with the web client in
  it;
- stages them with only the packages they load from disk (the base's own lists of runtime externals
  in `scripts/lib`), installed frozen to the workspace lockfile for the target's system and chip,
  cut to one importer of their entries, with the workspace's settings, catalogs, overrides,
  patches, pnpmfile and pinned pnpm; the release age is never lowered;
- brings pnpm: pnpm's own native binary for the target (`@pnpm/exe.linux-x64`, `.darwin-arm64` or
  `.darwin-x64`, 12.20.0, which the `pnpm` package would otherwise download on first use), from its
  npm release, checked against a pinned SHA-512 for each, into `resources/pnpm`. Nothing is fetched
  when the app runs;
- packs it unsigned with the base's electron-builder, on Electron's release zip for the target
  checked against the checksum Electron's own npm package pins (`checksums.json`) and unpacked
  fresh: a mismatch refuses the build. No rebuild of native packages: `node-pty` and the others ship
  their own prebuilds, and only the target's are kept. No Developer ID, no notarising, no
  publishing;
- on a Mac, signs the app ad hoc (`-`): Apple silicon runs no unsigned code, and a bundle whose seal
  verifies is what lets macOS offer Open Anyway for a download instead of calling it damaged.
  electron-builder signs every executable inside (the helpers, the frameworks, pnpm, the native
  modules, Cursor's helper) with no hardened runtime, which is for notarising. The finished dmg is
  mounted and refused unless its app verifies (`codesign --verify --deep --strict`) and every
  Mach-O file in it is validly signed and has code for the target chip (the first build found an
  Intel-only module in the Apple silicon app, which macOS 28 won't open);
- carries the base's MIT notice verbatim in the app's `resources/third-party-licenses/` (on a Mac,
  `Patchy.app/Contents/Resources/third-party-licenses/`), and fails when the finished file doesn't;
- puts Cursor's pinned helper for the target beside the archive (`resources/node_modules/@cursor`),
  where its SDK looks for real files, and leaves dependencies' own tests out.

Left out on purpose: the base's optional native helpers (process telemetry's resource monitor,
browser cookie import, window capture, and on a Mac its Apple Speech dictation), so those features
don't work in it; passkeys in the browser panel also need a signed Mac app's entitlements. Building
needs what the repo already needs, and the network (npm, Electron's release, the packager's AppImage
runtime or dmg tools): on Linux `unzip`, a C/C++ toolchain and Python for `node-pty`'s install step;
on a Mac Apple's command line developer tools (`codesign`, `ditto`, `hdiutil` and `lipo` come with
macOS and them).

**The oldest system it runs on**: on Linux glibc 2.30 or newer, so Ubuntu 20.04, Debian 11, Fedora
31 or later (the file finder's library; the terminal's `node-pty` prebuild needs 2.28, Electron
2.25); tried only on Arch. On a Mac, macOS 13 (the app's declared minimum); tried only on macOS 27.2
on Apple silicon. The Intel dmg passes the same checks but hasn't been opened on an Intel Mac.

The packaged app is the real-use launch, sharing nothing with the dev launches:

- **Home `~/.patchy-desktop`**, the base's default for an installed app (the dev runner strips it
  from dev launches for that reason): server state in `userdata/` (the sealed sign-in in
  `userdata/secrets/`), building in `patchy/cli/`, the base's `bin/patchy-desktop`.
  `PATCHY_DESKTOP_HOME` moves it. `pnpm patchy:desktop` keeps its home in
  `<dev root>/home` and `pnpm patchy:app` in `~/.patchy-desktop-app`; a plain
  base `pnpm dev:desktop` (not one of ours) uses `~/.patchy-desktop/dev`.
- **Chromium profile**: `~/.config/patchy-desktop` on Linux, `~/Library/Application
  Support/patchy-desktop` on a Mac, beside the base's `patchy-desktop-backend-recovery`; the key file
  the sign-in is sealed with (`patchy-credential-key.bin`) is in it. The dev launches keep theirs in
  their homes. `PATCHY_DESKTOP_USER_DATA` moves it.
- **The OS's secret store** holds that key's own key: on a Mac the login keychain's "Patchy Safe
  Storage" (account "Patchy Key"), made at the first open.
- Patches' repos in `~/Patchy`, Patchy at `https://cloud.patchyhq.com`, no connection file, no dev
  runner and no seeding. Its server takes the first free port from 4773.
- **Sign in to Patchy signs in to production.** Signed out, the server asks production one thing,
  without credentials: its home page, for the address its sign-in lives at. Signed in, it also reads
  production's public OAuth metadata once, for the window's sign-in route. A test run that
  shouldn't reach production at all sets `PATCHY_DESKTOP_INSTANCE=none`, or points it and
  `PATCHY_DESKTOP_CLIENT_ID` at a test instance. The base still asks npm for agents' latest
  versions, Meta's API from a provider check, and Chromium for its component updates.
- **Building on a computer with no developer tools**: sessions find `node` and `pnpm` in building's
  fallback folder, last on PATH (Building › Sessions), so a person's own come first. On a Mac the
  base also adds whatever Homebrew folders the person's shell has, so a Homebrew `node` or `pnpm`
  wins there too. The app's own `patchy` stays first, as in Building.

On a real install it also writes, in the person's home: `~/.local/bin/patchy-desktop`, a link to the
home's `bin/patchy-desktop` (the base's first-launch command; a line in a shell file only if the
person asks in Settings). On Linux, a hidden URL handler,
`~/.local/share/applications/com.patchyhq.PatchyDesktop.desktop`, with its icon, and
`x-scheme-handler/patchy-desktop` in `~/.config/mimeapps.list`; it adds no menu entry. On a Mac, the
app declares `patchy-desktop:` itself, and macOS keeps its preferences in
`~/Library/Preferences/com.patchyhq.patchydesktop.plist`.

### First open on Linux

An unsigned build gets no warning:

1. Download the file and make it executable (its Properties › Allow executing as program, or
   `chmod +x`).
2. Double-click it. Without FUSE it needs `--appimage-extract-and-run`. Ubuntu 24.04 and later
   restrict the user namespaces Electron's sandbox uses, so there it may need `--no-sandbox` (not
   tried: this machine runs Arch).
3. While no agent is set up, the first open is the base's welcome page: Claude offers Install, Codex
   Set up. Install opens a terminal in the app with the agent's native installer typed in
   (`curl -fsSL https://claude.ai/install.sh | bash`, no Node needed) and waits for Enter; its
   sign-in (`claude auth login`) follows. With an agent ready it is Patchy's own first open.
4. To open it again, double-click the file again (the app adds no menu entry; AppImageLauncher or
   Gear Lever can).

### First open on a Mac

What a person does on macOS 27 with the unsigned dmg. Tried on the Mac mini (macOS 27.2.1, Apple
silicon) with a copy carrying the quarantine attribute Safari gives a download. Over ssh there is no
screen-recording permission, so macOS's own dialogs were seen in its logs and window list, not on
screen; each step says what was seen.

1. Download `Patchy-arm64.dmg` (an Intel Mac takes `Patchy-x64.dmg`) and open it from Downloads. It
   opens as "Patchy <version>-arm64" with Patchy and a link to Applications. _Seen: it mounted, as a
   quarantined disk image._
2. Drag Patchy onto Applications, then eject the disk image. Open Patchy from Applications, not
   from the disk image. _Seen with `ditto` standing in for Finder: the copy kept the download's
   quarantine. Finder also records the move, which a `ditto` copy doesn't, so this copy still ran
   from a temporary location._
3. Open Patchy (Launchpad, Spotlight, or double-click). macOS refuses it with a dialog, on macOS 15
   and later titled "“Patchy” Not Opened": Apple could not verify it is free of malware. Press
   **Done**, not Move to Trash. _Seen: Gatekeeper rejected the app ("Code did not match any
   currently allowed policy"), held its process before it ran, and a system alert opened. Its
   text couldn't be read here; the wording is Apple's for this case. It wasn't the "damaged" alert,
   which has no way past it: the app's signature verified._
4. Open **System Settings › Privacy & Security** and scroll to Security: "“Patchy” was blocked to
   protect your Mac." Press **Open** beside it, then **Open Anyway**. The button is there for about
   an hour after step 3; past that, open Patchy again to get it back. _Not reached: it needs a
   click. The order is Apple's for macOS 27 ("Open a Mac app from an unknown developer")._
5. Enter the Mac's login password and press **OK**. Patchy opens, and opens normally from then on.
   _Not reached: it needs the owner's password._
6. Answer the dialog of step 3 first: while it is on screen, every later open of Patchy waits
   behind it, from Applications or a fresh copy at the same place. _Seen: two later opens sat
   before the app's first instruction until killed._ A copy that was never quarantined, at a path
   macOS hadn't seen, opened at once, which is how the rest was tried.
7. The first open: with Claude Code or Codex installed and signed in, Patchy's own first open (the
   agents, Patchy's row, name your assistant); without one, the base's welcome page offers to
   install it (step 3 of the Linux list). _Seen with agents ready: the row said "Sign-in to Patchy
   isn't available here yet."; against a test instance, Sign in, Patchy's sign-in and consent, the
   computer step with the same code in the app and on Patchy's page, then "Jordan Lee at Brightline
   Studio · Signed in to Patchy". The key landed in the login keychain at the first open, the
   sign-in survived a restart with no keychain prompt, a Claude turn read New Business through
   Patchy, and a tool was built and published with the app's own `node` (v24.22.1) and `pnpm`
   (12.20.0) on a PATH without either._
8. The first time the app or an agent runs `git` on a Mac without Apple's command line developer
   tools, macOS offers to install them (free, a few minutes); Patchy's CLI uses git only to label a
   publish. _Not seen: the mini has the tools._
9. A newer build: [install the update](#the-downloadable-build). If updating manually, drag it
   onto Applications and choose Replace. macOS may repeat steps 3 to 5. The keychain trusts the app by its
   signature, which an ad hoc build may keep when little changed. _Seen once: a newer build of the
   same version opened signed in, with no keychain prompt._ Expect any new build to ask: macOS asks
   once for the Mac's login password before the new build can read
   "Patchy Safe Storage": press **Always Allow** (Deny means signing in to Patchy again). _Not
   seen._

### What signing would change on a Mac

A Developer ID and notarization would let macOS verify the publisher across releases and
reduce approval and keychain prompts. We could then use Electron's standard Mac updater.
That requires the Developer ID certificate, notarization credentials and the hardened
runtime with Electron's entitlements. A configured update feed takes precedence over
the standalone Mac installer.

### Windows (not built yet)

- Target: an NSIS installer (or a portable exe), built on Windows, with `node-pty`'s win32 prebuild.
  The base ran its server there from a separate `server.asar` beside the app, which this script
  doesn't do.
- Unsigned first open: SmartScreen's "Windows protected your PC", then More info › Run anyway; some
  antivirus flags new unsigned installers.
- The CLI's dev loop: `patchy.cmd` has no `process.execPath` preload, and the CLI starts its dev
  loop from `process.execPath` with an environment that drops `ELECTRON_RUN_AS_NODE`, so it would
  start the app, not Node. It needs a launcher that keeps that child in Node mode (a preload that
  sets the variable for what it starts from `process.execPath`, or a small native shim), `node.cmd`
  and `pnpm.cmd` fallbacks (none yet), and `@pnpm/exe.win32-x64`.

## On an iPad or iPhone

The app in `apps/mobile-nitro` is the base's native one with Patchy's screens over it. It runs no
agents. It pairs with Patchy on a computer and shows that computer's assistants, chats and tools, so
both devices need to be on the same Tailscale network and Patchy needs to be open on the computer.

### Install it

This needs a Mac with Apple silicon, Xcode 27 with an Apple ID signed in (Settings › Apple Accounts),
Bun, and this repo with `pnpm install --frozen-lockfile` run. A free Apple ID is enough.

1. Plug the device into the Mac with a cable. Unlock it and tap Trust.
2. On the Mac's own unlocked screen, open Terminal in this repo and run `pnpm patchy:ipad`. macOS keeps
   the Apple account locked over SSH and from agents. The first build takes about ten minutes.
3. If it asks for Developer Mode, turn that on where it says and run it again.
4. The first time, allow the app on the device in Settings › General › VPN & Device Management.
5. Install Tailscale on the device and sign in to the same network.
6. On the computer, open Settings › Sharing & access, choose Create link, and scan its code in the app.
7. Open a tool once and sign in to Patchy with an email code. Tools share that one sign-in.

With a free Apple ID the app stops opening after 7 days. Run the command again and it opens with
everything it had. A paid team lasts a year. The script gives a free team's build an id of its own
(`com.patchyhq.mobile.<team>`), since Apple never lets a free team's id move to a paid one.

`pnpm patchy:ipad --simulator` puts the same release build on the open simulator. For development, run
`pnpm run ios` in `apps/mobile-nitro`, which builds the base's own project and reloads changes.
The script makes `ios/Patchy.xcodeproj` from that project each time and never edits it. Its test fails
when a base sync moves something the script changes.

`ios/Patchy/PrivacyInfo.xcprivacy` is the privacy manifest Apple requires of an upload. Update it when
the app's native code starts using another API on
[Apple's list](https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api),
or when Cloud keeps something new about the people who use it.

### What it shows

- Beside a detail column: a sidebar with Today, the assistants, the tools and recent chats. On a phone or
  a narrow window the same list is Today itself.
- A conversation is the base's thread view with an assistant's name on it, its proposals above the
  composer, and the tool its agent opened one tap away. A tool opens beside the conversation where there
  is room, in place of it where there isn't.
- A tool is a page on Cloud in the app's own web view (`PatchyPage` in `Modules/PatchyViews`), with its own sign-in. The
  page stays on Patchy's host and the `accounts.` and `clerk.` hosts beside it, through every redirect.
  Another site opens in the browser, and only from something the person taps.
- An approval for a schedule or a connection shows everything it grants, as the desktop's does.
- `@` in the composer lists assistants and patches first, as the desktop's does (`patchy/mentions.tsx`). A
  pick puts its record in the draft, where the base keeps those of its own mentions.
- New patch, under Tools, names a patch and opens a conversation in its project on the computer. It asks
  first whether that computer can build. Setting that up is done there.
- A profile adds, edits and deletes schedules (`patchy/PatchySchedules.tsx`). Days and times are wall-clock
  values of the computer's zone, so the native fields (`PatchyDateField`) read them in none.
- Settings › Computers › a computer is where its gateway is controlled (`patchy/PatchyGateway.tsx`): add a
  connection, sign in or out, switch it or its tools off, and see or remove the programs with access. A
  program's request waits at the top, as it does on Today. The gateway and its sign-ins stay on the
  computer, so it has to be awake. The base's Tools page, in Developer mode, lists every computer's
  connections at once.
- Signing in to a connection needs no pasting (`patchy/signIn.ts`, `PatchySignIn` in
  `Modules/PatchyViews`). The page answers at `127.0.0.1`, which is the device its browser runs on, so the
  app listens on that port while the system's sign-in browser is open over it. It takes only the answer
  with this sign-in's `state` and sends it to the computer, which alone holds the PKCE verifier. The
  browser shares Safari's sign-ins, so iOS asks once whether Patchy may use the site. Pasting the
  address remains for a page that answers anywhere else, or when the port is taken.
- Settings › Developer mode shows the base's own tabs, projects and source control.

Not there yet: signing in to Patchy with Google (Google refuses app web views), notifications (they need
a paid Apple team), and a run's card inside its assistant's conversation. The first assistant is named on
the computer.

## On Android

The same app. Everything in `apps/mobile-nitro/src/`, Patchy's screens included, is shared with the iPad and
iPhone, so a change to a screen reaches all of them. What it shows is listed above, under On an iPad or iPhone.

### One change, every device

- A screen, a word, a color or a rule: change it once, in `src/patchy/` or `packages/client-runtime/src/patchy/`.
- A native view of ours: its spec is in `Modules/PatchyViews/src/`, with Swift in `ios/` and Kotlin in `android/`.
  Change both sides. Kotlin that misses a new member of the spec doesn't compile. What a view allows and says is written
  in both (the sites a tool's page may show, what answers a sign-in), and nothing fails when only one of them changes.
- An icon: SF Symbols draw themselves on iOS, and Android draws the ones in `scripts/pierre-symbols.ts`. Add a new name
  there and run `vp run pierre-symbols` in `apps/mobile-nitro`.
- `src/patchy/platforms.test.ts` fails when a view has one side only or an icon has no Android drawing. It can't follow an
  icon's name through a variable.

Ask `Platform.OS` only for what the phones themselves do differently. So far that is one sentence, which names the device.

### Build it

`pnpm patchy:android` leaves `release/Patchy-<version>.apk`, signed and checked, to send to someone. It holds code for
64-bit phones alone, which every recent one is. It needs Linux on
x86-64 or a Mac with Apple silicon, a JDK 17 (`JAVA_HOME`), Bun and the Android SDK (`ANDROID_HOME`, or its usual folder)
with platform 36, build-tools 36, NDK 29.0.14206865 and CMake 3.22.1. `--install` also puts it on the connected phone.
`--emulator` puts the same build on the open emulator, signed with the debug key.

Every APK is signed with Patchy's one key. It is outside Git, in `~/.config/patchy-android` on Allison's ThinkPad
(`release.jks`, `password.txt`). Phones refuse an update signed with another key, so never make a second one: without the
first, everyone has to delete the app and pair again. The version is when it was built, so a later APK installs over an
earlier one and keeps its pairing.

### Install it

1. On the phone, open the APK, allow installs from the app it came in, and install it. Android 8 or later, on a 64-bit phone.
2. Install Tailscale and sign in to the same network as the computer.
3. On the computer, open Settings › Sharing & access, choose Create link, and scan its code in the app.
4. Open a tool once and sign in to Patchy with an email code. Tools share that one sign-in.

### Where it differs

- Back goes through a tool's own pages before it leaves the tool.
- A file a tool makes goes to Downloads, with Open beside it. iOS offers its share sheet.
- A schedule's day and time open Android's own pickers.
- Signing in to a connection opens a tab of the phone's browser over the app. Android freezes an app soon after another
  covers it, so a foreground service (`SignInService`) keeps this one awake until the page answers. Opening Patchy from its
  home screen icon meanwhile, or minimizing the tab, ends the sign-in, and the person presses Sign in again. Where Chrome
  was never opened, its welcome comes first, and the tab then stays until the person closes it.
- The text is in the phone's own font, as on iOS. The base's default on Android mixed two.
- The app leaves out the base's home screen widgets, as iOS's does.

Our colors, marks and manifest settings for Android are in `android/app/src/patchy/`, laid over the base's own.

## Today and the assistant screens

Outside developer mode only; developer mode keeps every base screen as it is, except that a
connection access card (Connections, below) comes up in any conversation.

- **First open** (`PatchyFirstOpen.tsx`): one card, three steps: the agents that are ready ("Signed
  in"), Patchy ("<person> at <company>", "Signed in to Patchy"; while the app's own sign-in hasn't
  finished, the base welcome's Patchy row with its Sign in), and naming the assistant (a sticker that
  takes the initial, four suggestions). Open Today calls `createAssistant` with `asDefault`, so the
  server makes the default only when there is none (a second window naming one gets the first), on
  an agent the card showed as ready: the person's default model when its agent is ready, else the
  first ready agent's own default. It then finishes setup. A home that finished setup without one
  (before these screens, or through the base page's Start without an agent) with no other computer gets the same card as
  its Today; with no agent ready it offers no naming, only Set up an agent (the base welcome's agent
  setup, `/welcome#agents:<environment>`).
- **Sidebar** (`PatchySidebarAssistants.tsx`, in `Sidebar.tsx`): Today with a count of what waits;
  Assistants, each opening its one conversation, no status tags, archived ones folded under Archived
  with Restore. With several computers, the icon names the host on hover and "+" asks which host
  to use. It offers setup on an empty host. Otherwise `askForAnotherAssistant.ts` opens that host's
  first assistant and sends "I'd like another assistant." as the person's message
  (queued behind a turn still going, with the model picked in that composer, if any), and the
  bundled skill asks its few questions; Recent, the base's list without assistants' conversations or run threads
  (`useRecentThreads`); Tools. Every row of ours has the height and type of the base's Recent rows.
- **Today** (`PatchyToday.tsx`, home at `/`, through `NoProjectsHero.tsx`): the date, then
  - _Needs you_ (`patchyNeedsYou.ts`; the rules in `patchyToday.logic.ts`, with tests): every thread
    whose conversation would show the person something to answer, read from the requests the
    conversation itself derives (`derivePendingThreadRequests`, through the base's
    `pendingRequestsAtom`), so a tool call the agent runs itself or a sign-in refresh never counts,
    and a question behind a sign-in still does. Only threads whose shells say a request is open (a
    flag, or a waiting run) have their details read. One request per thread, as its conversation
    shows them, keyed by exactly what the card shows of it and its id (`answerableKey`), so a request
    replaced, or changed under the same id in a way the person would see, gets a fresh card and an
    open menu closes, and a change they wouldn't see never remounts it; the card always holds the
    newest request, so a click answers it as it is now (`keepWaiting`); named by its assistant (its
    conversation or a run thread) or the chat's title. An approval is drawn by the conversation's
    own row (`TimelinePendingApprovalRow`: its detail, a push's branch, hook files and commands, the
    app asking, the reason, a safety check's note on Full access), given only the context it reads
    and no answer handler, so Today never shows less than the conversation; it is answered with the
    base's approval buttons below it (Approve the primary one). A single question picked from its options, while the agent waits on it, takes one click,
    shown with its header and each choice's description, unless the conversation holds a started
    answer (picks, text or attachments) to it or would show something about the choices that the
    card doesn't (a preview under a choice, an answer already written in), then only Open. That a
    written answer is also allowed (the main agents leave it unset, which allows one) hides nothing
    about the choices, and Open is on the card, so it still takes one click. Both are checked for the person's right to answer. A proposal's card
    that waits is there too, whole, with Create (or Allow) and Not now in place and Open, headed by
    the assistant that proposed it. Every item has Open, on the computer
    the thread lives on. A scheduled run's request also says when the run gives up ("Gives up at
    9:30": its time limit counts from its start, waiting included) and has Cancel run, which stops
    it as Cancel does (it reads Stopping until it has). An approval's buttons answer nothing until
    the card shows what it approves (an agent can publish a request before its detail;
    `approvalShown`), nor once Cancel run has begun. Then each schedule whose newest run (`lastRun`) failed or timed out, of an
    assistant that isn't archived, with Run again. Empty: "Nothing waits on you." The sidebar's count
    is the same list.
  - _This morning_: every run that ended since local midnight (`listAssistantRuns {since}`). A report
    worth reading (`attention`) or a run that ended without reporting (`unreported`) is a card with
    View run (its run thread); quiet runs fold into "N runs had nothing to say", which opens to who,
    which and when; each schedule's missed occurrences ("Spend check: Missed Mon 30 and Tue 1 while
    Patchy wasn't running.", true whether Patchy was closed or the computer slept with it open, and
    never that the computer was off) offer Run now, except an archived assistant's. Left out when
    empty.
  - _Tools_: tier 2 tools as tiles, each opening full-window as from the sidebar.

  Run again and Run now carry what the card showed (the failed run, or the missed record), and the
  server refuses either once that is no longer the schedule's state, in our history or the base's
  (the missed record must match exactly: the same record, its first and last occurrence and count). The date and
  This morning's cutoff turn over at the start of the next calendar day (one timer, re-armed after
  every firing, so a clock set back still turns it; a night whose midnight a clock change skips turns
  at its first instant) and when the window regains focus on a new day. Schedules, runs and cards are
  asked again when the server says one changed (`patchy.subscribeActivity`, pushed), when the
  window regains focus, and after the screen's own action; nothing asks on a timer. Times are written
  as the app's timestamp setting says (12-hour, 24-hour or the locale's).

- **An assistant's conversation** is the base's chat view. Its header (`PatchyAssistantHeader.tsx`,
  in `ChatHeader.tsx`) is the assistant's sticker and name, which open its profile, the base's
  guest sharing indicator with its Stop sharing while a share is on, and a menu (`…`) with Profile
  and **Start fresh** (`PatchyFreshStart.tsx`). Start fresh is offered once the conversation has had
  a turn and while nothing runs or waits on the person (no turn going or queued, no approval or
  question open, no background work: the server's own rule, `canStartFresh` in
  `patchyUpkeep.logic.ts`). It asks the server (`startAssistantFresh`); until a message uses the ask,
  the composer shows "Your next message starts fresh" with "<name> keeps its instructions and
  memory.", and its Cancel takes the ask back (`cancelAssistantFreshStart`; a conversation past its quiet limit still starts fresh). The banner reads
  the assistant's `freshStartArmed`, so it shows in developer mode too while an ask holds.
- **Where it started fresh** (`PatchyFreshStart.tsx`; words and place in `patchyUpkeep.logic.ts`, with
  tests): one quiet line across the conversation (the base's own divider) just before each message
  whose turn started fresh, in place of the base's "New session" line there. After a quiet gap it
  says how long ("Started fresh after 2 days": minutes under an hour, hours under two days, then
  days, from `idleSince` to the reset's `at`); asked for, "Started fresh". Its tooltip: "From here it
  starts without the messages above. It keeps its instructions and memory." Nothing above it is
  hidden. The line follows the base's own marker on the message, and the server's reset records
  (`listAssistantResets`) give the reason once the run has started; until then it reads "Started
  fresh". It sits after any run card from before the message, so the cards from the quiet spell are
  above it with what the assistant no longer has in front of it.
- **Run cards in the conversation** (`PatchyRunCards.tsx`; which and where in
  `patchyRunCards.logic.ts`, with tests). A run worth the person's time (a report to read, a
  failure, a timeout, no report: the server's cards) is a card; a run waiting on them is Today's
  card for its request, answered or cancelled in place, with when it gives up. A quiet run, one still
  working, one they cancelled and a missed occurrence are only logged (the profile's runs). Each sits
  where it happened, before the first message the person sent after it, or at the end; the base's
  timeline carries it as a row of its own (`patchy-run`). A card has the schedule's name and when it
  ended (its title as it was when it ran), what the run reported (or why it failed), Reply and View
  run. **Reply** arms the card in this window's composer, which shows "Replying to <schedule>" with
  Cancel reply on every path it sends from; one function decides both the banner and what the send
  carries, so outside an assistant's conversation or in developer mode there is neither. The next
  message sent from the composer carries the card's id (a `patchy-run` context record,
  `usePatchyReplyRecord` through `useComposerSend.ts`); the server swaps it for the run's report,
  which the agent gets beside the person's words, with a reference at the message's start that the
  conversation shows as a chip with the schedule's name. The card is marked replied, and its Reply
  goes, only once the base accepts that message; a refused send leaves it armed and unreplied for
  the retry. **View run** shows what the run did, read only, in
  the card: what it said, each thing it did, what it asked and what went wrong
  (`patchy.getAssistantRunSteps`), never its prompt or its thinking. Outside developer mode only.
- **Proposal cards in the conversation that asked** (`PatchyProposalCard.tsx`, rows of the same
  timeline hook as run cards, `patchy-run`): each card sits inside the turn that proposed it, before
  the next message of either side. A new assistant's card, as the mock's: its sticker and name, then
  Its job, It never, It stays quiet when, It can reach, Proposed schedule (or "It runs: When you ask"
  when it proposes none) and Agent, each as the server worded it, and Create <name> and Not now. Its
  schedules' card follows Create (or comes alone from `propose_schedule`): "Give <name> a schedule",
  each schedule's days and time with its first run and what a run does, Allow and Not now. While its
  own answer is on its way the buttons are off and read "Creating…" (no spinner). Then one line:
  "<name> joined your assistants" with Open (its conversation, while it exists), "Not created", "Not
  created: you replied instead", "Not created: <why>"; "Scheduled", "Not scheduled", "Not scheduled:
  <why>". A waiting card has the mock's shadow.
  A connection access card can come up in any conversation (Connections, below). A message to another
  assistant is "<from> wants to message <to>", "<to> has more access than <from>" and the message as
  written, then "Sent to <to>" with Open, "Not sent" or "Not sent: <why>".
- **`@` in the composer** (`PatchyMentions.tsx`, `client-runtime/patchy/mentions.ts`, outside developer mode)
  lists the person's assistants (not archived, never the one whose conversation this is) and their
  company's patches (by title or the name Patchy gives them) first, best match first, before the
  base's own items, which leave out assistants' conversations and run threads. A pick puts a chip in
  the message; on send each chip gets its record, rebuilt from the chip (`withPatchyReply`), also when
  a queued message is edited (`useQueuedRunEdit.ts`) and in a side chat (`useSideChat.ts`). An
  assistant's record names it only: the intake swaps it for its name and job, read from its
  `IDENTITY.md` (the text under "## Job", else its first paragraph), and says the conversation can't
  act as it, use its reach or read its memory (`AssistantMentions.ts`, `withMentions`, for every
  message, a new chat's first and an edited queued one). The conversation's own tools are untouched. A patch's record tells
  the agent the name Patchy gives it, to use with its Patchy tools. The sent message shows each chip
  with the assistant's sticker or the patch's square.
- **Profile** (`PatchyAssistantProfile.tsx`, `/patchy?assistant=<id>`, the route's own file): a page
  with an index (hidden on a narrow window). Every assistant, including the default, can have a
  picture. Pick the sticker next to its name to add one, then pick it again to change or remove it.
  Only a centered square thumbnail goes to the computer that hosts the assistant. Other connected
  clients read it there, without using Patchy Cloud.
  The name is editable. Escape puts the old one back. What
  it does: `IDENTITY.md`, rendered, and its skills under Knows how to. What it remembers:
  `MEMORY.md`, and Add appends one line as a list item; under it, **Starts fresh after**: 6 hours,
  18 hours, 2 days or Never, as the profile's other choices are drawn, saved as the server's
  `idleResetMinutes` (360, 1080, 2880, null). A limit set another way (the server takes 1 minute to
  30 days) shows as a choice of its own, in its place, while it is the current one ("1 minute",
  "12 hours", "7 days"). The page calls them its instructions and its memory, never by file name. Edit and Add follow `fileEditor` (`patchyProfile.logic.ts`, with
  tests): a draft saves against the hash it was read with for its whole life; while a save or an add
  is in flight its field is read-only, and each answer lands only on the attempt that sent it.
  Refused because the file moved on, the page says so, and once the file has been read again it
  shows the newer text above the draft and the person keeps theirs (saved against the text just
  shown, refused again if it moved again) or takes the new one. If the newer text can't be read, Try
  again reads it again and Cancel goes back to the draft, unsaved. A refused add keeps the line
  typed; an edit and an add never overlap. Each file's editor and its Add line live outside the page
  (`patchyFileEditors.ts`, per assistant and file, for the life of the window), so an answer that
  comes back after the person left still lands, and coming back shows the draft or the conflict;
  nothing typed is dropped but by the person's own Cancel or Take the new one, or deleting the
  assistant. Every message about the files, the server's included, says "its instructions" or "its
  memory", never a file name or a path (what went wrong underneath is logged); a file that can't be
  read says why, with Try again, never an older copy. One limit, 256 KB in UTF-8 bytes
  (`ASSISTANT_FILE_MAX_BYTES`), holds for reading and saving, so nothing is saved that can't be read
  back. What it can
  reach: Patchy's level (Off, Read only, Everything), each other server Patchy adds with a switch,
  the base's own permissions picker for its conversation, "Applies on next turn." while the record
  waits, a line for each of its runs in progress, every one ("… is running and may keep its current
  access until it ends": a run reaching Patchy natively keeps that server until its session ends,
  while the apps door checks reach on each call), the patchy-command line where read-only can't cover the shell, and
  "Your own agent settings and connections still apply." A permissions change reaches the
  assistant's idle run threads at once and a busy one when its run ends (`syncRunThread`); a run
  dispatched before that lands still starts no broader than its conversation (below, Schedules).
  When it runs (`PatchyWhenItRuns.tsx`): its schedules, each with its `problem` line when it has
  one, a switch that pauses and resumes it (Done instead for a once schedule whose time has passed),
  and Edit; Add a schedule; one line per schedule with missed occurrences, with Run now; and its last
  ten runs (missed records aren't runs). The form (`client-runtime/patchy/schedules.ts`, with tests): what it
  does, one of its skills or an instruction the person writes, and when, a time on chosen days or
  once on a day. Times are the computer's own clock, read in the zone the server reports (the same
  computer): a repeating schedule keeps its time of day through clock changes; a once schedule is the
  instant its day and time show, the earlier one when clocks go back, refused when clocks go forward
  past it or when it has passed; an edit that leaves a once schedule's day and time alone keeps its
  stored instant (read back from the fields, seconds or a repeated hour could move it). A schedule is
  named after its skill or its instruction's first line. Save sends it, Cancel drops the draft, and
  Delete asks once, saying its runs and their cards in the conversation go with it. A once time stored before the calendar
  check is shown as written.
  For any assistant but the default: Archive or Restore, and Delete after a confirmation. A profile
  link to an assistant that is gone says so, with Back to Today.

## Recent tidies itself

Chats in the sidebar are one-offs and patch builds. One that is done and has been quiet for a day
leaves the list by itself, through the base app's own settling (`apps/server/src/patchy/PatchyRecent.ts`):

- **The window** is the base's server setting `sidebarAutoSettleAfterDays`, in days; `null` is never.
  The base's default stays a week; Patchy sets a day once on each home, at start-up, through the
  base's settings service, and marks that in `assistants.sqlite` (`PatchyHomeDefaults.ts`), so a
  person's later choice is never overridden. A home whose window already differed from the base's
  default keeps it. The base's own Settings › Threads › Auto-settle offers whole days and off, and
  its "reset to default" gives a week, which then stays. Settings › General › Patchy has the same
  window as one row, "Finished chats leave Recent": After a day, After two days or Never
  (`PatchyRecentRow` in `PatchyDeveloperModeSection.tsx`). It reads and writes the base's setting
  through the same scoped settings as the base's row, so the two always agree; a window set there
  that isn't one of these shows as its own choice ("After 7 days"). Quiet means no message, run start
  or run end on the thread for that long. The base sweeps every minute and when a run ends.
- **Never settled**, whatever the window. The base already keeps a conversation that is running,
  waiting on a modelled request, holding work it awaits, pinned or snoozed. Just before it settles
  one, `keptInRecent` (in place of its terminal check) also keeps: an assistant's conversation or
  run thread; a thread one of the base's scheduled tasks is bound to (`continue` or
  `fresh_session`, from the task list the schedules service follows from before the first sweep);
  one the thread shell says waits on the person (its own summary, secret and link cards included);
  one with any queued run, whatever its newest run did; one with a provider command or monitor
  still running, such as a patch's preview; and one with a terminal whose process is live, a
  terminal the base would stop on settling included. So a chat with a running preview stays until
  the preview stops. The registry checks and the base's own terminal check are `keptInRecent`'s;
  the reads beyond them are `RecentReads` (`PatchyRecentReads.ts`), an optional service `server.ts`
  provides to the settling worker. Where it isn't provided (the base's own settlement tests) only
  the base's rules apply; a read that fails keeps the chat.
- **Out of the list, not gone.** Outside Developer mode the sidebar leaves settled conversations out,
  except the one open. Cmd+K finds them by typing: the palette's thread rows include settled ones,
  and for older ones the base's search returns their rows. Open, it shows the base's "Settled 2d
  ago · Un-settle". One action brings one back: that Un-settle, Un-settle in its menu, in the
  palette's actions for the open thread, or its shortcut; it then stays in Recent until a message is
  sent to it. Any message sent to it brings it back too, and it then waits for a whole new quiet
  window. Nothing is archived or deleted. The person-facing word is the base's, "settled",
  everywhere it shows (the open chat's line, the menu, the palette); Patchy's own row names no state
  ("Finished chats leave Recent"). "Archived" is never used for it: Archive is the base's other,
  stronger action, in the same menus.

## Auto by default

New chats and new assistants start in the base's `auto` mode, where the base starts them in full
access. Patchy sets the base's `defaultRuntimeMode` to `auto` once on each home, at start-up before
the server takes commands (while the assistants service is built, ahead of its repair), and
marks it in `assistants.sqlite` like Recent's window (`PatchyHomeDefaults.ts`), so a person's later
choice holds, and a home whose default already differed keeps it. The base's own default and its
tests are untouched. A conversation keeps the mode it was made with until the composer's picker,
or the profile's, changes it. An agent without Auto runs in what the base's own rule gives it
(`providerRuntimeMode`: Supervised):

- Auto as the agent's own: Claude (its auto permission mode; when the person's Claude settings or
  account turn it off, Claude asks and the conversation says why), Codex (approvals reviewed by its
  auto reviewer, in a workspace-write sandbox), Cursor (its auto-review, sandboxed), Grok and fx
  (which list Auto among their modes), and Antigravity when its session offers an auto mode;
- Auto taken as asking: OpenCode, which asks before shell commands and edits as in Supervised;
- Supervised: Kiro, Pi, Muse, and Antigravity without an auto mode. An ACP Registry agent lists no
  modes, so its conversation keeps Auto and asks as its own permission requests do (not tried).

## Assistants

An assistant is one continuous conversation with its own files (`apps/server/src/patchy/Assistants.ts`).
Its screens are below (Today and the assistant screens); the calls follow.

- **Made by naming it** (1 to 60 characters on one line), or by asking the default one (below). The
  first one made is the default:
  listed first, renamed only, never archived or deleted (the server refuses). There is no built-in
  name.
- **Its folder** is `<home>/assistants/<id>/`, keyed by an id that never changes: `IDENTITY.md`,
  `MEMORY.md`, `skills/<slug>/SKILL.md`. Its conversation is a base thread, made by the base's
  launch service in a base project rooted at that folder, so the folder is the agent's working
  folder and the agent edits the files with its own tools. A rename changes the row and the
  thread's and project's titles, never the folder.
- **The assistant is its conversation thread.** Every seam finds it by thread id
  (`AssistantRegistry.ts`): a second chat in its folder is not the assistant and gets none of what
  follows; a worker, delegated task, fork or side chat launched from its conversation (at any depth,
  traced by the lineage the base records) resolves its tools under its record, without its identity.
  What the seams know is published from one read of the rows and records, numbered so a late one
  never steps back; a new conversation's id is chosen with the base's own allocator, recorded and
  published before the launch, so no session of it resolves as an ordinary thread.
- **Who it is** (`AssistantContext.ts`): its conversation's standing instructions carry a block with
  its name and folder, `IDENTITY.md` (the first 8 KB, and a line saying it was cut), `MEMORY.md`
  (whole up to 4 KB; past that, its newest 4 KB from a line start and a nudge to consolidate;
  nothing is moved or deleted) and up to 20 of its skills. The files are read with bounded,
  asynchronous reads (the memory from its tail, each `SKILL.md` from its head) at the start of each
  of its runs, before the agent builds its instructions; a file that is missing or can't be read
  says so in one line, and neither a file's text nor the name can close its block. A file is read
  only when it is a plain file (checked before it is opened, so a symlink or a FIFO never is), and a
  symlinked `skills/` isn't listed. Codex takes the block as numbered context entries under its 4,000-byte cap, split between
  lines. ACP agents, Cursor, OpenCode and Muse resend changed standing instructions themselves.
- **Claude keeps what it started with.** Claude Code pins a session's system prompt, so Claude's
  process isn't restarted for an edit. Instead, when `IDENTITY.md` or `MEMORY.md` (its whole
  content) changed since the conversation was last told, its prompts carry one line per file: the
  file changed, and if the assistant didn't just change it itself, to read it again now. A file
  counts as told once a prompt carrying the line reached the agent (its run started); a failed,
  cancelled or prompt-less one doesn't, and neither does a turn on an agent that resends its
  instructions itself. A new process or a compaction builds the prompt from the files again.
- **Each prompt opens with a header** well under 100 tokens:
  `[Now: Sunday 29 November 2026, 17:04 (Europe/London). From: Jordan Lee, in this chat.]`. A
  message a scheduled task sent says "From: a schedule"; an agent's message names no sender (the
  base's own note says who). A steer gets no header. The open patch joins `TurnTrigger` with its
  ticket.
- **A fresh start after a gap, in the same conversation** (`AssistantFreshStart.ts`). Compaction
  handles a long conversation; a message the person sends after it sat idle for the assistant's
  limit (`idleResetMinutes`, 18 hours for every assistant unless changed, 1 minute to 30 days, or
  null for never) starts its turn with a fresh session, through the base's own fresh start
  (`freshContext`): the earlier messages stay in the conversation for the person and aren't sent to
  the agent. Idle means no message, run start or run end on the thread. Never while an approval or
  a question waits, a run is going or queued, or any background work runs, nor for a command (`/…`)
  or a steer, nor on a conversation with no turn yet. Asked for (`startAssistantFresh`), the
  person's next message that can start fresh does, whatever the gap. The composer's own fresh start
  counts as asked. Only a person's message decides one: a schedule's message, even one bound to the
  conversation itself, never uses an ask or an idle gap.
  - **One per quiet spell, in the order the base takes messages.** Messages to an assistant's
    conversation are taken one at a time (`oneAtATime`, inside the `patchyDispatch` hook in `ws.ts`):
    the decision (`assistantIntake`, hooked in `ThreadMessageIntake.ts`, where the command is still a
    value the layer can change) and the base's acceptance happen together, so the next message is
    decided against the conversation as the last left it. The claim itself is one transaction in
    `assistants.sqlite`: the quiet interval it ends (the conversation's last activity) can be claimed
    once, and an ask is moved onto the claim. Nothing is claimed while the base would refuse a fresh
    start (a fork's or merge-back's context still to apply): the message goes as written.
  - **Spent only when it really started.** A claim is provisional until its run has started (it
    has a start time: the agent has the prompt); a run that ends first (stopped, failed, cancelled)
    gives the ask back and leaves no reset. Before each decision, and at start, an assistant's claims
    are healed: one whose message the base doesn't hold (a send it refused, a client gone before the
    base took it) is given back, one whose run started or ended is settled. Cancelling reaches only
    an unused ask: a message already sent fresh stays fresh, since the base has no way to change a
    queued message.
  - **Stable.** A message the base already holds keeps what it got: fresh exactly when it has a
    claim. The newest 200 reset points are kept per assistant.

  The fresh turn's header adds one line: the session is fresh because the conversation sat idle
  since a given time, or because the person asked, so rely on `MEMORY.md`, not on recall. Identity,
  memory and skills are read again as at any session start. Each reset point is listed with the
  message and run it precedes, when, and why; the conversation draws it as a line saying why (Today
  and the assistant screens, above). Scheduled runs are fresh sessions of their own on their
  run threads, and never a reset point. The fresh start is the orchestrator's, the same for every
  agent: a new provider thread with no native session to resume and none of the earlier items handed
  over. Tried on Claude and Codex: each fresh run went to a new provider thread (Claude wrote a new
  session file without the earlier messages), and both answered from `IDENTITY.md` and `MEMORY.md`
  without recalling what was said before; the other agents weren't tried.

- **What it reaches** is two records. Patchy is a connection with a level in
  `assistant_connection_reach`: `off`, `read` (find, open and read patches; refused a change) or
  `all`; without a row the default assistant follows its conversation's switch and any other is off.
  Every other server and every skill is `assistant_scopes`: on or off per name the base's tools
  layer knows. Servers known when the assistant is made keep their settings;
  a server without a row isn't owned and follows settings, so a connection added later reaches
  every assistant, as it does plain chat, until its profile switches it off (Connections, below);
  the conversation's own switch for such a server is dropped, since earlier builds mirrored an
  automatic off there. The
  record is enforced where every session's tools are resolved (`PatchyAgentTools.resolveAgentTools`):
  it is laid over the conversation's own overrides, so a session never gets more than it allows,
  whatever the thread's overrides say; the base matches names ignoring case, so a switch spelling an
  owned name differently is dropped first. `tools.list` for the conversation shows the same, and its
  terminals open with or without the CLI as its sessions resolve Patchy. The record
  is also mirrored onto the thread's overrides, by one applier per assistant that merges only the
  switches the record owns, Patchy's on only at `all`: a change to or from everything changes the
  switch, which is the base's own way to detach an idle session so its next turn resolves again, and
  is what workers inherit. The mirror reaches the conversation and every thread of its family a
  session was resolved for (workers, forks, side chats; run threads start fresh each run, so one in
  flight finishes with what it had). A session that got the other side of everything from the record
  is detached whatever its stored switch says (a switch that already reads right is flipped and set
  back), and a family thread whose session resolves out of step with its stored switch has the
  record mirrored onto it. A busy thread refuses and finishes its turn with what it had: `applied` is
  false ("Applies on next turn") until every one of them carries the record and none holds a session
  from the other side, after a run on it settles, settings change, or the app starts. A lower level
  takes effect in memory before the change is committed (taken back if the commit fails) and holds
  until a publish carries it; a higher one takes effect only once committed and published.
  `readOnlyCovers` says what read-only and off take away on its agent: `everything`, or
  `patchy-tools` on an agent whose shell keeps the signed-in CLI (below). The person's own agent
  configuration is never touched, but a same-named `patchy` of theirs (`~/.claude.json`,
  `~/.codex/config.toml`) is switched off in the sessions of a Claude or Codex assistant below
  everything, so read-only and off can't be got round through it (What it does, above).
- **What it is given whatever its reach**: its identity and memory go to whatever agent runs its
  conversation, an OpenCode server the person runs themselves included, and with the Patchy switch
  on or off: they are the person's own notes, not the company's token. The skills in its own folder
  are listed whatever its reach. Pi gets no assistant context yet.
- **Archive** archives the conversation too and keeps the folder; **restore** brings both back
  and applies the record; **delete** removes the rows and the folder (a real folder directly in
  `assistants/`; a symlink in its place is unlinked, never followed) and leaves the conversation in
  the base's archive (its project stays).
- **Repair only creates.** At start, and from a read that finds the conversation gone (until then
  its `threadId` is null), a row gets its missing folder, files, project (made again if the base
  deleted it, restored if the base archived it) or conversation; a conversation the base archived
  behind the record's back is restored; one default is marked, the oldest live assistant, when none
  is. Each parent is checked before anything is made in it. A folder without a row is left where it
  is and logged once. Repair, create, delete, archive and restore hold one lock, so two never make
  two conversations. While repair keeps failing, the assistant carries a plain `problem`.

### Making another by asking

- **The default one knows how.** Its `skills/` gets two skills, _Make another assistant_ and _Build a
  tool with you_ (`AssistantSkillSeeds.ts`), when it is made, or at the next start on a home whose
  default came before them. That is marked in `applied_defaults` per assistant once both are in
  place, so a skill the person edits or deletes stays so; each `SKILL.md` is written beside and
  renamed into place, and a seed folder without its file is finished at the next start. A skill
  already there is never written over.
- **`make_assistant`** (`PatchyMakeAssistantTool.ts`) is a tool of the app's own MCP server, beside
  `report`, offered only to sessions of the default assistant's own conversation and refused anywhere
  else (another assistant, a run thread, a worker or another chat). It takes the proposal: a name, its
  job, what it must never do, when it stays quiet, which of the servers Patchy adds it uses, and
  any schedules with their instructions and optional checks. Patchy is its own
  field, `patchy`: `"read"`, `"all"` or `"off"` (off when left out; a `patchy` switch among the
  servers still means everything or off, and saying it both ways differently is refused). The skill
  asks for read-only whenever the job only looks, checks or reports. It doesn't touch
  skills: the person's own agent's skills are left as for an assistant made through the RPC.
- **Checked before asking, and again when acting** (`AssistantProposal.ts`), with a plain reason the
  agent relays: no assistant already has the name (archived ones included, compared ignoring case
  and the space around it), at most 12 assistants in all (archived ones count),
  `fixed_time`, `once` or a checked `interval`, a once time that exists, is on the minute and is still ahead, the name as
  `createAssistant` takes it with at least one letter or digit, every server named must be one Patchy adds (an unknown one is refused, never dropped),
  and each text short enough to read (job 400 characters, never 300, stays quiet 200, each
  instruction 500). Every text is made well formed and kept as one paragraph: whitespace collapsed,
  line breaks, characters a screen doesn't draw (controls, format, direction and zero-width marks)
  and characters that draw as a blank (the Braille blank, Hangul fillers, private use) dropped before
  anything is shown or kept. The second check runs inside the assistants' lifecycle lock.
- **One proposal at a time.** While one waits for the person's answer, another in the same
  conversation is refused with why. The claim is taken without interruption and given back on every
  way out, an interrupted call included.
- **Nothing is made without the person's Create** (`AssistantProposals.ts`). The proposal shows on the
  app's own card in the conversation and on Today's Needs you (below, Today and the assistant
  screens), and the tool call waits for its answer, so it works the same on every agent. Claude and
  Codex give the app's own server 65 minutes per call; another agent waits as its own MCP client
  allows. A card is written once, with exactly what Create makes, and is answered by its id:
  Create runs what the waiting call holds for that card and nothing else; Not now makes nothing; a
  message the person sends to the conversation instead closes it (`replaced`, once the base accepts
  the message, `patchyDispatch`), and the call answers the agent with the person's words in a field
  of their own (`said`, cut at 2,000 characters, never quoted into the message), so a newer proposal
  is a new card and an older card can make nothing. A card also closes, as stopped with its own line,
  when the person presses Stop (`thread.stop` or `run.interrupt`, in `patchyDispatch`), when the run
  that asked ends (`run.updated`), when its conversation is archived or deleted, after an hour with
  no answer ("No answer came within an hour."), and when Patchy restarts. A second answer, or an
  answer to a card that no longer waits, is refused with why.
- **The card says exactly what is made.** It is built from a plan frozen before asking
  (`assistantCard`): the name, the job, what it never does, when it stays quiet, what it can reach
  (a fixed line: "It can read your company's tools but not change anything.", "It can read and change
  your company's tools." or "It doesn't use your company's tools."; on an agent whose shell keeps the
  CLI, "Its agent keeps the patchy command, so shell commands can still change company data."; and
  which of the other servers Patchy adds it uses, when any), the schedule it will ask for next, and
  the agent, model and mode it will run in, the mode as the base resolves it for that agent
  (`providerRuntimeMode`: Auto on an agent without Auto reads "Supervised: it asks before commands and
  file changes"). The server words every line and keeps it with the card; the client shows them as
  they are, each value in a field of its own.
- **What is made is what was shown** (`AssistantMaker.ts`). On Create: an assistant that is never
  the default, its `IDENTITY.md` written from the job, never and quiet lines under fixed headings, a
  reach row for every server Patchy adds (on only where switched on) and Patchy's level as shown, its
  conversation on the card's agent, model and mode. The limits are checked again then; a refusal is
  the card's outcome ("Not created: …") and the agent's answer.
- **Its schedules are a card of their own**, asked once it exists (`schedulesCard`): each one's days
  and time, the first run for a fixed time or one-off, what one run does and any check. On Allow they are made
  paused and switched on only once all exist, in one step nothing interrupts, each checked to start
  when the card said (intervals count from Allow, and a late answer that moves a fixed time makes
  none); if any part fails, the ones made so far are removed and the assistant stays, with no
  schedule. Not now leaves it running only when asked.
- **Any assistant asks for its own schedules the same way.** `propose_schedule` (beside
  `make_assistant`, offered only in an assistant's own conversation, never a run or a worker) takes
  schedules as `make_assistant` does and shows the same schedules card in that conversation, made
  for that assistant only on Allow.
- **The base's own scheduling tools never go around Allow** (`PatchyScheduleGate.ts`, hooked in
  `OrchestratorMcpService.ts`): `schedule_task`, `update_scheduled_task` and `delete_scheduled_task`
  refuse an assistant's conversation, its run threads and work launched from them ("call
  propose_schedule …"), and refuse any agent a task an assistant's schedule owns ("only the person
  changes it, on the assistant's page"). Ordinary chats schedule as the base lets them.

### Messages between assistants

The base refuses a message to a conversation with more access than the sender's, so an assistant that
read a bad page or email can't steer one that can do more. That stays. Between two of the person's
assistants, the refused `pd_thread_send` now leaves them a card (`PatchyMessageGate.ts`): "Wren wants
to message Juniper", the whole message, Allow and Not now. With the same access, or less, nothing changes.

- **Allow sends what the card shows, once** (`AssistantMessages.ts`), as a new turn after whatever the
  other one is doing, whatever `mode` was asked for. It arrives as the asking assistant's: the base's
  line tells the agent who sent it and that the user didn't. The text is cleaned before the card is
  written (undrawn characters dropped, lines kept, at most 4,000 characters). A message is refused
  when the other agent would read something else than the card shows: one that starts with a command or
  a skill, which the base leaves without that line, or holds a quote or context link, which it spells out.
- **It covers that message only.** Neither assistant's access changes and there is no "always allow":
  a standing yes would let through later messages nobody has read, which is what the rule is for.
- **Nothing waits on it.** The send answers at once that the person was asked, so the agent goes on or
  ends its turn, and the card stays until it is answered: through the run's end, Stop, another message
  from the person and a restart. Only archiving or deleting its conversation closes it. The agent isn't
  told the answer.
- **A scheduled run's message** is asked in its assistant's own conversation and on Today, and is sent
  from that conversation, so an answer never starts a turn on a hidden run thread.
- **Repeats.** The same text to the same assistant is the card already waiting. At most 20 wait per
  assistant; the next one is refused, and the agent is told to tell the person itself.
- **Checked again on Allow**: both still exist, and under the base's own lock the other one can do no
  more than when the card was written. A message that got there before Patchy stopped reads as sent, and
  when that can't be told the card keeps waiting, so "Not sent" is never said of one that arrived.
- **Only between assistants' own conversations** on one computer. Ordinary chats, workers, subagents,
  linked computers and a run thread as the receiver get the base's refusal.

The calls (`packages/contracts/src/patchyAssistants.ts`; failures are `PatchyAssistantError` with a
`reason`: `not_found`, `default_assistant`, `stale_file`, `archived`, `busy`, `invalid`, `failed`):

- `patchy.listAssistants`, `patchy.getAssistant {id}`: `id`, `name`, `avatar`, `isDefault`,
  `threadId` (null only while it is being made or repaired), `folder`, `createdAt`, `archivedAt`,
  `problem` (why a repair failed, in a few plain words; null when fine), `idleResetMinutes` (null:
  never), `backgroundModelSelection`, `backgroundRuntimeMode`, `watchmanModelSelection` and `freshStartArmed`;
- `patchy.createAssistant {name, avatar?, modelSelection?, asDefault?}` (`asDefault`: the first-open
  way; made the default when none exists, otherwise nothing is made and the existing default is
  answered, decided under the lifecycle lock), `patchy.updateAssistant {id, name?,
  avatar?, idleResetMinutes?, backgroundModelSelection?, backgroundRuntimeMode?, watchmanModelSelection?}`, `patchy.archiveAssistant`, `patchy.restoreAssistant`,
  `patchy.deleteAssistant {id}`;
- When the list advertises `supportsPictures`, update accepts `avatar: {png}` (base64, up to 256 px)
  or `null` to remove it. The list carries only the host's version key.
  `patchy.readAssistantPicture {id, avatar}` returns the thumbnail for that version or `null`
  if it has since changed.
- `patchy.startAssistantFresh {id}`, `patchy.cancelAssistantFreshStart {id}`: the assistant, with
  `freshStartArmed`; `patchy.listAssistantResets {id}`: `{resets}`, oldest first, each with
  `messageId`, `runId`, `reason` (`idle` or `asked`), `at` (when its run started) and `idleSince`;
- `patchy.readAssistantFile {id, file}` (`IDENTITY.md` or `MEMORY.md`, never a path; at most
  256 KB): `{content, hash}`, the hash a SHA-256; `patchy.writeAssistantFile {id, file, content,
  expectedHash}` refuses with `stale_file` and the `currentHash` when the file changed since it was
  read. Both, and the skills list, ask for the base's file scopes, as its project-file calls do;
- `patchy.listAssistantSkills {id}`: `slug`, `name`, `description`, `path` from each `SKILL.md`;
- `patchy.getAssistantReach {id}`, `patchy.setAssistantReach {id, mcpServers?, skills?,
  connections?}`: each server and skill with `name`, `summary`, `definedBy` and `enabled`, Patchy's
  row with its `level` too, whether the conversation and its family carry the record yet
  (`applied`), and what read-only and off cover on its agent (`readOnlyCovers`).
  `mcpServers: {patchy: true}` sets Patchy to `all` and `false` to `off`, as before;
  `connections: {patchy: "read"}` sets a level and wins over a switch given beside it. Any other
  connection name is refused (`invalid`).
- `patchy.listAssistantProposals {threadId?, waiting?}` (`packages/contracts/src/patchyProposals.ts`):
  `{proposals}`, oldest first, each with `id`, `threadId`, `card` (`assistant`: `name`, `job`,
  `never`, `quietWhen`, `reach` lines, `agent` line and `runs`; or `schedules`: `name` and each
  schedule's `when`, `instruction`, optional `check` and `firstRunAt`, or `connection-access` with
  a `label` and each connection's name, origin and tools, with `answers` on a tool whose
  confirmations the app may answer for the person; or `message`: `from`, `to`, `text`, `toThreadId`
  and `toModes`, listed only for a client that sends `messages: true`, since an older one can't read
  the list with it in), `state` (`waiting`, `created`, `declined`,
  `replaced`, `stopped`, `failed`), `outcome` (why it failed or stopped), `assistantId` (made or
  scheduled), `createdAt` and `decidedAt`; with `waiting`, every card still waiting.
  `patchy.answerAssistantProposal {id, create}`: Create or Not now, answered with the card once Create
  has finished, refused (`invalid`) once it no longer waits. Connection access instead takes
  `patchy.answerConnectionAccess {id, create, showsAnswers?}`. When the card has `answers`, a
  client must show that and send `showsAnswers: true`, or Allow is refused (`invalid`). A change to
  a card is announced on `patchy.subscribeActivity`.
- Answering connection access and all three Settings commands require the credentials scope.
  `patchy.listConnectionGrants {}` returns one row per connection in each grant, with its tools,
  status and last tool call for that connection. If the connections can't be read, a single
  row with no server still allows removal. `patchy.removeConnectionGrant {id}` ends the whole grant.
  `patchy.renewConnectionGrant {id, server, binding}` uses the binding returned in `renewal`
  to approve the same tools under a new sign-in.

## Schedules

A schedule runs a skill or an instruction in the background. Ordinary schedules use a local time
on chosen days (`fixed_time`) or a single instant (`once`). An assistant can add a JavaScript
`check` to either. Only a checked schedule can use `interval`. The host checks every 1 to 1,440
whole minutes after Allow and once at an optional `until` instant, even between ticks. The agent
chooses the cadence and any lead time. There is no implicit interpretation of "by five".
The profile keeps the ordinary Add form, with cadence editing on existing interval checks.
Today shows runs and cards land in the assistant's conversation.

### A check before a run

The assistant proposes a schedule through Desktop MCP. The person sees the timing, instruction,
condition, exact approved reads (server and tool with the connection origin, or patch and tool
with the Patchy account), and any Watchman question, model and destination.
**View check** opens the exact code on the Allow card and in the assistant profile.
For example, with a fictional patch whose `latest` read returns an authoritative status and an
exchange, the tool input could be

```js
{
  schedules: [{
    when: { type: "interval", everyMinutes: 15, until: "2027-04-06T17:00:00-04:00" },
    instruction: "Prepare the decision, options and cutoff here. Never send.",
    check: {
      condition: "If the offer still needs a decision today",
      reads: [{ patch: "pilot", tool: "latest" }],
      question: "Does the buyer still need a decision today?",
      code: `
        const { result } = await tools.read_patch({ patch: "pilot", tool: "latest", args: {} });
        if (result.resolved) return;
        if (due || await watchman(result.exchange) === "yes") return wake({ id: result.id });
      `,
    },
  }],
}
```

In the assistant's main conversation, call `list_schedule_tools({})` for signed-in gateway
connections, `list_schedule_tools({server})` for enabled reads, then
`list_schedule_tools({server, tool})` for the input and output schemas. Use the actual connection
names. For example, with connections named `mail` and `calendar`, the same schedule could use

```js
{
  condition: "If the offer is open and the booking is confirmed",
  reads: [
    { server: "mail", tool: "search_threads" },
    { server: "calendar", tool: "get_event" },
  ],
  code: `
    const page = await tools.read({
      server: "mail", tool: "search_threads", args: { query: "label:open-offer", pageSize: 5 }
    });
    if (!page.threads.length) return;
    const event = await tools.read({
      server: "calendar", tool: "get_event", args: { eventId: "booking1" }
    });
    if (event.status === "confirmed") return wake({ thread: page.threads[0].id, booking: event.id });
  `,
}
```

- **Connections** use the Desktop gateway's existing HTTP OAuth sign-in, even with no provider
  session. The host checks the project, assistant, thread and tool switches and requires a fresh
  `readOnlyHint: true` listing. Allow binds the connection, current grant and tool schemas.
  Refresh keeps the grant. Signing in again or changing the approved connection or tool contract
  requires a new proposal. Provider-only, unsigned and stdio servers aren't offered. A server's
  read-only declaration is a trust boundary. Only allow servers you trust with the arguments.
- **Results** use structured content or one JSON or text block. If the server sends both forms,
  the text must match the value or each item of a list in order. Denied access, a request for
  human input, tool errors, conflicting replies, non-text attachments and explicit signs of
  pagination, truncation or omissions hold the check. Narrow a paginated search. Check expected
  fields in code and throw if a reply is ambiguous. Desktop checks basic output types and common
  error and paging formats. It can't infer every failure from prose. An upstream
  can still exclude data without signaling it, for example [filtered Gmail threads](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/search_threads).
  Discovery doesn't grant OAuth scopes or answer a server's confirmation prompt.
- **Code** runs as an async JavaScript body in a fresh QuickJS WebAssembly context on a disposable
  Node worker (`WatchmanSandbox.ts`). Only the fixed bridge runs in Node. The script can chain
  `tools.read` calls, use `now` (UTC), `due` (the one-off or final deadline), `cursor` and
  `checkpoint(string)`, ask `watchman(evidence)` once, then return nothing or `wake(data?)`.
  `tools.read({patch, tool, args})` and the existing `tools.read_patch` use the built-in Patchy
  route. Omit `question` for a code-only decision. A checkpoint starts at null. The source controls what
  a cursor means. Request a baseline or a bounded slice explicitly. Include stable object IDs in
  the results. A changing timestamp in the reply can prevent a stable reread. The host checks the sign-in,
  reach, read-only annotation, tool switch and exact approved source/tool pair on use.
  A read grant covers that tool's arguments as the approved program computes them.
- **Limits** are 8,000 characters of code, 8 MiB of guest heap, 256 KiB of stack, 100 ms of guest
  execution per step, 3 seconds per exchange, 40 seconds overall, six scripted reads, 40 KB per
  reply (including rereads), 16 KiB per request and 8 KiB of wake data. Gateway discovery allows
  4 MiB of tool definitions per connection and returns at most 100 KB per discovery request.
  No ambient files, network, processes, imports, credentials or writes are exposed.
  A wake adds escaped JSON evidence to the approved instruction.
  Only the check is sandboxed. The regular job still has the assistant's existing workspace and
  runtime policy.
- **Watchman** is a separate host selection in Settings alongside text generation. It starts unset.
  Each assistant can override it under When it runs. The question and effective route are frozen
  at approval. Changing a default affects future approvals. The operation uses the existing Codex
  or Claude text generation path, or a text generator explicitly selected by the person. A neutral
  directory, no tools and a fixed JSON decision (`yes`, `no` or `unclear`) keep meaning separate
  from execution. An unavailable route, changed binding or invalid answer holds the check. There
  is no automatic model or account substitution. A failed call with unchanged input waits for
  fresh input, a deadline or manual retry. A local configuration failure before dispatch does
  not count as a model call. Claude launch overrides using `--settings` are refused for checks.
  For a Claude question the selected CLI runs `auth status --json` before the Allow card,
  at acceptance and before sending evidence. It uses the same provider home, user settings
  and safe mode as the decision. Claude resolves the login, including hub authentication.
  Safe mode requires [Claude Code 2.1.169 or newer](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21169).
  Project settings, instructions, memory, user hooks, skills, tools, MCP, model fallback and
  session persistence stay off. New approvals pin the backend when the CLI reports it.
  Watchman compares the hub origin and reported account with the selected provider. Claude
  still owns credentials, proxy settings and managed policy. Watchman holds a check if the
  CLI is unsupported or the sign-in or destination cannot be verified. This includes a hub
  set solely by OS or server policy when its origin is absent from the provider environment
  and local Claude settings. The probe sends no evidence and cannot establish whether the
  hub will accept a request.
  Code-only checks and cached answers skip the probe.
- **Background** sets the model, effort and permissions for scheduled work, including jobs started
  by a check. New assistants start with their own copy of the chat model and effort. Reset follows
  chat again. Permissions default to Follow chat and reset separately. Choose Auto beside effort
  to use the background provider's Auto mode while chat has Full access. Switching providers
  keeps this permission choice. Resetting it with the model could turn Auto into Full access.
  If a provider lacks the saved mode, the picker keeps it checked and shows that jobs run
  Supervised. Organization policy limits both saved changes and new runs. These choices leave
  chat and Watchman unchanged. Older hosts without `backgroundRuntimeMode` hide the picker.
- **Recovery** uses migration 9 of `assistants.sqlite`. The link keeps the approved plan, revision,
  latest outcome, counts, last success, cursor and fingerprints. Reuse an answer for unchanged
  reads or identical evidence. Re-read before a wake, after inference and at a deadline. One
  bounded re-evaluation can catch a reply that overtook the decision. A successful quiet check
  settles the slot without a run. A wake advances the cursor only after dispatch is accepted.
  If a handoff fails, the answer and count survive for a retry. A queued job rechecks the approved
  revision and source access before the provider starts. After an offline cutoff, the schedule
  records a coverage gap and stays stopped.
  The same observation on an interval does not repeatedly wake the assistant. This is polling,
  with no push listener or guarantee of exactly-once external effects.
- **A failed check** leaves the cursor in place, so the next one covers the gap. A blip isn't an
  alarm. If another check is due within 30 minutes of when the trouble started, or the final check
  within two (a retry could hold it up), Patchy waits for it and only the check's own line in the
  profile (`lastCheck`) says so. Otherwise (a daily, one-off or final check, a longer interval, or
  trouble that has lasted) it tries once more a minute later. The person gets a card only if that
  fails too, and one card while the problem continues. The try before a card may ask Watchman again about unchanged input,
  once per problem, and so may a final check's. A check that worked but whose job couldn't start is
  not tried again a minute later; the next check hands it over. Check again answers at once.
  The rule never reads the error: a computer that is offline when a token expires reports the same
  thing as a real sign-out. So a real problem on a frequent check also takes about half an hour to
  become a card.
  A check that works takes the card away, on every client, and stops counting as the schedule's
  newest run (`lastRun`). It stays in the run history, no longer in red. A card the person replied to
  stays where they replied, and one that goes while they write still takes their reply. The start of
  unreported trouble is `unreportedSince` in the checkpoint. A held checkpoint without it has been
  reported, as every one saved before this rule was.
- **In conversation** the main assistant uses `inspect_schedules` for effective selections, current
  work and the latest report. Pass one id to see its check. `stop_schedule` pauses that schedule
  and requests cancellation. To change it the agent supplies `replace` and a complete proposal.
  Allow checks the revision again, stops old work, clears the cursor and enables the replacement.
  A run thread or delegated worker cannot manage those schedules.

### Runs and history

Every change to a schedule, a run or a card is announced
(`changes`, `patchy.subscribeActivity`): each write moves a number clients follow, so a window asks
again on change and never on a timer. The server's own 15-second check of time limits announces only
a run it moves.

- **Three parts.** A row in `assistant_schedule_links`; a base scheduled task that fires it, in
  `fresh_session` mode, its id derived from the row's (`patchy-schedule:<id>`) and recorded before it
  is made; and one hidden **run thread** per schedule, a base thread in the assistant's project,
  bound to the task with its assistant's Background settings, chat interaction mode and mirrored reach.
  Each run starts a new provider session. Idle threads follow model, name and mode changes. A busy
  thread catches up when its run ends. Dispatch checks the model and permissions before handoff.
- **A run is the assistant.** Run threads join the registry (`AssistantRegistry.ts`) by thread id
  before they are launched, so every seam treats them as the assistant: identity, memory and skills in
  the standing context, reach enforced where tools resolve, the turn header ("From: a schedule").
  Their standing context adds a `<scheduled-run>` block: what the run is for, that nobody is watching,
  its time limit, and to end with `report`, needing the person only for what they would act on or
  want to know today (never the assistant's own files). Threads launched from a run thread follow its
  reach. The record isn't mirrored onto run threads' overrides: each run starts a fresh session,
  which resolves it.
- **A run starts no broader than its conversation.** Desktop applies both providers' supported
  modes and folder restrictions when creating and syncing the run thread. This includes Claude
  settings that disable Auto or Full access. Unreadable Claude settings rule out Full access.
  At turn start, `runThreadRuntimeMode` checks the current settings again against the stored mode
  because Desktop tools and delegated work use that mode directly.
  On the same provider, Full access allows any supported choice. Auto and Auto-accept edits can
  grant different actions, so a mismatch between them results in Supervised. Across providers,
  only a Full access chat outside Plan allows a job above Supervised. The job can follow Full
  access or use its own lower setting, such as Auto. Unknown providers and unsupported modes
  give the run Supervised access. If the stored thread still has broader permissions, chat has
  entered Plan, the provider has changed or the assistant is unavailable, the job is refused
  before the agent gets the prompt. The assistant's card explains why and offers Run again.
- **Only schedules start turns there.** Outside Developer mode the sidebar and the command palette
  leave run threads out (`apps/web/src/patchy/patchyRunThreads.ts`, from `patchy.listRunThreads`,
  asked again whenever a thread is added); a card opens one. A message a person sends to a run thread
  is refused before it is accepted (`patchyDispatch`, hooked where `ws.ts` dispatches a client's
  command), a new turn or a steer, in any mode, with why: it is a scheduled run's own conversation;
  answer its question or approval where it asks, or cancel it; talk to the assistant in its own.
- **`report({ summary, needsAttention })`** is a tool of the app's own MCP server
  (`PatchyReportTool.ts`), which knows the calling thread from the session's credential. Only a run
  thread's sessions see it (Claude loads it up front); anywhere else it is refused. It records on the
  thread's active run; calling it again replaces what it said. The summary is kept as plain text: at
  most 2,000 characters, line breaks kept, other control and bidirectional characters dropped.
- **Run history** is `assistant_runs`, keyed by run thread and the base's run id (each run and card
  carries it, so a client opens the right run in a thread that holds them all), kept from the base's
  run and request events. Going: `running`, `waiting` (while an approval or a question is open; the
  base keeps the run itself `running`), `stopping`. Ended: `quiet`, `attention`, `unreported`
  (completed without `report`), `failed` (an interruption nobody here asked for, such as a restart,
  counts, and so does a dispatch the base couldn't make), `timed_out`, or `cancelled` by the person.
  A run of another message on a run thread isn't recorded. The newest 200 runs of a schedule are kept,
  and every card not yet acknowledged.
- **No run without a trace.** Run events are followed from before the scheduler can dispatch, and at
  start a run the base holds for a schedule's message gets a record if it has none and is new: still
  going, or started after everything held (a pruned or deleted old run stays gone). A dispatch the
  base couldn't make (scheduled, or Run now, which also returns the error) is recorded as `failed`,
  with a card; only when the base holds no run for that occurrence, since it marks a run that
  started and then failed the same way, and that one has its own record. Each record is written
  with the history's pruning, in one transaction.
- **Cards.** An `attention`, `failed`, `timed_out` or `unreported` run is a card for the assistant's
  conversation, with an acknowledged flag. One for a check that couldn't start goes once a check
  works (A failed check, above). A reply to one carries the text
  `patchy.getAssistantCardReplyContext` returns: which run, when and how it ended, then the run's own
  report inside `<run-report>` as the run's words, not the person's (its own closing marker broken up),
  and the run thread and run. A reply rides on its message: the composer adds a `patchy-run`
  context record naming the card (`CardReplyAsk`). The assistants' intake (`assistantIntake`,
  AssistantRegistry.ts) never passes that ask on: for a message to the card's own assistant that the
  base's own check doesn't take for a slash command (`isSlashCommandMessage`; a reply starting with a
  path is an ordinary reply), and a card not yet replied, it adds a record holding that text and a
  reference to it at the message's start (`cardReplyAttachment`). The base sends the record to the
  agent beside the message, as it does any context it doesn't know. The card is acknowledged only
  once the base accepted the message (`settleCardReply`, from `patchyDispatch`, inside the
  conversation's one-at-a-time lock, so a second message carrying it finds it replied). Each run
  keeps its schedule's title as it was when it ran (`schedule_title`), so a rename relabels no card
  and no reply; deleting a schedule removes its runs and cards with it.
- **A run's steps** (`patchy.getAssistantRunSteps`, `runSteps`): its turn items in order, as what it
  said, did (a tool, a command, a file, a helper), asked and what went wrong, with failures marked;
  its prompt, its thinking and the base's bookkeeping are left out, and an answer the base keeps only
  on its message is read from there.
- **Stopping.** Cancel, and a run's time limit, ask the base to stop it: a queued run is taken off the
  queue, a going one interrupted (and one the base wouldn't dequeue is interrupted the moment it
  starts, so it may do some work first). It reads `stopping` until the base's run has ended, then
  `cancelled` (no card) or `timed_out`, however the base's run ended: `report` is refused once a stop
  is asked. Every 15 s each stopping run is moved on: settled if the base's run has ended or is gone,
  otherwise its stop is sent again; a read of the base's state that fails is neither, and the run
  stays stopping until the next check; Cancel on a stopping run does the same. A stopping run doesn't
  hold up Run now longer than the base's own queue would. A time limit reads the base run first, so
  one that just finished is recorded as it finished.
- **Usage limits.** A run that hits its account's usage limit waits, and carries on by itself when the
  limit lifts, whatever "Resume after usage limits" says for ordinary chats. The base arms and sends
  the resume (`UsageLimitRecoveryWorker.ts`). Here the run keeps its row: `resume_at` while it waits
  (its history says "Resumes at 1:00 PM", with Cancel run), then `base_run_id` moves to the run that
  continues it, its time limit starts again, and `origin_run_id` stays the first. A resumed turn
  carries no schedule of its own, so it is traced back to the schedule's own message, and refused if
  the check was changed or stopped meanwhile. Slots that come due while it waits or finishes are
  skipped, not called missed. Ones that passed with Patchy closed are missed as ever. Every 15 s a waiting run is looked at again: one that can no longer resume (its
  assistant moved to another provider, or its thread is gone) fails with a card that says so, and
  the next slot runs.
- **Time limit.** A run still going after the limit it started with (its schedule's `timeoutMinutes`
  then, default 60, 5 to 720), waiting included, is stopped; checked every 15 s. A later edit doesn't
  shorten a run in flight. Before interrupting a run, Desktop records the kind of approval it was
  waiting for so the timeout card can explain the delay without copying a command or file name.
  A skill that takes long needs a longer limit on its schedule. A fixed-time
  schedule's occurrences are a day or more apart, so a stuck run is gone before the next one. Run now
  is refused (`busy`) while a run of the schedule is going, in our history or in the base's queue on
  its run thread. Checked work releases the schedules' lock before reads or generation.
- **Missed occurrences.** The base keeps one next run per task. When it wakes more than ten minutes
  past a fixed-time occurrence, it skips to the next future one and runs nothing, so a backlog never
  fires. Each change to the base's tasks is compared with the next run the schedule expected: if it
  moved on with no dispatch since, every occurrence in between was missed. They coalesce into one
  `missed` record per schedule (first, last, count) until a run starts after it (by time); the record
  and the new expectation are written in one transaction. A once schedule whose time came while
  Patchy wasn't running, however recently, is paused at start before the scheduler can fire it, then
  recorded as missed and offered as Run now. A spent one-off with a check instead reports the
  coverage gap and stays stopped. The client words a missed record; nothing says why Patchy wasn't
  running.
- **Clock changes.** On the night clocks go back, a daily schedule fires once (the base resolves the
  repeated hour to its first instant, and its next run is the next day; a test holds this). After the
  machine's time zone changes, the next occurrence fires at the old zone's instant; later ones are
  right.
- **Archive** pauses an assistant's schedules (row and task) and cancels its runs in progress as
  Cancel does, so nothing of it keeps waiting on the person; a run the scheduler dispatches after
  the archive (having read the task before it) is cancelled the same way where it is first recorded; **restore** leaves them paused; resume
  and run now are refused while it is archived. **Delete** stops its runs, deletes its tasks,
  archives its run threads and removes the rows, before the assistant's own rows go. While work its
  conversation or one of its run threads delegated still acts (a run handed work to a worker and
  finished its own turn), here or on a linked computer, the delete is refused, "It is still working.
  Stop it first, then delete.", before anything is touched: the conversation and every run thread
  are asked first, since archiving a thread cancels what it has queued. If removing the schedules
  then fails for another reason, a conversation the delete archived is opened again; one already
  archived with its assistant stays archived. The schedules'
  lock is nested strictly inside the assistants' lifecycle lock: an archive marks its row, then pauses
  schedules under the schedules' lock, and a schedule is made only after reading the row under that
  lock, so it is either refused or paused.
- **Before the scheduler can fire**, at start: run threads are registered, a task of ours whose
  schedule is gone (or whose delete a crash interrupted) is deleted, an archived assistant's tasks are
  paused, and a once task too far past its time is recorded as missed and paused. **Repair** then
  remakes a run thread or task that is gone (a once task whose time has passed is spent, never
  remade), brings run threads in step, and settles runs left going from the base's record (one it no
  longer has is `failed`).

The calls (`packages/contracts/src/patchySchedules.ts`; failures are `PatchyAssistantError`, whose
`reason` can also be `archived`, `busy` or `invalid`):

- `patchy.listAssistantSchedules {assistantId?}` (without one, every assistant's): `{schedules,
  timeZone}`, each with `id`, `revision`, `title`, `when`, optional `check` and `lastCheck`, `skill`, `instruction`, `timeoutMinutes`, `enabled`,
  `state` (`scheduled`, `paused`, `done`), `nextRunAt`, `runThreadId`, `missed`, `lastRun` (its
  newest run, going or ended, never a missed record, nor a check that couldn't start and has worked
  since; null before it first runs; absent from older
  servers, read as unknown) and `problem`; every schedule's newest run and missed record come from
  two queries, however many schedules there are;
- `patchy.createAssistantSchedule {assistantId, when, skill or instruction, title?, timeoutMinutes?,
  enabled?, check?}`, `patchy.updateAssistantSchedule {id, ifRevision?, ...}`, `patchy.pauseAssistantSchedule`,
  `patchy.resumeAssistantSchedule`, `patchy.deleteAssistantSchedule` (a once time set by a create or
  an update must be a real instant; one stored before that check, such as 29 February of a common
  year, is listed as written with a `problem` saying it may run on another day, logged once, and
  never stops the listing or start-up), `patchy.runAssistantScheduleNow
  {id, ifLastRun?, ifMissed?: {runId, firstAt, lastAt, count}}` (both times instants; refused,
  `invalid`, once the
  schedule's newest run, in our history or the base's, is no longer `ifLastRun`, or its open missed
  record is no longer exactly `ifMissed` or the base already holds a run of the schedule since its
  first occurrence; of the base's runs only those of the schedule's own messages count, so another
  message's run on the run thread never holds a card back; only an ordinary paused schedule runs by hand);
- `patchy.listAssistantRuns {assistantId?, scheduleId?, active?, since?, limit?}`: `{runs, missed}`,
  newest first, the last ten by default, each run with its `baseRunId` and `timeLimitMinutes`;
  `active` keeps every run still going; `since` (an instant that exists, with an offset a zone can
  have, at most 14:00 either way; a date the calendar doesn't have is refused; turned into one UTC instant on the server, so
  nothing hangs on SQLite reading an offset) keeps every run that started or ended then or later; neither is cut to ten; `patchy.cancelAssistantRun {id}` (answers `stopping` until
  the run has stopped);
- `patchy.listAssistantCards {assistantId, includeAcknowledged?}` (each with its `baseRunId`),
  `patchy.acknowledgeAssistantCard {id}`, `patchy.getAssistantCardReplyContext {id}`: `{text}`;
- `patchy.getAssistantRunSteps {id}`: `{steps}`, each `{kind, text, failed}` with `kind` one of
  `said`, `did`, `asked`, `error`; none for a run that never started;
- `patchy.listRunThreads {}`: every run thread, with its assistant and schedule;
- `patchy.subscribeActivity {}` (a stream): a number, now and again on every change to a schedule,
  a run or a card.

## Connections

Outside tools (MCP servers) are connected once, in the app, for every agent: the base app's own MCP
gateway and its screen, reached outside developer mode as Settings › Connections. There is no
connection hub of Patchy's own; a Patchy-level one is later work.

- **The gateway is always on**, unless a managed policy denies it (`patchy/gatewayPolicy.ts` applies
  that to Watchman's reads and approved local apps too). The base signs each HTTP server in itself
  and keeps the token: agents get the app's own address for it (`/mcp/up/<name>`) and their
  session's credential, never the server's token. Claude reaches command servers the same way, at
  `/mcp/up/~<name>`. Nothing filters those calls, so a command server with a tool switched off is
  withheld, and a connection grant never reaches one.
- **Where a person finds it** (`apps/web/src/patchy/PatchyConnections.tsx`). Outside developer mode
  the base's Tools page is named Connections in the settings nav (under Agents), its breadcrumb and
  settings search, since Patchy's own Tools are the company's patches; the base's group headed
  Connections (Environments, Sharing & access, Secrets) keeps its pages with its heading hidden, as
  the nav's first and last groups are. On the page, plain words replace "MCP server" where a person
  meets it: the section is Connections, its button and the dialog's Add connection ("Add a
  connection"), "Checking…", "Nothing else connected yet", and "None found" for an empty import
  list. Developer mode keeps the base's words and places.
- **Patchy is the first row**, not a gateway server: "Connected through the app as <person> at
  <company>", or "Not signed in", with no Edit or Remove (signing in and out is Settings › General).
- **`patchy` is the app's own connection's name** (`apps/server/src/patchy/PatchyConnections.ts`).
  A server called that in an agent's own config is never offered under Found in your agents (the
  import list), the add dialog says the name is taken, and the server refuses any save that gives a
  `patchy` an address, globally or in a project (removing one stays possible). No conversation shows
  a sign-in card or notice for a server called `patchy`, nor for one of the app's servers it doesn't
  get (an assistant switched it off): the rule is checked as the base stores an agent's sign-in
  notice (`ProviderEventIngestor.ts`), as the gateway announces one (`McpSignInNotices.ts`), and
  before reporting startup failures (`McpProviderSessions.ts`),
  against what the thread's next session would get, its assistant's record included. A server only
  the agent's own config names keeps the base's card, signed in by the agent.
- **Signing in needs no pasting in the desktop app**, for a connection on this computer or on another one
  the app is linked to. The page answers at a loopback address, which is the device its browser runs on, so
  the app listens there (`apps/desktop/src/patchy/signInCallback.ts`) before it opens the page, takes only
  the answer with this sign-in's `state`, and sends it to the computer that started it
  (`apps/web/src/patchy/signIn.ts`). That computer alone holds the PKCE verifier. Closing the dialog,
  reloading the window or ten minutes ends the listening. An agent signing in to its own server on this
  computer already listens there itself: the app then opens the page and asks that agent every two seconds
  whether it finished, for ten minutes at most. The server says which sign-ins an agent runs
  (`agentListens`); any other whose address is taken is left to pasting. A plain browser can't listen, so
  there the person still pastes the address.
- **Choosing tools.** In Settings › Connections, open the … menu on a connection signed in through
  Patchy and choose Tools, or choose tools just after signing in. Each change applies immediately
  to every chat, assistant, scheduled run and local program using that connection. New tools start
  on. The picker
  marks additions since the last visit on this device. A project with its own address has its own
  choices, while a project using the environment connection inherits its choices.
  The relay filters tool lists and checks each call, including retries. An agent may still have
  an old list during a turn. Calls already sent can finish. With any tool off, the connection
  requires the relay and pauses if the gateway is off. Removing it or replacing its address clears
  its choices. Other sign-ins, local commands and Patchy’s own tools are separate. If a server
  offers several actions through one tool, the switch covers all of them.
- **Per assistant**: each connection has its switch in the profile under What it can reach, beside
  Patchy's level, through the same per-thread tool overrides (Assistants, above). A new connection
  is on for every assistant and plain chat; a scheduled run gets what its assistant has.

### Letting a local program use tools

A script can check the mail while no conversation is open. It needs Desktop running and a
connection grant. No model runs and the script never gets the mail account's credentials.

- **Ask in a conversation.** The agent calls `propose_connection_access` with, for example,
  `{"label":"Inbox summary","connections":[{"server":"mail","tools":["search_threads"]}]}`.
  Outside clients, subagents and scheduled runs can't ask. The conversation must have the
  connection. Only environment connections signed in through Desktop with HTTP OAuth qualify.
  Extra headers are fine alongside OAuth, and for every caller a configured `Mcp-*` header wins
  over one the caller sends, except the protocol's own: the caller's `Mcp-Protocol-Version` wins
  once it sends one, and a configured `Mcp-Session-Id`, `Mcp-Method` or `Mcp-Name` is never
  sent. Headers alone, a project's own address and local commands are out. Desktop must have
  every variable in the address and headers in its process environment, even one with a
  fallback. Grants never ask a login shell for missing values.
- **Allow or Not now** answers the whole card in that conversation or Today › Needs you.
  Desktop quotes the name the agent chose. It gets the tools and their descriptions itself and
  shows them under each connection and its origin. Only tools the connection marks
  read-only go under Read only. Everything else goes under Can make changes. To grant less,
  say so in chat and the agent can ask again.
- **Allow** gives the agent an id and the path of a private file (mode `0600`) under this
  server's secrets folder. The file holds the key. The database keeps only its SHA-256 hash.
  Pass the file to `patchy-desktop mcp tools mail --grant <file>` or
  `patchy-desktop mcp call mail search_threads '{"query":"subject:offer"}' --grant <file>`.
  Both print JSON, including the gateway's error code and message on refusal. Use `-` for JSON
  on stdin, `PATCHY_DESKTOP_GRANT` for the file and `--base-dir` or `PATCHY_DESKTOP_HOME` to
  choose a different home. The CLI refuses arguments with numbers it would round. Pass large
  identifiers as strings. A tool call has three minutes by default. Change that with
  `--timeout-seconds`, up to 300 seconds, the gateway's wait for upstream response headers.
  Discovery keeps its own short deadline.
- **Any local MCP client** can use `<origin>/mcp/up/<name>` with `Authorization: Bearer <token>`.
  Calls come from a local process. Desktop refuses browser origins and signs of a proxy or
  tunnel. A program serving its own web page must bind to 127.0.0.1 and refuse foreign Origin
  and Host. Like the approval card, the CLI tries `initialize` and supports `server/discover`
  for stateless connections. The grant allows those handshakes, ping, listing and calling
  approved tools, progress and cancellation notifications, and closing its own session.
  No batches, task requests or other methods.
- **A missing result means the outcome is unknown.** For tools under Can make changes, if the
  reply is lost after sending but before its headers arrive, the gateway returns `isError` with
  `structuredContent.error` set to `outcome_unknown`. Desktop marks a refusal before the first
  upstream send with `X-Patchy-Not-Sent: 1`. The connection can't set that header. After sending
  any call, a raw client must treat a 502, any other unmarked HTTP failure or a stream ending
  without a result or error as unknown, unless it is a 401 or its JSON-RPC code says it never ran.
  Only the gateway's usual refresh after a 401 can resend. A tool refusal during refresh is definite
  because a 401 rejects the credential before running the tool.
- **When the connection asks the person to confirm** (Google's Workspace servers do before sending,
  inviting or sharing), the app carries the question and the person answers it there. It needs
  `"answers":["send_message"]` beside `tools` in the proposal. The card and Settings say so for
  each tool. Older grants don't have it, and Allow again keeps what was allowed, so propose access
  again to add it. The relay refuses `inputResponses` and `requestState` from any other grant.
  `mcp tools` shows it as `_meta["patchy/answers"]`.
  1. Call after the person approves, never before. The server decides on each call whether to ask,
     so a call made early to fetch the question sends the message whenever it doesn't.
  2. Exit 5 (`confirmation_required`) means nothing ran. The output has the server's own
     `inputRequests` and `requestState`. Show the message, the question and its exact options.
  3. Repeat the same call with the choice, once:
     `patchy-desktop mcp call mail send_message - --grant <file> --answer '{"requestState":"…",
     "inputResponses":{"approval_choice":{"action":"accept","content":{"approval_choice":"ALLOW_ONCE"}}}}'`.
     Use `{"action":"decline"}` if they dismiss it. Other arguments get a new question. An expired
     one exits 1. If the reply to an answer is lost, that is exit 3 like any other call.

  Desktop never answers. It can't tell a person's answer from one the app made up, and
  [Google advises](https://developers.google.com/workspace/guides/mcp-elicitation) against a path
  a model can edit or automate, so allow this only for an app you trust to ask. “Always allow” is saved
  by the server for Patchy as a whole: chats and other apps stop being asked too, and removing the
  grant doesn't undo it.

- **CLI exits.** Success is 0. A refusal, tool error or JSON-RPC error on a successful HTTP
  response is 1. So is an HTTP failure whose JSON-RPC code says the server turned the request down
  before running it, such as `-32021` when it needs a confirmation the app can't pass on
  (`confirmation_not_allowed`). An unknown outcome, including a timeout after sending, is 3. Check
  what happened before trying again. Exit 4 (`result_precision_loss`) means the call succeeded but
  the CLI would round a number in the result. It withholds the result. Don't repeat the call. Exit 5
  is a question for the person, above.
- **Settings › Connections › Tools** shows who has access and to which tools. Last used
  records when the app sent a tool call on this connection, even if the call failed.
  Connecting and listing tools don't count. Switching a tool off also stops the program
  using it. Signing out stops access.
  After a new sign-in, Allow again keeps the same key for the same address and tools. Changing
  the address needs a fresh proposal. A removed connection leaves its grant visible in Settings.
  Remove ends the whole grant across all its connections and deletes its file. The database
  keeps the revoked row so a copy of the key gets a clear refusal.

This gives a cooperative local program consent, a scope and an off switch. It can't contain
another program running as the same person. Access follows tool names. It covers every action a
multi-action tool can take, and Desktop doesn't detect changes to a granted tool's schema.

### Trying the gateway with agents

What was found by trying, on this machine, against a throwaway MCP server with an OAuth sign-in and
another with none (2026-12-07):

- **Which agents get a connection:** Claude (Haiku 5.5) and Codex (GPT 6.0 Astra) each called the
  server's tool through the app, with nothing about it in `~/.claude.json` or `~/.codex/config.toml`;
  Codex's per-thread config named only the app's own address for it. They are the only agents
  installed here, so no other was tried. Upstream says the gateway's servers reach Cursor, OpenCode
  and the ACP agents (over the stdio bridge where they lack HTTP), and not Muse, Pi, or an OpenCode
  attached to the person's own server.
- **A chat already open** (one Claude, one Codex, both idle between messages):
  - a connection added: its next message has it;
  - signed out on the screen: the next call fails; the conversation shows the base's notice "Sign in
    to notebook in Patchy for the agent to use it." with Sign in, and the agent says what failed in
    its own words (Claude reports its header was rejected and suggests its own `/mcp`; Codex quotes
    the raw error);
  - signed in again, from that notice (the notice then reads Signed in) or from the screen: the next
    message works, in the same session;
  - removed: the next message no longer has the tool.
- **A sign-in that has expired** (the server forgot its tokens): Patchy's one refresh is refused, the
  call fails, and the conversation shows the same notice with Sign in; the screen lists the
  connection under Needs sign-in with Sign in. Nothing else warns the person beforehand.
- **Switched off for one assistant:** its conversation no longer had the tool and the server saw
  no call, while plain chats kept it. Its scheduled run's session had no tool for it either, though
  its agent still reached a connection with no sign-in by shell (Rough or faked).

## Its own database, and the guard

**`assistants.sqlite`** (`apps/server/src/patchy/AssistantsDatabase.ts`) holds the app's own state,
in the same folder as the base app's database (`<home>/userdata/`). It has its own migrations, its
own ledger (`assistants_migrations`) and its own service, `AssistantsDatabase`, whose `sql` our
services use; the server opens it at startup, before anything that could use it. The first
migration only sets `PRAGMA user_version = 1`; each later one ends by setting `user_version` to its
own id, and tables arrive with the tickets that use them: the second adds `assistants` and
`assistant_scopes`, the third `assistant_schedule_links` and `assistant_runs`, the fourth each
assistant's idle limit and fresh-start ask, `assistant_resets` and `applied_defaults` (the defaults
Patchy sets once on a home), the fifth `assistant_connection_reach`, moving Patchy's on or off row
out of `assistant_scopes` (on becomes `all`, off stays `off`), the sixth each run's title, the
seventh `assistant_proposals` (a proposal's card and how it was answered), the eighth
`assistant_pictures` (one thumbnail per assistant, outside its working folder), the ninth
`ScheduleChecks` (models, the approved check, its state and revision), the tenth
`connection_grants` (approved connections and tools, key hashes, creation and revocation),
the eleventh `connection_grant_usage` (the last tool call per grant and connection), the
twelfth `background_runtime_mode` (null for Follow chat on both new and existing assistants) and
the thirteenth a run's `resume_at` and `origin_run_id` (Usage limits, above).
The base app's database gets no migration from us.

Before opening an existing file for writing, the server checks a copy of it and its WAL, made in a
private folder beside it (`assistants-check/`, removed on every exit and cleared at startup if a
killed start left it). It reads a copy because SQLite rewrites the `-shm` index even on a read-only
open, and a read-write close folds a leftover WAL into the file. The server stops, without a
degraded mode and with an error that names the paths and says what to do, when:

- the copy's `user_version` or its ledger is ahead of this build (`AssistantsDatabaseTooNewError`);
- the copy isn't readable as SQLite (`AssistantsDatabaseUnreadableError`);
- the copy can't be made or read for another reason, such as a full disk
  (`AssistantsDatabaseCheckFailedError`; it says the database may be fine and not to move it);
- `assistants.sqlite` is missing but `assistants.sqlite-wal` is still there, as when someone moved
  only the main file aside (`AssistantsDatabaseOrphanedWalError`). Opening would discard that WAL,
  which can hold saved data. A `-shm` left alone holds no data, so it doesn't stop a fresh start.

In each of those cases the file is left byte for byte as it was. After the read-write open, and
before any migration, the server reads `user_version` and the ledger again on the real file. That
stops a version reset if another process swapped the file in after the check, though a refusal at
that point may already have recovered a leftover WAL. To start fresh, quit Patchy, then move
`assistants.sqlite` and any `assistants.sqlite-wal` and `assistants.sqlite-shm` beside it out of
the folder.

**The guard**, `pnpm patchy:guard` (`scripts/patchy-guard.ts`; `--base <ref>`, default
`origin/desktop-base`), measures the working tree (staged, unstaged and untracked changes together; it is
not a commit hook) against the base branch. Its report opens with the ref and its commit. It exits
2 when the ref doesn't resolve or isn't an ancestor of `HEAD` (this branch hasn't merged that base
yet), and 1 with one line per violation when:

- anything under the base app's persistence folder (`BASE_PERSISTENCE_DIR`) differs from the base:
  added, changed, removed or moved. The layer has no business there;
- a file in a `patchy/` folder imports a database client (the shared SQLite client, `SqlClient`,
  `node:sqlite`) or anything from the base's persistence folder. The layer reads base state through
  the base's services, never its tables. `AssistantsDatabase.ts` may import what builds its own
  client, and tests, which don't ship, may build fixture files;
- our reach into the base passes `HOOK_BUDGET` at the top of the script: base files edited, lines
  added, lines removed, and new files outside our own paths (`patchy/` folders, this file, files
  named `patchy…`, the editor manifest and the two development skills with their discovery link), which it lists. A base file is one that exists on the base branch. Renames are
  off, so a moved base file counts as removed plus a new file, and a new symlink, dangling or not,
  is a new file. A changed binary base file is a violation of its own, since lines can't measure
  it. The four files a base merge regenerates (lockfile, route tree, English catalogues) are
  exempt, hand edits included. It prints the totals and the ten largest hooks. Raising the budget
  is a decision, not a fix;
- upstream naming (its names, hosts, home folder, URL schemes and ports) appears in a line or a
  file name we added, outside `third-party-licenses/`. Exceptions are the root editor manifest's
  filename and the exact manifest name and eight shell variables in the project compatibility adapter. The guard
  compares salted digests of every token and every pair of neighbouring tokens; `--digest <token>`
  makes a new entry. Every git listing is read NUL-separated, so tabs, newlines and quoted paths
  come through whole. A line that also appears in the file's base version is the base's, and a new
  file whose content matches a base blob is a moved or copied base file, so only its new name is
  checked; a moved base file that was also edited is scanned whole. A symlink's name and target
  are checked. The renaming moves the base off upstream's ports, so the app and upstream's own can
  run side by side: the app listens on 4773, dev servers from 14773 and dev web servers from 6733.
  The guard flags upstream's default port and its dev servers' first ports.

What the guard can miss:

- a name run into a longer lowercase word, broken up by other characters or encoded, or inside a
  binary file;
- a large rewrite on few lines, such as a 1 MB single-line file, which the line budget barely sees;
- layer code that reaches the base's database some way other than importing a client or
  persistence module;
- a stale local base ref that is still an ancestor of `HEAD`, which passes. Fetch first.

## Updating the base app

The product lives on `main`. The `desktop-base` branch holds only renamed snapshots of the
base app. Each snapshot records its upstream commit and the digest of the renaming rules.
Keep the snapshot in the product's ancestry. **Use a merge commit for a base update.**
Squashing or rebasing the merge loses the parent the guard and the next sync rely on.

1. Fetch both branches with `git fetch origin`. Start an update branch from `origin/main`.
   Confirm that `origin/desktop-base` is an ancestor of your starting point before updating.
2. Fetch the upstream commit in the separate upstream clone. Run `sync-base.sh <upstream commit>`
   from the maintainer's scrub folder, next to `scrub.mjs`. These tools live outside the repo
   because they name upstream. `UPSTREAM_REPO` and `PRIVATE_REPO` select the source clone and
   this repo. The script exports and renames the source, checks it, then adds a snapshot to
   the local `desktop-base` branch. It never pushes.
3. On the update branch run `git merge desktop-base`. Keep upstream changes and reapply the
   smallest product hooks. Update the list below. Record the upstream revision and the conflict
   resolutions in the merge commit.
4. Run `node <scrub folder>/scrub.mjs <checkout> --regenerate-only` for the lockfile, route
   tree, English catalogues and naming check. Run `pnpm check`, `pnpm patchy:guard --base desktop-base`
   and `pnpm patchy:base-tests --base desktop-base`. The explicit ref measures the new local
   snapshot before it is on the remote. Check the app against local Cloud as above.
5. Push the checked snapshot with `git push origin desktop-base` and open the product update
   branch as a PR into `main`. Use **Create a merge commit**. A new clone should pass
   `pnpm patchy:guard` with no override. Never push a raw snapshot to `main`.

**The base's tests**, `pnpm patchy:base-tests` (`scripts/patchy-base-tests.ts`), run every test file
in the checkout, the base's and ours, and fail on a failing file that isn't in
`scripts/patchy-base-tests-known.txt`. That list holds only files that also fail on the base app
before its renaming; a file on it that passes is reported so it can leave the list. A failing file
off the list runs again on its own with two workers before it counts, because browser tests time
out on a busy machine; one that passes then is reported as load-sensitive. The whole suite takes
about an hour on a busy machine, which is why it runs once per sync, beside the app check, rather
than on every change. `--changed <ref>` runs only the test files whose imports changed since
`<ref>` (quick while resolving a merge, but a renaming rule can break a file whose imports didn't
change), and file arguments run just those. `--base <ref>` is the base the guard's test of this
checkout measures against. The runner's output goes to a log the report names.
A new failure is the renaming's or a hook's. To tell which, run the file in the folder
`sync-base.sh` left: failing there too, it's the renaming, so fix the rules (their notes say how)
and go back to step 1; passing there, it's a hook, so fix the hook, or, where the hook changes
behaviour on purpose, adjust the base test to it with a `Patchy:` comment (a base-file edit the
guard counts) and list it under "Base files edited".

## Base files edited (the hooks)

Everything else is new, in `apps/server/src/patchy/`, `apps/web/src/patchy/`,
`apps/mobile-nitro/src/patchy/`, `apps/mobile-nitro/Modules/PatchyViews/`, `apps/mobile-nitro/ios/Patchy/`,
`apps/mobile-nitro/android/app/src/patchy/`,
`packages/client-runtime/src/patchy/`,
`packages/contracts/src/patchy*.ts`, `packages/provider-core/src/server/patchy.ts`,
`apps/web/src/routes/_chat.patchy.tsx`, `scripts/patchy-*.{sh,mjs,ts}` and this file. Edits are
marked `Patchy` in a comment where they are not a plain rename.

Connection grants

- `apps/server/src/mcp/McpGatewayHttp.ts` checks the session first and asks `patchy/RelayCaller.ts`
  about grants only on a miss. Both callers use the same dispatch. `mcp/McpGateway.ts` shares its
  policy and sign-in signals with grants. `auth/utils.ts` exposes the socket peer check.
- `apps/server/src/cli/connect.ts` registers the two commands in `patchy/ConnectionCli.ts`, and
  `feedback/FeedbackReport.ts` lists them so a report can name them.
  The hook budget moves from 215 files (+2,569 / -753) to 218 (+2,597 / -794).

Watchman schedules

- `apps/server/src/mcp/McpGateway.ts` exposes a host-only read path with the gateway's revocation
  signals. `McpGatewayHttp.ts` and `patchy/ScheduleRelay.ts` share the final authenticated hop in
  `patchy/RelayHttp.ts`. `McpClientOAuth.ts` keeps a grant identifier across refreshes, including
  existing sign-ins. Its two test doubles in `mcpApps/McpSignIn.test.ts` expose the same operation.
  Sharing the relay removes the duplicated send and refresh logic from the base. The hook budget
  moves from 214 files (+2,513 / -695) to 215 (+2,569 / -753). No new base files or persistence edits.
- `apps/server/src/scheduledTasks/ScheduledTaskService.ts` calls one per-service Patchy gate before
  dispatch. `Schedule.ts` and `packages/contracts/src/scheduledTask.ts` support the final interval
  tick. Only assistant-owned tasks enter the gate. The base shell and webhook paths are unchanged.
  A task still in its gate is never rescheduled as missed, since a check can wait a minute there.
  `apps/server/src/orchestration-v2/ProviderTurnStartService.ts` and `RuntimePolicy.ts` pass the
  run and its message ID to the existing run policy hook, so a queued or resumed turn can check
  its approval revision.
- `ScheduledTaskService.ts` keeps an assistant's run in progress while a usage limit has it stopped,
  and shares its search for the run that continues it. `UsageLimitRecoveryWorker.ts` leaves deciding
  to resume a run thread to its schedule, and delivers the resume.
- `orchestration-v2/StepRetention.ts` keeps the steps of schedules' run threads, which View run reads.
- `peer/handoff/ThreadHandoff.ts` offers and accepts no move for an assistant's conversation or a run
  thread. `useThreadActionMenu.ts` and `Sidebar.tsx` leave it out of their menus (`readStaysHere`).
- `policy/fixtures/current.json` lists tool switches and the Watchman model among the settings a
  managed policy can hold.
  With these, usage data and the December 23 base, the hook budget moves from 220 files (+2,601 /
  -802) to 234 (+2,993 / -884).
- `packages/contracts/src/settings.ts` and `packages/shared/src/serverSettings.ts` store an atomic
  Watchman default. `apps/web/src/components/settings/SettingsPanels.tsx` and `settingsSearch.ts`
  place its picker beside text generation and include it in reset and search.
- `packages/provider-core/src/server/textGeneration.ts` and `textGenerationOperations.ts` define
  the decision operation. `apps/server/src/textGeneration/TextGeneration.ts` skips fallback for it.
  `ClaudeTextGeneration.ts`, `CodexTextGeneration.ts` and `provider/Drivers/CodexManagedProvider.ts`
  keep the selected account's checks on the existing provider path. `ClaudeTextGeneration.ts`
  binds the optional sign-in probe in `patchy/WatchmanClaude.ts` to the same executable and
  environment. `TextGeneration.ts` routes that probe through the selected instance's installation
  gate. `provider/Drivers/ClaudeSkills.ts` lets the probe include managed settings drop-ins
  when checking the hub origin. The CLI runners and `TextGenerators.ts` count a request after local validation and
  credential resolution. The text generation tests and `patchy/WatchmanClaude.test.ts`
  exercise selection and isolated CLI arguments. `packages/provider-opencode/src/server/textGeneration.ts`
  includes the operation in its shared error schema only.
- `apps/server/package.json`, `pnpm-lock.yaml` and `scripts/lib/cli-external-packages.ts` ship the
  QuickJS worker's dependencies with the server, including on WSL. The hook budget includes these
  adapter changes and their tests. It moves from 193 files (+2,050 / -624) to 209 (+2,391 / -646)
  against `desktop-base`. All new source files live under `patchy/`. The base persistence
  layer has no changes.

Identity (stage 1)

The base snapshot supplies the icons, the glyph used by `patchy/PatchyMark.tsx`, URL schemes,
the default home and the analytics default. The product layer changes the following files.

- `apps/desktop/src/app/DesktopUserData.ts` per-run profile directory and legacy names
- `apps/desktop/src/app/DesktopLegacyLocalStorage.ts` legacy profile names
- `apps/desktop/scripts/electron-launcher.mjs` display name
- `packages/shared/src/patchyDesktopMcpToolPresentation.ts` keeps pages and messages from older chats
  readable under the per-thread server's former name
- `scripts/dev-runner.ts` seeding off by default
- `packages/contracts/src/settings.ts` channel artwork default `none`
- `apps/web/public/manifest.webmanifest` paper background and theme color
- `apps/web/src/components/sidebar/SidebarChrome.tsx` brand mark
- `apps/web/src/cloud/publicConfig.ts` Remote access off unless `VITE_PATCHY_ALLOW_REMOTE_ACCESS=1`
- `apps/web/src/components/settings/SettingsPanels.tsx` About row
- `apps/web/src/routes/__root.tsx` imports `patchy/patchy.css`

Installer updates

- `packages/shared/package.json` exports the release links. The menu, About and recovery paths
  use them in `DesktopApplicationMenu.ts`, `SettingsPanels.tsx`, `DesktopStartupRecovery.ts`,
  `branding.ts` and `bootError.ts`. The isolated startup fixture in
  `apps/web/src/bundledDev.test.ts` resolves that same module outside the workspace.
- `apps/desktop/src/updates/DesktopUpdates.ts` selects the GitHub updater only for an
  unmanaged installed Mac app without another feed. It shares the base's pollers, action
  reservations and shutdown. It downloads in the background on any Mac, where the base waits for a
  machine that stays on. The base's skip on metered networks stays. `updatesTestHarness.ts` supplies an isolated Mac runtime in tests.
  `packages/contracts/src/ipc.ts` distinguishes the stable Mac feed from manual installs.
- `apps/web/src/components/settings/useAvailableSettingsSearchItems.ts` keeps the unavailable
  update track out of Settings search and the command palette. `SidebarUpdatePill.tsx`,
  About and the menu pass the confirmed Mac version to the existing restart command.

Sessions and the sign-in

- `orchestration-v2/ProviderSessionManager.ts` refreshes a live session's tools without recording it
  as set up afresh, so it still follows a change of account. `Adapters/ClaudeStdio.ts` accepts the
  denial of a personal `patchy`, so command servers stay behind the gateway.
- `packages/provider-opencode/src/server/v2/adapter.ts` keeps connections the gateway relays from an
  OpenCode server the person runs: they carry this session's credential.
- `mcp/toolkits/previewControls/handlers.ts` refuses a session from an earlier sign-in, as the other
  preview tools do.

Usage data

- `apps/server/src/telemetry/AnalyticsService.ts` sends a batch through `patchy/PatchyIngest.ts` when
  no collector is named. `scripts/patchy-dist.ts` marks a release build, the only kind that sends.
- `apps/web/src/legalLinks.ts` the privacy policy. `apps/web/src/lib/telemetryFleet.logic.ts` why we
  ask.

Connection (stage 2)

- `apps/server/src/server.ts` `startPatchySession`, once `serverStartup.ts` has finished `fixPath`
- `apps/server/src/orchestration-v2/ProviderSessionManager.ts` resolves tools for a thread through
  `patchy/PatchyAgentTools.ts` with the session's agent. Missing threads use the base resolver.
- `apps/server/src/ws.ts` imports `listAgentTools` from there too and passes the thread's agent;
  terminal launches go through `patchyTerminalLaunch`
- `packages/contracts/src/agentTools.ts` a `tools.list` entry can be `builtin`
- `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts` pre-approves `mcp__patchy__*` while
  Patchy is on; denies the person's own `patchy` in the session settings while it is not, and keeps
  a server the launch arguments' `--settings` deny denied beside it; the CLI's variables in the
  query's environment; the instructions' switch. Automatic Chrome access requires an explicit
  opt-in in the account configuration.
- `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts` records each app-server's environment;
  the CLI's variables as per-thread shell settings over it; the person's own `patchy` off in the
  per-thread config while ours isn't on; the approvals for our own server (`codexApprovals`);
  Patchy's instructions and the assistant's in context entries of their own (`codexContextEntries`),
  because Codex cuts the middle out of one over 4,000 bytes; re-exports `codexThreadRuntimeParams` for the switch's test
- `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.test.ts` and `CodexAdapter.test.ts`
  expect that denial and that disabled entry in sessions that have no `patchy` of ours
- `AntigravityAdapter.ts` lists both built-in servers eagerly when the thread has Patchy.
  `AntigravityAcpSupport.ts` applies the base app's approval policy to Patchy's own calls
  only on an active turn with its own native connection. Other servers keep their normal prompts.
- Both adapters skip next-prompt suggestions on scheduled run threads. A person replies in the
  assistant's conversation, where the normal preference still applies.
- `packages/provider-acp/src/server/adapter.ts` recognizes the local Patchy endpoint in the base
  gateway's routing check. That gives agents without HTTP the same stdio bridge and keeps Patchy
  out of the skipped-server warning. It also supplies the CLI environment and instructions.
- `packages/provider-acp/src/server/AcpSessionRuntime.ts` the spawn takes the thread's variables
  (Grok passes them through) and the CLI's folder placed on its own `PATH`
- `packages/provider-opencode/src/server/adapter.ts` a server started for a session gets the CLI's
  variables; the instructions' switch (none for a server the person runs)
- `packages/provider-opencode/src/server/v2/adapter.ts` the instructions follow the switch per turn
- `apps/server/src/mcp/AcpMcpStdioBridge.ts` (a base fix) once stdin closes, requests still open
  after 2 s are aborted so the bridge exits
- `packages/provider-core/src/server/McpProviderSessions.ts` `withLocalPatchy` resolves the local endpoint
  and session credential in the same state update that stores the session
- `packages/provider-core/src/server/runtimeInstructions.ts` appends the Patchy instructions for the
  session's mode: with Patchy MCP, CLI only, or none while off
- `packages/provider-core/package.json` export for `patchy`
- `packages/contracts/src/rpc.ts` spreads `PATCHY_RPCS` and `PATCHY_WS_METHODS`;
  `packages/contracts/src/index.ts` exports them
- `apps/server/src/ws.ts` spreads `patchyRpcHandlers` and provides `patchyRpcServices` to each
  connection; `apps/server/src/auth/RpcAuthorization.ts` and
  `apps/server/src/observability/RpcInstrumentation.ts` spread `PATCHY_RPC_SCOPES` and
  `PATCHY_RPC_AGGREGATES` (`apps/server/src/patchy/PatchyRpcPolicy.ts`)
- `packages/provider-pi/src/server/mcpExtension.ts` the apps door's tools among those Pi lists
  directly (Pi hides the rest behind its own search and gets no Patchy instructions); its test is
  `patchyAppsDoor.test.ts` beside it

Shell (stage 3)

- `packages/contracts/src/settings.ts` `patchyDeveloperMode`
- `apps/web/src/components/Sidebar.tsx` Tools section, slim rows
- `apps/web/src/components/sidebar/SidebarThreadHeader.tsx` New chat, project picker
- `apps/web/src/components/sidebar/SidebarChrome.tsx` Pull requests, Issues
- `apps/web/src/components/ChatView.tsx` branch toolbar, terminal drawers, thread panel controls
- `apps/web/src/components/chat/PanelLayoutControls.tsx` terminal toggle
- `apps/web/src/components/chat/ThreadDetailsPanel.tsx`, `threadDetailsItems.ts` details card
- `apps/web/src/components/chat/ChatHeader.tsx` project crumb
- `apps/web/src/components/chat/ChatComposer.tsx` placeholder
- `apps/web/src/components/chat/DraftHeroHeadline.tsx` no project picker
- `apps/web/src/components/NoProjectsHero.tsx` home outside developer mode (Today since the Today
  screens, below)
- `apps/web/src/components/settings/SettingsSidebarNav.tsx` code settings pages
- `apps/web/src/components/preview/PreviewView.tsx`, `PreviewChromeRow.tsx` reduced Patchy header
- `apps/web/src/components/preview/agentOpenedPreviews.ts` agent-opened Patchy pages beside the chat
- `apps/web/src/rightPanelStore.ts` `openBrowser(..., automatic)` (no focus move)
- `apps/web/src/components/onboarding/WelcomePage.tsx` sections, Patchy row (project import, the
  phone section and the projects hint only in developer mode)
- `apps/web/src/i18n/translations/en.json` regenerated with the Patchy screens and settings
- `apps/web/src/routeTree.gen.ts` generated for the `/patchy` route
- `package.json` `patchy:desktop`, `patchy:web`, `patchy:shot`, `patchy:cdp-shot`

Projects, palette and refresh (stage 4)

- `apps/server/src/project/ManagedProjectFolders.ts` named projects are empty patch folders in the
  projects folder while connected, decided when each is made
- `apps/server/src/serverRuntimeStartup.ts` lists the projects folder's folders as projects
- `apps/server/src/provider/CodexDeveloperInstructions.ts`, `CodexAdapter.ts` pass the working
  folder to the instructions
- `packages/provider-core/src/server/runtimeInstructions.ts` instructions take the working folder
- `apps/web/src/components/CommandPalette.tsx`, `CommandPalette.logic.ts` Patchy's group,
  `runAlternate` on Ctrl/Cmd+Enter, placeholder, footer hint
- `apps/web/src/routes/__root.tsx` the New patch dialog host and the sign-in host
- `apps/web/src/components/sidebar/SidebarThreadHeader.tsx` New patch beside New chat
- `apps/web/src/components/sidebar/SidebarThreadRow.tsx` a patch's name on its conversations' rows
- `apps/web/src/components/chat/ChatHeader.tsx`, `DraftHeroHeadline.tsx` a patch's chat names it
- `apps/desktop/src/app/DesktopUserData.ts` `PATCHY_DESKTOP_USER_DATA`

The combined build (stage 5)

- `apps/server/src/os-jank.ts`, `apps/server/src/resourceTelemetry/DesktopTelemetryReceiver.ts`
  apply the Patchy environment again after `PATH` is replaced
- `apps/web/src/components/onboarding/FirstRunGate.tsx` patch folders don't make a home look used
- `apps/web/src/routes/_chat.index.tsx` outside developer mode, home is a no-project chat
- `apps/web/src/components/Sidebar.tsx`, `apps/web/src/components/sidebar/SidebarListMarkers.tsx`
  plain conversation list outside developer mode
- `README.md` points here

Developer tooling

- `AGENTS.md` points agents to the development skills and the versioned Effect guide.
- `patchy-desktop.json` starts the isolated Desktop and Web launchers.
- `scripts/setup-worktree.ts` installs directly with pnpm and skips inherited environment files.

Own database and guard (stage 0c)

- `apps/server/src/server.ts` opens `assistants.sqlite` at startup (`AssistantsDatabase.layer`)
- `package.json` `patchy:guard`, `patchy:base-tests`

Signing in to Patchy (stage 1S)

- `apps/server/src/server.ts` adds the local `patchy` endpoint's route (`PatchyForward.routeLayer`)
- `apps/server/src/http.ts` leaves that endpoint out of the browser API's CORS, as it does `/mcp`
- `packages/contracts/src/orchestrationV2.ts` `thread.tool-overrides.set` takes `detach`, and
  `apps/server/src/orchestration-v2/Orchestrator.ts` treats it as a tools change that leaves the
  stored switches alone: the base's guarded detach, for a conversation following a connection
  change (its case in `Orchestrator.control-reads.test.ts`)
- `apps/server/src/mcp/McpSessionRegistry.ts` stamps a credential with `patchyGeneration` when it is
  issued (a field of `McpInvocationContext.ts`'s thread caller), and
  `apps/server/src/orchestration-v2/ProviderSessionManager.ts`'s MCP prepare issues it the thread's
  set-up stamp (`credentialStamp`) and keeps an existing credential only while that still matches,
  or while another live runtime holds it
- `apps/server/src/mcp/toolkits/preview/handlers.ts` the preview tools' `invoke` refuses a credential
  stamped with an earlier sign-in (`PatchyBrowser.patchyBrowserGate`)
- `clearCookies` takes an `origin`, to delete only the cookies that site is sent, by name, domain and
  path (`patchy/siteCookies.ts`; a window sign-out finished here): `packages/contracts/src/ipc.ts`,
  `apps/desktop/src/preload.ts`,
  `apps/desktop/src/ipc/methods/preview.ts`, `apps/desktop/src/preview/Manager.ts` and
  `apps/desktop/src/preview/BrowserSession.ts`
- `packages/contracts/src/desktopBootstrap.ts` the bootstrap carries `patchyCredentialKey`
- `apps/desktop/src/backend/DesktopBackendConfiguration.ts` the primary backend's bootstrap gets it
  (`patchy/patchyCredentialKey.ts`)
- `apps/server/src/binMain.ts` dispatches `__patchy-update-cli`, behind the app's `patchy-update`, to
  `PatchyBuilding.runPatchyUpdateCli`
- `apps/server/src/cli/config.ts` hands it to `PatchyCredentials.setPatchyCredentialKey`
- `package.json` `patchy:app`, `patchy:dist`
- the client's status and patch-list queries moved out of `packages/client-runtime/src/state/server.ts`
  into `apps/web/src/patchy/patchyState.ts`, so that file is the base's again
- `packages/client-runtime/src/rpc/client.ts` lists `patchy.subscribeStatus` among the subscriptions

Sign in through the browser

- `apps/desktop/src/electron/ElectronShell.ts` `openExternal` opens a link with the run's own browser
  command when `PATCHY_DESKTOP_BROWSER` names one (`patchy/patchyBrowser.ts`), else the desktop's

Base tests and test tooling

- `oxlint-plugin-patchy-desktop/legacy-mock-soup-allowlist.json` lists the five existing Patchy
  suites using partial service fixtures. New suites use the base's in-memory layers or stories.
- `apps/server/src/orchestration-v2/Adapters/AcpAdapter.test.ts` checks the local server reaches the agent and stays out of warnings
- `apps/web/test/browserSetup.ts` the web client's browser tests run in developer mode, where the
  base app is whole (Patchy's own browser tests set `patchyDeveloperMode: false` to see Patchy's)
- `apps/web/src/cloud/publicConfig.test.ts` turns Remote access on for the base's checks of it
  (`apps/web/src/patchy/remoteAccess.test.ts` checks it stays off without the switch)
- `apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts` runs in developer mode,
  where a project filter applies
- `scripts/dev-runner.test.ts` seeding takes `seed: true`, and the default doesn't seed
- `apps/desktop/src/app/DesktopUserData.test.ts`, `DesktopAppIdentity.test.ts` the legacy profiles
  are `Patchy (Legacy)` and `Patchy (Dev legacy)`

Messages between assistants

- `apps/server/src/mcp/McpToolAccess.ts` `writesThreads` takes what a call does once refused because
  its target has more access; `toolkits/orchestrator/handlers.ts` gives `pd_thread_send` `askToSend`
  (`patchy/PatchyMessageGate.ts`). Every other tool keeps the plain refusal.
- `apps/mobile-nitro/src/features/thread/Timeline.tsx` names who sent an agent's message
  (`patchy/AgentMessageName.tsx`), which looked like the person's own.
  The hook budget moves from 263 files (+3,359 / -974) to 266 (+3,369 / -975).

Assistants (stage 1A)

- `apps/server/src/server.ts` provides `Assistants.layer`
- `apps/server/src/orchestration-v2/ProviderTurnStartService.ts` once per run, an assistant's prompt
  is read and headed (`assistantPrompt`) and sent that way on both paths (with handoff context and
  without)
- `packages/provider-core/src/server/runtimeInstructions.ts` instructions take the thread id
- the thread id passed to the instructions: `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts`
  (and to its query options), `CodexAdapter.ts` (the assistant block and Patchy's instructions as
  context entries of their own, which follow the thread's route), `packages/provider-acp/src/server/adapter.ts`, `packages/provider-opencode/src/server/adapter.ts`,
  `packages/provider-opencode/src/server/v2/adapter.ts`, `packages/provider-cursor/src/server/adapter.ts`,
  `packages/provider-muse/src/server/adapter.ts`
- `apps/server/src/ws.ts` `tools.list` passes the thread, for its agent and an assistant's record

Schedules (stage 1B)

- `apps/server/src/mcp/McpHttpServer.ts` registers the layer's tools (`patchy/PatchyMcpTools.ts`:
  `report`, and since stage 1C `make_assistant`, through the same line) beside the
  server's tools, outside the set the agent-context budget measures
- `apps/server/src/ws.ts` a client's message to a run thread is refused (`patchyDispatch`)
- `apps/web/src/components/Sidebar.tsx`, `CommandPalette.tsx` run threads left out outside developer
  mode (`patchy/patchyRunThreads.ts`)

Recent and fresh starts (stage 1C)

- `apps/server/src/orchestration-v2/ThreadSettlementService.ts` the sweep's terminal check is
  `keptInRecent`, which includes it
- `apps/web/src/components/Sidebar.tsx` settled conversations out of the plain list (the shell's
  hook, changed)
- `apps/server/src/orchestration-v2/ThreadMessageIntake.ts` a client's message goes through
  `assistantIntake`, which may start it fresh
- `apps/server/src/ws.ts` the run-thread refusal hook is now `patchyDispatch`, which also takes
  messages to an assistant's conversation one at a time
- `apps/server/src/server.ts` provides `RecentReads` (`patchy/PatchyRecentReads.ts`) to the settling
  worker

Today and the assistant screens

- `apps/web/src/components/NoProjectsHero.tsx` home is Today, where it started a chat
- `apps/web/src/routes/_chat.index.tsx` its comment says so
- `apps/web/src/components/Sidebar.tsx` Today and the assistants above Recent; Recent without
  assistants' conversations (`useRecentThreads`, the run-thread hook changed); no empty-list line
  (in `canShowEmptyState`)
- `apps/web/src/components/chat/ChatHeader.tsx` an assistant's conversation gets its own header
- `apps/web/src/components/onboarding/WelcomePage.tsx` on the primary computer, once its agent is
  ready, first open is `PatchyFirstOpen`
- `apps/server/src/provider/Drivers/ClaudeDriver.ts` reports when Claude settings prevent Full
  access as well as Auto, using the same settings lookup as the adapter. The picker explains
  the Full access restriction in `packages/client-runtime/src/contractLabels.ts`.
- `apps/server/src/orchestration-v2/RuntimePolicy.ts` a run thread's mode goes through
  `runThreadRuntimeMode`, never broader than its conversation, and an archived assistant's run is
  refused there
- `apps/web/src/routes/_chat.patchy.tsx` (the one file of ours outside `patchy/`, counted by the
  guard as a new file) also takes `?assistant=<id>`, the profile page

Schedules' screens (stage 1B)

- `apps/web/src/components/chat/MessagesTimeline.logic.ts` the row union has `patchy-run`
  (`PatchyRunTimelineRow`), and the rows' equality compares it
- `apps/web/src/components/chat/MessagesTimeline.tsx` the rows go through `usePatchyTimelineRows`
  before they are made stable, and a `patchy-run` row is drawn by `PatchyRunRow` (since stage 1C
  also the line where an assistant's conversation started fresh, through the same two hooks)
- `apps/web/src/components/chat/UserMessageContextChips.tsx` the chips' fallback draws a reply's
  `patchy-run` chip (`patchyContextChip`)
- `apps/web/src/components/ChatView.tsx` the composer's banners add "Replying to"
  (`usePatchyComposerBanners`), on both of its paths, and since stage 1C "Your next message starts
  fresh" through the same hook
- `apps/web/src/components/chat/useComposerSend.ts` a message's context gets the card it replies to
  (`withPatchyReply`)
- `packages/client-runtime/src/rpc/client.ts` the Patchy status line also lists
  `patchy.subscribeActivity` among the subscriptions

Making another assistant and `@` (stage 1C)

- `apps/server/src/orchestration-v2/ThreadMessageIntake.ts` a launch's first message goes through
  `launchIntake`, and an edited queued message through `withMentions`, so an `@` assistant is worded
  there too (`assistantIntake`, already hooked, words them in every other message); `patchyDispatch`
  (ws.ts, already hooked) also closes a waiting proposal's card once the base accepts a message to
  its conversation, or the person's Stop
- `apps/server/src/mcp/OrchestratorMcpService.ts` the base's `schedule_task`, `update_scheduled_task`
  and `delete_scheduled_task` pass `patchyScheduleGate` first
- `apps/web/src/components/chat/useQueuedRunEdit.ts`, `useSideChat.ts` an edited queued message and a
  side chat's first message carry their `@` chips' records (`mentionRecords`, `withPatchyMentions`)
- `apps/web/src/components/chat/useComposerMenuItems.ts` our `@` items lead the list
  (`usePatchyMentionItems`), and the thread matches leave out assistants' threads (`useRecentThreads`)
- `apps/web/src/components/chat/ComposerCommandMenu.tsx` the item union has `PatchyMentionItem`, drawn
  with its mark (`PatchyMentionMark`)
- `apps/web/src/components/chat/ChatComposer.tsx` a pick puts the chip in (`patchyMentionChipText`)
- `apps/web/src/components/composerContextPresentation.tsx` the composer's chip fallback draws a
  mention's chip (`patchyMentionChip`)
- `apps/web/src/components/chat/useComposerSend.ts` the existing reply hook also gets the message's
  text, for each chip's record (`withPatchyReply`); and the base's GitHub star prompt is never
  counted toward or shown (it would star a placeholder repository with the person's own account)
- `apps/web/src/components/chat/UserMessageContextChips.tsx` the existing fallback
  (`patchyContextChip`) also draws a mention's chip

Connections (stage 2)

- `apps/server/src/mcp/toolkits/environment/tools.ts` and `handlers.ts` let agents set and read the
  same OAuth issuer and token endpoint as Settings. Server updates reject unknown fields before
  using a secret reference. `mcp/McpClientOAuth.ts` applies Google’s endpoints at sign-in and
  refresh for registered Workspace clients on the Gmail, Calendar, Drive, Docs and Sheets servers.
  Explicit settings take precedence and existing saved clients need no migration. Consent only
  requests advertised scopes listed in Google's Workspace MCP setup guide. `mcp/advertisedJsonSchema.ts`
  strips the redundant object constraint generated by strict field validation.
- `packages/contracts/src/settings.ts` and `packages/shared/src/serverSettings.ts` keep tool
  choices separate from replaceable server entries and merge individual changes under the settings lock.
- `apps/server/src/ws.ts` and `mcpApps/McpSignIn.ts` expose the picker using the environment’s
  existing sign-in, project lookup and provider management permission.
- `orchestration-v2/ProviderSessionManager.ts` and `mcp/McpGateway.ts` use the same settings snapshot
  to withhold connections that require an unavailable relay, at the start and on each mid-session
  refresh. `mcp/McpGatewayHttp.ts` checks the
  latest switches on dispatch and filters discovery. `mcp/McpGateway.test.ts` exercises both
  through the base’s recording OAuth server.
- Web `components/settings/ToolsSettingsPanel.tsx` and `components/chat/McpSignInDialog.tsx` open
  the same tool picker from an existing connection or after sign-in.
- `apps/server/src/ws.ts` the import list (`tools.agentMcpServers`) leaves out a server called
  `patchy` (`withoutOwnPatchy`)
- `apps/server/src/serverSettings.ts` a save that gives `patchy` an address is refused, globally and
  in a project (`refuseOwnPatchyServer`)
- `apps/server/src/orchestration-v2/ProviderEventIngestor.ts` an agent's sign-in notice for a
  personal `patchy`, or a server the conversation doesn't get, isn't stored (`signInItemShown`)
- Web `components/chat/McpSignInDialog.tsx` has its answer caught by `patchy/signIn.ts` in the desktop
  app. `packages/contracts/src/provider.ts` and `apps/server/src/mcpApps/McpSignIn.ts` say when the agent
  runs a sign-in (`agentListens`), which `McpSignInAction.tsx` and `McpSignInCard.tsx` pass on. The two
  calls (`apps/desktop/src/patchy/signInIpc.ts`) are named in `packages/contracts/src/ipc.ts` and
  `apps/desktop/src/{preload,ipc/channels,ipc/DesktopIpcHandlers}.ts`
- `apps/server/src/mcp/McpSignInNotices.ts` the gateway's own sign-in notice follows the same rule
  (`signInOffered`)
- `apps/web/src/components/settings/SettingsSidebarNav.tsx` (already hooked) Tools reads Connections
  in the nav and in search results outside developer mode (`patchySettingsLabel`,
  `patchySearchItems`), and the base's Connections heading is hidden (`patchySettingsNavGroups`)
- `apps/web/src/components/settings/SettingsBreadcrumb.tsx` and `CommandPaletteSettingsItems.tsx`
  name Connections consistently. `useAvailableSettingsSearchItems.ts` hides developer settings from
  both searches.
- `LabsSettingsPanel.tsx`, `settingsSearch.ts`, `CommandPalette.tsx` and `Sidebar.tsx` reserve
  project folders, fast worktree checkout and Delete old tool calls for developer mode. Guest links
  and join request notifications (`SettingsPanels.tsx`) require Remote access. Thread groups start
  on once per home. Turning them off in Labs persists across restarts. An older home stores no
  distinction between the previous off default and an explicit off until this first upgrade.
- `Sidebar.tsx` applies the sidebar's computer filter and project scope only in developer mode, where
  their menus show, and `ThreadNotificationCoordinator.tsx` notifies by the same scope. `sidebar/SidebarThreadRow.tsx` keeps search results plain outside it, and
  `shortcuts/chatRouteCommands.ts` starts a plain chat there, as New chat does.
- `routes/welcome.tsx` and `onboarding/WelcomePage.tsx` keep an explicit agent setup open and
  let Set up all finish before moving to the first assistant.
- `apps/web/src/components/settings/ToolsSettingsPanel.tsx` the Patchy row, `patchy` taken as a
  name, and plain words outside developer mode (`usePatchyWord`)
- `apps/web/src/components/settings/McpServerDialog.tsx` the dialog's title and button words

Connected computers (including adjacent tests)

- `packages/shared/src/cliRelease.ts`, `packages/ssh/src/tunnel.ts`, server `cli/{install,invocation,pair,up,update}.ts`
  and `cloud/{pinnedRuntime,selfUpdate,servicePreflight}.ts` support versioned host archives.
  `components/InstallPatchyDesktopCommands.tsx` uses the matching GitHub tag.
- `packages/shared/src/{threadLinks,promptLinks}.ts`, `packages/client-runtime/src/threadReference.test.ts`,
  server `auth/McpOAuth.ts`, `packages/client-runtime/src/environmentAccess.ts` and web `hooks/useCopyToClipboard.test.ts`
  cover direct pairing and app links when there is no hosted client.
- `packages/contracts/src/project.ts`, `packages/shared/package.json` and `src/projectScripts.ts` support the
  original project manifest and shell names. On the server this reaches `mcp/toolkits/project/handlers.ts`,
  `peer/handoff/HandoffGit.ts`, `project/PatchyDesktopProjectFileLoader.ts`, the project setup runner test,
  `vcs/GitVcsDriverCore.ts` and `workspace/{TaskFolders,WorkspaceFileSystem,WorkspaceFolders}.ts`.
  Web consumers are `hooks/usePatchyDesktopProjectFileScripts.ts`, `lib/patchyDesktopProjectFileDefaults.ts`,
  `components/files/projectFilesQueryState.ts`, `ProjectScriptsControl`, `WorktreeLayoutApprovalDialogHost`,
  `chat/ThreadDetailsPanel` and settings' `ProjectActionsSettings`, `ProjectWorktreeLayoutSettings`,
  `SettingInheritance`, `SettingsScopeContext` and `settingsLayout`. A preferred file, including an invalid
  one, always wins. The fallback uses the same approval checks.
- `packages/contracts/src/settings.ts`, web `hooks/useScratchProject.ts`, `shortcuts/chatRouteCommands.ts`,
  `components/onboarding/WelcomePage.tsx`, settings' `AddEnvironmentDialog` and `ToolsSettingsPanel`,
  `sidebar/{SidebarThreadHeader,SidebarThreadRow}`, `chat/{ChatHeader,DraftHeroHeadline,useComposerMenuItems}`
  and `preview/PreviewView` keep new work, existing conversations and account actions on their chosen hosts.

Mobile app (`apps/mobile-nitro/src/`, beside the app's own code in its `patchy/` folder)

- `App.tsx` mounts Patchy's shell in place of the tabs (`withPatchyShell`), a new navigation tree per
  mode (`useShellKey`), and Patchy's sheets.
- `navigation/rootNavigation.ts` hands settings and pairing links to `patchy/links.ts`, and pins a new
  chat's draft to its own scratch project before it opens (`openPatchyDraft`).
- `features/connection/WelcomeCoordinator.tsx` shows `PatchyConnect` as the first screen.
- `features/thread/ThreadScreen.tsx` takes the header, composer placeholder, empty state, third column,
  cards and a run's bar from `patchy/conversation.tsx`. `MessageMarkdown.tsx` opens a link to Patchy
  beside the chat, and `browser/ThreadBrowserFloat.tsx` leaves an agent's Patchy tab to that card.
- `state/{threads,threadRun,threadOutbox}.ts` put a new access pick on the thread before a message or
  Resume (`patchy/accessPick.ts`). The base only sent it with the turn, which an existing thread
  ignores. `ThreadScreen.tsx` says why a Resume failed.
- `features/thread/ComposerCommandMenu.tsx` leads `@` with `usePatchyMentions`, and `composerChips.ts` draws
  their chips (`patchyMentionLook`).
- `features/newChat/NewChatScreen.tsx` has no project picker outside Developer mode, and asks what a new
  patch should do.
- `features/settings/SettingsScreen.tsx` filters its rows through `patchy/settings.ts`.
- `features/settings/EnvironmentScreen.tsx` leads with the computer's gateway (`ComputerGateway`), and
  `ToolsServerScreen.tsx` ends with a connection's tools and programs (`ConnectionDetails`). `routes.ts` and
  `settings/tools.ts` let that page show one computer.
- `features/thread/McpSignInSheet.tsx` starts the sign-in as it opens and catches its answer
  (`patchy/signIn.ts`). Pasting is its way out.
- `ui/theme.ts` applies Patchy's paper palette to the default light theme (`patchyPaper`).
- `apps/mobile-nitro/package.json` lists the `app-patchyviews` module, `.gitignore` the Xcode project
  `scripts/patchy-ipad.ts` makes, and `packages/client-runtime/package.json` exports
  `client-runtime/patchy/*`, the rules for Today, profiles, proposals, mentions, schedules and New patch the web client shares.
  The hook budget moves from 234 files (+2,993 / -884) to 251 (+3,157 / -915).
  With a computer's gateway on the iPad and sign-in without pasting there and on the desktop, to 263
  (+3,357 / -974). Leaving a check that is still deciding out of the missed slots adds two (+3,359).

Android app (`apps/mobile-nitro/`)

- `src/App.tsx` mounts `NativeChromeSync` beside both shells. In the tabs alone, Patchy's own shell left Android's bars,
  sheets and menus in the base's colors.
- `Modules/PatchyDesktopUIKit/android/…/HybridNavigationBarItems.kt` draws any symbol `PierreSymbols.kt` knows, where the
  base's short list showed the rest as text, and heads the first screen with Patchy's mark and name, as iOS's does.
- `scripts/pierre-symbols.ts` names the one symbol only Patchy's screens use. `PierreSymbols.kt` and `pierreSymbols.ts` are
  what it writes.
- `android/app/build.gradle.kts` lays `android/app/src/patchy/` over the base's resources and manifest.
- `src/state/preferences.logic.ts` and `src/ui/fonts.ts` default to the system's font on Android too.
  The hook budget moves from 266 files (+3,369 / -975) to 286 (+3,875 / -1,125). Most of it is the fixes below, which the
  next base sync takes back.

Fixes carried from upstream ahead of a base sync, which the phone needs and the December base lacks. Each is upstream's own
change, renamed, so the sync that includes it meets the same lines. Drop the row then.

| Upstream                     | What it fixes on Android                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| `09a265b66a4`                | The working shimmer crashes emulators                                                                    |
| `f57aed4e14c`                | The keyboard's check key crashes the app                                                                 |
| `848b8928f6d`, `889bfcadaf4` | A chat's last rows sit under the composer (the second's keyboard change only)                            |
| `b601fc05787`                | Loading earlier messages loses your place                                                                |
| `5cf3c774240`, `8a03687bb73` | Menus are cut off, and close the keyboard                                                                |
| `b82600d1b6f`                | An alert with three buttons loses one                                                                    |
| `72a736d2fa4`                | One tap on Stop asks twice                                                                               |
| `415952d4c81`                | A chat keeps its old layout when the text size changes (without its formula cache, which the base lacks) |
| `4c93ae9de36`                | A long press in a text field opens no menu                                                               |
| `90def435a20`                | The chat moves while text is selected                                                                    |
| `f99c4c80678`                | A hardware keyboard closes the open chat                                                                 |
| `0c3bbc335cb`                | Optional hardware is required to install (its manifest only)                                             |
| `7a88f36aea1`                | MCP apps stay blank                                                                                      |
| `7c230035e60`                | A subagent's status and quoted code are missing                                                          |
| `fc43fbbf069`, `b8e36dc6743` | Images in lists and tables reload, and don't open                                                        |

The base app's licence, `third-party-licenses/upstream-MIT-LICENSE.txt`, is untouched.

## Rough or faked

- **Plain Settings.** Outside developer mode a person now sees
  Pull requests and Issues switches under General (the links they switch stay hidden), and Read
  aloud under Voice, whose local models that need reference clips can't download (the scrub points
  those downloads nowhere). Prompt
  suggestions are on by default for ordinary chats. Thread groups start on and pop-outs start off.
  A chat whose folder
  disappeared shows the base's "Workspace folder missing" warning with project controls. A chat
  banner's Set up for an agent that the welcome page guides opens the base's welcome page, not
  Patchy's first open.

- **Connections.**
  - In a plain browser, signing in is the base's paste-back: the person copies the address of a page
    that doesn't load back into the dialog. The desktop, iPad and iPhone apps catch the answer
    themselves (Connections, and On an iPad or iPhone).
  - Asking an agent whether it finished its own sign-in hands its `complete` a string that is no address:
    it says yes once it is signed in, and otherwise refuses it and keeps waiting. Claude never says that a
    sign-in was declined, so the dialog waits its ten minutes or until it is closed. Tried with Claude; for
    Codex, read in the code.
  - When a sign-in fails or has expired, the agent words it itself: Claude suggests its own `/mcp`
    command, Codex quotes a transport error. The app's own notice beside it says what to do.
  - A switch takes away the tool, not the address. A scheduled run of an assistant with a
    connection switched off had no tool for it, but read the environment's servers through the
    base's own `pd_mcp_servers_read` and called one that needs no sign-in with `curl`. The relay
    keeps its upstream token out of the provider configuration. An agent with independent access
    to credentials, files or the desktop can still act outside the relay.
  - Changing the environment's servers from a chat needs full access (the base's rule); in Auto
    the agent's `pd_mcp_server_update` is refused before Patchy's own check.
  - A `patchy` in the person's own Claude or Codex config no longer reaches a session below
    everything, or one while the app is signed out (What it does). Tried against a recording server
    in throwaway agent homes (2026-12-07), what is left:
    - at everything on Claude, theirs still connects once as the session starts (initialize and
      tools/list, nothing called): the app hands Claude its servers only after it boots, then ours
      replaces it. Denying theirs by name would deny ours too: Claude applies the denylist to
      servers registered later;
    - at everything on Codex, a stdio `patchy` of theirs stops every turn ("url is not supported for
      stdio"): Codex merges our address into their entry and refuses the mix. An http one works
      unless theirs says `enabled = false`, which the merge keeps, so ours stays off;
    - below everything on Codex, a stdio `patchy` in a workspace's own Codex config (not the
      person's) stops Undo, or an MCP app's request, after the thread went idle: those two reopen
      the thread without reading its workspace's config, so the off entry carries an address. The
      same happens to any stdio `patchy` if Codex's config can't be read as a turn starts;
    - Codex reopening a native child whose model it can't read sends none of this, so that child
      would load theirs (read in the code, not seen);
    - a new chat's title job lists Codex's servers (`codex mcp list --json`) to switch them all off
      for itself, and Codex fetches an http `patchy`'s sign-in discovery documents as it lists (eight
      GETs, no MCP session), at any level;
    - other agents (Cursor, OpenCode, the ACP family, Pi, Muse) still load a `patchy` from their
      own config below everything. None is installed here, so none was tried.
  - A `patchy` stored in this app's settings before this change still shows on the screen with its
    Sign in; Remove takes it away. No session gets it, signed in or out, and `tools.list` shows it
    off.
  - A sign-in notice already in a chat keeps its Sign in button after the connection is switched
    off for that assistant or removed: the rule is checked when a notice is written, not shown.
  - Codex's own "MCP client … failed to start" warning shows in a chat as the agent words it.
  - Still in the base's words: the page's "Applying settings for All projects on <computer>" line, the
    import list's description and column headings.
  - The Patchy row sits above the server table's column headings, not in the table.
  - Antigravity 1.5.30 with Gemini 4 Neon read a sample deal through the built-in connection
    on a local test instance. The third-party OAuth checks above cover Claude and Codex.

- **Sign-in.** The automated coverage uses local and throwaway instances. The browser route was run against a dev instance (2026-12-07), where the
  window's address is Patchy's own `/dev/browser-sign-in`; production's passes through its sign-in
  provider's page on another origin, which no run has seen, nor Google sign-in in a real browser. The
  embedded route, still the fallback and the route where Patchy doesn't offer the browser one, keeps
  its unknowns: Google's policy refuses embedded views, though this one sends a plain Chrome user
  agent.
  Patchy has no revocation for one agent connection, so sign-out leaves it on Your agents. A crash
  longer than a minute between Patchy rotating and the store finishing ends in Reconnect (closing
  that needs a patchy-cloud change). If the disk refuses a rotated pair, it stays in memory (the old
  one is spent) and a restart before the next save means Reconnect. The OAuth connection and the
  window's sign-in are compared by name only (the connection reports no email), so the app never
  calls them the same person, only flags a different name. Patchy names agent-access admins only in
  its refusal's sentence, which the app reads (`adminsOf`); a reworded sentence loses the names, not
  the state. The window check loads Patchy's Home in an unseen view at every launch with an instance
  set up, connected or not. A conversation follows a connection change at its next message only:
  one busy then (a running turn, or background work) keeps its old session, its Patchy calls refused,
  until a quiet one. The thread's set-up generation lives in memory, so after a restart every
  session is set up afresh with a new credential. A disk that refuses both writing "signed out" and
  removing the pair leaves only the in-memory note: quitting then brings the sign-in back, which
  the line says. If it refuses the write but allows the removal, the pair is gone but the window's
  pending logout doesn't survive a quit. Which tools only read is learnt from the listings the
  local endpoint passes on; before a session has listed them, a lost answer is worded as a change.
  An agent with the app's browser can act in Patchy's pages as the signed-in person, whatever the
  assistant's Patchy setting says (read-only or off covers Patchy's tools, not the browser); whether
  it should is the owner's decision.
  On the browser route:
  - only Linux on a headless display was run, with the run's own browser command; the desktop's real
    opener and bringing the window forward on macOS, Windows or a real Linux desktop are untried;
  - signing the window in again later is a whole new sign-in: a new connection on Your agents (the
    old one stays listed until disconnected there or idle), and the connection's generation moves, so
    conversations set up again at their next message;
  - Cancel stops the app's attempt only: the consent tab stays open in the browser, and its Allow
    then lands on a refused `127.0.0.1` page;
  - the page the browser lands on is plain text, as the failure pages always were;
  - where the browser sign-in went, and whether its window sign-in failed, live in the window that
    started it: a reload in between forgets both, and the line then offers the browser Sign in rather
    than the one more sign-in in the app;
  - the route for signing the window in again is learnt once per server run; an instance that stops
    offering it is noticed at the next sign-in's discovery, which then opens the embedded view, and
    one that starts offering it while the app runs is used for the window only after a restart;
  - the address passes through this client's own state on its way to the unseen view, and any
    client of this server allowed to manage credentials may take it by its attempt's number, not
    only the one that started the attempt;
  - until the connection's person is known (its first tool listing), a window signed in as anyone
    counts as theirs, so with someone else already in the window and a slow listing, adding this
    computer could open under that account;
  - Cancel is gone for the seconds the unseen view takes (at most twenty);
  - a panel that had loaded Patchy's sign-in page while the window was signed out keeps showing it
    after the window signs in again, until it is reloaded or reopened;
  - Settings always offers Sign out for a connected account, the whole sign-out, so the one more
    sign-in and the window-alone Sign out are offered in the welcome row and the sidebar only;
  - `PATCHY_DESKTOP_BROWSER` is honoured by any launch that inherits it, and a test run that forgets
    it reaches the desktop's opener.
- **One install is for one person** (the owner's decision). Switching to a different Patchy account
  while chats are running is guarded only by what is already there: a session set up with Patchy
  carries the sign-in it was set up under, so its Patchy calls and the app's browser refuse it after
  a switch until the person's next message. Anything else a switch could leave reaching the new
  account (other sessions, work an agent starts, the window signed in as someone else) waits until
  shared computers matter. A conversation carried across a sign-in as someone else keeps its earlier
  turns, which name the earlier person, so the agent may remark on the change. The window's door is told by its 401 at `/`: a navigation's headers aren't readable in
  the view, so the confirmation can't see `x-patchy-sign-in-url` itself. The consent page
  inside the first-open card's Patchy row is a short scroll box. Patchy's Home shows its own
  "Final step" (set up a CLI agent) inside the app, which is patchy-cloud's onboarding, not the
  app's. A sign-out that can't reach Patchy's logout says the window couldn't sign out; it doesn't
  retry. The browser client's Sign in opens Patchy in the system browser: agents connect, the tool
  pages there aren't the app's.
- **Tools from `find_patches`.** Its answer has no tier or title: a patch with tools for agents
  is listed under Tools and any other under Pages (Brightline's Kudos and Design Review, tier 2
  without an agent area, land under Pages), and names are the slug title-cased.
- **No Node, no package manager, from source.** The downloadable build brings both. Run from
  source (`pnpm patchy:app`), a computer with no pnpm still can't build a patch project: only `node`
  falls back to the app's runtime there.
- **A repo inside a Patchy checkout.** Inside a patch repo, `pnpm patchy` runs the repo's own pinned
  CLI, which takes the app's instance from the environment; a repo sitting inside a Patchy
  development checkout with its own local instance config follows that config instead. Only
  developers of Patchy itself meet this.
- **What the downloadable build still fetches.** It fetches Patchy's CLI when building is set up and
  when Patchy releases a newer one, checked against the release's own SHA-512, by design: the CLI
  has to match the Patchy it talks to, which changes often, so a copy baked into the file would be
  stale within days. Installing Claude from the welcome page runs Anthropic's own installer after
  the person presses Enter; that is the base app's behaviour, and the agent is the person's own.
- **What the downloadable build asks at first open.** The base app looks up agent versions on npm,
  and Chromium's component updater runs. Neither sends anything about the person; both are the
  base's behaviour and left as they are.
- **Windows launchers.** On Windows the launcher is a `.cmd` without the `process.execPath`
  preload, so the dev loop there would start the app itself, not Node (The downloadable build ›
  Windows). An AppImage's moving runtime is followed at each launch, offline too.
- The launcher's release check needs Patchy; a session that sets up while Patchy is unreachable
  keeps the release already staged.
- Two windows, or a sign-in as someone else mid-build, get nothing special: one install is one
  person. A computer added for someone other than the connection's person is shown, with Sign out,
  not refused.
- Browser client: full-window is a fallback, and the welcome page's Sign in opens a system browser
  tab, which does not sign in the server-hosted browser. There, the first Patchy page beside a chat
  shows Patchy's own sign-in, inside the panel, once.
- Readable names are the slug title-cased (`new-business` → New Business): Patchy MCP's
  `find_patches` returns no title (the server has one, and `patchy publish --json` reports it).
  Panel tab labels show the page title, not the patch name.
- New patch doesn't check that the name is free. Names collide with live patches and with every
  name a retired or deleted patch ever had, for 30 days. In the filmed run the agent hit
  `name_taken` at publish and renamed the patch itself, so the folder, the conversation's patch
  label ("Deal Analytics") and the tool ("Deals By Month") disagree.
- An error from the person's own agent config is shown, not handled. On a Codex turn, Codex's own
  `codex_apps` connector failed to start (HTTP 401 from its sign-in) and the full message showed
  in the conversation above the right answer. Claude turns showed nothing of the kind.
- A wide patch cut off on the right did not reproduce: the webview reflows on window and pane
  resizes (measured 1184 → 724 px). What remains is a patch's own table clipping inside a very
  narrow pane.
- Claude sessions load the machine's own `~/.claude` (global CLAUDE.md, skills, other MCP servers).
  A global CLAUDE.md that names the machine's owner makes the agent stop to work out whom it acts
  for.
- The Patchy switch has no button yet: the base app's own tool settings are still to come, so it is
  set through `thread.tool-overrides.set`. What it doesn't do:
  - an already-open terminal keeps its environment until it is reopened;
  - Codex starts a person's own stdio MCP servers outside the per-thread shell settings, so they
    inherit the connected environment;
  - switching off doesn't take back what the agent already read (Claude's resumed history keeps
    earlier Patchy results), and on agents other than Claude and Codex it brings a person's own
    same-named `patchy` server back (Connections, above);
  - off leaves the CLI in Cursor, OpenCode 2, Pi and Muse sessions;
  - the stdio bridge gives open requests two seconds after its agent closes stdin, then aborts
    them: a slow call can be cut off after the agent has gone (it may still complete on the server).
- The test connection file is read once at startup. A file whose MCP token isn't a valid HTTP header
  value is refused (not connected), with a log line that doesn't print it.
- Antigravity stores the MCP entries it is given, the bridge's environment included, in its own
  conversation database under the app's home: since sign-in that is the session's own credential
  for the local endpoint, never a Patchy token.
- Developer mode hides UI, not keybindings or command palette entries (the terminal shortcut and
  "new thread in project" still exist). It also hides lineage, side chats and automations, which
  live in the thread details card.
- The server-hosted browser (browser client) downloads its own headless Chromium (~280 MB) into the
  home's `tools/` on first use, as the base app does.
- The Electron dev run registers `~/.local/share/applications/com.patchyhq.PatchyDesktop.Development.desktop`
  and a `x-scheme-handler/patchy-desktop-dev` line in `~/.config/mimeapps.list` (the base app's behaviour,
  renamed). Delete both to undo.
- Fonts stay the base app's (Inter); only the default light theme is restyled; dark mode is the base app's.
- The stretch "Publish" button for local dev previews is not built; publishing is asked of the
  agent.
- The screens leave out what the mock shows but the app can't do or know yet: a live line of what a
  working assistant is doing, Reply on This morning's reports (Reply is on the conversation's card),
  Run now beside each skill (no call runs a skill by itself), a switch per tool
  under Patchy (reach is per connection), Forget beside each memory (Edit covers it), status tags
  and the phone tab bar. A narrow window gets the base's own collapsed sidebar.
- The schedule form has no name and no time limit: a schedule is named after its skill or its
  instruction's first line, and runs get the default 60 minutes (a skill that takes longer needs it
  set through the call). The mock drew no editor; the form follows the profile's own editing idiom.
- An armed Reply lives in the window that armed it; reloading drops it, and another window doesn't
  see it. While it is armed in a conversation that itself waits on an approval, a reply typed as that
  approval's feedback is refused by the base's own check ("without attachments or added context"):
  Cancel reply first.
- Recurring schedules at a time that doesn't exist, or happens twice, on a clock-change night follow
  the base's scheduler: a 02:30 schedule runs at 03:30 the night clocks go forward, and pausing and
  resuming one inside the repeated hour in autumn can run it a second time. Changing that means
  changing the base's scheduler, which we leave alone.
- An approval whose request carries neither detail nor choices stays unanswerable on a card; Open
  answers it in its conversation.
- A card that lands while a turn is going sits at the end of the conversation until the person's
  next message; a waiting run's card becomes its result's card (or nothing, for a quiet one) in the
  same place.
- View run shows each step's title, not its output; the run thread itself (Open on Today's card)
  holds everything.
- Today's approvals use the base's approval buttons (Decline, Approve, and more choices), not the
  mock's Allow and Not now. A question Today can't answer in one click opens its conversation.
- A thread with several requests shows on Today one at a time, as its conversation does. Child
  threads that wait (a worker's approval) are listed under their own title.
- This morning means since midnight; a report from yesterday is only in the profile's last runs.
  Failed runs wait until the schedule runs again, whatever their age; there is no dismiss.
- Also left out: the report card's direct link to the tool it is about, and a missed row's result
  after Run now: the row goes once the run is dispatched, and the run shows up in This morning,
  Needs you, the profile's runs and (when it has something to say) the conversation when it ends.
- View run and Open on a run open its schedule's run thread, which holds every run of it; the base
  has no way to open a thread at one run.
- A home that had deliberately chosen full access before Patchy's one-time Auto default is taken as
  never set and moved to Auto: settings are stored without defaults, so the two read the same.
- The composer's placeholder in an assistant's conversation is still "Ask, or describe a tool to
  build", not "Ask <name>".
- The prototype ships English only. Its screens use the base's message catalogue and shared styles.
- The apps door: an agent client that lists the app's own server in a deferred mode (an ACP agent
  with deferred tools, Antigravity's proxy) finds the door's tools through its `tool_search`, not
  listed up front; Antigravity cuts a result near 10 KB, below the door's 40 KB bound. Claude's
  read-only sandbox pre-approves a fixed list of the app's tools that doesn't name the door. A
  result too large is refused, not written to a file. A door session's instructions follow a level
  change at its next process start; the door itself checks the record on every call.
- **What read-only and off don't cover:** Pi, Muse, Cursor and a local OpenCode (its generation is
  known only once it runs, so both count) keep the signed-in `patchy` CLI at read-only and at off,
  because one process or one environment serves every conversation. There they take away Patchy's
  tools only, and shell commands can still change company data. The app says so: the reach call's
  `readOnlyCovers`, the proposal card, and the standing instructions (read-only and off both say not
  to use the `patchy` command to change anything; Pi gets no standing instructions to say it in).
- The door's accepted limits: a describe of several tools can return an earlier one after a later
  one saw a revocation; a token echoed split across strings or re-encoded is not scrubbed (a literal
  or JSON-escaped echo is); failed listing refreshes can queue separate attempts, each with its own
  deadline. A thread's binding to an assistant lives in memory, so after a restart a deleted
  assistant's worker resolves by its own switch.
- An agent that asks before tools that don't declare themselves read-only (Codex in supervised mode)
  asks before every `apps_call`, reads included: one tool serves reads and changes. A separate read
  tool would match native Patchy.
- Through the door, Patchy is a door inside a door (`apps_call` on `find_patches`, `open_patch`,
  `read_patch`), so a read takes the same calls as native plus the door's own when the agent
  searches first.
- On agents other than Claude and Codex, a conversation that reaches Patchy only through the door,
  or not at all, still loads a person's own same-named `patchy` server from their agent's config.
- `make_assistant`, `propose_schedule` and `propose_connection_access` wait for their card inside the agent's
  tool call, at most an hour.
  Claude and Codex give the app's own server 65 minutes per call; only Claude (Haiku 5.5)
  was tried with the cards. On an agent that gives up a call sooner (not tried), a card answered
  after that, before its run ends, still makes what it shows, and the agent doesn't hear of it.
- A message allowed while the other assistant is busy waits its turn like any queued message: the
  person can edit it or send it into the running turn, and it runs with the access the assistant has
  by then, so raising that access in between applies to it.
- A scheduled run that asked may also report that it did, so the person can see both its card and its report.
- On the iPad a message still queued doesn't name the assistant that sent it; once its turn starts, it does.
- A message the person writes while a card waits (one a call waits on) closes it and reaches the agent twice: in the
  answer's `said`, so the agent can propose again at once, then as itself when its turn reads it, so
  the agent may ask about it again.
- A proposed name is compared with existing ones ignoring case and the space around it only; one
  differing by a look-alike letter is a different name.
- A provider-native child that shares the default assistant's session may be offered
  `make_assistant` (unverified).
- The card leaves out two lines the old approval text had: that the person's own agent settings still
  apply (the profile says it) and a reference (a card is answered by its id). Times are in this
  computer's time zone.
- Cards are kept for good (`assistant_proposals` isn't pruned); a deleted assistant's card keeps its
  words, without Open. A schedules card shows what a run does in the agent's own words, which may
  name the new assistant's `MEMORY.md`, though the screens otherwise never name its files.
- `@` keeps the base's own items after ours (in an assistant's conversation, its own files too). An
  assistant renamed after its chip was typed is told by its new name; the chip keeps the old one. A
  chip's mark is found by its label, so two patches with one title share an icon. A mentioned
  assistant's job is what its instructions say under "## Job", else their first paragraph; one with
  none is said to have none written down.
- Two windows get nothing special: a card answered in one shows its outcome in the other at the next
  pushed change. One install is one person.
- A process that stops while a new assistant's schedules are being switched on can leave some of
  them on and the rest paused; each is one the person approved.
- Look-alike letters in a proposal are shown as they are; each value sits in a field of its own under
  its label, so none can pass for one.
- A new assistant has no skills of its own, so its schedules follow an instruction.
- A once schedule whose time passed while the machine slept with Patchy open runs late on waking: the
  base's scheduler fires it before anything of ours can look. Closing Patchy is handled.
- Run threads are hidden in the sidebar, the palette and `@` only; another list that shows threads (a
  thread link picker, say) still offers them.
- On Claude, an edit reaches a running conversation as a line asking it to read the file again,
  not in its system prompt. The assistant's own memory edits add that line to its next prompt too.
  After a compaction, Claude's prompt carries the files as they were when its process started.
- Claude Code can pin a session's first system prompt (it does for the account this was tried on),
  so Patchy's own instructions don't follow the Patchy switch in a resumed Claude conversation.
- Saving through the editor checks the hash again just before the rename; an agent's edit landing
  in that last instant is still replaced.
- A scheduled dispatch the base's scheduler had already read can still go out after an archive
  followed at once by a restore: one run happens that the schedule would have made anyway.
- A Run now clicked in the instant a scheduled occurrence is being dispatched can start a second run
  of that schedule: the base reserves a task per dispatch, and nothing spans Run now and the
  scheduler's own dispatch.
- An agent that takes its own native permission choice with no mapping (the generic adapter, with no
  managed ceiling) isn't narrowed by the run-mode hook: the hook sets the mode the base passes on, and
  such an agent doesn't read it.
- An agent that moves an approval on to a new requirement under the same request id can have a click
  on Today's card decide the newer requirement, when the click lands before the update reaches the
  window. The conversation's own approval buttons have the same exposure: both answer by request id
  alone (`runtime-request.respond`), from the same pending requests.
- A run whose turn policy was already resolved when its assistant is archived depends on the
  observer's cancel to stop it.
- A dispatch that fails before the base makes its run (the agent switched off, say) is recorded with
  the base's own words: the plain reason for an unreadable assistant comes from the turn's policy,
  which only a run that exists reaches.
- Ordinary chat threads on an agent without Auto can store Auto while running Supervised. Work
  they delegate inherits the stored mode. Schedule threads apply the provider's limit during sync.
  Changing permissions or entering Plan after the turn's policy has been resolved doesn't change
  an active run. The thread catches up once the run finishes.
- A deletion made in another window can leave a profile open there showing that assistant's draft
  until it is closed or refreshed.
- A delete asks whether anything of the assistant still works, then acts: work delegated in the
  moment between the two can be cancelled by a delete that is then refused, or outlive one that
  succeeds.
- A delete looks at the assistant's conversation and its run threads. Work delegated from another
  chat started in its folder, or from a run thread already archived, isn't looked at.
- A worker on a linked computer that can't be reached counts as stopped once it is cancelled here,
  though it may still be running there; one that finished there while unreachable holds a delete
  until the two computers talk again.
- A delete that fails after it has started (a schedule's trigger that can't be deleted, say) leaves
  what it had already removed removed; the start-up repair finishes a schedule's delete.
- A schedule made in the instant its assistant is being deleted can leave a trigger without an
  assistant; its run is refused at the start, and the start-up repair removes it.
- A base override edit landing between the reach applier's read and its write is replaced by the
  mirror; the record still holds at resolution.
- `tools.list` shows the configured switches; a live session keeps what it started with until its
  next start.
- A file checked as plain and then swapped before it is opened, or a parent folder swapped under a
  check, isn't guarded against: the agent already has the person's own file access.
- A deleted assistant's base project stays.
- Recent keeps a chat for what the base records: a question asked only in the reply's text, an
  unsent draft, or someone just reading it doesn't. A schedule bound during a sweep, and the base's
  settling of a finished subagent, aren't checked by `keptInRecent`.
- A preview started in the moments before the terminal poll catches up can still be closed by
  settling.
- **Fresh starts on screen.** Start fresh set in one window shows in another at that window's next
  run start or end; one install is one person. So does a limit changed outside the profile. A line's
  reason comes once its run has started, so a message just sent fresh reads "Started fresh" for a
  moment. A message sent fresh whose run never started (stopped first) keeps the base's marker and
  reads "Started fresh" though the agent never got it; the ask returns and the next message gets its
  own line. Past an assistant's newest 200 reset points a line has no reason. In a narrow window the
  composer's banner cuts its second half behind the base's details button.
- A home that had deliberately chosen a week before Patchy's one-time window existed is taken as
  never set, and moved to a day.
- While a message to an assistant's conversation is being taken in, a second message or steer to
  that conversation waits for it.
- Run `pnpm check` for the whole workspace, including the prototype. It checks formatting, lint,
  types and Effect diagnostics. Knip is a separate check.
