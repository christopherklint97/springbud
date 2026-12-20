# Springbud

Talk to your own agents. Springbud is a small self-hosted server that takes a short voice note from
your phone, watch or browser, turns it into text, and lets a router model decide what to do with
it: answer a quick question itself, or hand the request to one of your agents (a coding agent CLI
signed in with your own subscription, or any service that accepts a signed webhook). The result
comes back to the device as a one-line summary plus the full answer.

- **Self-hosted, for you or your household.** One server; each household member has their own
  devices, history, agent sign-ins and connected apps, isolated from everyone else's. Devices pair
  with a one-time code.
- **Bring your own agents.** Targets are configured in a YAML file: the Claude Code CLI, the Codex
  CLI, and signed webhooks (Home Assistant, n8n, your own scripts).
- **Connected apps.** Sign in once to remote MCP servers (Notion, Linear, Slack, GitHub, Google
  Calendar, Familjen AB or any other); the router and your agents use their tools.
- **Safe by default.** Requests that would message other people, spend money or delete things wait
  for your approval. Agent CLIs run with dangerous tools off and never auto-approve.
- **Private by default.** Audio is deleted once a note is handled; the server never touches the
  agent CLIs' credentials.

Status: phase 0, the server and a web recorder. Native Apple apps (iPhone, Apple Watch) are
planned in [`apple/`](apple/).

## How it works

```
phone / watch / browser
   │  POST /v1/notes (audio ≤ 2 min, or a transcript)        ← 202 at once
   ▼
Springbud server (Bun + SQLite)
   1. transcribe     OpenRouter audio model (skipped if the device sent a transcript)
   2. route          OpenRouter tool-calling model; each target and connected-app tool is a tool
                     ├─ reply itself (time, simple facts, small talk)
                     ├─ one simple app action → call the app tool directly, reply
                     ├─ risky? → needs_approval → you approve or reject
                     └─ hand off ↓
   3. run the target, one at a time, with a timeout
        claude_code   `claude -p` (unmodified CLI, your own sign-in)
        codex         `codex exec` (unmodified CLI, your own sign-in, sandboxed)
        webhook       HTTPS POST, HMAC-signed
   4. summarise → done; live updates over SSE, optional ntfy push
```

A note moves through `queued → transcribing → routing → working → done`. It can also end in
`needs_approval`, `rejected` or `failed` (a failed note can be retried).

### Conversation modes

Each target keeps a conversation per mode, so follow-up notes have context:

| Mode     | Behaviour                                                                     |
| -------- | ----------------------------------------------------------------------------- |
| `new`    | every note starts a fresh conversation                                        |
| `single` | one long-running conversation                                                 |
| `recent` | continue if the last note to this target was under 15 minutes ago (default)   |
| `daily`  | one conversation per calendar day                                             |

The mode is set per target in the config and can be changed from the web recorder. For the CLI
targets the conversation is the CLI's own session (`--session-id` / `--resume` for the Claude Code
CLI, `codex exec resume <thread>` for Codex). The CLIs prune old sessions (the Claude Code CLI after
30 days by default, `cleanupPeriodDays` in its settings); a pruned session simply starts over.

## The agent CLIs and your credentials

Springbud ships the official, **unmodified** Claude Code CLI and Codex CLI binaries in its image
(pinned versions, checksums verified at build time) and runs them as separate processes. You sign
in to each CLI yourself, inside the container, with your own subscription. Their credentials stay
in the CLIs' own files in your own home in the `agent-home` volume.

