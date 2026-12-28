# Codex Telegram Relay

[Русский README](README.ru.md)

A local companion for your existing Codex sessions. Each session gets its own topic in a private chat with **your own Telegram bot**. Receive questions, approval requests and completed answers; reply from Telegram to the same native session.

https://github.com/user-attachments/assets/905562ec-fdfc-4e52-900c-61848ec2eaab

*40-second English demo · 16:9 · Fictional sessions and conversations. Native rich messages, headings and tables are included in v0.1.13.*

### Why use it?

- **Start a separate conversation (v0.1.20).** `/new` works immediately: a general question/research workspace first, then connected projects. Each choice creates its own Codex session and Telegram topic.

- **Choose a model from Telegram.** `/model` opens the current Codex catalog; choose a model, then a reasoning/speed combination. The second selection saves immediately for following requests in the same session.
- **Themed cards (v0.1.21).** `/view widgets` adds live progress, complete swipeable replies, approval reviews, questions, limits and settings. Colors and text size follow Telegram; native decision buttons and text answers remain available.
- **Check remaining account limits (v0.1.20).** `/limits` reads current Codex usage windows, remaining percentages and reset times, with credit and spending information when available.
- **Keep working away from your terminal.** Receive assistant updates, questions, approval requests and finished answers in Telegram; your replies reach the same Codex session.
- **Keep a searchable conversation archive.** Messages forwarded under your chosen mode and your Telegram replies stay in the topic, so you can return to earlier discussions and results whenever you need them.
- **Follow several projects at once.** Each session has its own project topic. Opt into automatic discovery to include new eligible terminal and IDE sessions as they appear.
- **Answer with buttons or your own words.** Structured questions offer inline choices; supported approvals have action buttons. You can also type a reply or provide attachment context.
- **Read formatted results.** Messages preserve Markdown emphasis, links, inline code and code blocks, including when a long answer spans several messages.
- **Get native rich messages.** Headings and tables render as Telegram rich messages, with repeated table headers and readable fallbacks for wide tables or unsupported formatting.
- **Send screenshots and documents as context.** Attach files in the project's topic and Codex receives them through its normal image/file inputs and permissions.
- **Receive generated files (v0.1.17).** After a one-time local opt-in, your agent can send a specific project file back to its session topic: MP4 as video, other files as documents.
- **Choose how much to receive.** Switch between all assistant messages and compact updates; shell output and file/tool events stay out of the chat.
- **Run locally with your own bot.** No VPS, webhook or public port is required. The relay accepts messages from its paired owner and keeps Codex's native approval and sandbox settings.

**Install with your coding agent:** send it the repository link and this prompt:

