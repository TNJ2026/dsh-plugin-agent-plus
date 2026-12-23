# <img src="assets/icon.png" width="44" alt="" /> Agent Plus for DeepSeek Harness

**English** · [简体中文](README.zh-CN.md)

Agent Plus (`dsh-plugin-agent-plus`) adds long-term memory, reusable skills, and persistent agents to DeepSeek Harness (DSH). You can keep project knowledge separate from personal preferences and delegate work between agents.

[Installation](#installation) · [Quick start](#quick-start) · [Personal Assistant and memory](#personal-assistant-and-memory) · [Managed agents](#managed-agents) · [Kanban](#kanban) · [Scheduled tasks](#scheduled-tasks) · [Skills and tools](#skills-and-tools) · [Training data export and batch runs](#training-data-export-and-batch-runs) · [Settings](#settings)

[Prompt cache monitoring](docs/prompt-cache.zh-CN.md) is off by default. The settings card is hidden. Set `promptCache.mode` to `monitor` in the plugin config or use the settings API to track provider cache usage without additional requests. Legacy refresh configurations are treated as monitoring only.

<details>
<summary>Desktop screenshots</summary>

| [![Agents](assets/screenshots/01-agents.png)](assets/screenshots/01-agents.png) | [![Kanban](assets/screenshots/02-kanban.png)](assets/screenshots/02-kanban.png) |
| --- | --- |
| [![Task delivery](assets/screenshots/03-task-delivery.png)](assets/screenshots/03-task-delivery.png) | [![Personal context](assets/screenshots/04-personal-context.png)](assets/screenshots/04-personal-context.png) |
| [![Memory](assets/screenshots/05-memory.png)](assets/screenshots/05-memory.png) | [![Prompt cache](assets/screenshots/06-prompt-cache.png)](assets/screenshots/06-prompt-cache.png) |

</details>

## Installation

Download the [v0.38.3 installation package](https://github.com/TNJ2026/dsh-plugin-agent-plus/releases/download/v0.38.3/dsh-plugin-agent-plus-0.38.3.tgz). To build from source, follow the [automation build instructions](automation/README.md), then run `npm pack` from the plugin directory.

For maintainers: [GitHub Release packaging and Plugin Market update setup](docs/release.md). The existing release branch remains supported.

For the Web profile, install the local package with the DSH CLI.

```sh
dsh plugin --profile web add ./dsh-plugin-agent-plus-0.38.3.tgz
```

For Desktop, install the same package through the plugin manager or use the CLI bundled with Desktop and specify `--profile desktop`. Reopen the corresponding DSH interface after installation.

**Upgrading from `dsh-personal-context`?** Disable the old plugin first to avoid registering tools and routes twice. If you customized its entry in your profile's `cordis.patch.yml`, change the entry ID to `dsh-plugin-agent-plus`. Your personal files, session preset, storage identifiers, and API paths stay the same.

**Upgrading to 0.16.4?** Personal Chat (个人聊天) is now **Personal Assistant** (个人助手). The preset ID remains `dsh-personal-chat`. Existing sessions and managed agents keep their bindings. The upgrade leaves your default preset unchanged.

Starting with 0.35.0, the Today dashboard and Google settings are in the separate `dsh-plugin-today` package. Install it after upgrading Agent Plus to continue using Today in the same profile. Your existing dashboard data and Google Keychain entry are retained.

## Quick start

| What you want to do | Where to start |
| --- | --- |
| Ask a question or look something up online | Choose DSH's built-in **Chat** (聊天模式) in a new conversation. |
| Use your preferences, saved knowledge, and workspace tools | Choose **Personal Assistant** (个人助手) before sending the first message. |
| Give a recurring job its own role, memory, and primary conversation | Open **Agents → New** (智能体 → 新建) and [create a managed agent](#managed-agents). |

To use Personal Assistant for new conversations by default, open **Settings → Agent presets** (设置 → Agent 预设) and select **Personal Assistant** under **Custom** (自定义).

### Try personal memory

1. Open **Settings → Agent Plus** and enable **Memory search** (记忆检索) and **In-chat memory proposals** (聊天中的记忆提议).
2. In the same settings page, open **Personal Context → User**, add a preference such as “Use metric units,” and save it.
3. Start a **Personal Assistant** (个人助手) chat and send a message. Open **Agent Plus** above the conversation to check the read-only snapshot.
4. To keep a project convention available across chats, ask the assistant to remember it. Check the workspace on the approval card before approving the change.

## Personal Assistant and memory

### Personal context

The Personal Assistant preset automatically adds three sections to the initial system prompt when they contain text. Each has its own editor and file under the current profile.

| Tab | Purpose | File |
| --- | --- | --- |
| Soul | Assistant style and behavior | `personal-context/SOUL.md` |
| User | Your background and preferences | `personal-context/USER.md` |
| Memory | Facts to include in each new chat | `personal-context/MEMORY.md` |

Personal Assistant includes the tools from DSH 0.2.2-rc.5 Standard mode, including web search, page retrieval, file access, terminal commands, and subagents. Availability depends on the model, host permissions, and runtime.

Edit the three files in **Settings → Agent Plus → Personal Context**. Switching tabs preserves drafts. The editors share the height of the longest entry, and **Save** writes only the selected tab.

At first launch, Agent Plus creates missing Markdown files from the old YAML values and keeps the YAML as a backup. Existing Markdown files take precedence. You can edit the files externally and reopen the panel or refocus the window to see changes.

At the first message, the plugin reads the latest files from disk and saves a snapshot under the session ID in DSH storage. For Personal Assistant, nonempty Soul is placed at the beginning of the system prompt, before the DSH identity and preset instructions. User and Memory remain at the end. Existing chats keep their snapshots and move their saved Soul to the beginning on their next model request. After an upgrade, other presets drop any personal context injected by older versions on their next model request.

The read-only **Agent Plus** tab appears above the conversation after the first message, even when DSH hides Trace. When the chat is idle, select **Apply latest context** (应用最新上下文) and confirm to replace just this chat’s snapshot with all three saved values. This sends no message. The next request uses the updated context and may rebuild the prompt cache.

### Memory library

The sidebar’s **Memory → Always loaded** (记忆 → 常驻) view and the **Memory** editor in **Settings → Agent Plus → Personal Context** edit the same always-loaded entries.

Open **Memory** (记忆) in the sidebar. Select **Personal Context** (个人上下文) or an agent, then a global or workspace scope. Search, add, edit, merge, or delete entries. Switch global entries between always-loaded and on-demand modes. Workspace entries remain on demand. Open a source session where available. Select multiple proposals to approve or reject them individually in sequence. Conflicts remain pending.

- **Organize** flags expired entries and low or normal priority pinned entries without a search hit for 30 days. Expiration is a reminder. Priority breaks ties in search relevance. Counts cover automatic recall and results returned by `memory_search`.
- Select 2–100 entries to request semantic analysis. Confirmation sends the selection to the default model and may incur charges. Review proposed merges, conditions and expiry dates before saving.
- **History** keeps the last 20 pre-edit snapshots per scope. Restoring replaces that scope. JSON exports include source excerpts and recall statistics. Keep backups private. Import appends distinct text with fresh IDs and omits history, provenance and counters.

### Profile and workspace scope

| Scope | When to use it | How the assistant recalls it |
| --- | --- | --- |
| Profile | Preferences and facts shared across Personal Assistant sessions in a profile | Up to 2,200 characters of always-loaded Memory enter the initial snapshot. On-demand entries, including legacy entries in `MEMORY.md`, are searchable across the profile. |
| Workspace | Project conventions and lessons, up to 1,200 characters per entry | On-demand search within the same workspace. This is the default for new on-demand entries. |

DSH identifies the workspace from the session's original local directory and resolves directory aliases. Changing a tool's working directory leaves the scope intact. Sessions without a resolvable local directory can only use profile memory.

When memory retrieval is enabled, Personal Assistant and managed agent sessions automatically match their own global on-demand and current workspace memories for every user message, adding up to five relevant matches per message to the turn context. The assistant can use `memory_search` for additional lookups, including IDs, scopes, excerpts, applicability conditions and available sources. Use the ID and scope to replace or delete an entry. Background review has access to profile memory and the current workspace's memory.

Workspace entries live in `personal-context/workspaces/` under the profile. Retrieved entries enter the conversation through automatic recall context or tool results. Editing or deleting them affects future searches. Older plugin versions cannot read stores with pending workspace proposals.

### In-chat memory proposals

In a Personal Assistant session, the model can call `memory` to propose additions, replacements, or deletions in `MEMORY.md`, `USER.md` and `SOUL.md`. Open **Memory approvals** (记忆写入审批) in the conversation’s Agent Plus tab to see the source, target file, and proposed changes. Cards include the user's original words, session and message identifiers, and any conditions for applying a memory.

**Only approved proposals change the files.** Pending proposals survive restarts. Rejecting a proposal removes it. Manual edits save immediately. For managed agents, approved Soul entries supplement the configured role when the context refreshes.

The plugin separates approved entries with a line containing `§`. Tool writes are limited to 2,200 characters for `MEMORY.md` and 1,375 each for `USER.md` and `SOUL.md`. The plugin checks the current file at approval time and asks for confirmation again if the original entry has changed. Entry IDs, sources, and revision summaries are stored in Markdown comments.

### Background memory review

By default, the plugin reviews every 10 successfully completed Personal Assistant turns for durable facts and corrections. It can propose additions or replacements for Soul, User and Memory. It checks the current assistant style, user preferences, always-loaded memory and up to 12 on-demand entries, prioritizing relevant ones to catch duplicates and corrections.

Reviews run in session order. If reading a session fails, the next completed turn resumes the unfinished batch. After three failed model requests, the plugin logs the failure and moves on. A graceful shutdown refunds the interrupted attempt.

If the plugin saves a proposal but stops before adding it to the approval queue, it resumes at startup and checks hourly without another model call or message. It attempts to queue a proposal up to three times over seven days. Recovery checks additions against the latest file and verifies that replacement targets are unchanged. Once queued, proposals stay until you act on them.

These are the defaults in the current profile's `cordis.patch.yml`.

```yaml
- id: dsh-plugin-agent-plus
  config:
    reviewEnabled: true
    reviewBatchTurns: 10
    reviewMaxInputBytes: 65536
    reviewMaxOutputTokens: 1000
    reviewDailyRequestLimit: 12
    reviewCorrectionTrigger: false
```

With `reviewEnabled` off, recovery and manual proposals and approvals remain available. Input limits count UTF-8 bytes in the review prompt and message text. The plugin shortens conversation and memory excerpts as needed. The provider receives the output limit in tokens.

Daily quotas reset at midnight UTC. Each request counts before dispatch, including failed requests. Once the quota resets, the next completed Personal Assistant turn resumes pending work. With `reviewCorrectionTrigger` enabled, two turns with user messages starting with `Correction:`, `纠正：`, or `更正：` trigger an early review. The same approval process applies.

The approvals panel shows 30 days of statistics for the current profile. The acceptance rate covers approved and rejected proposals. The duplicate rate covers validated, processed candidates that matched existing entries or pending proposals. Statistics exclude manual proposals and records from before the upgrade. Token totals include only provider-reported input, cache reads, cache writes, and output. The panel shows how many requests reported usage.

### Search past conversations

Ask “Can you find the backup plan we discussed earlier?” Personal Assistant can use DSH's `session_search` to find previous conversations in the same working directory and inspect the context around a match. The profile's local `session-search.sqlite` index opens on the first query. Results enter the chat as tool output, leaving the initial snapshot intact.

## Managed agents

Open **Agents** (智能体) in the sidebar. Use the Archived filter to restore or delete an agent. All includes unarchived agents. Search matches the agent's name, role and model ID.

1. Select **New** (新建). Optionally start with a research, programming, writing or scheduling template. Pick an emoji or initials. The description identifies the agent in lists and delegation. The separate role prompt guides model behavior. Existing agents retain their previous role text.
2. Keep the default model or expand **Model settings** (模型设置) to [choose a model](#choose-a-model).
3. Select **Create** (创建). Select the agent under **我的智能体** in any workspace's conversation model picker. The workspace and preset belong to the conversation. New managed task conversations use Personal Assistant.

| Detail tab | What you can do |
| --- | --- |
| Basic info (基本信息) | Edit the name, avatar, description, role prompt and model. Enable, disable, duplicate or archive an agent. |
| Tool settings (工具设置) | Restrict tools, skill calls and MCP services, and configure IM delivery destinations. Open the primary session to discover additional tools. |
| Memory (记忆) | Manage global and workspace entries for this agent. |

A duplicate inherits configuration and starts with full CLI native access. Archiving disables the agent and preserves tasks. Restored agents start disabled. Before deleting, archive the agent and pause or move active tasks. Local memory files and historical sessions remain on disk. These sessions cannot continue running.

DSH tool restrictions apply to the agent’s primary and task conversations and its subagents. Skill controls govern the `skill` tool. DSH session access modes, approvals, `deny` and `mcp:*` apply to DSH tool calls, including bridged calls. A terminal available through DSH may still access files when individual file tools are disabled. Use host sandboxing for file isolation.

Codex, Claude Code and Antigravity default to `full` native access for new, duplicated and previously unconfigured agents. Previously saved `restricted` settings continue to apply. To restrict native tools for an agent, turn off **允许 CLI 原生全权限** in its settings and save. Full CLI tools can use the local CLI configuration and act beyond DSH tool switches or bridge approvals. The DSH tool bridge remains available and bridged calls remain subject to session permissions and approvals. The agent’s policy also applies to task and delegation conversations, worktrees and subagents. It is read again for each request. Changing the policy starts a new CLI thread on the next request while keeping the visible DSH conversation. Actions already taken by the CLI still stand.

The agent list shows running and queued conversations and active subagents. Manage schedules in DSH’s **Automation** (自动化任务) page.

### Send to Lark from ordinary chats

In a regular DSH workspace chat, ask your current model to “List the writable Lark chats, distinguishing private and group chats. Do not send anything yet.” You can then ask it to “Send the summary to the authorized Lark group once.”

`agent_im_targets` lists writable Lark bindings in the current DSH profile with their `chatTypes`. `agent_im_send` rechecks authorization at send time. Only a single direct chat can be selected implicitly. Group messages require an explicit destination. Ask the user to clarify ambiguous recipients and check the chat before retrying an unknown receipt.

Selecting a managed agent keeps its own target allowlist in effect. Sending a message in this turn does not subscribe the chat to future board events.

### Agent IM delivery

Enable DSH's native IM service and connect a bot. In **智能体 → 工具设置 → IM 投递**, select authorized chats or enter one `bot ID|chat ID` per line and save. Each agent can authorize up to 20 destinations. Removing a destination, disabling the agent, or disabling the IM sending tool stops further sending. Duplicated agents require fresh authorization.

Within an agent conversation, ask the assistant to discover available destinations with `agent_im_targets` and send the specified message with `agent_im_send`. It can omit the destination when exactly one is authorized. The tools work in primary and task conversations and when the agent is selected in a regular chat. They recheck DSH authorization before sending. Subagents do not inherit the delivery grant. Delivery reports distinguish sent, failed and unknown outcomes.

### Choose a model

The model selector lists the current DSH catalog in a dropdown grouped by provider. If two providers offer the same model, choose the entry under the provider you want. Select **Refresh** (刷新) after changing your DSH model configuration.

The **Reasoning effort** (推理等级) menu appears for models that support it. Switching models clears the previous effort selection. To use the profile's current default again, select **Default model** (默认模型) and save. The panel shows the configured choice separately from the primary conversation's current model when available. Existing task conversations keep their own models.

On Windows, macOS and Linux the plugin checks the DSH process `PATH` and common install locations such as `~/.local/bin`, Homebrew and `%APPDATA%\npm`. Windows supports native `.exe` files and standard npm `.cmd` launchers pointing to local JS or EXE targets. JS targets require `node.exe`. Absolute path overrides take precedence. Invalid overrides hide the corresponding option. Detection does not check login status. Connect to fetch models, and restart Desktop after changing environment variables.

### Codex App Server

1. Install a recent Codex CLI and sign in with ChatGPT using `codex login`. If DSH cannot find the executable, set `DSH_CODEX_BIN` to its absolute path in the DSH host environment and restart DSH.
2. Open **智能体 → 基本信息 → 模型设置 → Codex App Server → 连接 Codex**. Select a model, optionally choose reasoning effort, and save. Generation uses your ChatGPT account. No API key is required.
3. Select the agent under **我的智能体** in the model picker and send a text message. If DSH resets the preset in an existing managed conversation, use the restore button to recover that conversation’s preset. Existing task conversations keep their models. To switch back, select a model under **DSH 原生模型** and save.

Agent Plus launches a local [Codex App Server](https://developers.openai.com/codex/app-server/) over stdio. Each managed conversation gets its own Codex thread with history stored locally by Codex. The plugin sends new text and applicable role, user and memory instructions. Codex may also load workspace instructions. Earlier DSH messages and open Codex Desktop threads are not imported.

Starting with 0.24.0, new Codex threads can discover current session tools and request actions through the experimental dynamic tools API (tested with Codex CLI 0.177.3). DSH validates arguments, checks permissions and handles approvals. The preset, installed services and **工具设置** determine availability. Bridged calls are subject to the session access mode and DSH approvals. Restricted Codex uses a read-only sandbox with network access disabled, disables native shell and other tool features, and verifies the effective sandbox and feature settings, and checks that inherited MCP servers are disabled before sending a turn. Full access uses `danger-full-access` and approval policy `never`, with native tools and local CLI configuration. Both modes retain the DSH dynamic tool bridge.

Set `cliGenerationTimeoutSeconds` in the Agent Plus plugin configuration (default 1800, range 1–65536 seconds). Antigravity limits each print turn and allows ten additional seconds for the result. Claude Code and Codex limit idle waits between responses. Kanban retains its independent overall run deadline.

Agent Plus counts CLI tool requests per turn for Codex, Claude Code and Antigravity. In the plugin configuration, `cliMaxToolCalls` limits execution requests and `cliMaxToolQueries` separately limits catalog and schema queries. Each defaults to 1,024 and accepts integers from 1 to 65,536. Rejected requests count toward their respective limits. A new turn resets both counters.

Review your permissions before use. Tool descriptions, input schemas and text results, including file contents, command output and errors, may be sent to Codex. Attachments and image results are unsupported.

On the first request for a legacy CLI thread without a recorded policy, Agent Plus starts a new thread with the agent’s saved policy. Codex threads predating dynamic tools also start fresh, with the DSH bridge available. Earlier messages remain visible in DSH.

### Claude Code

1. Install the [Claude Code CLI](https://code.claude.com/docs/en/cli-reference) and run `claude auth login`. If necessary, set `DSH_CLAUDE_BIN` to its absolute path before starting DSH.
2. Go to **智能体 → 基本信息 → 模型设置 → Claude Code → 连接 Claude**. Choose a model and an optional effort level, then save. Connecting reads the CLI model list. Generating replies uses the account configured in Claude Code.
3. Select the saved agent in the current conversation’s model picker. Agent Plus keeps the same DSH conversation and resumes a local Claude session for that agent.

Choose **Default** to use the model configured in your CLI. Aliases such as `opus` can resolve to a different model. If your provider rejects an alias, select a supported full model ID.

The plugin uses Claude Code’s streaming interface (tested with 2.1.341) and exposes DSH tools through a private MCP bridge. Restricted mode uses `--safe-mode`, `--strict-mcp-config`, `--tools ""` and `dontAsk` with a DSH-only tool allowlist. Full access uses `--dangerously-skip-permissions` in the session workspace and enables native tools. DSH checks permissions and handles approvals for bridged calls. New text, role instructions, enabled personal context, workspace path, tool schemas and text results may reach the provider configured in Claude Code. Attachments are unsupported.

### Antigravity CLI (agy)

1. Run `agy` to sign in and `agy models` to check your account’s model list. If needed, set `DSH_AGY_BIN` to the absolute path of the executable before starting DSH.
2. Open **智能体 → 基本信息 → 模型设置 → Antigravity → 连接 Antigravity**. Select the model with the desired effort level, then save. The plugin passes the exact CLI model ID.
3. Select the agent in the current chat. Replies use your Antigravity quota. The answer appears once the structured result is complete.

Starting in 0.31.0, Agent Plus writes the role prompt to a private, temporary [custom agent](https://antigravity.google/blog/introducing-custom-agents/) file and selects it with `agy --agent`. Memory and user context travel with each request. The first message after changing the role or native access policy starts a new Antigravity thread. The DSH conversation stays visible, but earlier messages are not copied to the new CLI thread. Changes to memory alone keep the current thread.

Agent Plus validates one complete JSON response before acting. Structured DSH requests go through the DSH tool runner and its approval checks. Agent instructions, enabled context, workspace paths, new messages and tool results are sent to Antigravity and can be saved in its local history. The CLI uses your local account.

Restricted mode runs in a private temporary directory in [headless mode](https://antigravity.google/docs/cli/headless/) with `--sandbox` and `--disable-slash-commands`. The generated custom agent selects only `finish` in its tool allowlist, turns off automatic command execution and disables MCP and customization inheritance. Session settings use `strict` and wildcard deny rules for native file access, commands, URL access and MCP. The adapter checks the effective permission mode, directory, agent, model and conversation before sending text. Antigravity 1.5.32 reports a CLI-wide tool catalog in `init.tools`. The adapter stops the request if the stream reports a native subagent invocation or any native tool use other than `finish`. This cannot undo actions already taken. File edits can still be requested through the DSH bridge. Full access runs in the session workspace with `--dangerously-skip-permissions` and uses the local CLI configuration.

### Conversations and memory

Agents can be used from conversations with different presets. Existing managed conversations keep their workspace and preset. Agent Plus supplies the role and memory through required runtime context for existing managed conversations using the native Chat preset.

Disabling an agent keeps its tasks running unless you choose to pause them. When enabling the agent again, you can resume tasks paused by Agent Plus if their target and revision still match. Running tasks are allowed to finish.

Each agent has its own memory. The Memory tab in agent details lets you edit that agent’s global memory directly in one text field. Separate distinct entries with a line containing `§`. Agent-proposed additions and replacements continue through the approval flow. Use the sidebar Memory page for per-entry settings and workspace memory. Approval cards identify the agent. Approved entries are available through `memory_search`. To refresh the role and always-loaded memory snapshot, choose **Apply role and memory on the next request** (下次请求应用角色与记忆) in the conversation’s **Agent Plus** tab. If you disable an agent, you can still open its primary conversation from the workspace and search approved memory. Re-enable it to submit new proposals.

Delegations run through native DSH subagents. Kanban runs use separate task conversations by default and also support selecting an existing conversation. Agents use their own approved global memory and recall workspace memory for their current workspace. The agent can search its own history with `agent_session_search`.

Memory and conversation searches are scoped to each agent. Agents in the same workspace share file and terminal access. See the [managed agents design notes in Chinese](docs/managed-agents-plan.zh.md).

### Use agents in chat

Agent settings list only CLI backends whose executables DSH can find. Removing a CLI preserves the saved model without switching backends. The chat picker shows native DSH models and **我的智能体** (My agents).

In a regular conversation, open the model picker and select an agent under **我的智能体** (My agents). The agent runs directly in the current conversation. The selected model, reasoning effort, role, memory and tool restrictions apply while that agent is selected. Switch back to a regular model to stop using the agent.

DSH tools and approvals use the **current conversation’s workspace, preset and access mode**. CLI-native tools use the selected agent’s native access policy. Selecting an agent keeps the current directory. Existing primary and task conversations remain available.

Native models can see the current conversation history, including earlier replies from other agents. The plugin adds the selected agent’s role and memory only to its own model requests. Codex, Claude Code and Antigravity each use separate local threads per conversation and agent, accept text only and do not import prior DSH messages or threads from older task conversations.

The agent badge shows the name and conversation type. Click it to open the agent's settings. Once a conversation has messages, hover over its sidebar avatar to see the same details.

To delegate a text task, type `@` at the start of the message, choose an agent from **委派给智能体**, enter the task, and send. The recipient runs as a native DSH subagent of the current conversation, using its configured model, role, memory and tool settings. Follow progress and results in DSH’s native subagent panel.

With delegation enabled, a model that supports DSH tools can delegate directly to enabled agents in an ordinary workspace chat. For example, ask “Have the Claude agent review this change.” A regular model can check only delegations started in the current conversation. You can also use a manual `@` mention or select a managed agent in the model picker.

### Native subagents and web search

When using DSH’s native `subagent` tool directly, Codex, Claude Code and Antigravity agents can use DSH’s `subagent` tool. With the default inherited model, each child runs in a separate CLI thread in the same workspace and inherits the parent’s role and DSH bridge restrictions. The plugin does not inject the parent’s user profile or memory into the child. Disabling the owner or invalidating the parent binding stops further CLI calls.

The web search toggle under **Tool settings** controls access. If search is unavailable, the panel identifies the affected conversation types. Check the provider and credentials in DSH’s web search settings. DSH 0.3.0-rc.1 defaults to `deepseek-search-api` for external CLI routes. Signing in to a CLI alone does not configure search. The `web_fetch` tool works independently.

### Delegate work between agents

Agents can delegate to each other without configuring permissions. Earlier recipient lists no longer apply. Sending a task starts a native child of the originating conversation. The target does not need to have a primary conversation.

The model can list available targets with `agent_delegation_targets`, submit a task with `agent_delegate`, and check progress with `agent_delegation_status`.

DSH manages native child execution and result delivery. Agent Plus retains delegation records and request identifiers, and checks durable session events when the outcome is uncertain.

When DSH’s subagent depth limit permits, an agent may delegate subtasks to a third agent. The same task cannot return to an earlier agent in the chain. The target can search its own memory and propose memory changes for approval.

### Companion plugins

Agent Plus provides the `agentPlusAgents` Cordis service for other plugins. `list()` and `get(id)` return each agent's ID, name, enabled state and primary conversation. `ownerOf(sessionId)` returns the agent bound to a primary or task conversation, and returns nothing for ordinary chats and native subagents. `openAuxiliary(agentId, operationId, workspaceId)` creates a task conversation with the Personal Assistant preset in the selected workspace, or returns the existing conversation for the same operation ID. The service never exposes memory, drafts or prompts.

## Kanban

Enabling Kanban makes the bundled skill available to the model and adds `/kanban`. For example, “`/kanban` Create an acceptance board. Have Claude review the logic, Codex run tests and Antigravity check interactions in parallel. Once all three finish, have Claude summarize their findings for human approval.” Disabling Kanban removes the skill.

Turn on **Kanban (看板)** under **Settings → Agent Plus → Collaboration and messaging**. Open the board from the sidebar to create tasks, assign agents and link dependencies. Move a task to Ready manually once its parents are complete. You can add comments, block or unblock work, record a completion summary, archive tasks and review their history. Delete a task from its detail panel to remove its card, comments, history and dependency links. Stop any active task or linked review and complete pending execution verification before deleting.

**Automatic dispatch (自动派发)** is off by default. Assigned tasks move to Ready automatically once their dependencies are met, including existing tasks. Move unassigned tasks manually. The dispatcher checks dependencies every 30 seconds and runs one task per assignee at a time by default. Its agent can complete the task, block it or submit a summary for approval with `kanban_request_review`. Feedback on a returned task goes into the next attempt. Turning off automatic dispatch lets delivered attempts finish.

When creating or editing a task, choose an execution workspace separately from its assignee. The same managed agent can work on tasks in different workspaces. Choose the execution session mode:

- **Reuse the last session (复用上次执行会话, default).** The first attempt opens a session. Retries, unblocked tasks and revisions after review continue in the same task’s last session once it is idle. A changed assignee or workspace, a deleted or archived session, or an independent Git worktree requires a new session.
- **New session every time (每次新建会话).** Each attempt opens a separate session using the Personal Assistant preset for managed agents. **默认 Agent** uses the host’s default preset and model.
- **Existing session (使用已有会话).** Select a conversation in the execution workspace that matches the assignee. The task uses its existing history, directory, preset and model. Dispatch waits until the conversation is idle and runs tasks in that conversation one at a time. A separate Git worktree requires a new session.
- **Reuse another task’s session (复用其他任务的会话).** Select a source task on the same board with the same assignee and workspace, even before dispatch. It becomes a dependency. Once its execution completes and settles, the next task uses that session. Chain tasks in order; an unavailable source session blocks the continuation.

Unassigned tasks stay manual. Older tasks keep their workspace and explicit bindings. Tasks without a binding default to reusing their last session.

By default two consecutive failures or a one-hour timeout block the task. Open task details to stop a run or inspect its session. Stopping archives a newly created task session. For an existing conversation, stopping retracts the task’s queued message or cancels its active turn while retaining the conversation. File changes and other side effects can still occur until the stop is confirmed. Before clearing a verification flag, confirm the old run has stopped, the message cannot run again and any submitted result is usable. Downstream tasks wait for settlement and verification. Tune the interval, concurrency, timeouts, failure limit and prompt length in `cordis.patch.yml`.

Ordinary DSH chats can call `kanban_create_board` and pass the returned `board.id` as `boardId` to task tools. Use `kanban_list` for boards, revisions, workspaces and agents. Use `kanban_rename_board` to rename and `kanban_archive_board` with a boolean `archived` to archive or restore. Tools cannot enable global auto-dispatch.

Ordinary chats and enabled managed agents can create tasks (`kanban_create`), inspect them (`kanban_show`), edit or reassign them (`kanban_update`), comment (`kanban_comment`), manage dependencies (`kanban_link`, `kanban_unlink`) and read attachments or artifacts in chunks (`kanban_download`). Ordinary chats can also list reusable conversations (`kanban_execution_sessions`), change non-review states (`kanban_transition`) and retry cleanup (`kanban_retry_cleanup`). Supply the latest `revision` where required, using the child revision for unlinking. Use `kanban_stop` for active runs and `kanban_retry` for blocked tasks or active runs. For active runs pass the current `runId`. Dispatch waits for confirmed settlement. Execution agents can stop or retry only their own current run. Native subagents do not receive Kanban tools.

**Humans confirm deletions and approve reviews.** In ordinary chat, `kanban_delete_board` and `kanban_delete` only display a request on the target board. Open board management or task details and confirm there. Requests expire after 15 minutes, a target revision change or plugin restart. Set `requireHumanReview: true` on creation or via `kanban_update` to prevent direct agent completion via `kanban_complete`. The executing agent should submit a candidate via `kanban_request_review` or report a blocker via `kanban_block`. Ordinary chats can also submit a candidate with the latest revision for an idle task whose dependencies are satisfied. A `reviewer` provides a separate opinion and cannot approve the original task.

For `kanban_create`, omit `assignee` for manual work, pass an enabled managed agent ID from `kanban_list`, or use `default` for the current session's workspace. Specify `workspaceId` from `kanban_list` when needed; otherwise the task uses the originating conversation’s workspace. The default agent requires a verified workspace binding. Set `freshSession: true` in `kanban_create` or `kanban_update` for a new session on every attempt. Set it to `false` to restore automatic reuse. Pass `executionSessionId` to select an existing session, or use `current` for the originating session. Pass `executionSourceTaskId` with the preceding task’s ID to share a conversation before it exists. For example, “Create analysis, implementation and verification tasks. Create a new conversation for the first task, then reuse the preceding task’s conversation for each following task.” Eligible assigned tasks can start automatically when dispatch is enabled.

Kanban defaults to off in new profiles. Disable the standalone `dsh-plugin-kanban` before upgrading to avoid duplicate tools and concurrent writes. The built-in board reuses the profile's `dsh_plugin_kanban` storage domain and honors the standalone switch until you save a Kanban preference in Agent Plus. Turning off Kanban keeps the data.

The default prompt limit is 64,000 characters per dispatch. `kanban_show` returns up to 30 comments. Pass `nextBefore` as `before` to read older pages. Dispatch prioritizes the latest return feedback and checks the model window again before sending. It estimates input conservatively using UTF-8 bytes, accounting for system instructions, tools, conversation history and reply space. When the model has no declared window, only `kanbanPromptMaxChars` applies and the run records the window as unchecked.

### Board options

Choose **管理看板** beside the board selector to rename, archive, restore or delete the current board. Archived boards appear under **已归档看板**. Archiving pauses task creation and automatic dispatch while existing runs continue. Restoring a board resumes dispatch for eligible tasks.

To confirm deletion, type the current board name. This permanently removes all tasks (including archived tasks), dependencies, comments, notifications and board history. Execution sessions, workspace files, ownership records and operation receipts remain. The default board cannot be deleted. Active runs, unsettled reviews and pending verification must be resolved before deletion.

Create and switch boards in the board header. Existing tasks belong to the default board. Outside a run, managed sessions can choose a board from `kanban_list`’s `boards` and pass `boardId` to tools. Omitting it selects the default board. Active runs stay on their original board across restarts. Dependencies cannot cross boards. Boards share per-agent capacity, credentials and filesystem access.

- **Git worktrees.** Select a worktree when creating a task. DSH starts each attempt on a separate branch from the assignee's repository HEAD. Uncommitted changes stay behind. Normal completion keeps the branch and directory. Task details show both. Archiving the execution session, including during a stop, follows DSH's retention policy. The option requires the DSH worktree service. Setup failure blocks the task.
- **Files.** Upload up to four attachments of 2 MiB each when creating a task. The dispatch prompt includes their paths. The `artifacts` argument to `kanban_complete` accepts up to 12 relative file paths inside the workspace or run worktree, up to 32 MiB total. Copies live in the profile's `personal-context/kanban-files` directory and can be downloaded from task details. Symlinks and paths outside the workspace are rejected.
- **Agent review.** Choose a reviewer to create an independent task for each submission. Its summary becomes a comment on the matching submission. Late feedback stays on the review task. Users decide whether to approve or return the work.
- **IM notifications.** Choose an authorized DSH chat under **Manage board → Default notification target** (管理看板 → 默认通知目标) and save. Only new tasks inherit the setting. In **消息通知**, select a different chat or choose **不通知**. Completion, blocking and review requests send the task title, status and ID. Delivery rechecks permissions and avoids retrying an uncertain receipt.
- **Agent notification settings.** Pass an `id` from `kanban_list`’s `notificationTargets` as `notifyTarget` in `kanban_create`. Managed agents can select only their own authorized targets. Pass `null` to opt out or omit the field to inherit the board default. Without a board default, verified private chat requests can still notify the originating chat when **看板私聊通知** is enabled.

## Scheduled tasks

In DSH 0.3.0-rc.4, select an existing task in Automation and open **消息投递** to view the current execution location and configure an optional IM, local file or macOS notification destination for an existing task. Native tasks still run in DSH conversations. See [delivery options](docs/automation.md).

On DSH 0.3.0-alpha.1 and 0.3.0-rc.1, Agent Plus uses the native scheduler and the same IM routes configured for the profile. Only new deliveries observed while the bridge is running are eligible. A single task must match its saved prompt and finish within an hour. Mixed turns, multi-task batches and edited inputs are skipped. Results are limited to 8,000 characters. Disabled or uncertain deliveries are never automatically replayed. The script runner and enhanced scheduling UI remain exclusive to 0.2.3-alpha.4.

On **DSH 0.2.3-alpha.4**, the existing schedule page gains run status, results, and links. You can configure approved Bash scripts that run without a model and send conversation task results to IM. See [scheduled task runs](docs/automation.md) for configuration.

## Skills and tools

### Save a verified workflow

Send `/learn` and describe the workflow. The assistant shows the full draft or diff and the destination path before asking for approval. Skills default to the current project. Choose personal scope explicitly to make a skill available across projects.

### Background skill generation

When enabled, the plugin reviews a successfully completed Personal Assistant turn after at least five tool calls by default. It can propose one new skill or a full revision of an editable project or personal skill per turn.

Open **Skill approvals** (技能审批) in the conversation’s Agent Plus tab to inspect the name, description, rationale, source session, original user message, and full content. Choose where to save a new skill.

| Destination | Default path |
| --- | --- |
| Project | `<project-root>/.dsh/skills/<name>/SKILL.md`, under the nearest enclosing Git repository |
| Personal | `~/.dsh/skills/<name>/SKILL.md` |

Sessions without a local workspace can save only personal skills. Files are written after approval. New skills never overwrite an existing file. For revisions, the plugin records the file version before contacting the model and checks it again at queue time and approval. If the file changed, reject the proposal and wait for a fresh one.

The reviewer uses the current workspace's skill catalog. It counts new proposals with existing names as duplicates and skips revisions to built-in, runtime, and custom-directory skills. Each eligible turn is reviewed once. Failed model calls retry on the next completed turn, up to three attempts per source turn.

Background suggestions are off by default. Enable them in **Settings → Agent Plus** or use the following example in `cordis.patch.yml`.

```yaml
- id: dsh-plugin-agent-plus
  config:
    skillReviewEnabled: true
    skillReviewMinToolCalls: 5
    skillReviewDailyRequestLimit: 4
    skillReviewMaxInputBytes: 65536
    skillReviewMaxOutputTokens: 2000
    personalSkillDir: ''
```

Skill review uses the session's model. It has its own quota and statistics, measured the same way as memory review. An empty `personalSkillDir` resolves to `$DSH_HOME/skills` or `~/.dsh/skills`. If DSH's `skill-filesystem` uses a custom `dshHome`, point this setting to the corresponding skills directory so new sessions discover saved skills.

### On-demand tool loading

Set the profile default in **Settings → Agent Plus**. Personal Assistant and managed agent conversations keep the per-session control in **Agent Plus**. Ordinary chats and other presets have no separate tool panel.

- **Follow global** (跟随全局) applies the profile setting only to sessions using the Personal Assistant preset. Other presets default to off (默认（关闭）) and retain any saved session overrides.
- **On** (开启) shows a short catalog of matching tools, by default `mcp__*`. The model searches by name or capability with `tool_search`. Matches become callable on the next step.
- **Off** (关闭) declares all tools available to the session.

Changes apply on the next turn. Explicit choices survive restarts until you restore the session default. Tool permissions stay unchanged. This feature requires DSH 0.2.3-alpha.4 or later. Sessions using programmatic tool calling or a custom tool registry keep their existing behavior.

Local spawn children inherit the parent's effective loading policy, with an independent initially loaded tool set. Forks restore the tools and policy recorded at the inherited conversation boundary, preserving `tool_search`, the catalog and visible definitions when the child has the same tool permissions. Later searches append definitions through DSH's tool history without changing the parent or sibling sessions. The inherited policy survives resume; the host's current scope determines which tools the child can access.

Open **Settings → Agent Plus → Skills and tools → Manage tool loading** (管理工具加载方式). Search by plugin, tool name or description. Select a group or all matching rows to apply a change in bulk, or use a tool's dropdown. Changing the search clears the selection. Each tool can be always loaded, loaded on demand, or reset to the YAML default. Changes are saved by exact tool name for this profile and apply to ordinary sessions with on-demand loading enabled from their next turn. Child sessions retain their inherited rules. Only configurable tools appear in the list. These tools stay resident whenever the session has access, even with wildcard patterns or earlier overrides — `ask_user_question`, `todo_write`, `exit_plan_mode`, `read`, `glob`, `grep`, `bash`, `edit`, `write`. The list uses the host registry, groups MCP tools by server and falls back to known names or Other when plugin metadata is missing.

These are the defaults in `cordis.patch.yml`.

```yaml
- id: dsh-plugin-agent-plus
  config:
    toolSearchEnabled: false
    toolSearchTools: ['mcp__*']
    toolSearchDisclosure: summary
    toolSearchMaxResults: 5
    toolSearchSummaryMaxLength: 120
```

- `toolSearchEnabled` supplies the initial value until you save a choice in the UI.
- `toolSearchTools` accepts tool name patterns. An asterisk matches any sequence of characters.
- `toolSearchDisclosure` controls the catalog. Use `summary` for names and descriptions, `name` for names alone, or `none` for search-only discovery.
- `toolSearchMaxResults` caps the number of tools added per search. `toolSearchSummaryMaxLength` limits each description in characters.

Each search adds a model round trip. New tools are appended to the list, keeping the system prompt and earlier request prefix stable for caching. Tool-specific instructions can still appear in the prompt before discovery. Sessions with Programmatic Tool Calling (PTC) keep the full tool list and log the reason.

## Training data export and batch runs

Convert a DSH Session ZIP or log to JSONL using the offline CLI. Give the exported trace to an agent to analyze a failure, or prepare examples for fine-tuning.

- **Request traces (`trace`)** preserve model requests, tool calls, and outputs for debugging and regression tests.
- **Supervised fine-tuning examples (`sft`)** use the assistant’s final output as the training target. Select high-quality examples before fine-tuning.

SDK batch runs can also save compressed datasets. [Training export and batch run guide](docs/training.md)

## Settings

Open **Settings → Agent Plus** or the Agent Plus details page in the plugin list. Switches save automatically to the current profile and take effect without a restart. Turning a feature off preserves files, pending proposals, and delegation history.

| Group | Controls | What changes |
| --- | --- | --- |
| [Memory and review](#personal-assistant-and-memory) | Memory search, in-chat proposals, background review, early review after corrections | Memory search works independently of the Memory snapshot. |
| [Skills and tools](#skills-and-tools) | Manual learning with `/learn`, background skill generation, on-demand tool loading | Choose how the assistant learns workflows and discovers tools. |
| Collaboration and messaging | Kanban, Kanban direct-message notifications, automatic dispatch, agent delegation, scheduled IM delivery | Submitted delegations can still return results. Scheduled tasks continue to run when IM delivery is off. On supported hosts, you can retry failed deliveries after turning it back on. |

Turning off background review stops new requests. Requests already in progress can finish, and manual approvals remain available. When you turn review back on, it starts with new turns. Scheduled IM delivery requires an authorized bot and a configured task destination.

Switches are stored in `personal-context/agent-plus.json` under the current profile. On-demand tool loading stores the profile default and session overrides separately. Saved choices override YAML defaults. Configure request limits and tool patterns in `cordis.patch.yml`.