**The Springbud server never reads, copies, logs or proxies those credentials.** It only starts
the CLI with a prompt on stdin and reads the answer from stdout (and, when you connect an account
from the web UI, relays the CLI's own sign-in prompt; see
[Connect your agent accounts](#connect-your-agent-accounts)). Inside the container each user's
CLIs run as that user's own Unix account (`sb-u<id>`), separate from the server's user (`bun`) and
from every other user: the server cannot read the CLIs' sign-in, an agent cannot read the server's
database, secrets or memory, and one user's agent cannot read another user's home or workspace
(see [Household](#household)). The CLIs get a minimal environment that contains none of the
server's secrets. A unit test fails if the server code ever references the CLIs' credential files,
and the image smoke test checks the separation.

This matters because of the providers' terms. Anthropic's terms allow running the unmodified
Claude Code CLI with your own Claude subscription, but not using the Agent SDK with subscription
sign-in, nor extracting or handling the subscription token in other software. Springbud is built
to stay on the allowed side: it is a launcher for the official binary, not a client of the
subscription API. If you prefer API billing, sign the CLI in with an API account instead
(`claude auth login --console`). Check the current terms of each provider yourself; you are
responsible for how you use your subscriptions.

Springbud is an independent project, not affiliated with or endorsed by Anthropic, OpenAI or
OpenRouter. Product names belong to their owners.

### Agent safety

Anyone who can talk to a paired device can give your agents instructions, and anything an agent
reads (web pages, email, files) can try to give it instructions too. Springbud limits the damage:

- The transcript is passed as quoted data (`<voice_note>…</voice_note>`), never as system
  instructions, and never on the command line.
- The router classifies risk, and a keyword backstop (Swedish and English) catches messages to
  others, payments and deletions even when the model says "none". Those notes wait for approval.
  Set `approval: always` on targets that should never act without you.
- Claude Code CLI targets run with `--permission-mode dontAsk` and `--permission-prompts none`:
  only tools you allow-list run; Bash, file edits and web access are off unless you opt in per
  target. `bypassPermissions` is not accepted.
- Codex targets run in the `read-only` sandbox by default (`workspace-write` is the only other
  option) with approvals set to `never`.
- Claude Code CLI targets load settings only from the agent's home (`--setting-sources user`);
  with `allowWrites`, the files the CLI loads itself (`.claude/`, `.mcp.json`, `CLAUDE.md`) stay
  read-only, so one run cannot plant hooks or instructions for the next.
- One agent run at a time per user and at most `MAX_CONCURRENT_RUNS` (2) at once, each with a
  timeout (default 5 minutes) and the container's memory and process limits.
- Connected apps' tools that may delete or overwrite data (`destructiveHint`), or that change data
  without saying they are safe, always wait for approval, whether the router or an agent calls
  them; see [Connected apps](#connected-apps).
- The agents' network is limited: the users' agent accounts can reach the internet, the
  container's DNS resolver and Springbud's own apps proxy, nothing else. Services on the host
  (its loopback, other containers' published ports), the local network, link-local and CGNAT
  (tailnet) addresses and IPv6 are refused, so an agent that can run commands or fetch URLs
  cannot reach your router, Home Assistant or other self-hosted apps except through their public
  addresses. See [Agent network](#agent-network). Still keep `allowBash` and `allowWeb` off unless
  you need them, and prefer `read-only` for Codex.
- Per-user accounts protect household members from each other's agents, not from the server:
  the one server process may start any user's CLI. See the [isolation model](#household).

## Self-hosting

You need a Linux host with Docker, an [OpenRouter](https://openrouter.ai) API key, and a public
HTTPS address (a reverse proxy or a Cloudflare tunnel in front of `127.0.0.1:3310`). The microphone
only works in the browser over HTTPS.

```sh
git clone https://github.com/christopherklint97/springbud.git && cd springbud
install -m 600 .env.example .env.production      # then fill in PUBLIC_URL and OPENROUTER_API_KEY
mkdir -p data agent-home workspace config
sudo chown -R 1000:1000 data && chmod 700 data     # the server runs as uid 1000
# agent-home/ and workspace/ are set up by the container: one private directory per user
cp config/targets.example.yaml config/targets.yaml # then edit
docker compose up -d --build                       # or ./scripts/deploy.sh to use the CI image
curl -s http://127.0.0.1:3310/healthz
```

### Agent network

The container has its own Docker network and publishes only `127.0.0.1:3310` on the host, for the
tunnel or reverse proxy. Its connections arrive from the network's gateway, which
`TRUSTED_PROXIES=gateway` (set in `compose.yaml`) trusts for the `CF-Connecting-IP` header.

At start the server runs the root-owned `springbud-egress` helper (through `sudo`, like the
account helper), which adds nftables rules to the container's own network namespace. They match
the agent accounts' uids (20000-29999) and allow only:

- the internet (public IPv4 addresses),
- the container's DNS resolver,
- the apps proxy on `127.0.0.1:APPS_PROXY_PORT`.

Everything else from those accounts is refused: loopback (including the server's own port),
private, link-local, CGNAT, multicast and IPv6 addresses. The server and the rest of the container
are not limited. This needs `cap_add: [NET_ADMIN]` (in `compose.yaml`); only root in the container
can use it, and only the server may run the helper as root, so an agent cannot lift its own
limit. The rules live in the container's namespace and never touch the host's firewall, which is
why the container must not use `network_mode: host`. If the helper fails, the server stops instead
of running agents without the limit; `AGENT_EGRESS=open` turns the limit off (not recommended).

`scripts/deploy.sh` deploys the image CI publishes to `ghcr.io/<owner>/springbud:sha-<commit>`:
it pulls it, snapshots the database when the image brings new migrations, tags the running image
for rollback, restarts and waits for `/healthz`. `./scripts/deploy.sh --rollback` puts the
previous image back. Migrations are not reversed; restore the snapshot from `data/backups/` if a
schema change has to be undone. The server also copies the database to
`data/backups/pre-migrate-*.db` (mode 600) before it applies a migration.

Rolling back past the household release needs more than the old image: restore the
`pre-migrate-v3-*.db` snapshot into `data/springbud.db`, and move the first user's agent home and
workspace back (the old image runs the CLIs as uid 1001 with one shared home):

```sh
sudo sh -c 'cd agent-home && mv u1/* u1/.[!.]* . && rmdir u1 && rm -f .springbud-adopted &&
  cd ../workspace && mv u1/* . && rmdir u1 && chown -R 1001:1001 ../agent-home ../workspace &&
  chmod 700 ../agent-home'
```

### Connect your agent accounts

Each household member does this on their own paired device: open **Connections → Agent
accounts** in the web recorder and tap **Connect**. The sign-in lands in that person's own agent
home; nobody else can see it, use it or sign it out.

- **Claude** runs `claude auth login` (subscription sign-in, or API billing through the Console)
  on the server. Tap **Open sign-in page**, sign in on claude.ai, copy the code the page shows and
  paste it back into Springbud.
- **ChatGPT** runs `codex login --device-auth`. Tap **Open sign-in page**, sign in, and enter the
  device code Springbud shows. Device code sign-in has to be turned on in ChatGPT's security
  settings first.

Springbud confirms with `claude auth status` / `codex login status`; **Disconnect** runs the CLI's
own logout. The same steps work from a shell, as the user's account (`sb-u<id>`; see
`scripts/users.ts list`):

```sh
docker compose exec -it -u sb-u1 app claude auth login       # opens a link, paste the code back
docker compose exec -it -u sb-u1 app claude auth status --text
docker compose exec -it -u sb-u1 app codex login --device-auth
docker compose exec -it -u sb-u1 app codex login status
```

Add MCP servers the usual way, e.g. `docker compose exec -it -u sb-u1 app claude mcp add --scope user …`,
or point a target at a file with `mcpConfig`, or add your own per target in the web recorder (see
[MCP servers per user](#mcp-servers-per-user)). Remember to allow-list the MCP tools a target may
use in `allowedTools`.

#### How the sign-in relay handles your account

- The server starts the official CLI's own login as your own agent account and reads its terminal
  output only to find the sign-in link (on the provider's own domain) and, for Codex, the device
  code. That output stays in memory, is never logged and is dropped when the login ends.
- The code you paste goes straight to the CLI's stdin. It is not logged, stored or kept.
- The CLI writes its credentials into your home, `agent-home/u<id>/`, which neither the server's
  user nor any other user's account can read. The server never reads, copies, stores or logs
  them; status comes from the CLIs' own status commands.
- Only your own devices can connect, disconnect or see your sign-ins. Admins see whether you are
  connected, nothing more.

#### Your accounts only

Springbud is self-hosted for one person or one household: **each person signs in with their own
accounts**, on their own devices, and their agents run only with their own sign-in. Do not connect
anyone else's subscription, and do not run a shared or hosted Springbud where people use each
other's subscriptions, or a service that offers Springbud to others with their subscriptions: that
is not supported and the providers' terms do not allow it (Anthropic does not allow third-party products to offer
Claude subscription sign-in, and neither provider allows sharing an account). Springbud stays
on the allowed side by being a launcher for the unmodified CLIs on your own machine, which then
use your own sign-in; it is not a client of the subscription API, and it never handles the
tokens. Usage still counts against your plan's limits, which assume ordinary individual use.

### Connected apps

Connected apps are remote [MCP](https://modelcontextprotocol.io) servers. Springbud signs in to
them once and holds their tokens; the router calls their tools directly for simple actions, and
the agent CLIs reach them through a local endpoint. Set `SECRETS_KEY` first (see
[`.env.example`](.env.example)), then open **Connections → Connected apps** on your device and
tap **Connect** on a preset, or paste another server's URL. Each household member connects their
own apps as themselves (two people can each connect Familjen AB with their own account); nobody
sees or uses another person's apps.

| Preset          | Server                                         | Sign-in                                                                 |
| --------------- | ---------------------------------------------- | ----------------------------------------------------------------------- |
| Familjen AB     | `https://familjen-ab.christopherklint.com/mcp` | OAuth with dynamic registration, or a personal access token             |
| Notion          | `https://mcp.notion.com/mcp`                   | OAuth with dynamic registration                                         |
| Linear          | `https://mcp.linear.app/mcp`                   | OAuth with dynamic registration                                         |
| Slack           | `https://mcp.slack.com/mcp`                    | OAuth; needs your own Slack app (`OAUTH_CLIENT_ID_SLACK` / `…SECRET…`)   |
| GitHub          | `https://api.githubcopilot.com/mcp/`           | OAuth with your own GitHub OAuth app, or a personal access token        |
| Google Calendar | `https://calendarmcp.googleapis.com/mcp/v1`    | OAuth; needs your own Google OAuth client (`OAUTH_CLIENT_ID_GOOGLE_CALENDAR`) |

Providers without dynamic client registration (Slack, GitHub, Google) need a client you register
with them, with `https://<your PUBLIC_URL>/oauth/callback` as the redirect URL; put its id and
secret in `.env.production` as `OAUTH_CLIENT_ID_<APP>` / `OAUTH_CLIENT_SECRET_<APP>`. The preset's
**Connect** button stays off until they are set.

Springbud is a standard MCP OAuth 2.1 client: it reads the server's protected resource metadata
and its authorization server's metadata, registers itself (dynamic client registration) unless a
client is configured, and uses the authorization code flow with PKCE (S256), the `resource`
parameter and a single-use `state`. It refreshes access tokens before they expire and once more
after a 401; when that fails the app shows **Sign in again**. Servers without OAuth take a pasted
bearer token instead.

For each app you choose which tools the router and each agent target may use (**Tools…**). The
router prefers one direct tool call for a single simple action or lookup ("lägg till smör på
inköpslistan" → Familjen AB's shopping-list tool) and hands off anything with several steps,
planning or judgment to an agent.

#### How app tokens are protected

- Access and refresh tokens, pasted tokens, registered client secrets and PKCE verifiers are
  stored encrypted (AES-256-GCM, bound to the user, the app and the field) with `SECRETS_KEY`. They are never
  logged, never sent to the devices, and never given to the agent CLIs.
- The agent CLIs reach apps through a separate MCP endpoint on `127.0.0.1:APPS_PROXY_PORT` (3311;
  not behind the public address, and it refuses requests relayed by a proxy). Each agent run gets
  its own random token, handed to the launcher on stdin (never on a command line) and written to a
  file in the user's home for the Claude Code CLI, or an environment variable for Codex. It works
  only for that run's user, target and allowed tools, and expires when the run ends (or after the
  run's timeout plus 30 seconds).
- App tools that may delete or overwrite data (`destructiveHint: true`), and write tools with no
  hint, always wait for your approval, and so do write calls the risk backstop flags. From the
  router, the note waits in `needs_approval`; from an agent run, the call is queued, the agent is
  told it is waiting, and the note waits once the run ends. **Approve** runs exactly the stored
  calls (shown on the note), nothing else. Read-only tools and tools marked
  `destructiveHint: false` run straight away.
- Tool results go back to the router as quoted data and are never followed as instructions.
- The callback at `/oauth/callback` accepts only a pending sign-in's `state` (256-bit random,
  stored hashed, valid for 10 minutes, single use), bound to the device and user that started it;
  that device must still be paired and its user enabled, at the callback and again when the code is
  exchanged. The code is exchanged once, when the sign-in completes:
  - In the browser that started it (an HttpOnly cookie set when you tap **Connect**), the app
    connects straight away. A wrong cookie is refused and ends the sign-in.
  - Without that cookie (a home-screen web app on iOS can open the sign-in in a separate browser,
    and the native app always does), nothing is connected yet: the code is held encrypted and a
    page names the app and the Springbud user it will be connected for, with a short match code
    that Springbud shows on the device that started the sign-in. Only its **Connect** button (a
    POST with a one-time token for that sign-in, valid for 5 minutes) completes it. A forwarded
    sign-in link can therefore only ever connect to the user who started it, and someone who sends
    you their own sign-in link cannot get your account onto their Springbud without you confirming
    a page that names them.
- **Remove** forgets an app's tokens; revoke access at the provider too if you want it gone there.

#### Connecting apps from the native app

The native app starts a sign-in with its device token, opens `authorizeUrl` in an
`ASWebAuthenticationSession(callbackURLScheme: "springbud")`, and is called back at the fixed
`APP_RETURN_URL` (default `springbud://oauth-complete`; an https universal link also works with iOS
17.4's `.https(host:path:)` callback). The return URL is only ever the configured one, never one
from a request, and carries no secrets.

1. `POST /v1/apps` `{"preset": "notion", "returnMode": "native"}` (or `{"url", "name?"}`), or
   `POST /v1/apps/:id/connect` `{"returnMode": "native"}` to reconnect. Answer:

   ```json
   {
     "app": { "id": "notion", "status": "pending", "...": "..." },
     "authorizeUrl": "https://provider.example/authorize?...",
     "flow": { "id": "q1V…43 chars", "returnMode": "native", "expiresAt": "2026-12-20T10:10:00.000Z" }
   }
   ```

   `authorizeUrl` and `flow` are `null` when no sign-in is needed (the app connected straight away).
2. Open `authorizeUrl` in the session. After the provider's sign-in, the server shows the
   confirmation page (app, Springbud user, match code); **Connect** there redirects to
   `springbud://oauth-complete?flow=<flow id>&status=connected` (or `status=failed`: denied,
   cancelled, expired, or the device was revoked), which ends the session.
3. Meanwhile, and after the callback, poll `GET /v1/oauth/flows/:id` (every 2 seconds or so; only
   the device that started the sign-in gets an answer, anyone else a 404):

   ```json
   { "flow": { "id": "q1V…", "app": "notion", "status": "needs_confirmation", "matchCode": "K7Q2", "expiresAt": "…" } }
   ```

   `status` is `pending` (not back from the provider yet), `needs_confirmation` (show
   "Check that the sign-in page shows code K7Q2"), `connected`, or `failed` with `error`:
   `denied`, `cancelled`, `expired`, `used`, `browser`, `device` or `exchange`. Finished sign-ins can
   be read for an hour. Then reload `GET /v1/apps/:id`.

The web UI uses the same flow with `returnMode` `web` (the default): it shows "Finish signing in in
the window that opened, then return here" and the match code while it polls.

### Pair a device

```sh
docker compose exec app bun scripts/pair.ts --name "iPhone"                 # the only user
docker compose exec app bun scripts/pair.ts --user <name> --name "iPhone"   # a household member
```

This prints a QR code, a short code (valid for 10 minutes, single use) and a link. Open the link
or enter the code in the web recorder; the device gets a long-lived token (stored hashed on the
server) and belongs to that user. Admins can also make a pairing code in the web recorder
(**Household → Pairing code**). List and revoke devices:

```sh
docker compose exec app bun scripts/devices.ts list [--user <name>]
docker compose exec app bun scripts/devices.ts revoke <id or prefix>
```

### Sign in by email (invite only)

People can also sign in with a 6-digit code sent to their email, instead of a pairing code. Only
addresses on the invite list get a code; the first sign-in of an invited address creates that
person's user, with their own agent account, exactly like **Add person**, and with the same daily
limits. Admins manage the list in **Settings → Household** (add, remove, and approve or deny
access requests with one tap) or on the server:

```sh
docker compose exec app bun scripts/invites.ts list
docker compose exec app bun scripts/invites.ts add <email>
docker compose exec app bun scripts/invites.ts remove <email>       # a user who joined stays
docker compose exec app bun scripts/invites.ts approve <email>      # an access request
docker compose exec app bun scripts/invites.ts deny <email>
```

The web recorder opens on the sign-in screen when the browser has no device token: email, then
code. **Have a pairing code?** leads to the pairing form, which keeps working as before. An
address that is not invited becomes an access request, and every admin with a push topic gets a
notification (without the address). The answer to the person is the same whether the address is
invited, already registered, waiting for approval, denied or unknown ("if this address is
invited, a code is on its way; if not, your request has been sent"), and it never waits for the
email to go out. Codes are stored as salted hashes, work once, for 10 minutes and at most 5
attempts (compared in constant time). Rate limits: 10 code requests per IP per 15 minutes, 5 per
address per hour, 200 per hour in total; 20 wrong codes per IP per 15 minutes. A successful
sign-in creates a device token like pairing does, so everything else works the same.

Existing users add an address to sign in with under **Settings → Email sign-in**: it takes
effect once they enter the code sent to it. Deleting a user also removes their invite.

Email goes out through [Resend](https://resend.com): set `RESEND_API_KEY` and `EMAIL_FROM` (a
sender on a domain verified in Resend, e.g. `Springbud <springbud@example.com>`). Without them,
email sign-in is off and only pairing codes work. With `NODE_ENV=test` (the test suites) mails go
to an outbox file (`EMAIL_OUTBOX`, default `<DATA_DIR>/outbox.jsonl`, mode 600) and Resend is
never called; `EMAIL_OUTBOX` alone does the same in development. Addresses are kept only in the
database: logs contain neither addresses nor codes.

### Setup guide

After the first sign-in the web recorder opens on a short guide (Swedish or English, made for a
phone): 1. name and language, 2. connect Claude (the sign-in relay above), 3. connect Codex
(optional; device code sign-in must be turned on in ChatGPT's security settings), 4. connected
apps (optional, opens Connections), 5. notifications (optional: an ntfy topic, prefilled with a
long random one, and a test push), 6. adding Springbud to the iPhone Home Screen and a first test
note through the router. Every step can be skipped. The step is stored on the server, so the
guide resumes on any device (an iPhone Home Screen web app keeps its own sign-in), and "Finish
later" leaves a reminder on the main screen. **Settings → Setup guide** opens it again.

### Household

A new installation has one user, `owner`, who is an admin; an installation from before
households becomes that user, with every device, note, setting and connected app it had. Admins
add the other household members:

```sh
docker compose exec app bun scripts/users.ts create <name>      # then: pair.ts --user <name>
docker compose exec app bun scripts/users.ts list
docker compose exec app bun scripts/users.ts rename <user> <new name>
docker compose exec app bun scripts/users.ts disable <user>     # or: enable
docker compose exec app bun scripts/users.ts admin <user>       # or: unadmin
docker compose exec app bun scripts/users.ts limits <user> --notes 50 --spend 0.5   # or: default
docker compose exec -it app bun scripts/users.ts delete <user>  # asks for the name; --yes skips
```

or in the web recorder under **Household** (admins only): add a person and show their pairing QR
code, disable, delete (type the name to confirm), set limits, and see whether their Claude,
ChatGPT and apps are connected. Admins never see other people's notes or transcripts. Each person
then pairs their own device and connects their own accounts and apps under **Connections**.
Admin rights belong to the user, not to a device.

What each user has to themselves: their devices, notes and history (the live event stream sends
only their own notes), approvals (only they or an admin can approve or reject, and approved calls
run with their own apps), conversation modes and agent sessions, which targets are on for them,
connected apps and their tokens, their own MCP servers, the agents' sign-ins, and their daily
usage.

**Isolation model.** Every user gets a Unix account in the container, `sb-u<id>`, with a fixed uid
(`20000 + id`, stored in the database), a home `agent-home/u<id>/` and a workspace
`workspace/u<id>/` (both mode 700, owned by that account). The CLIs and their sign-in run as that
account through `sudo` with a clean environment; the server's user may only run the
`springbud-agent` launcher as a member of the agent accounts' group and the `springbud-account`
helper (create, remove, re-create on start) as root, nothing else. So one user's agent cannot read
another user's sign-in, sessions or files, no agent can read the server's database or secrets, and
the server cannot read the agent homes. The accounts are re-created from the database every time
the container starts. Target working directories are per user: `workdir: /workspace/claude`
becomes `/workspace/u<id>/claude`. Every database query for a user's data goes through one
scoped layer (`UserData`, and the app gateway per user), and the tests check every API for
cross-user access. Deleting a user removes their devices, notes, audio, connected apps with their
tokens, their own MCP servers, the account, its home and its workspace.

What this model does not separate: the server itself. It is one process that may start any
user's CLI through the launcher (that is how it runs each user's notes), so a flaw in the server,
or anyone who controls it, can act as any user's agent account. The accounts protect users from
each other's agents, not from the server; keep the host and the `.env.production` secrets safe.

One container with per-user accounts was chosen over a container per user: it needs no Docker
access from the server, adds no memory per person, and the kernel's file permissions give the same
separation for what the CLIs store.

**Shared, with limits.** The OpenRouter key is shared. Each user has a daily cap on notes
(`DAILY_NOTE_LIMIT`, default 100) and on the OpenRouter cost of their notes
(`DAILY_SPEND_LIMIT_USD`, default 1): transcription, routing and summaries. Each call counts with
the cost OpenRouter reports for it (`usage.cost`); the audio model's transcription is a chat call
and reports its cost like the others. The plain speech-to-text fallback may report none: then its
cost is the seconds OpenRouter billed, or else the recording's length estimated from its size
(at 16 kbit/s, which overestimates real recordings; at most `MAX_AUDIO_SECONDS`), times
`STT_FALLBACK_USD_PER_MINUTE` (default 0.006). A transcript sent by the device costs nothing to
transcribe. An admin can override
both per user (0 means no cap). Past a cap new notes get `429 quota_exceeded` until the next day
(`TIMEZONE`). Push notifications go to each user's own ntfy topic, which they set under
**Settings → Notifications** (a topic name, which goes to the installation's ntfy server, or the
https URL of a topic). An admin can also set it for them. `NTFY_URL` is copied to the first user's
settings once at start; after that they change or clear it like everyone else (if `NTFY_URL`
changes later and they kept the copied value, the new one replaces it). `NTFY_TOKEN` is only sent
to the `NTFY_URL` server.

### Configure targets

`config/targets.yaml` (see [`config/targets.example.yaml`](config/targets.example.yaml) for all
options):

```yaml
targets:
  - id: claude_code
    kind: claude_code
    description: Personal assistant with the user's shopping list and calendar.
    workdir: /workspace/claude
    allowedTools: [mcp__grocery__add_item, mcp__calendar__create_event]
    mode: recent

  - id: codex
    kind: codex
    description: Coding questions and small code tasks.
    workdir: /workspace/codex
    sandbox: read-only

  - id: home
    kind: webhook
    description: Home automation (lights, heating, music).
    url: https://homeassistant.example.com/api/webhook/springbud
    secretEnv: WEBHOOK_SECRET_HOME   # the secret itself goes in .env.production
    mode: new
    approval: never
```

Restart after editing: `docker compose restart app`.

#### MCP servers per user

A Claude Code target's `mcpConfig` file is the **installation default**: every user of the target
gets it, so it must not hold personal credentials (put shared, credential-free servers there, or
local `stdio` servers you run for everyone). Each user adds their own servers on top of it in the
web recorder (**Settings → the target → MCP servers (JSON)**) or with the API:

```json
{
  "mcpServers": {
    "notes": {
      "type": "http",
      "url": "https://notes.example.com/mcp",
      "headers": { "Authorization": "Bearer <your token>" }
    }
  }
}
```

- Only remote servers: `type` `http` or `sse`, an `https://` URL and optional string `headers`;
  no `command` (stdio) entries. At most 20 servers and 16 KB; names are letters, digits, `_` and
  `-`; `springbud` is reserved for [connected apps](#connected-apps).
- Stored per user and target in the database, encrypted with `SECRETS_KEY` (AES-256-GCM, bound to
  the user and target); without `SECRETS_KEY`, saving answers 409. Deleting the user deletes them.
- For each of your runs the server merges the default with yours (yours replace default servers
  of the same name) and hands the result to the launcher on stdin, never on a command line; the
  launcher writes it to `agent-home/u<id>/.springbud/mcp.json` (mode 600, your account only) and
  passes that file instead of the default. Other users' runs never see it, and an agent run
  without your servers removes the file.
- With `mcpConfig` set, `--strict-mcp-config` applies as before: only the merged servers (and
  connected apps) are loaded. Without it, your servers are added to your CLI's own config.
- Only you can read or change your servers: admins have no access to them.

### Webhooks

A webhook target receives a `POST` with a JSON body:

```json
{
  "type": "springbud.note",
  "noteId": "0193…",
  "createdAt": "2026-12-20T12:00:00.000Z",
  "target": "home",
  "instruction": "Turn on the kitchen lights",
  "transcript": "Tänd lamporna i köket",
  "language": "sv",
  "conversation": { "mode": "new", "key": "new:0193…" }
}
```

with the headers `X-Springbud-Delivery` (the note id), `X-Springbud-Timestamp` (Unix seconds) and
`X-Springbud-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<raw body>" with the secret>`. Verify
the signature with a constant-time compare and reject timestamps more than 5 minutes old. Answer
2xx within the timeout; a JSON `result` (or `message`, `text`) field becomes the note's result.
Redirects are not followed.

### Settings

All settings are environment variables in `.env.production`; see [`.env.example`](.env.example).
Notable ones: `ROUTER_MODEL` (default `anthropic/claude-haiku-5.5`), `STT_MODEL` (default
`google/gemini-3.1-flash-lite`, with `openai/gpt-transcribe` as fallback), `AUDIO_RETENTION_DAYS`
(default `0`: delete audio when the note is done), `NTFY_URL` for push notifications, `TIMEZONE`,
`APP_RETURN_URL` (where the native app's app sign-ins return; default `springbud://oauth-complete`),
and for households `DAILY_NOTE_LIMIT`, `DAILY_SPEND_LIMIT_USD` and `MAX_CONCURRENT_RUNS`.

Speech goes to OpenRouter for transcription, and the transcript to the router model. Requests ask
providers not to store prompts (`OPENROUTER_DATA_COLLECTION=deny`). Logs at the default level
contain no transcripts, results or secrets.

## API

All endpoints except pairing, email sign-in and `/healthz` need `Authorization: Bearer <device token>`, and work
on the data of that device's user only.

| Method & path                              | Purpose                                                     |
| ------------------------------------------ | ----------------------------------------------------------- |
| `POST /v1/pair` `{code, name}`             | exchange a pairing code for a device token                  |
| `GET /v1/signin`                           | `{email}`: whether this server sends sign-in codes (no device token needed) |
| `POST /v1/signin/email` `{email, lang?}`   | ask for a sign-in code: always `202 {status: "sent"}` (an address that is not invited becomes an access request); 429 past the rate limits |
| `POST /v1/signin/verify` `{email, code, name?}` | exchange the emailed code for a device token (201, like `/v1/pair`, plus `created` for a new user); every failure is `400 invalid_code` |
| `POST /v1/notes`                           | multipart `audio` (m4a, webm, ogg, wav, mp3; ≤ 2 MB) and/or `transcript`, `language` (`sv`/`en`), `target`, `durationMs`; `Idempotency-Key` header required (per user: the same key from another of your devices is the same note). 202, or 200 with `duplicate: true` on a retry |
| `GET /v1/notes?since=<ms or ISO>`          | history, newest first                                       |
| `GET /v1/notes/:id`                        | one note                                                    |
| `POST /v1/notes/:id/approve` · `/reject` · `/retry` | resolve an approval (the note's user or an admin), retry a failed note |
| `GET /v1/events`                           | Server-Sent Events: `note` events with your full notes      |
| `GET /v1/targets` · `POST /v1/targets/:id/mode` `{mode}` · `POST /v1/targets/:id/enabled` `{enabled}` · `POST /v1/targets/:id/reset` | targets, your conversation mode and whether the target is on for you |
| `GET /v1/targets/:id/mcp` · `PUT` `{mcpServers}` · `DELETE` | your own MCP servers for a Claude Code target: `{hasDefault, override}` (`override` is your config or `null`); 404 for other targets, 409 without `SECRETS_KEY` |
| `GET /v1/devices` · `DELETE /v1/devices/:id` | your paired devices                                       |
| `POST /v1/devices/companion` `{name}`      | a new device and token for your own user (an Apple Watch paired through its iPhone); 201, same response as `/v1/pair`; 10 an hour per user |
| `POST /v1/devices/push-token` `{token, environment, topic}` · `DELETE` | store or clear this device's APNs token (hex, 64–200 chars; `development`/`production`; the app's bundle id); 204. Reserved for push notifications from the Apple apps: nothing sends them yet |
| `GET /v1/me`                               | this device, its user (name, admin), today's usage and limits, the user's `ntfyUrl`, `email`, `language` and `onboarding` `{step, steps, done}`, and `emailSignIn` |
| `PATCH /v1/me` `{ntfyUrl?, name?, language?, onboardingStep?, onboardingDone?}` | your own ntfy topic (topic name or https URL, `null` clears), name, language (`sv`/`en`) and setup guide state (step 0–5, done); answers `{name, ntfyUrl, language, onboarding}` |
| `POST /v1/me/notify-test`                  | send a test push to your own ntfy topic (409 without one; 5 per 15 minutes) |
| `POST /v1/me/email` `{email, lang?}` · `POST /v1/me/email/verify` `{email, code}` · `DELETE /v1/me/email` | your own sign-in address: send a code to it, confirm it, remove it |
| `GET /v1/invites` · `POST /v1/invites` `{email}` · `POST /v1/invites/remove` `{email}` | admin: the invite list and waiting access requests · invite · remove |
| `POST /v1/invites/approve` `{email}` · `POST /v1/invites/deny` `{email}` | admin: approve (onto the invite list) or deny an access request |
| `GET /v1/connections/agents`               | sign-in status of your agent CLIs                           |
| `POST /v1/connections/agents/:cli/login` `{method}` · `GET` · `DELETE` | start (`claude`: `subscription` or `console`; `codex`), poll or cancel your CLI sign-in |
| `POST /v1/connections/agents/:cli/login/code` `{code}` | paste the code back to the Claude CLI            |
| `POST /v1/connections/agents/:cli/logout`  | the CLI's own logout                                        |
| `GET /v1/apps` · `GET /v1/apps/presets`    | your connected apps (status, last use, scopes, tools, permissions) and presets |
| `POST /v1/apps` `{preset}` or `{url, name?, token?}`, plus `returnMode?` (`web`/`native`) | add an app; returns `authorizeUrl` and `flow` when OAuth is needed (and, on the web, sets the sign-in cookie) |
| `POST /v1/apps/:id/connect` `{token?, returnMode?}` · `POST /v1/apps/:id/refresh` · `DELETE /v1/apps/:id` | reconnect, re-list tools, remove |
| `GET /v1/oauth/flows/:id`                  | a sign-in's status, for the device that started it (`pending`, `needs_confirmation` + `matchCode`, `connected`, `failed`) |
| `PUT /v1/apps/:id/permissions` `{consumer, tools}` | tools (`"*"` or names) for `router` or a target     |
| `GET /v1/users` · `POST /v1/users` `{name, isAdmin?}` | admin: household members (status only) · add one |
| `PATCH /v1/users/:id` `{name?, disabled?, isAdmin?, dailyNotes?, dailySpendUsd?, ntfyUrl?}` | admin: change a user |
| `DELETE /v1/users/:id` `{confirm: <name>}`  | admin: delete a user and everything they own                |
| `POST /v1/users/:id/pairing` `{name?}` · `GET /v1/users/:id/status` | admin: a pairing code for the user · their connection status |
| `GET /oauth/callback`                      | OAuth redirect from an app's provider (no device token; bound to the sign-in's state, device and user; completes in the starting browser, otherwise shows the confirmation page) |
| `POST /oauth/confirm`                      | the confirmation page's form (one-time token); native sign-ins then redirect to `APP_RETURN_URL` |
| `GET /healthz`                             | health                                                      |

## Development

```sh
cd server
bun install
bun run dev        # http://127.0.0.1:3310, web recorder rebuilt on start
bun test
bun run check && bun run typecheck
```

`bun run e2e` (Playwright, in CI on every PR) walks the sign-up flow in Chromium: an invite, an
access request, the emailed code (written to a file, never sent), the setup guide and a recorded
note answered by a stub router. Screenshots of each screen land in `server/test-results/screens`.
Locally it needs `bunx playwright install chromium` first.

## License

[AGPL-3.0](LICENSE), with an [additional permission](LICENSE-EXCEPTION.md) that allows
distributing the apps through app stores.

If you use Springbud commercially, I'd love to hear about it: please open an issue or get in touch.
This is a request, not a condition of the license.
