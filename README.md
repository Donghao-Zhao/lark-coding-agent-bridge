# lark-channel-bridge

Feishu / Lark bots for local Claude Code, Codex CLI, or a dedicated Orca Home. [中文 README](./README.zh.md)

## Install this fork

For a new Orca deployment, follow the [Orca Home quickstart (Chinese)](./docs/orca-quickstart.zh.md) to install a dedicated Bridge, pair a private Feishu account, and verify a reply to the original message.

**Prebuilt package.** Download the [archive](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/releases/download/v0.8.2-orca.1/lark-channel-bridge-0.8.2-orca.1.tgz) and [SHA256SUMS](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/releases/download/v0.8.2-orca.1/SHA256SUMS) from the [v0.8.2-orca.1 release](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/releases/tag/v0.8.2-orca.1). With Node.js **≥20.12.0** and npm, run these commands in the download directory:

```sh
shasum -a 256 -c SHA256SUMS &&
npm install --global ./lark-channel-bridge-0.8.2-orca.1.tgz &&
lark-channel-bridge --version
```

**Build from source.** Use Git, npm, **pnpm 10.33.0** and Node **20.19.x or later in the 20.x line, or ≥22.12.0** (Vite 8).

```sh
git clone --branch v0.8.2-orca.1 https://github.com/Donghao-Zhao/lark-coding-agent-bridge.git
cd lark-coding-agent-bridge
pnpm install --frozen-lockfile
pnpm build
npm pack --ignore-scripts
npm install --global ./lark-channel-bridge-0.8.2-orca.1.tgz
lark-channel-bridge --version
```