**For installation agents:** follow [Agent-assisted installation](#agent-assisted-installation) for both a bare repository URL and the prompt below. Explain account security to the user before pairing or starting the relay.

```text
Install Codex Telegram Relay on my computer: https://github.com/data-will-be-here/codex-telegram-relay/tree/main
Follow the README's "Agent-assisted installation" instructions. Before pairing or starting the relay, explain the remote-control risk and recommend the Telegram account/device protections in that workflow. Explain automatic discovery versus selected projects and ask which mode I want before configuring it. Complete local installation and help me pair my own Telegram bot. If the installed release supports file exports, offer to help add artifact-delivery instructions to my AGENTS.md. I will enter the token locally with hidden input; do not ask me to paste it into this chat.
```

[Public preview v0.1.27](https://github.com/data-will-be-here/codex-telegram-relay/releases/tag/v0.1.27) adds [automatic bot setup](#automatic-bot-setup). Confirm a one-time link in Telegram and the relay configures private topics. Existing installations keep their pairing and settings.

`main` is the release branch; ongoing development and contribution PRs use `dev`. Install a version tag as shown below for a reproducible release.

## How it works

```text
Your Telegram bot / private project topics
                  ↕
     One relay process on your computer
                  ↕
     Existing local Codex shared daemon
                  ↕
        Your terminal / IDE sessions
```

- No VPS, webhook, public port or cloud relay to install.
- Each interactive terminal or IDE session gets its own topic; ephemeral contexts are excluded. In v0.1.17, approvals from verified spawned subagents appear in their root session's topic with the agent name and full ID, without creating child topics.
- Topics use the project plus a short session ID. Session routing uses saved IDs, independently of display names.
- Session output starts with an italic `» project-name • current-task` signature. The task is a local excerpt of the first user request in each turn, from either Codex or Telegram; later turns get new labels, and queued replies retain their original task. Before a request is available, the Codex session name or short ID is used. General relay notices use `» codex-telegram-relay`.
- By default, all assistant messages are delivered. Command output, file/tool events and internal reasoning items are excluded.
- Replies immediately steer a running turn or start the next turn when idle.
- `/mode all` delivers all assistant commentary and final answers; `/mode compact` delivers the first reply to Telegram input and final answer. Replies that Codex sends separately while work continues appear immediately in both modes, including when Widgets are enabled. This owner-only preference applies to all sessions, persists and changes immediately for future messages.
- Assistant messages render Markdown emphasis, links and code; long answers preserve formatting across messages. Local file and preview links show their targets as text. A definite Telegram entity rejection falls back to plain text without repeating accepted parts.
- Live answer previews are enabled by default: eligible assistant text appears as it is generated, including native rich tables once their structure is available. `/stream off` disables previews; `/stream on` restores them immediately for all sessions. This setting persists independently of `/mode all|compact`. The complete response is saved separately through the durable outbox, even when a preview fails.
- Answers containing headings or tables use native Telegram rich messages. Long tables split between rows with repeated headers; wide tables and oversized cells use labelled paragraphs. A definite format rejection falls back to readable row cards. Short replies, questions and approval controls retain ordinary messages. This is independent of `/mode all|compact`.
  Oversized formatted blocks may simplify inline styling to preserve their complete text within Telegram's limits.
- Approval cards show the reason, working directory and command or change being requested, with relevant permission context and explicit action buttons. Large embedded code can use a clearly marked abbreviated preview; the button still approves the full original command available in Codex.
  Commands containing carriage returns or other invisible control characters use a labelled JSON-escaped representation so those characters remain visible.
- Structured native questions show numbered choices, descriptions and inline answer buttons. You can also type an answer. Questions written only in ordinary assistant prose are delivered as text, without inferred buttons.
- Codex supplies project settings. `/model` and `/permissions` change the active session and save confirmed choices locally for future `/new` conversations.
- Runtime npm dependencies are `ws` (native transport) and `marked` (Markdown parsing). SQLite comes with Node.

Previews share roughly one update per second across the private chat; simultaneous sessions and network delays can slow individual topics. Incomplete formatting may change layout while text arrives. Very long previews show their latest part, while permanent answers retain all parts within the existing 40,000 UTF-16-unit source limit. Drafts are temporary; permanent sends retain the existing uncertainty/recovery rules. [Streaming details](docs/architecture.md#live-answer-previews).

This remains a public preview. Native transport, completion, questions, live steering and cross-client approval cancellation were qualified on Windows with CLI **0.166.0**, using a Telegram simulator. A real paired bot was subsequently checked for topic creation, bidirectional messages, formatting and native question responses. Sleep/reconnect, other native client versions and clean-machine installation still need acceptance checks. [Verification](docs/verification.md), [compatibility and limitations](docs/architecture.md).

## Requirements

- Node.js **22.13 or newer**; Node 24 LTS is recommended. Node 22 prints an experimental SQLite warning.
- A current, authenticated Codex CLI exposing `codex app-server proxy`, with a normal session already running. Send its first prompt before setup: an empty window has no resumable history yet.
- One dedicated bot created through [@BotFather](https://t.me/BotFather). The relay can enable private topics during setup.
- Your computer stays on and connected to the internet while you use the relay.

Install from the GitHub source release. No npm registry package is published.

## Install and pair

> **Account security:** This bot is remote control of Codex. Anyone controlling your paired Telegram account can act within the connected sessions' permissions and may obtain readable files or their contents. Protect the account, bot token and computer/server. Enable Telegram's cloud password (Two-Step Verification), an app passcode with auto-lock, and a device screen lock; review active sessions. The cloud password protects new logins, not an already unlocked session. See the [security guidance](SECURITY.md#protect-the-account-you-pair).

```sh
git clone --branch v0.1.27 https://github.com/data-will-be-here/codex-telegram-relay.git
cd codex-telegram-relay
npm ci
npm start -- doctor
npm start -- setup
npm start
```

Since v0.1.19, `npm start` starts the relay directly. Use `npm start -- --help` for help or `npm start -- --codex-bin /absolute/path/to/native/codex` to select its executable. The explicit `npm start -- start` remains supported.

`npm ci` builds the TypeScript CLI. For a new installation, select projects in `setup` and enter the bot token at the **hidden local prompt**. Check the bot and [proposed settings](#automatic-bot-setup) before pressing Enter. Open the one-time link and tap **Start** in the bot’s private chat within five minutes, or send the displayed `/start CODE`. The relay pairs with the sender’s numeric Telegram ID. Keep the link and code private. Never paste the token into an issue, AI conversation or command argument.

**Optional owner-only access in Telegram.** Open your bot's settings in [@BotFather](https://t.me/BotFather). If **Restrict Bot Usage** is available, enable it and check that the list of additional users is empty. The bot's own token cannot read or change this restriction. Pair from the account that owns the bot if you enable it.

Once running, the relay automatically creates a topic for each eligible session in your selected projects. Type in that topic to talk to its Codex session. Stop with Ctrl+C: the existing Codex daemon and its work keep running.

Topic names use the stable `project · ID` format. Routing uses saved native session IDs and Telegram topic IDs, independently of display names. Keep the private state directory when moving installations. The former status-title setting has been removed.

Discovery uses threads loaded in the shared daemon. This can include an older thread still waiting for approval even when its terminal/IDE window is no longer visible; it is not a list of open windows.

To stop relaying an old session without changing its Codex state, run `npm start -- sessions ignore SESSION_ID`, then restart the relay. A unique ID prefix from `/sessions` also works. Use `sessions unignore SESSION_ID` to reconnect it after another restart. Ignoring keeps the existing Telegram topic and history; topics are not automatically closed or deleted when a terminal window closes.

For an npm-style executable after cloning:

```sh
npm link
codex-telegram-relay doctor
codex-telegram-relay setup
codex-telegram-relay start
```

### Automatic bot setup

Already paired? Skip `setup` when upgrading. Run `npm start -- doctor` to check your existing bot.

1. Run `npm start -- setup`, choose your projects and enter the token at the hidden prompt. Check the displayed bot and proposed changes. These settings apply to the entire bot. Press Enter to start polling only if the bot is dedicated to this relay. Type `cancel` to stop before polling.
2. Open the one-time link and tap **Start**, or send the displayed `/start CODE` in the bot's private chat. The code expires after five minutes. Keep both the link and code private. This confirms pairing and the displayed settings.
3. Setup saves the owner and bot IDs locally before changing Telegram settings. It compares [getMe](https://core.telegram.org/bots/api#getme) with the targets below, applies differences via [setMySettings](https://core.telegram.org/bots/api#setmysettings) and reads back the result. Check the settings, command menu and welcome message results separately.

| Bot setting | Target | Effect |
|---|---|---|
| `has_topics_enabled` | `true` | Enable private topics. Required for new setups. |
| `allows_users_to_create_topics` | `false` | Only the bot creates and deletes topics. Required for new setups. |
| `can_join_groups` | `false` | Prevent people from adding the bot to groups. A mismatch triggers a warning. |
| `has_topic_sidebar` | `false` | Turn off the topic sidebar. A mismatch triggers a warning. |

When enabling topics, setup sends both topic settings together. It skips optional fields Telegram omits. Matching settings require no write.

**To finish or repair setup**, stop the relay before running `npm start -- bot configure`. This command checks the saved bot again and applies any necessary changes. If automatic configuration is unavailable, adjust the settings in BotFather and run the command again. Keep your pairing and database.

Older installations can keep running without a saved bot ID. The first `bot configure` asks you to verify the displayed bot and type **its numeric bot ID** in the local terminal. If the token identifies a different bot, **do not start the relay**. Restore access to the original bot first.

If Telegram asks setup to wait, respect the displayed interval. Before pairing, only the deadline is saved in the local profile. No unpaired token is kept.

`npm start` checks the bot and synchronizes the paired owner's commands separately. It leaves BotFather settings unchanged. To test buttons, open `/permissions` in a connected topic and tap **Close** without selecting a mode. Only a client check confirms this works. The relay leaves `callback_query_mode` unchanged.

If menu buttons fail on a bot previously configured for inline callbacks, explicitly restore `callback_query_mode` to `default` through [setMySettings](https://core.telegram.org/bots/api#setmysettings) in a trusted local client and repeat the button check. Keep the token out of shared URLs, command history and logs. The bot cannot read this mode through `getMe`.

### Upgrade an existing installation

**Before upgrading to v0.1.27, stop the relay and back up its complete private state directory** (including SQLite sidecar files, configuration and pairing). Keep that backup private. Keep the CLI and worker on the same version. A warning about a missing bot ID is expected for older profiles. Running `bot configure` is optional for an existing working pairing.

Since v0.1.26 the relay records one-use continuation buttons, delivery cooldowns and file export permissions in the private SQLite database. It preserves saved choices and pending file changes. State introduced in v0.1.21 stores per-turn task labels and persists review/settings screen plans alongside widget/table/file delivery progress, status snapshots and new-session/reset state. **In-place downgrade to v0.1.19 or older is unsupported even after queues drain**: old code cannot use the upgraded database layout. Do not use an older release to handle pending v0.1.22 screen deliveries, approval Details or pin jobs. For rollback, stop every relay process and restore a compatible pre-upgrade backup; restoring it does not undo later Telegram/Codex actions, so reconcile post-backup deliveries and sessions before restarting. Prefer a forward fix if newer state must be preserved.

Since v0.1.20, newly opened sessions wait for their first local Codex message before the relay creates a topic. Existing saved topics explain this waiting state instead of reporting a connection failure. Readiness is retried automatically without submitting or replaying instructions.

Delivery reliability: observed final answers are saved before active-queue admission and survive overload/restart; `/status` shows pending finals. Saved final text consumes private disk until delivered or cancelled, so an extended outage can grow this backlog. Scope narrowing now cancels excluded queued output after restart. Discovery excludes subagents, ignored IDs and out-of-scope projects before counting its 64-session limit and warns when that limit is reached. Periodic scans run alongside message polling. Older versions do not handle the deferred backlog; do not use them with this release's state.

Stop the relay with Ctrl+C, keeping Codex and the private relay state directory. Install the new version tag in a separate checkout using the commands above, then run `doctor` and `start` under the same OS account. If the bot is already paired, skip `setup`: the saved token, owner, topic bindings, ignored sessions and delivery progress are reused.

Use one relay process per private state directory. Version 0.1.13 adds durable rich-message delivery progress; older versions do not understand that progress. Do not downgrade while rich deliveries are pending or unresolved.

### Startup updates (v0.1.22)

Available since v0.1.22. Install this release manually first when upgrading from v0.1.21 or older; those versions cannot offer the new interactive installer. Startup checks this repository's public GitHub releases, including our public previews. When a newer numeric version is available, the terminal shows its release link and the bot sends one owner-only notice with **View release** and **How to update** buttons.

For a standard Git-clone installation started in an interactive terminal with `npm start`, the relay asks **`Update now? [Y/n]`** before connecting. Enter or `Y` installs the offered release and starts the updated relay in the same console; `N` starts the installed version. Ctrl+C cancels startup. Background/service launches without interactive input only report the update; they never wait for a prompt or install it.

The updater prepares dependencies and builds the official release in an ignored staging directory first, then snapshots private configuration and SQLite data before switching. Pairing, topic bindings and Codex sessions are preserved; `setup` is not repeated. Git, npm, network access, a compatible Node.js version and free disk space are required. It refuses tracked local changes, nonofficial/non-Git installations, private data inside the checkout and releases that omit current local/development commits. Untracked files are preserved; Git collisions stop the update. Activation uses a detached release commit and keeps existing branches.

Preparation errors keep the installed version; activation errors attempt to restore its code and generated runtime. Recovery files stay in `.local/self-update/release-*`; private snapshots stay in the private state directory's `update-backups/release-*`, outside Git. These are not pruned automatically. An interrupted activation leaves `active.json` with recovery locations and blocks startup until recovered. After a newer relay has run, do not restore an older database without reconciling deliveries and schema compatibility; prefer a forward fix. ZIP/npm/custom installations can follow the manual instructions above.

The release lookup has a five-second timeout and a 512 KiB response cap; offline/rate-limited checks do not interrupt startup or messaging. Installation commands have five-minute timeouts. A private 15-minute cache prevents repeated metadata requests during frequent restarts, and the same release is announced in the bot only once across restarts. No bot token, project paths or conversation contents are sent to GitHub. Use `npm start -- --no-update-check` to skip the check and prompt for that launch. The relay uses its installed package version and published `vMAJOR.MINOR.PATCH` tags; draft releases and other tag formats are ignored.

Version 0.1.14 enables live rich previews by default. After restarting the relay, use `/stream off` for completed messages only, or `/stream on` to restore streaming. Pairing and existing topic bindings are preserved; Codex sessions do not need restarting.

Version 0.1.15 synchronizes the command menu for your paired owner's chat during startup. Restart the relay after upgrading; no new pairing is required. The v0.1.20 UI uses English throughout; startup also replaces the legacy Russian command descriptions with English. Menu updates do not change who can access the relay.

### Agent-assisted installation

When installing this repository for a user, follow this workflow whether they supplied only its URL or copied the prompt above. The session-scope choice belongs to the user; a repository link alone does not authorize connecting every project.

**First, explain account security before pairing, changing session scope or starting the relay.** Send a short explanation in the user's language unless it has already been discussed in this installation conversation. State that a person controlling the paired Telegram account can instruct Codex and obtain data within its effective permissions, including on a connected server. Recommend Two-Step Verification/cloud password, a separate app passcode with auto-lock, device screen lock and review of active sessions. Explain that the cloud password protects new logins, not an already authorized/unlocked session. Use [SECURITY.md](SECURITY.md#protect-the-account-you-pair) for details; merely linking it or relying on setup's console warning does not complete this step. No separate risk-acceptance confirmation is required. Do not change the user's Telegram settings or native permissions yourself.

1. Check the OS, Git, Node.js 22.13+ and the existing authenticated Codex installation. Use its native executable, following the platform instructions below. Ask the user to start a normal session and send its first prompt if no eligible session is loaded. No server, webhook or MCP registration is needed.
2. Explain these two session-discovery modes and ask the user to choose, unless they already made that choice:
   - **Automatic (`all`)**: connects all eligible loaded interactive terminal/IDE sessions, including future projects, approximately every five seconds. Older interactive sessions retained by the daemon can also appear. Ignored sessions remain excluded. Subagents get no separate topics; in v0.1.17, their supported approvals can reach the attached root's topic.
   - **Selected projects (`selected`)**: connects sessions only inside locally chosen project directories; adding another project requires `projects add PATH` and a relay restart. Recommend automatic when the user wants every new project to appear; selected when they want a limited scope.
   Wait for their answer before pairing or changing session scope. This choice is separate from `/mode all|compact`, which controls how many assistant messages are delivered.
3. Use the release tag in this README for a standard installation. Clone it into a new local directory using the command above. Run `npm ci` followed by `npm start -- doctor`. Report the installed version and commit. Use `dev` only if the user explicitly requests a development build. Preserve existing checkout changes and private relay state.
4. Help the user create one dedicated bot through @BotFather. Explain the [bot-wide changes](#automatic-bot-setup) and how to limit access with **Restrict Bot Usage** in BotFather. For a fresh installation, run `npm start -- setup --scope all` or `npm start -- setup --scope selected` according to their answer. If your terminal cannot accept private input, have the user run the command in their own terminal. The user enters the token at the hidden prompt, checks the bot, presses Enter and confirms the pairing in Telegram via the link or `/start CODE`. Keep the token, code and link out of chat with the agent, command arguments, environment variables and logs. Verify that setup finished before starting the relay.
5. For an already paired installation, skip setup. Run `npm start -- sessions scope all` or `npm start -- sessions scope selected` after their choice; selected mode needs at least one root added with `npm start -- projects add /absolute/path`. Keep the token, owner, ignored IDs and topic bindings intact.
6. Start one foreground relay with `npm start`, or ask the user to restart their already running relay. Keep the process running; do not create an unattended service without a separate request. Confirm the startup discovery mode, matching `/status`, and a topic for an eligible session. In automatic mode, ask the user to open a session in a new project, send its first prompt and check its topic appears. If a real bot check is pending, report it as pending rather than claiming success.

For versions with outgoing files, explain that export is disabled by default and ask whether to enable it once locally with `files enable`. A person controlling the paired account can request files within Codex's effective permissions. Once enabled, individual files need no extra relay confirmation. Follow [Sending files back](#sending-files-back) when the user requests an artifact; `sent` is the success criterion.

7. **Offer to help update the user's `AGENTS.md`.** For an installed version with `send-file`, explain that this makes future agents deliver images, sketches, mockups, screenshots, videos and other review artifacts to the current session's Telegram topic. Offer a global user rule or a project-only rule, and show the proposed text with the actual local CLI path. Write it after the user chooses the scope or has already explicitly requested it; preserve existing instructions. A repository URL alone does not authorize changing global agent instructions. This documentation step does not enable file exports; respect the separate local opt-in. For older releases, explain the feature's availability rather than installing `dev` automatically.

Suggested rule, with placeholders resolved for that installation:

```text
When presenting a generated image, sketch, mockup, screenshot, animation, video or other review artifact in a relay-connected Codex session, send the actual file through Codex Telegram Relay's standard send-file command as part of presenting the result. Keep generated previews in an ignored artifact directory inside the current project. Use the installed CLI's absolute path:
node "<ABSOLUTE_RELAY_CLI_PATH>" send-file "<ABSOLUTE_PROJECT_ARTIFACT_PATH>" --session "<CURRENT_NATIVE_SESSION_ID>"
Route to the current interactive session. The CLI can use CODEX_THREAD_ID or a unique working-directory binding when --session is omitted; resolve ambiguity instead of guessing a topic. A local path or preview link can accompany the upload. Confirm delivery only when the receipt says sent; use files status REQUEST_ID for pending or uncertain results and inspect Telegram before any deliberate resend. Use existing export consent and native permissions; report disabled/unavailable export clearly. Keep the bot credential inside the relay and use this command rather than ad hoc Bot API scripts.
```

<a id="sending-files-back"></a>
<a id="sending-files-back-development-version"></a>

### Sending files back (v0.1.17)

This feature is in v0.1.17, **not in v0.1.16**. Use it after installing the version containing it and restarting the relay once. Pairing and existing topics are preserved. Enable exports locally on that computer/server:

```sh
npm start -- files enable
npm start -- send-file /absolute/project/path/demo.mp4 --session SESSION_ID
npm start -- files status REQUEST_ID
npm start -- files disable
```

`send-file` talks to the existing relay through a private SQLite queue; its process never reads the bot token. No extra server, MCP registration or poller is needed. MP4 is uploaded with Telegram's [sendVideo](https://core.telegram.org/bots/api#sendvideo); other files use [sendDocument](https://core.telegram.org/bots/api#senddocument). `--as document` preserves any file as a document, including images, audio, video and archives. The conservative per-file limit is **49,000,000 bytes**. Files must be inside the target session's project; links, hard links, special files, relay-private data, network paths and Windows alternate streams are rejected. This prevents accidental path escapes; it does not determine whether a file contains secrets.

**For agents:** invoke the installed CLI using its absolute path when working in another project, for example `node /absolute/relay/dist/src/cli.js send-file /absolute/project/report.pdf --session SESSION_ID`. The session defaults to `CODEX_THREAD_ID` when available, otherwise to the unique binding for the command's working directory. Specify `--session` when ambiguous; never choose an arbitrary topic. There is no caller-controlled chat ID. Native permission prompts for invoking the command still apply.

The command returns a JSON receipt and normally waits up to three minutes. Only `status: "sent"` with a message ID confirms delivery. Exit code 1 means rejected/uncertain; code 2 means the wait ended with work still pending. Save the request ID and inspect it with `files status ID`; `--no-wait` returns immediately. `--caption "text"` supplies a literal caption (up to 800 UTF-16 units) beneath the project signature.

An identical request deduplicates by session, destination, content and caption; successful/rejected receipts remain for seven days. An explicit `--request-id ID` must be reused for the same attempt and cannot be reused for different content. After `uncertain`, inspect Telegram before deliberately submitting a new ID: **no automatic replay** occurs after a timeout, crash or uncertain response. Uncertain receipts remain for inspection and contribute to `/status`.

Private snapshots freeze the queued bytes and are removed on completion/rejection/uncertainty. The queue allows 16 outstanding files and 200 MB of snapshots; unsent requests expire after ten minutes. A separate single-upload worker keeps message, question and button handling independent of slow network uploads. Disabling export blocks new/unstarted requests immediately; it cannot recall an upload already in flight. Neither the bot menu nor Telegram commands can enable export. These controls follow the [trusted remote-control model](SECURITY.md).

### Windows

The relay launches a **native `codex.exe`**, never a `.cmd`/`.bat` shell wrapper. New setups use automatic selection: the current managed installation in this `CODEX_HOME`, then supported PATH/npm binaries. If needed, pass the native executable explicitly:

```powershell
npm start -- doctor --codex-bin 'C:\absolute\path\to\codex.exe'
npm start -- setup --codex-bin 'C:\absolute\path\to\codex.exe'
```

### macOS and Linux

Executable links from Homebrew/native installers are resolved. For npm installations, the relay locates the actual platform binary behind `codex.js`, including hoisted and nested optional packages; the JavaScript/shell launcher is never executed by the relay. Unix execute permissions and ELF/Mach-O format are checked. CI checks the pinned Codex 0.166.0 baseline and a separate current stable installation/proxy command on each OS; a complete real-session/Telegram exchange on macOS/Linux still needs acceptance testing.

### Automatically include new projects

Explicitly enable automatic discovery locally:

```sh
npm start -- sessions scope all
```

Restart the relay once. Every eligible loaded interactive session is then connected, including sessions in future projects, without another setup or restart. Discovery runs about every five seconds; a new session needs its first prompt before it has resumable history. This also includes IDE sessions and older interactive threads still loaded in the daemon. Explicitly ignored sessions and ephemeral contexts remain excluded. Subagents get no separate topics; in v0.1.17, their supported approvals can reach the attached root's topic.

For a fresh installation, `npm start -- setup --scope all` opts into the same mode. Plain `setup` and existing configurations retain selected-project discovery. `npm start -- sessions scope` shows the configured mode; `/status` shows the running mode. `npm start -- sessions scope selected` restores project restrictions after restarting. These settings can only be changed locally, not through Telegram.

### Add another project in selected mode

```sh
npm start -- projects add /absolute/path/to/project
```

Restart the relay afterwards. Project paths are resolved before containment checks, so a neighbouring directory with a similar name is not implicitly allowed.

## Telegram controls

The v0.1.20 interface uses English for all relay-generated menus, buttons, notifications and approval-preview warnings, regardless of the Telegram app language. User messages, Codex replies, question options and native descriptions keep their original language.

Setup and each relay start synchronize the English command menu with `setMyCommands` for the owner's private chat only, including the legacy Russian scope so existing installations stop showing mixed languages. Each installation uses its own paired owner ID from local configuration. The same command list powers `/help`. Menu synchronization is optional: a failure does not stop message delivery, and the next start retries it. `doctor` remains read-only. Commands always require the configured owner in their private chat, even if someone types a command without seeing the menu.

| Input | Behaviour |
| --- | --- |
| Text in a project topic | Answer its pending question; otherwise steer the running turn or start a turn in the idle session |
| `/sessions` | Show saved topics, session IDs and connection status |
| `/close` | Pick an idle session to unload and archive immediately |
| `/new [PATH]` | Choose a conversation location, or open an existing project folder directly |
| `/clear` | Start a fresh conversation in this topic, preserving Telegram history, model settings and supported permissions |
| `/stop` | Interrupt this topic's current turn, including while it waits for approval |
| `/rename [NEW NAME]` | Rename this topic; without a name, wait for the next text message (v0.1.23) |
| `/status` | Show connection and uncertain-delivery counts |
| `/limits` | Show fresh account limits and reset times (v0.1.20) |
| `/mode`, `/mode all`, `/mode compact` | Show or change the assistant-message detail for all sessions; no restart required |
| `/stream`, `/stream on`, `/stream off` | Show or change live answer previews for all sessions; no restart required |
| `/bind SESSION_ID` | Send inside the existing topic to recover its binding or retry attachment |
| `/repair SESSION_ID` | Retry topic creation only after checking that the topic did not appear |
| `/questions` | Redisplay pending question cards with answer buttons and free-text input |
| `/approvals` | Restore pending approval cards in this topic without submitting a decision |
| `/model` | Choose this session's model, reasoning effort and speed |
| `/permissions` | Show and change this session's native permissions (v0.1.20) |
| `/view`, `/view classic`, `/view widgets` | Choose Classic or experimental Widgets for all topics (v0.1.20) |
| `/help` | Show help |
| Approval buttons | Allow **once** or decline the specific pending native request |

The relay accepts only the paired owner in their private chat. Incoming attachments are handled as described below. There are no direct shell endpoints, account-login commands or automatic history imports. New conversations use an automatically prepared workspace, known projects or an explicitly entered existing project folder within the current discovery scope. Instructions follow the session's effective native Codex permissions; only an explicit `/permissions` selection changes them.

`/stop` is available in the command list and `/help`, without a separate Stop button. It interrupts the exact current turn through native Codex, including while approval or a question is pending. The existing turn result confirms completion; the relay does not approve requests or send additional waiting acknowledgements. Ordinary text such as ?stop? remains model input and may wait behind an approval.

Since v0.1.18, the main command menu is simplified. Ordinary text answers a pending question; with several pending questions, select “Type an answer” on the intended card first. `/questions` brings those cards back with working choice buttons; it does not merely list their titles. `/bind` and `/repair` remain available through help/manual input but are hidden from the main command menu.

Topic-creation failure notices offer “Topic appeared — bind” and “Topic did not appear — create again” buttons. The first selects the session: open the topic that appeared and send `/bind` without an ID within ten minutes. Telegram does not provide the unknown destination topic ID through the original notice button. The second explicitly retries creation. Both require current owner authorization and a live eligible session; stale attempts cannot create another topic.

In v0.1.17, `/model` in a connected session topic fetches the current native model catalog. Select a model, then a complete reasoning/speed option such as `High` or `Extra High · Fast`; that second selection saves immediately. Model names, supported reasoning levels and additional speed tiers come from Codex each time, with pages for longer lists. There are no Refresh or Apply buttons. Fast may use more subscription limits or credits; only advertised native tier IDs are offered. The setting applies to following requests in that same session, including local requests, while an already-running turn keeps its previous settings. History and native permissions are preserved. Reopen `/model` after relay reconnection; stale buttons expire and uncertain settings writes are never automatically repeated. [Protocol and verification](docs/architecture.md#session-model-selection).

Version 0.1.23 adds persistent custom topic names and pending name input. Older versions do not honor these settings; finish or cancel name input before a rollback.

## Rename the current topic (v0.1.23)

Send `/rename Research notes` inside a bound topic to use that exact title, without an automatic project/ID suffix. `/rename` without arguments shows the current name and waits for your next text message in that topic; using Telegram Reply is optional. Choose **Cancel** to leave name input or **Restore default** to reset the title. Names must be a single nonempty line of at most 128 characters; Cyrillic and emoji are supported. Invalid names and attachments are kept out of Codex, and the prompt continues waiting. Slash commands still work; other topics are unaffected. Prompts expire after ten minutes: the next attempted name is rejected with an expiry notice, then normal input resumes. Replies to closed or expired rename prompts are always rejected rather than sent as instructions.

The custom name survives relay restarts, topic recovery and `/clear`. Restore default returns to `project · session ID`. Renaming only changes the Telegram topic: the Codex session name, project label, current task, binding and message history are preserved. It works while a task is running or the native session is not attached. The prompt stays a normal Telegram message in both Classic and Widgets; pending name input also survives a relay restart. Outside a bound topic, open the desired topic first.

If Telegram rejects the request, the saved name is retained. If the result is uncertain or Telegram rate-limits the request, the relay retains the requested name and retries the same topic automatically; it reports that confirmation is pending, without creating a replacement topic. Command menus update on relay startup.

## Experimental activity widgets (v0.1.20)

New installations use **Classic** by default. Experimental cards require widget support in Telegram. When available, select them with `/view widgets` in any topic or in the bot chat. Use `/view classic` to return to text, `/view` to open the menu or `/status` to check the current view. The setting applies to all current and future sessions and survives restarts. Running turns keep their original view.

Upgrades keep the saved view, including Widgets. If an older installation has only per-session preferences, the relay selects Widgets if any session used it. Otherwise it starts in Classic. No extra local configuration, web server or Telegram Mini App is needed.

A turn lasting more than about a second can produce one activity card. It updates in place with the project/task, status, elapsed time, structured-plan counters, a brief assistant progress summary and up to three recent actions. Safe details distinguish file basenames, known command runners and tool names; raw command arguments, tool payload/output and reasoning are excluded. Failed commands do not automatically label the whole turn failed. No iteration budget, ETA or overall percentage is invented. Native task/plan text keeps its language; service labels are English.

The card uses Telegram's message-bubble palette and native text tokens, including live theme/font changes and safe-area insets. Larger fonts reduce detail. The live progress preview renders bold, italic, strikethrough and code from Markdown, budgeting compact style ranges together with text. Full formatting remains in Current status; existing cards with older immutable HTML continue showing plain previews. Progress text uses the available data budget, ends at a sentence or word with an explicit ellipsis when shortened, and has a local More/Less control when more loaded text fits. Current status opens the complete saved progress explanation in a separate immutable widget, using the result reader's local pages or sequential overflow parts. It is a snapshot at the time of the click, titled Current status with a neutral blue marker. Repeating a click on the same revision reuses its delivery; a newer revision can open a new snapshot. The last part offers Text version. Existing Current step buttons open the same reader. It is a fixed, sandboxed mini-HTML template with bounded private `chat_data`, no external assets, shared state or widget-origin requests. Supported approval/question bodies and settings screens use themed cards with ordinary Telegram action buttons; free-text answers stay in the topic. Files, tables and recovery notices retain their native formats. The card does not approve, change permissions or interrupt work.

`/view` preserves the saved `/mode` and `/stream` preferences. During a widget turn, commentary and answer drafts stay out of ordinary text messages. Completion first tries an entire table-free formatted reply in one result widget, with local swipe/arrows and a current/total page counter. Multipage result and Current status readers keep every page at the same height, including the last; single-page readers stay compact. If that full reader exceeds the measured 32768-source-byte or 4000-zlib9-byte budget, the entire reply instead becomes short sequential widget parts: read them by scrolling the chat, with no pages or horizontal navigation inside a part. A table-free reply can exceed the byte budget even when its text is visually short: the fixed reader code also counts. Overflow parts use a larger density budget and choose the latest useful paragraph or complete-sentence boundary, preserving all text. Each flow card shows its complete part; on narrow screens or very large client text it reduces the body font only as needed (down to 12px) to stay within Telegram's 600px ceiling. Replies containing Markdown tables use an ordered mixed result: text widgets before a table, a native rich-table message, then text widgets after it. All text widgets in that mixed reply read vertically without inner pages. Tables retain rows, columns, headers, emphasis, code and supported links; long tables split by rows with repeated headers. Tables beyond the safe native limits, or definitely rejected by Telegram, use complete generated HTML attachments rather than labeled prose. The attachments contain only reply data, with no local source-file reads. Ordinary text mode is unchanged. Only the first message shows completion and enables a notification, including replies beginning with a table or HTML file; widget part numbers retain their position in the delivery sequence. The project label wraps at the upper left while the part number stays at the upper right. Native tables and HTML attachments omit the project/Part header and instead show only Attachment N · Table. All text is embedded in immutable HTML and remains readable with the relay offline, without a model turn. Activity cards keep More/Less.

The last result part offers Text version as an optional formatted text copy; existing Full answer buttons continue working. That copy requires the relay and its saved state. A definite widget rejection switches remaining unsent parts to text. Unknown sends are never replayed and use one complete text backup; already acknowledged result parts are not reposted. New questions/approval controls take priority over continuing a long result series. A failed activity card releases its latest suppressed summary once.

Full-answer caches are private local state retained independently of the seven-day delivery queue, so old buttons remain usable while their exact topic/project binding remains eligible. Up to 10,000 replies are retained; at capacity new results use ordinary text instead of discarding old answers. Removing the local state removes this archive and its buttons' content.

The implementation targets production Bot API 10.4/private topics. New activity cards have a Classic for all topics button and a short `Working · project` caption. Rendering depends on the Telegram client. Quiet active cards are checked against recent native history, at most four per discovery pass and no more often than every 15 seconds per card, with bounded RPC timeouts. A missed completion settles the existing card and delivers the final reply once without regressing a newer baseline. Successful checks refresh live status; finished cards show a stable Finished footer. Unknown initial sends are never replayed, and uncertain receipts remain protected from pruning. Existing sent HTML is immutable: the new footer/layout applies to new cards; editing data cannot upgrade the old template. [Protocol and validation](docs/architecture.md#activity-widgets).

Proven connection failures before a widget request is sent are retried after three seconds. If an initial send has an unknown outcome, it is never replayed automatically and Classic is selected for following turns in all topics. `/view widgets` enables future cards. Safe diagnostic categories are retained locally; raw transport errors and bot URLs are not stored.

## Session permissions with /permissions (v0.1.20)

Send `/permissions` in an attached session topic to see its current settings and a fresh catalog of allowed native profiles. No local opt-in is needed; Codex must support the native profile/settings APIs. The menu matches the CLI: Ask for approval, Approve for me, Full Access and Read Only, followed by custom profiles. Only choices allowed by the native catalog, feature flags and managed requirements are offered.

An ordinary profile applies on selection. Full Access first shows a warning and requires separate confirmation: local commands may modify files outside the project and access the network without approval prompts. Custom profiles also require confirmation with their native description. Changes persist for following turns in this same session, including local turns. The profile selection leaves active turns, pending approvals, other sessions and global configuration unchanged.

The same card shows verified existing descendants and their recorded native settings; unavailable settings are labeled unknown. Codex 0.172.0 rejects direct settings changes for multi-agent v2 workers. After choosing the root mode, **Replace existing agents…** offers a separate **Pause and request replacement** confirmation. This can interrupt the exact current root turn, waits until it is idle, and sends one instruction in a NEW root turn with the selected settings. The main agent is asked to retain files/history, obtain text-only handoff summaries, stop reusing old workers, and create new agents for unfinished work. This is a request to the main agent, not a claim that the relay directly changed or already replaced every worker. Old approval requests are never accepted by this action. Mode/status changes remain in the same card.

The handoff is journaled before interrupt/start operations. Changed turns, routes, scope, agent membership or permissions invalidate the request. Unknown send outcomes are not replayed; an exact user-message marker in root history can confirm receipt. After manually checking that history, **Clear uncertain request…** clears only the local uncertainty record and requires another explicit selection for any new action. A queued confirmation expires after ten minutes; final handoff records follow the seven-day state retention policy.

Ask for approval selects the workspace profile with user approval review. Approve for me selects the same workspace profile with native automatic review; it does not grant Full Access. Both use on-request approval policy. Full Access selects unrestricted access with no approval prompts; Read Only selects the read-only profile with on-request user review. Each standard choice applies the complete profile/policy/reviewer preset, and the current marker compares all three. Custom profiles preserve the existing policy and reviewer. Codex remains authoritative.

Opening, paging and cancelling never change settings. Buttons expire after ten minutes and belong only to the original message, topic and connection. A local settings change invalidates an earlier selection. Unknown write outcomes are never automatically repeated: check permissions in Codex before another selection. [Protocol and verification](docs/architecture.md#session-permission-selection).

### Closing a saved session

Send `/close` in the bot chat and choose a saved session. The menu lists sessions from oldest to newest and removes each closed session's button so you can continue from the same message. Codex unloads the selected session and archives its history. The Telegram topic and its messages stay available. Active turns, pending responses, and ongoing deliveries block closing. To use the same topic again, restore the archived conversation in Codex.

## Fresh conversation in the current topic: /clear (v0.1.20)

Send `/clear` without arguments in a saved session topic. It creates one empty native conversation in the same cwd and reuses this Telegram topic. Telegram and native history remain available; an open terminal stays on its previous conversation. The relay captures supported permission settings, including approval reviewer, workspace roots and network access, and verifies the replacement before switching. An unsupported custom policy leaves the original topic usable instead of falling back to project defaults. The replacement keeps the current session’s model, reasoning effort and speed, even when your saved `/new` choices differ. Old relay subscriptions are released after the durable switch; other clients and history are preserved. Codex controls when an idle unsubscribed runtime unloads. Active work, pending input and deliveries block `/clear`; uncertain creation is recovered without another start.

The current session must be idle, with no pending questions/approvals or queued deliveries/uploads. During the switch new input and settings controls are blocked. A definite creation rejection keeps the original topic usable. Unknown creation outcomes are reconciled by an operation marker without replaying creation; known IDs survive attachment or local persistence failures. After the atomic handoff the old session is excluded from automatic relay discovery and its old controls cannot change the new session. Saved Full answer buttons remain readable in the same eligible topic/project lineage. Native files/history are not deleted, archived or reverted. Explicitly moved or unrelated topic bindings invalidate the historical read route.

## New conversations with /new (v0.1.20)

`/new` works out of the box, including existing installations without a `newSessions` configuration section. The relay automatically prepares `codex-telegram-conversations` beside its private data directory, keeping workspace files separate from the bot token and state database. If that location lies inside a Git repository, the default is `~/Codex/Conversations`. No `new enable` or manual directory creation is required.

The project picker uses selected roots and previously connected projects within the current discovery scope. Ignored sessions and scratch UUID directories are excluded. Arbitrary paths cannot be supplied from Telegram. Existing explicit custom settings and a deliberate `new disable` remain respected.

Optional local customization, followed by a relay restart:

```sh
npm start -- new enable --project /absolute/path/to/project
npm start -- new enable --scratch-root /absolute/path/to/conversations
```

Use canonical absolute directories for overrides. Keep scratch outside Git repositories, project roots, relay private data and `CODEX_HOME`. `npm start -- new` shows effective settings; `new disable` disables new creation while keeping existing conversations usable. These commands are optional; updating an existing relay requires only loading the updated code, not a new setup step.

Send `/new` in any owner-private topic, an unbound topic, or without a topic. The first option is **No project — question / research** (a general conversation), followed by the current available project and other known projects. Long lists have pages and Cancel. Choosing a location starts creation immediately; there is no Apply step. Open the new topic and write the first task there. Text in the old topic continues to its original session, including pending questions and approvals.

To enter a project directly, send `/new D:/code/donidoni` on Windows (`D:\code\donidoni` also works), or `/new /Users/name/code/donidoni` / `/new ~/code/donidoni` on macOS. Paths refer to the computer running the relay. Spaces are supported, with optional matching single or double quotes, for example `/new "D:/code/my project"`. The relay checks the folder and asks whether to open a session there. If it does not exist, the confirmation explains that the folder and any missing parent directories will be created. Open/Create and Cancel buttons are bound to that confirmation; no folder, topic or session is created before acceptance. Creation uses the same durable workflow; pending creation is recovered instead of duplicated. In selected-project mode the folder must be inside an allowed root; the command does not change discovery scope, configured roots or native permissions. Private Codex/relay directories and conversation workspaces cannot be used as project folders.

Each general conversation uses a persistent `<scratchRoot>/<operation-id>` directory for reports, downloads and scripts. Chat history is separate because it is a new thread. Global Codex settings, skills, plugins, instructions and memory remain shared. Directories are retained for resumption and file export, not auto-deleted. Titles/headers use **No project**; UUID directories are not added to the project picker. Project sessions share the project's files and current Git branch; `/new` creates no worktree and copies no conversation history.

The relay first creates and confirms a Telegram topic. Only then does it create the Codex session through the existing connection (`thread/start` then `thread/name/set`), without a synthetic prompt or model turn. A failed or unknown topic request creates no Codex session. The menu offers explicit retry, cancellation, or selection of an existing empty topic followed by `/bind`. Proven pre-connect failures retry after three seconds; unknown requests never replay automatically. `/model` is available before the first task. Ordinary cold terminal sessions still require their first local message. Codex supplies project settings and applies its project trust rules.

Both `/new` and `/new PATH` show the owner’s latest confirmed `/model` and `/permissions` choices. The relay saves these independently across restarts and projects. It uses the new directory’s workspace roots. Full Access and custom profiles require confirmation for each destination. Select **Use project defaults this time** to skip both choices once. If a choice is unavailable or Codex cannot confirm it, the relay explains how to proceed. Other existing sessions and the global Codex configuration stay unchanged.

The computer, relay and background Codex process must be running; a terminal window per conversation and the Windows GUI app are unnecessary. The current proxy does not start the daemon. Creation runs beside messaging and uploads. Duplicate clicks cannot repeat a start. Lost responses are reconciled by exact operation metadata, never automatically retried as a new start. Known IDs survive naming/topic failures; uncertain Telegram topic creation uses `/bind` and `/repair`. Archived sessions are not unarchived or replaced. [Protocol and recovery](docs/architecture.md#new-conversation-creation).

For older operations that already created a Codex session before its topic, the original `/new` menu shows the saved session ID and recovery actions. Repeating `/new` returns to those actions. Recovery reuses that same native session; it never creates a replacement. Existing saved sessions are retained.

Recovery controls can restore an unloaded conversation created by `/new` from its exact saved ID, after verifying its non-archived history and allowed workspace. A terminal prompt is not required. Ordinary unowned terminal sessions keep their existing readiness checks. `BOT_TOPIC_WRONG_HOME` is treated as an unknown creation outcome: check Telegram before retrying, since an error response is not proof that no topic is visible. The relay never derives topic IDs from names or message IDs.

## Account limits


Available since v0.1.20, `/limits` works in the paired owner's private chat and any topic, including one without an attached session. Each invocation reads `account/rateLimits/read` through the existing native connection and replies in the same place. The limits belong to the active Codex account, not the individual session. No model turn is created.

The response shows the actual quota groups and window durations returned by Codex; it does not assume both a five-hour and a weekly window exist. Remaining percentages, reset dates in the relay computer's explicitly labelled timezone, relative time, and the snapshot time are displayed. Plan, credits and spending restrictions appear when provided; a backend-reported restriction remains visible even with a positive percentage. Unknown fields stay unavailable, and a passed reset timestamp does not imply recovered quota. Very large lists are explicitly shortened. Repeat `/limits` for a fresh snapshot; there are no background alerts.

This is Codex's account-usage view, not an API billing lookup. Unsupported authentication modes, unavailable methods and read failures produce an explanatory reply without restarting the relay or exposing raw backend errors. Restart the updated relay to load the command and synchronize its menu. [Official contract](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt).

## State and recovery

Configuration and state live outside your projects:

- Windows: `%LOCALAPPDATA%\codex-telegram-relay`
- Linux/macOS: `$XDG_CONFIG_HOME/codex-telegram-relay`, or `~/.config/codex-telegram-relay`

`config.json` stores the owner, discovery scope, project roots and native executable path. `bot.token` contains the token. `state.sqlite` stores topic bindings, delivery text and delivery status. Treat the entire directory as private. POSIX modes are restricted; setup/start verify current-user Windows access rules on private relay files.

The optional `CODEX_TELEGRAM_RELAY_HOME` environment variable changes this directory, for example for an isolated installation. No other environment variables are required.

A singleton lock prevents two relay instances using the same state directory. A Telegram polling conflict stops the relay rather than replacing another consumer. An existing webhook is never deleted automatically.

One temporarily unavailable Codex session does not stop discovery or relaying for healthy sessions. Native transport failures still reconnect. In v0.1.17, transient Telegram polling errors retry without restarting a healthy Codex connection; invalid credentials and competing pollers still stop the relay. During startup, temporary network/server failures in the bot identity or webhook checks retry after three seconds until Telegram recovers; a longer server rate-limit interval is respected. Ctrl+C stops startup retries.

In v0.1.17, replaying the same pending approval after reconnect or relay restart refreshes the existing card's buttons instead of posting another card. Distinct native requests and changed proposals remain separate. If the original send has no confirmed receipt, another copy is not sent automatically; answer that request in Codex. Existing cards from an older version lack the required identity, so the first replay after upgrading may create one new card. [Investigation and checks](docs/research/repeated-approval-cards-2026-11-05.md).

Since v0.1.20, long supported approvals arrive as numbered messages (`1/3`, `2/3`, `3/3`) with collapsed review blocks that expand on tap, the same request reference and project/task signature. Large embedded scripts and fenced code examples use short code blocks of at most six lines, including the omission marker, in a single compact approval card; ordinary command arguments remain complete; large quoted context may also be abbreviated, and repeated policy code points to the command preview. Several source examples share a budget; excess examples have an omission notice. Compact code cards keep the normal code formatting and buttons without collapsible quotations. A visible warning states that the button approves the complete original command available in Codex. Proposed file changes and requested permissions remain complete. Decision buttons appear on the final part after every part has a confirmed receipt. Restarting resumes only the remaining confirmed-safe work after Codex revalidates the pending request; an unknown send outcome requires checking Codex. Available in v0.1.20.

Topic creation is journaled before calling Telegram. If the response is lost, creation pauses to avoid duplicate topics, including after restarting the relay. The bot sends recovery instructions: use `/bind SESSION_ID` inside the topic if it appeared, or `/repair SESSION_ID` to explicitly retry if it did not. These commands require the paired owner and never submit an instruction to Codex.

A saved topic binding does not mean the native session is running. `/sessions` shows the saved topic number and relay attachment state. In that topic, `/bind SESSION_ID` or `/repair SESSION_ID` retries discovery and attachment of an eligible loaded session. If the session is unloaded, resume that exact conversation locally with `codex resume SESSION_ID` or reopen it in the IDE; the relay will reconnect automatically. A command in another topic identifies the saved destination without moving the binding. Creating another topic does not reload a native session.

If Telegram explicitly reports that a saved topic no longer exists, the relay recreates it for the loaded session and transfers queued undelivered answers. Existing sent history is not imported, and stale approval buttons are cancelled; pending native prompts are reattached with fresh controls. If you want to permanently remove a session's topic, ignore the session locally before deleting the topic.

Duplicate incoming updates do not execute twice. Writes with an ambiguous result are **not** automatically retried. After an uncertainty notice, wait for replies and check `/approvals` and `/questions` in the topic. An empty list cannot confirm delivery. Verify the outcome before repeating the instruction. On reconnection, the relay catches up recent completions for saved bindings; it does not dump old history on the first attachment. See [delivery guarantees](docs/architecture.md).

## Development

Develop on `dev` or a feature branch targeting `dev`. Tested releases are promoted to `main` through a release PR; published version tags remain pinned to their release commits.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm audit --omit=dev
npm pack --dry-run
```

CI runs tests on Windows, Linux and macOS with Node 22 and 24. Live model turns, credentials and real Telegram calls are excluded from CI. [Contributing](CONTRIBUTING.md), [security model](SECURITY.md).

This project is independent of OpenAI and Telegram. It uses the documented local [Codex App Server](https://learn.chatgpt.com/docs/app-server) and [Telegram Bot API](https://core.telegram.org/bots/api). MIT licensed.

## Incoming attachments and host questions

Send a photo, screenshot, document, voice/audio recording, video, video note or animation in its project topic. Downloads use Telegram getFile and its official HTTPS file endpoint; the token-bearing URL never reaches Codex. The cloud-download limit is 20 MiB per file. Files are kept in a private cache outside your checkout (200 MiB total, seven-day retention; expired files are cleaned on the next attachment). Captions are forwarded as user input. Albums are delivered as individual messages, not as one atomic prompt.

JPEG, PNG and WebP are passed as native localImage input; other files are supplied as local paths. Small UTF-8 files also include a bounded excerpt. Native questions accept attachment context as text/path; the agent may need its normal permission to inspect the file. The relay never executes or extracts uploads.

Audio/video files are received, but this version does not transcribe speech or extract video frames. That needs a separate local processor or an explicitly approved external service. File access and inspection still follow native Codex permissions; the relay does not widen them.

Native questions and supported approvals have buttons and text answers. Host request_user_input_async questions are read from the selected session journal because Codex 0.166.0 omits them from App Server items. The journal is streamed in 1 MiB chunks; only eligible question/answer records are retained, with a 256 KiB record limit. Large tool outputs do not truncate question recovery or produce warnings solely because of journal size. Answers are delivered as ordinary user input to the matching session; the host UI form may remain open. First attachment recovers the latest turn within seven days. Known unanswered questions extend that range across subsequent turns and reconnects, without importing unrelated earlier history. Sensitive/unsupported questions produce a terminal-required notice instead of forwarding private contents. A disconnected or stopped relay cannot send notices.

Since v0.1.17, supported command, file-change and permission approvals from loaded spawned subagents are delivered to the attached root session's topic. Cards identify the agent by name and full ID. Pending requests are recovered by subscribing to each eligible child after reconnect or topic recovery; decisions answer the original child request once. Every ancestor must remain eligible. Child commentary, final answers and questions are not mirrored; direct Telegram instructions still address the interactive root. See [implementation and checks](docs/research/subagent-approvals-2026-11-05.md).

## Updating Codex and recovering its executable

Existing configurations keep their saved executable; an old configuration without a selection mode retains missing-file recovery. To opt into automatic selection, run `npm start -- start --codex-auto`. Every reconnect resolves managed/current and PATH again, retaining the previous available executable as the last automatic candidate. Each candidate uses a fresh proxy and must pass initialization and a bounded read-only loaded-session check before its selection is saved. Failed candidates are closed; no alternate daemon or model turn is started. A selection-save failure keeps the verified live connection running. Pairing, token, topics and permissions are preserved.

An explicit `--codex-bin PATH` selects fixed mode. A failed fixed choice does not silently switch installations. `npm start -- doctor --codex-auto` previews automatic selection without changing files. `doctor` shows separate relay/proxy/daemon versions, source, path and the basic API check; `/status` shows only safe version fields without local paths. Different version numbers do not themselves imply incompatibility. Metadata that cannot be read is reported as unknown.

`npm start -- doctor --check-codex-update` optionally reads the official public stable-version metadata. Normal startup and reconnect do not check or install Codex updates, change `CODEX_HOME`, or restart the shared daemon. CI checks both the pinned baseline and a separately resolved current stable installation/proxy command; this smoke test is not a full Telegram acceptance test.

**Local diagnostics.** After setup says “Pairing saved locally”, the bot is paired even if Telegram did not confirm the welcome message. Check the chat and run `npm start -- doctor`. [Finish any incomplete bot configuration](#automatic-bot-setup) before running `npm start`. No second setup is needed.

Doctor checks the Codex connection and Telegram independently. It reports private-topic support, webhook status, pending work, uncertain outcomes and operations still marked in progress. Before repeating an operation with no confirmed outcome, check Telegram and Codex. A saved topic in `/sessions` can be disconnected or paused. The status beside it explains the local reason when known.

`doctor` reports incoming operations that never reached dispatch, definite rejections and uncertain outcomes separately. If a write was attempted without confirmation, check Codex before repeating the instruction. A confirmed instruction can still be running. When `/model` or `/permissions` succeeds in the current session, the relay reports any separate failure to save the choice for `/new`.

If Telegram returns HTTP 429 for a queued message or upload, both queues pause for that chat until the [requested retry time](https://core.telegram.org/bots/api#responseparameters). The deadline survives a normal restart. Polling continues. Urgent notices and prompts get priority when delivery resumes. Pending exports keep their original ten-minute expiry. During a topic creation cooldown, `/repair` shows the remaining time. You can still use `/bind` in an existing topic.

`doctor` also shows any active delivery pause, SQLite and WAL file sizes, queue sizes and the age of the oldest pending entries when known. These are aggregate measurements. The check never prunes records or retries messages.

For a report to share, run `node --no-warnings dist/src/cli.js doctor --redact` from the built checkout. It omits paths, session rows and the bot username. Counts and software versions remain visible. Review the report before sharing. Neither a successful bot check nor an empty queue confirms delivery to a particular topic.

If discovery fails, select the installed native executable explicitly:

```sh
npm start -- --codex-bin /absolute/path/to/native/codex
```

On Windows use an absolute path to codex.exe. An existing but invalid fixed or legacy executable is rejected rather than silently replaced. doctor --codex-bin PATH can inspect a replacement without saving any configuration.

Known unanswered host questions now survive later turns and reconnects. Recovery extends only as far back as those known questions require; unrelated older questions are not imported. Very large questions and capacity limits produce terminal notices. Partial question answers are kept privately for up to seven days and restored only when stable identity and question contents match. A rejected native input remains retryable; accepted or uncertain input is not automatically repeated.
## Recovering approval cards

If the Codex response stream breaks and the turn fails, the relay explains the interruption and keeps any partial answer. **Continue** asks Codex to check what finished before doing the remaining work. It starts one new turn in the same conversation only when the failed turn is still the latest and the session is free. The relay never resends your original instruction automatically. If the result of a click is uncertain, check the topic before sending another instruction. A connection failure does not undo earlier changes.

If an approval could not be delivered, use Show approval again on its warning or send `/approvals` inside the session topic. This explicitly restores a live review card; it never approves a command or starts another session. Repeated clicks while delivery is pending do not create another attempt. Previous controls are retired, and a decision already submitted to Codex cannot be rearmed. This works for relay-only sessions without an open terminal.

For file changes, `/approvals` also looks for the exact pending diff. A late or revised patch can refresh the review automatically. Open **Details** for long changes. If the diff is missing, incomplete or larger than the 1 MiB review limit, the relay disables Allow and offers supported rejection controls. If Codex is waiting but has not replayed the request, retry `/approvals` after reconnection or use `/stop` to interrupt the turn.

Use `/approvals` in the session topic to bring back a live MCP request. For confirmations without input fields, the relay shows the server’s full prompt as plain text with **Allow once**, **Decline**, and **Cancel request**. Read the prompt carefully. The server supplies this text and can omit details. The relay never appends raw tool arguments. Railway deployments still require a matching staged-change snapshot from the current turn. The card shows the project, environment and affected resources.

The prompt is sent to your private Telegram chat and stored in the local delivery queue. The relay withholds prompts with recognizable credentials or hidden characters. Filtering cannot detect every secret. Forms requiring input and confirmations that cannot be displayed safely offer only **Decline** and **Cancel request**. Browser flows and identity checks have a status card. `/stop` interrupts the entire waiting turn. While MCP is waiting, ordinary instructions stay in Telegram and get no 👀 reaction. After a reconnect, only a live request from Codex can open a fresh card.

A proven failure before connection retries automatically after three seconds, preserving confirmed parts of a long review. A genuinely unknown send is not replayed automatically; explicit recovery creates a new attempt while preserving the original native request identity. Unsupported native requests still require Codex's own interface.

New result and Current status widgets open HTTPS links explicitly through Telegram's SDK; Telegram links use its in-app method. Existing immutable cards keep their old behavior; Text version remains an alternative.
Since v0.1.22: confirmed Working cards are immediately pinned with notifications disabled and stay pinned after completion. The first upgrade also queues currently active Working/approval/question cards, without pinning the finished archive. Later updates and restarts do not re-pin cards the user has unpinned. Pinning is independent of delivery: proven unsent/rate-limited requests retry; unknown outcomes are not replayed; failures never disable Widgets or stop replies. New final widgets show `Ready` above the answer and retain `Answer ready · project` as their first caption.

### Other screens in Widgets mode

Since v0.1.22: new final replies are also pinned quietly in both Widgets and Classic. Multipart answers pin only their first confirmed message, including table/document-first replies and native text fallback. The first target survives later parts/reconnect; if the first card was unconfirmed, the first confirmed text backup is used. Current status snapshots and Text version copies are not pinned. The pin is low priority, bound to its original owner/session/topic and never repeated after an unknown pin outcome or a manual unpin; cosmetic pin uncertainty does not count as an uncertain reply or block `/clear`. The same service-notice cleanup applies to final replies. Existing final history is not backfilled.

The relay removes its own “pinned a message” service notices for known activity-card receipts. It deletes the service message ID delivered by Telegram, leaving the card and pin intact; manual pins and unrelated messages are preserved. Cleanup retries the same deletion after transient failures or restart, without repeating the pin. Previously consumed updates are not scanned or reconstructed from guessed message IDs.

Approval widgets use tighter heading/code padding and omit redundant line breaks beside block code. Code contents, including intentional blank lines and trailing whitespace, stay intact; native fallback/Text version retains the review's original spacing. Other answer readers keep their paragraph spacing.

Widgets also present command/file/permission approval reviews, native questions, `/limits`, `/status`, `/sessions`, `/new`, `/model`, `/permissions`, `/view`, `/mode` and `/stream`. Native action buttons retain their current meaning and checks; model choices still come from Codex, and Full Access still needs separate confirmation, with its complete warning also visible in the native caption rather than hidden behind local pages. Opening a screen never starts a task or changes native permissions. Questions retain Type an answer and ordinary text input in the topic.

Account limits show validated quota bars and reset details; unavailable values are not treated as zero. `/status` is a timestamped snapshot. Text version provides an authorized native-text copy. The relay and retained local state are required for that action. Review buttons appear only after all required approval parts are confirmed. `/approvals` recovery, restart deduplication and once-only native decisions also apply to widget reviews.

Since v0.1.22: new approvals in both Classic and Widgets use a compact overview with a single Details button. Classic sends native text with formatted code; Widgets uses a themed card. Ordinary commands remain complete; long embedded scripts have a labelled preview. File reviews show proposed files, deletions and moves plus a diff preview of at most six lines, with the complete diff and original request in Details. Multiple-file previews are labelled as the first file; every proposed path remains visible. A missing reason explicitly says `Not provided by Codex.`; the relay does not infer intent from an agent's name. Subagent reviews identify their origin and route to the parent topic. Requested network/filesystem access, outside-project targets and permission duration stay visible. Long reasons are explicitly shortened; unfamiliar security fields retain the full review. Details opens a separate read-only reader, replying to the original card, with Text version available there; it never submits a decision. Repeated opens reuse the saved delivery, including after restart, and uncertain sends are not automatically repeated. Loading details needs the running relay. Existing sent approval cards retain their stored content.

Menus update the existing widget where the state fits its byte budget. If a later menu screen needs more data, it continues in a new native-text message with retired old controls. A definite widget rejection falls back to text; an unknown send is not automatically repeated. Existing queued menus and running turns keep their selected presentation. Classic remains available.

Short captions identify cards in Telegram notifications, search and clients without widget support: `Working · project`, `Answer ready · project` and `Command approval · project`. Captions omit task excerpts and command previews; the current task and approval details stay inside the card. Since v0.1.22: continuation widgets omit the bottom caption; project and Part N/M remain in their top row. Only the first card has a caption, so continuations have no individual text fallback/search label; Text version remains available for the complete content. Tables and files retain their attachment captions. Full Access confirmation retains its complete warning beside the native buttons. The green completion indicator stays inside the card. Task headings use the first nonempty line of the turn's first user request, with Markdown removed and long text shortened to at most 80 characters, without an extra model call or native session rename. Steering within the same turn keeps that heading. Captions do not duplicate the full answer or make all embedded HTML searchable; use Text version when a native text archive is needed. Help, errors, topic recovery, `/clear` notices, files and tables stay in ordinary Telegram formats. Widget HTML is immutable, so existing cards retain their old layout.
