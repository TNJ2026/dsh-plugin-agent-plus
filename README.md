# Agent Plus for DeepSeek Harness

**English** · [简体中文](README.zh-CN.md)

Agent Plus (`dsh-plugin-agent-plus`) adds long-term memory, reusable skills, and persistent agents to DeepSeek Harness (DSH). You can keep project knowledge separate from personal preferences, delegate work between agents, and reach an agent through a private message.

[Installation](#installation) · [Settings](#settings) · [Memory](#long-term-memory) · [Agents](#managed-agents) · [Skills](#skills) · [Automation](#scheduled-tasks)

## Installation

Use a packaged release or follow the [build instructions](automation/README.md) to assemble the automation runtime and run `npm pack` from the plugin directory.

For the Web profile, install the local package with the DSH CLI.

```sh
dsh plugin --profile web add ./dsh-plugin-agent-plus-0.16.1.tgz
```

For Desktop, install the same package through the plugin manager or use the CLI bundled with Desktop and specify `--profile desktop`. Reopen the corresponding DSH interface after installation.

**Upgrading from `dsh-personal-context`?** Disable the old plugin first to avoid registering tools and routes twice. If you customized its entry in your profile's `cordis.patch.yml`, change the entry ID to `dsh-plugin-agent-plus`. Your personal files, session preset, storage identifiers, and API paths stay the same.

## Quick start

1. Open **Settings → Agent Plus** to choose which features to enable. The Chinese labels below match the plugin interface.
2. Start a **Personal Chat** (个人聊天) and send a message. Open **Personal Context** (个人上下文) in the tabs above the conversation.
3. Add a preference to **User**, such as “Use metric units,” and save it. Start another Personal Chat to see the change. Each chat takes a snapshot when you send its first message.
4. To keep a project convention available across chats, ask the assistant to remember it. Check the workspace on the approval card before approving the change.

## Settings

Open **Settings → Agent Plus** or the Agent Plus details page in the plugin list. Switches save automatically to the current profile and take effect without a restart. Turning a feature off preserves files, pending proposals, chat bindings, and delegation permissions.

| Group | Controls | What changes |
| --- | --- | --- |
| New Personal Chats | Memory, Soul, User | Changes apply when a chat takes its first snapshot. Existing snapshots and managed agent settings stay intact. |
| Memory and review | Memory search, in-chat proposals, background review, early review after corrections | Memory search works independently of the Memory snapshot. |
| Skills and tools | Manual learning with `/learn`, background skill suggestions, on-demand tool loading | Choose how the assistant learns workflows and discovers tools. |
| Collaboration and messaging | Agent delegation, private IM chats, scheduled IM delivery | Submitted delegations can still return results. Scheduled tasks continue to run when IM delivery is off. On supported hosts, you can retry failed deliveries after turning it back on. |
| Data export | Web training data export | The offline CLI remains available. |

Turning off background review stops new requests. Requests already in progress can finish, and manual approvals remain available. When you turn review back on, it starts with new turns. Enabling IM features still requires you to authorize a bot, pair a private chat, or configure a task destination as appropriate.

Switches are stored in `personal-context/agent-plus.json` under the current profile. On-demand tool loading uses its existing store and stays in sync with the Personal Context panel. Saved choices override YAML defaults. Configure request limits and tool patterns in `cordis.patch.yml`.

## Personal context

The Personal Chat preset adds three sections to the system prompt. Each has its own editor and file under the current profile.

| Tab | Purpose | File |
| --- | --- | --- |
| Soul | Assistant style and behavior | `personal-context/SOUL.md` |
| User | Your background and preferences | `personal-context/USER.md` |
| Memory | Facts to include in each new chat | `personal-context/MEMORY.md` |

Personal Chat includes the tools from DSH 0.2.2-rc.5 Standard mode, including web search, page retrieval, file access, terminal commands, and subagents. Availability depends on the model, host permissions, and runtime.

The **Personal Context** tab appears after **Trace** (轨迹) and remains available if DSH hides Trace. In a blank conversation, the tab bar appears after the first message. Switching tabs preserves drafts. The editors share the height of the longest entry, and **Save** writes only the selected tab.

At first launch, Agent Plus creates missing Markdown files from the old YAML values and keeps the YAML as a backup. Existing Markdown files take precedence. You can edit the files externally and reopen the panel or refocus the window to see changes.

At the first message, the plugin reads the latest files from disk and saves a snapshot under the session ID in DSH storage. It appends nonempty sections in Soul, User, Memory order. Existing chats keep their snapshots. After an upgrade, other presets drop any personal context injected by older versions on their next model request.

## Long-term memory

In Personal Chat, the assistant can call `memory` to propose additions, replacements, or deletions in `MEMORY.md` and `USER.md`. Open **Memory approvals** (记忆写入审批) in Personal Context to see the source, target file, and proposed changes. Cards include the user's original words, session and message identifiers, and any conditions for applying a memory.

**Only approved proposals change the files.** Pending proposals survive restarts. Rejecting a proposal removes it. Manual edits save immediately, and you control `SOUL.md` directly.

The plugin separates approved entries with a line containing `§`. Tool writes are limited to 2,200 characters for `MEMORY.md` and 1,375 for `USER.md`. The plugin checks the current file at approval time and asks for confirmation again if the original entry has changed. Entry IDs, sources, and revision summaries are stored in Markdown comments.

### Profile and workspace scope

| Scope | When to use it | How the assistant recalls it |
| --- | --- | --- |
| Profile | Preferences and facts shared across Personal Chats in a profile | Up to 2,200 characters of always-loaded Memory enter the initial snapshot. On-demand entries, including legacy entries in `MEMORY.md`, are searchable across the profile. |
| Workspace | Project conventions and lessons, up to 1,200 characters per entry | On-demand search within the same workspace. This is the default for new on-demand entries. |

DSH identifies the workspace from the session's original local directory and resolves directory aliases. Changing a tool's working directory leaves the scope intact. Sessions without a resolvable local directory can only use profile memory.

Ask the assistant to use `memory_search` in another chat in the same workspace. A search returns up to five matches with IDs, scopes, excerpts, applicability conditions, and available sources. Use the ID and scope to replace or delete an entry. Background review has access to profile memory and the current workspace's memory.

Workspace entries live in `personal-context/workspaces/` under the profile. They enter the conversation as tool results when retrieved. Editing or deleting them affects future searches. The Memory editor shows always-loaded entries. Use chat to find and change on-demand entries. Older plugin versions cannot read stores with pending workspace proposals.

### Background memory review

By default, the plugin reviews every 10 successfully completed Personal Chat turns for durable facts and corrections. It checks always-loaded memory and up to 12 on-demand entries, prioritizing relevant ones to catch duplicates and corrections.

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

Daily quotas reset at midnight UTC. Each request counts before dispatch, including failed requests. Once the quota resets, the next completed Personal Chat turn resumes pending work. With `reviewCorrectionTrigger` enabled, two turns with user messages starting with `Correction:`, `纠正：`, or `更正：` trigger an early review. The same approval process applies.

The approvals panel shows 30 days of statistics for the current profile. The acceptance rate covers approved and rejected proposals. The duplicate rate covers validated, processed candidates that matched existing entries or pending proposals. Statistics exclude manual proposals and records from before the upgrade. Token totals include only provider-reported input, cache reads, cache writes, and output. The panel shows how many requests reported usage.

### Search past conversations

Ask “Can you find the backup plan we discussed earlier?” Personal Chat can use DSH's `session_search` to find previous conversations in the same working directory and inspect the context around a match. The profile's local `session-search.sqlite` index opens on the first query. Results enter the chat as tool output, leaving the initial snapshot intact.

## Managed agents

Open **Agents** (智能体) in the sidebar. Select an existing workspace, enter a name and role, and optionally specify a configured provider ID and model ID. Save and open the agent's primary conversation. The panel returns you to that conversation each time.

- **Models.** The panel shows the configured model and the primary conversation's current model separately. Clear the custom fields or select **Restore default model** and save to apply the profile's current default. Auxiliary conversations keep their own models.
- **Memory.** Each agent has its own memory. Approval cards identify the agent. Approved entries are available through `memory_search`. To refresh the role and always-loaded memory snapshot, choose **Apply role and memory on the next request** in the agent panel or Personal Context.
- **Tasks.** Create a one-time or recurring task from the panel. Results go to the primary conversation. Task details show results and delivery status. Use the host task manager to edit or pause tasks.
- **Disabled agents.** You can still open the primary conversation from the workspace and search approved memory. Re-enable the agent to submit new proposals.

You can choose an available preset when creating an agent. Create auxiliary conversations or attach an unused, unforked conversation in the same workspace with the same preset. Auxiliary conversations share the agent's approved memory. The agent can search its own history with `agent_session_search`.

Replacing the primary conversation creates a new one and keeps the previous one as an auxiliary conversation. Tasks continue to target the old conversation until you move them individually from its panel. Past runs still link to their original conversations.

Memory and conversation searches are scoped to each agent. Agents in the same workspace share file and terminal access. See the [managed agents design notes in Chinese](docs/managed-agents-plan.zh.md).

### Delegate work between agents

1. On the receiving agent, open **Agent delegation → Permissions** and allow incoming tasks.
2. On the sending agent, select the recipient in its permissions and save.
3. Once both primary conversations are ready, enter a task in the sender's panel and send it.

The model can list authorized targets with `agent_delegation_targets`, submit a task with `agent_delegate`, and check progress with `agent_delegation_status`.

The panel shows the request ID, execution turn, task status, and return status. A final reply attributable to the task goes back to the originating conversation. Only the status returns if the queued task was edited, other input was mixed in, or execution failed. For uncertain delivery or acknowledgment, the plugin checks again after intervals of 1, 2, 4, 8, 16, and 32 seconds. **Check again** inspects the conversation history without resending the message.

Delegation is limited to one hop. Turns that receive tasks or results cannot submit memory proposals and are excluded from memory and skill review. Delegated messages are excluded from user quotations.

### Use an agent through private messages

Enable an IM plugin compatible with your DSH version. Configure a private bot chat that allows the sender and supports replies. In the agent's primary conversation, open **Agent → Private IM** (智能体 → IM 私聊入口). Generate a pairing code and send the complete `/agent.bind …` command to the bot within 10 minutes.

Each private chat pairs with one agent and each agent with one private chat. A chat already managed by an IM session cannot be paired.

After pairing, ordinary text messages of up to 6,000 characters enter the agent's current primary conversation. When the plugin can attribute a final answer to the message, it replies to that message in the private chat. Editing a queued message on Desktop keeps the reply in DSH. The panel shows the latest ten processing statuses, links to the execution conversations, and an option to unpair. Check the original chat if the platform does not confirm delivery. The plugin avoids automatic resends.

## Skills

### Save a verified workflow

Send `/learn` and describe the workflow. The assistant shows the full draft or diff and the destination path before asking for approval. Skills default to the current project. Choose personal scope explicitly to make a skill available across projects.

### Background skill suggestions

When enabled, the plugin reviews a successfully completed Personal Chat turn after at least five tool calls by default. It can propose one new skill or a full revision of an editable project or personal skill per turn.

Open **Skill suggestions** (技能提议) in Personal Context to inspect the name, description, rationale, source session, original user message, and full content. Choose where to save a new skill.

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

## On-demand tool loading

With many MCP servers, sending every tool definition on each request can consume a large part of the context window. Enable **On-demand tool loading** (工具按需加载) to give new Personal Chats a short catalog of matching tools. By default, this includes the names and one-line summaries of tools matching `mcp__*`.

The model calls `tool_search` by name or purpose. Matching tools become available on the next step and stay available for the session. The conversation records the discovery. Calls to tools that have yet to be loaded are rejected.

This option requires DSH 0.2.3-alpha.4 or later within the supported versions. Earlier hosts declare all tools and disable the switch. Each Personal Chat locks its setting on first use, including across restarts and restores. Sessions that predate this feature keep the full tool list.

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

## Scheduled tasks

On **DSH 0.2.3-alpha.4**, the existing schedule page gains run status, results, and links. You can configure approved Bash scripts that run without a model and send conversation task results to IM. Other versions, including **0.3.0-alpha.1**, use DSH's built-in scheduler. See [scheduled task runs](docs/automation.md) for configuration.

## Training data export and batch runs

Export saved conversations as supervised fine-tuning (SFT) examples or native model request traces. You can also run prompts in batches through the SDK and save compressed datasets. See [training exports and SDK batches](docs/training.md).

For a comparison of cross-session memory, skills, and scheduling, see [DSH and Hermes Agent](docs/hermes-agent-comparison.md).