For an existing background service, check its absolute executable path and state directory before upgrading. See [rollback after using /stop](#rollback-after-using-stop).

## Choose a backend

| | Claude Code / Codex CLI | Orca |
|---|---|---|
| Local agent | Install and sign in to [Claude Code](https://docs.anthropic.com/en/docs/claude-code/quickstart) or [Codex CLI](https://developers.openai.com/codex/cli). | Run Orca locally with a dedicated structured Home chat and its CLI on the bridge’s PATH. |
| Conversation | Each chat, topic or document comment thread keeps its own session. | All admitted messages for the profile go to one fixed Home and share its history, model, workspace and permissions. |
| Input and replies | DMs, group mentions, attachments and document comments. Supports streaming cards, optional progress messages and interactive commands. | Plain IM text. The bridge verifies the Home’s answer and replies to the original message. In DM-only mode it ignores all groups. |
| Controls | Batch rapid messages, queue input during a run, switch projects with `/cd` or `/ws` and manage runs from chat. | Manage the Home in Orca. Use `/stop` to stop bridge delivery for one Feishu question. |

## Connect an Orca Home

1. Choose a profile name (`orca` below) and a separate Feishu / Lark bot App ID for it. Multiple profiles can share one `LARK_CHANNEL_HOME`. Use a distinct App ID for each concurrently running bot.
2. Choose an existing **local, structured, non-group Home**. Complete one turn in it and reserve it for this bridge. Copy its `orca_session_id:…` address. The bridge uses the local CLI’s `agent send`, `agent wait` and `agent read` and checks the request and reply before delivery. A timeout can leave a turn running in Orca.
3. In the app console, enable the bot, configure long-connection events for `im.message.receive_v1` and grant the app permission to receive DMs and reply as the bot. Publish the app version and make it available to the intended sender. Use the sender’s `open_id` **for this App ID**, for example `sender.sender_id.open_id` in the app’s received message event. A successful App Secret check only establishes that the app can obtain a tenant token.

Check `lark-channel-bridge profile create --help` for the two access flags. If they are absent, use the manual setup below. To configure a manual DM allowlist, create a personal profile in a terminal. Replace the three quoted placeholders and add `--tenant lark` for Lark global apps. Enter the App Secret at the hidden prompt. These flags belong to `profile create`. `--allow-user` takes an `ou_` ID and can be repeated. Only `--dm-only` makes the list exclusive.

```sh
lark-channel-bridge profile create orca --agent orca --orca-session 'orca_session_id:<home-id>' --app-id '<app-id>' --dm-only --allow-user 'ou_<sender-id>'
lark-channel-bridge profile list
lark-channel-bridge run --profile orca
```

Send the bot a short text DM from the listed account. In this mode even the owner and admins need an allowlist entry. The receiver checks the ID type and the originating app. One live Feishu check confirmed a reply parented to the sender’s DM. Your app’s grants, event subscription and access still determine delivery.

**Existing profile or earlier development build.** Check `lark-channel-bridge profile create --help`. On builds without the two access flags, create the profile with the same command through `--app-id '<app-id>'` and leave it stopped. For an existing profile, stop its runtime before editing. In `~/.lark-channel/config.json` (or `$LARK_CHANNEL_HOME/config.json`), edit only these fields of `profiles.orca`, using your chosen profile name:

| Field | Value |
|---|---|
| `mode` | `"personal"` |
| `orca.dmOnly` | `true` (retain `orca.session`) |
| `access.allowedUsers` | `["ou_<sender-id>"]` for the designated sender. An empty array denies every DM. |

Preserve the other profiles, credentials and file permissions (0600 on POSIX). Start this profile explicitly after saving. `profile create` creates a new profile. The first profile becomes active, and adding another leaves the existing selection in place.

### Pair one private user

Use a fresh App, a unique profile name and a dedicated local structured Home as described above. Set the scratch root in both terminals. The following example uses Bash or zsh. Replace the App and Home placeholders before running it.

```sh
profile=orca-owner-test
app_id='cli_<app-id>'
orca_home='orca_session_id:<home-id>'
lark-channel-bridge profile create "$profile" --agent orca --orca-session "$orca_home" --pair-owner --app-id "$app_id"
lark-channel-bridge run --profile "$profile"
```

The credential wizard reads the App Secret at a hidden prompt. For QR registration, omit `--app-id` during creation, then use the App ID you chose during registration. For a Lark global App using the credential wizard, also pass `--tenant lark`. The new personal profile starts in DM-only mode with an empty DM allowlist. It can receive a pairing claim while the Home is idle and ordinary messages are denied.

In a second local terminal with the same `PATH`, `LARK_CHANNEL_HOME` and variable values, run:

```sh
lark-channel-bridge profile pair-owner "$profile" --app-id "$app_id" --orca-session "$orca_home"
lark-channel-bridge profile pair-owner-status "$profile" --app-id "$app_id" --orca-session "$orca_home"
lark-channel-bridge profile pair-owner-confirm "$profile" --app-id "$app_id" --orca-session "$orca_home"
```

Run the first command and send the line it displays as a standalone text DM to the selected App from your own Feishu account. The line starts with `/pair-owner` and contains a five-minute, single-use code. Use a private local terminal and keep the line out of shell arguments, screenshots and other conversations. The bridge silently consumes the event before normal message processing. It accepts the first matching verified private event with a human sender and the original App-scoped `open_id`. The App sends no chat reply. Use the status command to see the claimant's `open_id`, chat ID and message ID. Check those fields against your own claim and type `yes` in the confirmation prompt only when they match. The App owner and admins go through the same checks.

The status values are `ready`, `pending`, `claimed`, `expired`, `cancelled`, `changed` and `bound`. A pending attempt stores a code hash and expiration. The first claim removes the verifier and stores the candidate for local review. Confirmation atomically sets the single-user DM allowlist and replaces the attempt with the bound state. Before confirmation, restart or interruption preserves the committed state and grants no access. If the code expires, the claim is wrong, or the terminal displaying the code is lost, use `profile pair-owner-cancel "$profile" --app-id "$app_id" --orca-session "$orca_home"` and run `pair-owner` again. For a changed or copied App/profile/Home configuration, check the selected tuple before attempting recovery. A bound profile requires its original App, profile, Home and root. To pair a different user, create a new dedicated profile.

The grant takes effect on the next full profile reload. Once status reports `bound`, stop the foreground process with Ctrl-C and repeat `run --profile "$profile"`. For a classic service, use `restart --profile "$profile"`. For a supervisor, stop and start that profile in its local console. Send one ordinary DM from the approved account and check the reply on that original message.

To run this profile in the background, stop the foreground process and run `start --profile "$profile"` with the installed Bridge on PATH and the same root. Use the [service commands](#background-service) with that profile name. Use a distinct service label, App and Home when another bot is running. Keep its installation and state root separate. The local Orca request fence also uses the OS user's home, so an offline synthetic test should use a separate OS-home environment and a synthetic Orca CLI. For teardown, stop and unregister just the test profile, run `npm uninstall --global --prefix "$scratch/npm" --cache "$scratch/npm-cache" lark-channel-bridge`, and remove only the scratch directory created above after checking its path. The original Orca Home and any other services or installation paths are managed separately.

### Separate private access and direct group mentions (development branch)

Builds with `profile mention-groups --help` let a personal Orca profile accept direct mentions from human members of selected groups. Only users in `access.allowedUsers` can submit DMs. Use the repeatable `--mention-group <chat-id>` option at profile creation. For an existing profile, replace the whole group list with:

```sh
lark-channel-bridge profile mention-groups orca 'oc_<group-chat-id>'
lark-channel-bridge restart --profile orca
```

Use the chat ID for this Feishu application. Membership grants access only in the listed group. Other groups, ordinary group messages and mentions of everyone do not trigger Orca. Use `profile mention-groups orca --clear` and restart to revoke group access. An explicit empty `profiles.orca.orca.mentionGroups` list keeps the strict DM policy. Existing profiles without the field retain their previous policy. All admitted conversations use the profile's configured Home. Let requests accepted by an older release finish before switching. A pending receipt without original authorization evidence can keep the Home occupied until reconciled.

### Separate execution records and answers in DMs

With `dmLiveCard` enabled on a personal Orca profile, set `dmSplitAnswer: true` in that profile's `orca` configuration. New questions get a live execution card and a separate formal answer, both replying to the question. The Bridge records each receipt independently. Enabling this option writes a V6 ledger, which requires a Bridge that supports V6. Disable the option to return new questions to the combined card.

### Stop delivery for a question

In a Feishu DM, use Reply on your original question and send plain text `/stop` without an @mention. In a group, use Reply on the original question and send `/stop` with a direct @mention of the bot. The question and command must come from the same human account, app and chat, and from the same topic when present. A reply to a topic's root question is indistinguishable from an ordinary topic post in the available metadata. Use an explicit reply to a question inside the topic. For ordinary groups, ask the group administrator to verify the app can read the chat and both messages if lookup fails.

The bridge cancels local sends that have yet to start and suppresses unclaimed replies. If a reply is in flight, the acknowledgment reports the available receipt evidence. On macOS with Orca Desktop 1.4.298, `/stop` and the execution card's Stop button can also request Desktop Stop for the current native turn when the original Feishu request is verified in that turn. Desktop Stop can interrupt other inputs in the same turn and pause queued work in the session. The bridge reports Orca's acceptance and verified turn cancellation as evidence becomes available. If it cannot verify the active turn, it continues to suppress the Feishu reply. If the original send receipt is lost, the Home can remain held while admission is unknown.

The bridge can reopen earlier ledger snapshots. An older question is eligible only if its row carries the required author and scope evidence.

#### Rollback after using /stop

Keep the upgraded bridge state and the exact Home fence together, even after every stop has settled. Older binaries reject the updated ledger format used for stop commands, guarded non-admission proofs and accepted terminal results without a verified answer. Earlier stop builds may have written stop rows in the old format. Open those rows with the updated bridge before considering rollback. For an isolated rollback, stop the upgraded service, leave its state intact, and run the older binary with a separate `LARK_CHANNEL_HOME` and its own app and Orca Home. Changing `LARK_CHANNEL_HOME` leaves the Home fence under the OS user's `~/.lark-channel/registry/locks/orca-ask`. The updated bridge can later reopen its original root and resume that fence.

## First run with Claude Code or Codex CLI

With a fresh state root and a local agent installed and signed in, start the foreground wizard. A configured root runs its selected profile.

```bash
lark-channel-bridge run
```

The first run opens a QR-code wizard:

1. A QR code renders in your terminal.
2. Scan it with the Feishu / Lark app.
3. Pick or create a PersonalAgent app.
4. If prompted, choose which agent to initialize.
5. Config is written to `~/.lark-channel/config.json`.

You do not need to choose a project directory up front. The bridge creates a profile-managed default working directory; after startup, send `/cd <path>` in Feishu / Lark to switch to a real project.

If you already have a PersonalAgent app, pass `--app-id` during initialization to skip app creation. The command prompts for the App Secret.

```bash
lark-channel-bridge run --app-id cli_xxx
# or initialize and start the background service directly
lark-channel-bridge start --app-id cli_xxx
```

For Lark global apps, add `--tenant lark`.

## Background service

Use `run` for first-run setup and foreground debugging. After the bot can send and receive messages, stop the foreground process with `Ctrl-C`, then start the matching OS-managed service for background operation.

Install the fork at a stable global path. A classic **per-profile service** records the Node and CLI paths and runs `run --profile <name>`. For an already configured profile:

```sh
lark-channel-bridge start --profile orca
lark-channel-bridge status --profile orca
lark-channel-bridge restart --profile orca
lark-channel-bridge stop --profile orca
lark-channel-bridge unregister --profile orca
```

`stop` also disables autostart. `unregister` removes the service definition and keeps profile data. Use `lark-channel-bridge start --help` to inspect service options. `start --web-ui` installs **one shared supervisor service**. On startup it brings up the active profile. Use `lark-channel-bridge ui` to start or stop other hosted profiles. `status --web-ui`, `restart --web-ui`, `stop --web-ui` and `unregister --web-ui` target that entire service. An explicit `--profile` targets a classic service. Without either flag, these four commands fall back to the supervisor when the active profile has no classic service definition.

Platform mapping:
- **macOS**: launchd user agent `ai.lark-channel-bridge.bot.<profile>`
- **Linux**: systemd user unit `lark-channel-bridge.bot.<profile>.service`
- **Windows**: Task Scheduler task `LarkChannelBridge.Bot.<profile>`, launched through a `.cmd` wrapper

Daemon logs are under `~/.lark-channel/profiles/<profile>/logs/daemon/`.

### Multiple profiles: Claude and Codex

`profile use <name>` writes both the `active-profile` file and `config.json`’s `activeProfile` under the bridge root. A default run reads the file first, then the JSON field. An explicit `--profile <name>` selects that run or classic service without changing an existing default. Each profile keeps its own app credentials, sessions, working directories, and logs. Create multiple profiles only when you need to connect multiple PersonalAgent apps, or run Claude and Codex as separate bots:

```bash
lark-channel-bridge start --profile claude --agent claude
lark-channel-bridge start --profile codex --agent codex
```

For example, to restart only the Codex bot:

```bash
lark-channel-bridge restart --profile codex
lark-channel-bridge status --profile codex
```

## Commands

### Host CLI

```text
lark-channel-bridge run [--profile <name>] [--agent claude|codex|orca] [--orca-session <address>] [--workspace <path>] [-c <config>]
lark-channel-bridge migrate [--profile <name>] [--agent claude|codex|orca] [--orca-session <address>]
lark-channel-bridge ps
lark-channel-bridge kill <id|#>
lark-channel-bridge --help
```

`profile use <name>` changes the profile used by later default starts. Use these profile management commands when running separate Claude / Codex bots, connecting multiple PersonalAgent apps, or doing scripted deployment:

```text
lark-channel-bridge profile create claude --agent claude
lark-channel-bridge profile create codex --agent codex
lark-channel-bridge profile list
lark-channel-bridge profile use <name>
lark-channel-bridge profile remove <name>
lark-channel-bridge profile remove <name> --purge --yes
lark-channel-bridge profile export <name> [--output ./profile.json] [--force]
lark-channel-bridge profile export <name> --include-secrets --yes
```

`profile remove` archives local state by default, including the active profile. If other profiles remain, the bridge switches to the next one; if it was the last profile, the root config is cleared so the same name can be created again. `--purge --yes` permanently deletes local state. `profile export` redacts app secrets by default; `--include-secrets --yes` includes sensitive config.

If a profile was created with the wrong agent kind, stop or unregister any matching background service first, then run `profile remove <name>` and recreate it with the intended `--agent`.

### Feishu / Lark slash commands for Claude and Codex

| Command | Effect |
|---|---|
| `/new`, `/reset` | Clear the current session |
| `/cd <path>` | Switch working directory and reset the session |
| `/ws list` | List named workspaces |
| `/ws save <name>` | Save the current working directory as a named workspace |
| `/ws use <name>` | Switch to a named workspace |
| `/ws remove <name>` | Delete a named workspace |
| `/resume` | Resume compatible history for the same agent, working directory, and permission mode |
| `/status` | Show profile, agent, working directory, session, lark-cli identity, and run state |
| `/config` | Adjust presentation preferences, access settings, and lark-cli identity policy |
| `/invite user @name` | Allow a user to use the bot in DMs |
| `/invite admin @name` | Add an access-control admin |
| `/invite group` | Allow the current group to use the bot |
| `/invite all group` | Allow all groups the bot has joined |
| `/remove user @name`, `/remove admin @name`, `/remove group` | Remove access entries |
| `/stop` | Stop the current run, including the card stop button |
| `/timeout [N\|off\|default]` | Set or clear the current session idle watchdog |
| `/ps` | List local bridge processes |
| `/exit <id\|#>` | Stop a bridge process |
| `/reconnect` | Force a WebSocket reconnect |
| `/doctor [description]` | Run low-sensitive diagnostics |
| `/help` | Help card |

DMs do not require an @ mention. Groups and topic groups require `@bot` by default; `@all` is ignored. Cloud-doc comments in supported document types run when the bot is mentioned.

## Reply display and COT for Claude and Codex

For Claude and Codex, existing settings under `profiles.<name>.preferences` carry forward on upgrade. Set `threadGroupReplies` to `true` to reply inside the original message’s thread in ordinary groups as well as topics. Set `alwaysShowTyping` to `true` to request a Typing reaction on the triggering message in every IM reply mode, including cards and COT. With these options unset, existing topics stay threaded and only non-card runs with COT off request the reaction.

`/config` controls three presentation settings:

- **Message reply mode**: `message card` streams the final reply; `plain text` sends once after the run finishes.
- **Tool-call display**: controls whether tool blocks appear in the final card / markdown reply.
- **COT process message**: `off` sends only the final reply; `brief` first sends a COT message with agent progress text and tool summaries; `detailed` also includes tool args and truncated output.

When COT is enabled, the bridge splits the process view and final answer into two messages. The COT message is for tracing what the agent did; the final answer is still generated from the agent's raw text, without heuristic bridge-side filtering. If an agent emits final-answer text as ordinary stream text, that text can also appear in the COT process message.

## lark-cli identity policy

Orca uses the tool environment of its existing Home and skips lark-cli installation and binding. Claude and Codex profiles use a profile-local lark-cli directory at `~/.lark-channel/profiles/<profile>/lark-cli`. The agent process receives `LARKSUITE_CLI_CONFIG_DIR` for that directory, so personal authorization in one profile is not shared with another profile.

The default policy is `bot-only`: lark-cli uses the app/bot identity and does not access personal resources. When a user authorizes personal resources such as calendar, mail, or drive, the current profile can switch to `user-default`, which keeps app identity available and also allows the authorized user identity. Owner/admin users can inspect or change this policy in `/config`; `/status` shows the current summary as `lark-cli: app` or `lark-cli: user-ready`.

## Working directories for Claude and Codex

Each profile may define a default working directory through `workspaces.default`. New profiles may be created with `--workspace <path>`; if omitted, the bridge creates a profile-managed default working directory.

This is a profile-field snippet. Do not replace the whole `config.json` with it; edit the matching profile's `workspaces` field.

```json
{
  "workspaces": {
    "default": "/path/to/project"
  }
}
```

The bridge checks that a selected directory exists, is a directory, and is not an overly broad location such as `/`, the home root, a system directory, or a temp root. The working directory is only the current directory for an agent run. It is not a filesystem sandbox; actual file access still depends on the local agent process and its permission mode.

## Permission modes for Claude and Codex

The recommended user-facing profile config is `permissions.defaultAccess` and `permissions.maxAccess`. New profiles default to `full` for both values so the bridge can keep local tools, authorization flows, file writes, and other agent features fully usable. To tighten a profile, set one or both values to `workspace` or `read-only`; stricter modes can limit local tool execution, login/authorization flows, file writes, and similar capabilities.

This is a profile-field snippet. Do not replace the whole `config.json` with it; edit the matching profile's `permissions` field.

```json
{
  "permissions": {
    "defaultAccess": "full",
    "maxAccess": "full"
  }
}
```

Mode mapping:

| Bridge access | Claude permission mode | Codex mode |
|---|---|---|
| `full` | `bypassPermissions` | `danger-full-access` |
| `workspace` | `acceptEdits` | `workspace-write` |
| `read-only` | `plan` | `read-only` |

The legacy `sandbox` field is still readable for old configs. After the bridge saves the profile, it migrates that setting to canonical `permissions`.

## Data directories

| Path | Content |
|---|---|
| `~/.lark-channel/config.json` | Root config with profiles and active profile |
| `~/.lark-channel/active-profile` | Last selected profile |
| `~/.lark-channel/profiles/<profile>/sessions.json` | Session state |
| `~/.lark-channel/profiles/<profile>/sessions.json.catalog.json` | Agent-aware session catalog |
| `~/.lark-channel/profiles/<profile>/workspaces.json` | Current and named workspace bindings |
| `~/.lark-channel/profiles/<profile>/secrets.enc` | Profile-local encrypted secrets |
| `~/.lark-channel/profiles/<profile>/lark-cli/` | Profile-local lark-cli directory |
| `~/.lark-channel/profiles/<profile>/media/` | Attachment cache |
| `~/.lark-channel/profiles/<profile>/logs/` | Structured run logs |
| `~/.lark-channel/registry/processes.json` | Local process registry |
| `~/.lark-channel/registry/locks/` | Profile and app locks |

`LARK_CHANNEL_HOME` selects the bridge state root. The managed default workspace is a sibling tree named `<root>-workspaces`. `LARK_CHANNEL_LOG_DAYS` overrides log retention.

**App Secret storage.** QR registration and the interactive App Secret prompt write a profile-local AES-encrypted `secrets.enc` and `.keystore.salt` (0600 on POSIX). The profile’s `accounts.app.secret` points to the `bridge` exec provider under the ID `app-<app-id>`. Keep the installation at a stable path for its generated getter. `secrets set --profile <name> --app-id <id>` updates the encrypted entry; `secrets list --profile <name>` shows IDs. The resolver also supports `${VAR_NAME}` and structured `env`, `file` or `exec` references.

**Service environment.** The OS definition captures the installing shell’s PATH and `LARK_CHANNEL_HOME`. Put `orca` on that PATH, or configure `ORCA_CLI_COMMAND` in the service environment. Shell-only exports do not automatically persist. During `start`, the bridge resolves the selected profile’s environment-backed App Secret and saves it to its keystore. Other supervisor profiles must have their references resolvable when they come online.

## Chat access for personal Claude and Codex profiles

**Chat access is private by default: out of the box, only *you* can use the bot in DMs and groups.** "You" = whoever created / owns the Feishu app (the person who scanned the QR to set it up). The bot figures out who the app owner is automatically from Feishu, so **solo chat use needs zero configuration** — you can DM it and `@`-mention it in any group, and everyone else's chat messages are silently ignored (no "permission denied" reply, which would only confirm the bot exists). Cloud-doc comments are document-scoped; see below.

To let other people or groups in, add them to one of three lists:

| List | Controls | Add | Remove |
|------|----------|-----|--------|
| **Allowed users** | who can DM the bot | `/invite user @them` | `/remove user @them` |
| **Allowed chats** | which groups the bot answers in (for **everyone** in them) | `/invite group` (current group) / `/invite all group` (every group the bot is in) | `/remove group` (current group) |
| **Admins** | who can change settings, and use the bot in any group | `/invite admin @them` | `/remove admin @them` |

> `/invite` and `/remove` can only be run by **you (the creator) and admins**. The `@` in the command points at the *target person* (not the bot) — the bot resolves the mention to their identity, so you never deal with raw IDs.

### Two identities that bypass everything

- **You (the creator)**: subject to no list at all — DMs, any group, every command. You **can never lock yourself out**: even if the lists get messed up, DM the bot and send `/config` to get back in. Transfer the app's ownership in the Feishu console and the bot follows the new owner automatically.
- **Admins**: can DM, run management commands like `/config`, and **bypass the allowed-chats list** — the bot answers them in any group, listed or not. Good for teammates who co-maintain the bot.

### Common setups

- **Just me** → nothing to do; this is the default.
- **Let a teammate DM the bot** → `/invite user @them`
- **Open a work group to everyone in it** → send `/invite group` inside that group
- **First-time setup, onboard every group the bot is already in** → `/invite all group` pulls them all into the list at once; trim with `/remove group` afterwards
- **Add a co-admin** → `/invite admin @them`

### Worth knowing

- Changes take effect on the **next message** — no restart needed.
- **In groups you must `@` the bot first** (DMs don't need it). That's a separate toggle (`/config` → "require @ in groups"), independent of the lists above.
- Strangers get pure silence — no reply at all. The one exception: if someone `@`-mentions the bot in a group that hasn't been opened up, the bot posts a friendly one-liner telling them an admin can run `/invite group` to enable it.
- Cloud-doc comments are document-scoped: anyone who can comment in a supported document and mention the bot can trigger a reply.

### Advanced: editing the config file directly

If you'd rather not do it inside Feishu, `/invite` and `/config` write the matching profile's `access` field in `~/.lark-channel/config.json`. Empty lists mean nobody from that list, not open access. This is a profile-field snippet; do not replace the whole `config.json` with it:

```json
{
  "schemaVersion": 2,
  "profiles": {
    "claude": {
      "agentKind": "claude",
      "access": {
        "allowedUsers": ["ou_xxxxxxxxxxxxx"],
        "allowedChats": ["oc_xxxxxxxxxxxxx"],
        "admins": ["ou_xxxxxxxxxxxxx"],
        "requireMentionInGroup": true
      }
    }
  }
}
```

`allowedUsers` / `admins` take user `open_id`s; `allowedChats` takes group `chat_id`s. The easiest way to find an ID by hand: have the person message the bot (or `@` it in the group), then check that profile’s log (here `claude`):

```bash
grep '"event":"enter"' ~/.lark-channel/profiles/claude/logs/bridge-$(date +%Y%m%d).jsonl | tail -5
```

Each line carries `chatId` (group / DM id) and `senderId` (user `open_id`). After a manual edit, **restart the bridge** or send `/reconnect` from an allowed admin context to apply it. For day-to-day tweaks `/invite` / `/config` are easier; direct edits are mainly for deployment scripts that pre-seed access.

## Cloud-doc comments for Claude and Codex

Cloud-doc comments do not need a separate workspace binding or document allowlist. In supported document comments, mention the bot and the bridge replies in the same thread. Comment runs reuse the document session key and fall back to the user home directory when no document cwd was previously recorded.

## Claude and Codex FAQ

**The bot stays silent or the local CLI never replies.** Usually the local `claude` or `codex` CLI is not logged in, or the current session points to a working directory that no longer exists. Send `/status` to inspect; `/new` often fixes it by starting a fresh session.

**The agent subprocess looks frozen (card stuck on the last frame).** The bridge supports an idle watchdog: if the agent emits nothing for N minutes, the process is killed and the card is annotated with the auto-termination reason. Disabled by default. Enable with `/config` globally, or `/timeout 10` for the current session; `/timeout off` disables it for the session; `/timeout default` clears the session override.

**The agent says it cannot see an image I sent.** Check the installed version and use the fork’s GitHub release archive to upgrade. Releases before 0.1.0 had a filename-dedup bug.

## Testing and CI

Local checks:

```bash
pnpm test
pnpm typecheck
pnpm build
```

`pnpm test` includes unit, integration, and process-level adapter tests. CI runs on macOS, Ubuntu, and Windows with `pnpm install --frozen-lockfile`, `pnpm test`, `pnpm typecheck`, and `pnpm build`.

## Optional telemetry

By default the bridge reports **nothing**: no metrics, no logs leave your machine, and it pulls in zero telemetry dependencies. The hook below is inert unless you opt in.

To wire up your own monitoring, point an environment variable at a module that default-exports (or exports `createAdapter`) an `AdapterFactory`:

```bash
LARK_CHANNEL_TELEMETRY_MODULE=your-telemetry-package lark-channel-bridge run
```

That module receives every `log.*` event plus error/metric hooks and forwards them wherever you like. The interface is exported from the package root:

```ts
import type { AdapterFactory, TelemetryAdapter, TelemetryEvent } from 'lark-channel-bridge';

const createAdapter: AdapterFactory = (meta) => ({
  emit(event) {/* ship event */},
  recordError(err, ctx) {/* ship exception */},
  recordMetric(name, value, tags) {/* ship metric */},
  flush(timeoutMs) {/* drain buffered events */},
});
export default createAdapter;
```

A missing module, a bad factory, or a throwing adapter all degrade to noop — telemetry can never stop the bridge from starting or break logging.

## Upstream and license

This fork builds on [zarazhangrui/lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge). The original project’s [product walkthrough](https://larkcommunity.feishu.cn/docx/OaRIdFIRFoLM3xxTmKwcetHqn5e) covers its Claude/Codex workflow.

[MIT](./LICENSE)

<img src="./assets/feedback-group-qr.png" alt="Feedback group QR code" width="360">
