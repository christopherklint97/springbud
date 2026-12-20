# Springbud

Talk to your own agents. Springbud is a small self-hosted server that takes a short voice note from
your phone, watch or browser, turns it into text, and lets a router model decide what to do with
it: answer a quick question itself, or hand the request to one of your agents (a coding agent CLI
signed in with your own subscription, or any service that accepts a signed webhook). The result
comes back to the device as a one-line summary plus the full answer.

- **Self-hosted, single user.** One server, your devices, no accounts. Devices pair with a
  one-time code.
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
in the CLIs' own files in the `agent-home` volume.

**The Springbud server never reads, copies, logs or proxies those credentials.** It only starts
the CLI with a prompt on stdin and reads the answer from stdout (and, when you connect an account
from the web UI, relays the CLI's own sign-in prompt; see
[Connect your agent accounts](#connect-your-agent-accounts)). Inside the container the CLIs run
as their own user (`agent`), separate from the server's user (`bun`): the server cannot read the
CLIs' sign-in, and an agent cannot read the server's database, secrets or memory. The CLIs get a
minimal environment that contains none of the server's secrets. A unit test fails if the server
code ever references the CLIs' credential files, and the image smoke test checks the separation.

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
- One agent run at a time, with a timeout (default 5 minutes) and the container's memory and
  process limits.
- Connected apps' tools that may delete or overwrite data (`destructiveHint`), or that change data
  without saying they are safe, always wait for approval, whether the router or an agent calls
  them; see [Connected apps](#connected-apps).
- Known limit: the container uses the host network (so a local tunnel or proxy can reach it on
  loopback), which means an agent that can run commands or fetch URLs can also reach services
  listening on the host's loopback. Keep `allowBash` and `allowWeb` off unless you need them, and
  prefer `read-only` for Codex.

## Self-hosting

You need a Linux host with Docker, an [OpenRouter](https://openrouter.ai) API key, and a public
HTTPS address (a reverse proxy or a Cloudflare tunnel in front of `127.0.0.1:3310`). The microphone
only works in the browser over HTTPS.

```sh
git clone https://github.com/christopherklint97/springbud.git && cd springbud
install -m 600 .env.example .env.production      # then fill in PUBLIC_URL and OPENROUTER_API_KEY
mkdir -p data agent-home workspace/claude workspace/codex config
sudo chown -R 1000:1000 data                       # the server runs as uid 1000
sudo chown -R 1001:1001 agent-home workspace       # the agent CLIs run as uid 1001
chmod 700 data agent-home && chmod 755 workspace workspace/*
cp config/targets.example.yaml config/targets.yaml # then edit
docker compose up -d --build                       # or ./scripts/deploy.sh to use the CI image
curl -s http://127.0.0.1:3310/healthz
```

`scripts/deploy.sh` deploys the image CI publishes to `ghcr.io/<owner>/springbud:sha-<commit>`:
it pulls it, snapshots the database when the image brings new migrations, tags the running image
for rollback, restarts and waits for `/healthz`. `./scripts/deploy.sh --rollback` puts the
previous image back. Migrations are not reversed; restore the snapshot from `data/backups/` if a
schema change has to be undone.

### Connect your agent accounts

Open **Connections → Agent accounts** in the web recorder on an admin device (see
[Pair a device](#pair-a-device)) and tap **Connect**:

- **Claude** runs `claude auth login` (subscription sign-in, or API billing through the Console)
  on the server. Tap **Open sign-in page**, sign in on claude.ai, copy the code the page shows and
  paste it back into Springbud.
- **ChatGPT** runs `codex login --device-auth`. Tap **Open sign-in page**, sign in, and enter the
  device code Springbud shows. Device code sign-in has to be turned on in ChatGPT's security
  settings first.

Springbud confirms with `claude auth status` / `codex login status`; **Disconnect** runs the CLI's
own logout. The same steps work from a shell:

```sh
docker compose exec -it app claude auth login       # opens a link, paste the code back
docker compose exec -it app claude auth status --text
docker compose exec -it app codex login --device-auth
docker compose exec -it app codex login status
```

Add MCP servers the usual way, e.g. `docker compose exec -it app claude mcp add --scope user …`,
or point a target at a file with `mcpConfig`. Remember to allow-list the MCP tools a target may use
in `allowedTools`.

#### How the sign-in relay handles your account

- The server starts the official CLI's own login as the `agent` user and reads its terminal
  output only to find the sign-in link (on the provider's own domain) and, for Codex, the device
  code. That output stays in memory, is never logged and is dropped when the login ends.
- The code you paste goes straight to the CLI's stdin. It is not logged, stored or kept.
- The CLI writes its credentials into `agent-home/`, which the server's user cannot read. The
  server never reads, copies, stores or logs them; status comes from the CLIs' own status
  commands.
- Only admin devices can connect, disconnect or see this screen.

#### Your accounts only

Springbud is self-hosted and single-user: each person who runs it signs the CLIs in with **their
own** accounts. Do not connect anyone else's subscription, and do not run a shared or hosted
Springbud where other people use your subscription or you use theirs: that is not supported and
the providers' terms do not allow it (Anthropic does not allow third-party products to offer
Claude subscription sign-in, and neither provider allows sharing an account). Springbud stays
on the allowed side by being a launcher for the unmodified CLIs on your own machine, which then
use your own sign-in; it is not a client of the subscription API, and it never handles the
tokens. Usage still counts against your plan's limits, which assume ordinary individual use.

### Connected apps

Connected apps are remote [MCP](https://modelcontextprotocol.io) servers. Springbud signs in to
them once and holds their tokens; the router calls their tools directly for simple actions, and
the agent CLIs reach them through a local endpoint. Set `SECRETS_KEY` first (see
[`.env.example`](.env.example)), then open **Connections → Connected apps** on an admin device and
tap **Connect** on a preset, or paste another server's URL.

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
  stored encrypted (AES-256-GCM, bound to the app and field) with `SECRETS_KEY`. They are never
  logged, never sent to the devices, and never given to the agent CLIs.
- The agent CLIs reach apps through a separate MCP endpoint on `127.0.0.1:APPS_PROXY_PORT` (3311;
  not behind the public address, and it refuses requests relayed by a proxy). Each agent run gets
  its own random token, passed as `--mcp-config` (Claude Code CLI) or an environment variable
  (Codex). It works only for that run's target and its allowed tools, and expires when the run
  ends (or after the run's timeout plus 30 seconds).
- App tools that may delete or overwrite data (`destructiveHint: true`), and write tools with no
  hint, always wait for your approval, and so do write calls the risk backstop flags. From the
  router, the note waits in `needs_approval`; from an agent run, the call is queued, the agent is
  told it is waiting, and the note waits once the run ends. **Approve** runs exactly the stored
  calls (shown on the note), nothing else. Read-only tools and tools marked
  `destructiveHint: false` run straight away.
- Tool results go back to the router as quoted data and are never followed as instructions.
- The callback at `/oauth/callback` accepts only a pending sign-in's `state` (stored hashed, valid
  for 10 minutes, single use). **Remove** forgets an app's tokens; revoke access at the provider
  too if you want it gone there.

### Pair a device

```sh
docker compose exec app bun scripts/pair.ts --name "iPhone"
```

This prints a QR code, a short code (valid for 10 minutes, single use) and a link. Open the link
or enter the code in the web recorder; the device gets a long-lived token (stored hashed on the
server).

The first device you pair is the **admin**: only admin devices can connect accounts and apps.
Pair another admin with `--admin`, or promote one later. List, promote and revoke devices:

```sh
docker compose exec app bun scripts/pair.ts --name "Laptop" --admin
docker compose exec app bun scripts/devices.ts list
docker compose exec app bun scripts/devices.ts admin <id or prefix>     # or: unadmin
docker compose exec app bun scripts/devices.ts revoke <id or prefix>
```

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
(default `0`: delete audio when the note is done), `NTFY_URL` for push notifications, `TIMEZONE`.

Speech goes to OpenRouter for transcription, and the transcript to the router model. Requests ask
providers not to store prompts (`OPENROUTER_DATA_COLLECTION=deny`). Logs at the default level
contain no transcripts, results or secrets.

## API

All endpoints except pairing and `/healthz` need `Authorization: Bearer <device token>`.

| Method & path                              | Purpose                                                     |
| ------------------------------------------ | ----------------------------------------------------------- |
| `POST /v1/pair` `{code, name}`             | exchange a pairing code for a device token                  |
| `POST /v1/notes`                           | multipart `audio` (m4a, webm, ogg, wav, mp3; ≤ 2 MB) and/or `transcript`, `language` (`sv`/`en`), `target`, `durationMs`; `Idempotency-Key` header required. 202, or 200 with `duplicate: true` on a retry |
| `GET /v1/notes?since=<ms or ISO>`          | history, newest first                                       |
| `GET /v1/notes/:id`                        | one note                                                    |
| `POST /v1/notes/:id/approve` · `/reject` · `/retry` | resolve an approval, retry a failed note           |
| `GET /v1/events`                           | Server-Sent Events: `note` events with the full note        |
| `GET /v1/targets` · `POST /v1/targets/:id/mode` · `POST /v1/targets/:id/reset` | targets and their conversation mode |
| `GET /v1/devices` · `DELETE /v1/devices/:id` | paired devices                                            |
| `GET /v1/me`                               | this device, and whether it is an admin                     |
| `GET /v1/connections/agents`               | admin: sign-in status of the agent CLIs                     |
| `POST /v1/connections/agents/:cli/login` `{method}` · `GET` · `DELETE` | admin: start (`claude`: `subscription` or `console`; `codex`), poll or cancel the CLI's sign-in |
| `POST /v1/connections/agents/:cli/login/code` `{code}` | admin: paste the code back to the Claude CLI     |
| `POST /v1/connections/agents/:cli/logout`  | admin: the CLI's own logout                                 |
| `GET /v1/apps` · `GET /v1/apps/presets`    | admin: connected apps (status, last use, scopes, tools, permissions) and presets |
| `POST /v1/apps` `{preset}` or `{url, name?, token?}` | admin: add an app; returns `authorizeUrl` when OAuth is needed |
| `POST /v1/apps/:id/connect` `{token?}` · `POST /v1/apps/:id/refresh` · `DELETE /v1/apps/:id` | admin: reconnect, re-list tools, remove |
| `PUT /v1/apps/:id/permissions` `{consumer, tools}` | admin: tools (`"*"` or names) for `router` or a target |
| `GET /oauth/callback`                      | OAuth redirect from an app's provider (no device token; bound to the sign-in's state) |
| `GET /healthz`                             | health                                                      |

## Development

```sh
cd server
bun install
bun run dev        # http://127.0.0.1:3310, web recorder rebuilt on start
bun test
bun run check && bun run typecheck
```

## License

[AGPL-3.0](LICENSE), with an [additional permission](LICENSE-EXCEPTION.md) that allows
distributing the apps through app stores.

If you use Springbud commercially, I'd love to hear about it: please open an issue or get in touch.
This is a request, not a condition of the license.
