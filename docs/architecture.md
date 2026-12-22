# Architecture

## 1. Packages

```text
┌────────────────────────────────────────────┐
│ 1  main.ts · cli.ts                        │
├────────────────────────────────────────────┤
│ 2  web/                                    │
├────────────────────────────────────────────┤
│ 3  agent/                                  │
├────────────────────────────────────────────┤
│ 4  extensions/                             │
├────────────────────────────────────────────┤
│ 5  transport/                              │
├────────────────────────────────────────────┤
│ 6  config/                                 │
└────────────────────────────────────────────┘
         Imports go downward only.
```

### Notes

These are folders under `src/`, not separate npm packages.
The root `main.ts` and `cli.ts` files form one host package.
Lower layer numbers may import higher ones. Different packages in the same layer
cannot import each other; imports within a package are allowed.

| Layer | Package | Responsibility |
|---|---|---|
| 1 | `main.ts`, `cli.ts` | Startup, wiring and installation. |
| 2 | `web/` | HTTP API; read-only pages for chat history and live state. |
| 3 | `agent/` | Harness, models, chat mapping, commands, delivery, prompt, `/run`, native background scheduling and maintenance. |
| 4 | `extensions/` | Built-in native tools and loading of trusted workspace business extensions. |
| 5 | `transport/` | Poll chat.db, archive attachments, send text and files through Messages.app. No agent logic. |
| 6 | `config/` | Settings, environment variables and chat allowlist. |

Enforcement: `test/architecture.test.ts`. Rationale: [ADRs](adr/).

Personal tool and task code lives under `WORKING_DIR/extensions/<name>/index.ts` with
its own `config.json`. Startup and `/reload` scan direct child directories. Native
CommonJS module factories (`module.exports`) receive the pinned Durable primitives;
the loader never scans skills or attachments, installs dependencies or adapts SDK
extensions. Source and configuration reload without interrupting current calls.
Failed reloads retain old definitions and schedule configuration. Removed task
code stays in memory for calls that can still admit children; missing required
code fails explicitly on restart. The assistant's `reload_extensions` tool uses
the same service owner. See [workspace extensions](workspace-extensions.md).

The built-in native `browser` extension wraps the pinned pi-browser CLI with
host-derived conversation scopes. Browser children get private HOME/cache,
profile/output and cwd; other coding tools are unchanged. The host owns scoped
stop/reset/shutdown/restart cleanup, while Durable owns invocation state and
unsafe replay policy. Read-only contexts do not offer the tool. This is not an
OS sandbox; see [browser operations and retention](browser.md).

The model is offered a fixed core of tools plus any names in `settings.json`
`offeredTools`; every other built-in or workspace tool is deferred and loaded
on demand with Durable's `tool_search`, the same in every conversation. The core includes Durable's `codemode` (`extensions/codemode.ts`):
the model writes a script that calls the conversation's tools in a QuickJS
sandbox and only the script's output enters the context; `models.*` is off, so
scripts cannot start model calls, and the prompt section summarizes how scripts
call offered and deferred tools without repeating offered tool schemas.

`/run <duration>` (ADR 0008) treats the duration as time to use: after the
stated task is done the run keeps verifying and improving within its scope
until the deadline, and `end_run` ends it early only when blocked, when the
user is needed or when nothing in scope remains.


### Interrupted chat replies

Ordinary input admission arms one conversation-owned `imessage.model-retry`
background task in the same commit. Only a matching transient assistant failure
after native retries qualifies. A sleeping checkpoint wakes five minutes after
failure, bounded by 24 hours from the oldest unresolved input. A wake checks
ownership, the latest submission, the failure and chat availability before
admitting a native `continue` together with its checkpoint. New messages keep
native steer and draft reconciliation. A later answer, `/stop` or `/new`
withdraws the continuation. No historical submission starts a task.

The continuation uses the original transcript and tool results. A tool hook
blocks identical calls from the interrupted work. The first failed long retry
can send a one-shot delay notice. Expiry uses a single delivery receipt.
These deadlines govern admission, so an in-flight generation can finish.
Schedules, forks, passive writes and background conversations never arm it.

### Native schedules

`agent/scheduling.ts` registers an extension with native task definitions. A
job's dedicated conversation owns a background scheduler, whose checkpoint saves
the next deadline. Each occurrence is a child execution task delegating to an
extension's native business task; terminal receipts supply Web history, not a
parallel UI log. The framework owns daily/interval cadence, non-overlap and recovery, and
defines no schedule of its own: chat context is bounded by Durable's thresholds
against the window each model advertises. Workspace tasks own business policy and
documents, and can commit their state and the generic outgoing item atomically.
The existing host poll discovers new final answers and `ScheduledOutbox` items.
It never checks retry deadlines. `agent/delivery-recovery.ts` registers the native
`imessage.delivery` background task. Admission writes the receipt, task and
chat's last task ID in one commit. The next task in that chat waits for its
predecessor with `runtime.waitForTask`. Text and attachment have independent
receipts. Passive chat records use stable submission IDs.

A delivery commits `sending` before calling Messages. Only an explicit
pre-send failure or a confirmed attachment rejection can change it back to
`retrying`. That same commit saves a sleeping checkpoint with the part, failure
count and absolute wake time. Durable owns waking and resumption. Backoff grows
from 5 seconds to 5 minutes, with a shared one-second spacing for retries.
The retry window is 72 hours. Local attachment staging failures and confirmed
transfer rejections have a three-attempt limit. A missing row, a timeout or
an interrupted `sending` stays `unknown`. No task is built from old receipts.
Draft reconciliation precedes admission. Progress and interim sends are one-shot.

Ordinary group chats use native steer at tool boundaries. At a final boundary,
Durable can start another run before the delivery poll. Under ADR 0007 the
next request sees unclaimed drafts and their source messages. Each draft
needs an explicit `[[keep #ID]]` or `[[reply #ID]]` block. `[[reply new]]`
adds a separate answer. A missing block can request one native `onYield`
continuation per run. Queued user input takes precedence. Admission rechecks
coverage in the delivery commit, strips the headers and saves the combined
text in the delivery task. Incomplete answers remain held. This checks
coverage by ID. The model still judges the meaning of corrections.

`web/schedules.ts` projects these native records, including latest-ten history.
Daily slots and learning dates use the service machine's local timezone; the Web
view uses the same timezone. Saved absolute deadlines survive restart.

## 2. Workflow

### Overall flow

```text
User (iMessage / SMS)
        |
        v
transport/watch.ts
  Poll chat.db, filter, save attachments
        |
        v
agent/chats.ts
  Find conversation; submit with GUID as requestId
  Save row cursor after acceptance; steer if busy
        |
        v
Pi Durable Harness <--------> durable/pi.sqlite
        |                          |
        | final answer             +--> web/ (history and live state)
        v
agent/deliver.ts
  Admit imessage.delivery -> commit sending -> transport/send.ts -> sent, sleeping retry or unknown
                           |
                           v
                      Messages.app -> User
```

### Inside the Harness

Runtime storage is SQLite at `WORKING_DIR/durable/pi.sqlite` (since 2026-11-27).
Startup reads live rows, not the whole history. A JSONL directory left beside
the database is the archive from before that migration and is not opened.
The table lists the logical records. The file column is the old JSONL layout.

| Member | Role | File |
|---|---|---|
| Conversation | Conversation scope linking history and tasks. | `main.jsonl` |
| Generation | Requests the model, waits for tools and advances one model turn. | Active: `task-<id>.jsonl`; terminal: `main.jsonl` |
| Entry | Immutable history record: user input, model response or tool result. | `main.jsonl` |
| `pi.live` | Current run state, partial model response and running tool output. | `doc-<id>.jsonl` |
| `pi.inbox` | Queued submissions received while the conversation is busy. | `doc-<id>.jsonl` |

Example: "Show the current directory.", then a `steer` while the tool runs.
Based on a verified Durable 1.0.2 run; test timing details are omitted.
The second Generation is not shown. File mappings are in the table above.

```text
Conversation / Tasks                                                      Model                 Tool
|                                                                           |                     |
| Conversation 1 (main.jsonl) - create                                      |                     |
|                                                                           |                     |
|   Generation task (task-9.jsonl)                                          |                     |
|     ▶ phase=prepare; state=pending                                        |                     |
|       pi.live - run.taskId=9, inputs=[8]                                  |                     |
|       Prepare request; Entry 10 (main.jsonl) - pi.system                  |                     |
|     ▶ phase=request; state=running                                        |                     |
|       pi.live - generation.attempt=1                                      |                     |
|       ------------------ request with committed context ------------------>                     |
|       <------------------ complete response: bash call -------------------|                     |
|       Entry 11 (main.jsonl) - pi.assistant, byTaskId=9                    |                     |
|       pi.usage - update model usage                                       |                     |
|     ▶ phase=tools; state=waiting, on=[12]                                 |                     |
|       pi.live - clear partial; tool 12 pending                            |                     |
|                                                                           |                     |
|     Tool Task T12 (task-12.jsonl), owner=9                                |                     |
|       ▶ phase=call; state=pending                                         |                     |
|         Resolve tool; validate arguments                                  |                     |
|       ▶ phase=execute; state=running                                      |                     |
|         Save arguments + replay=safe; pi.live tool running                |                     |
|         -------------------------------- execute command="pwd" --------------------------------->
|         <----------------------------- result: current directory -------------------------------|
|         Entry 14 (main.jsonl) - pi.tool-result, byTaskId=12               |                     |
|                                                                           |                     |
|       ▶ T12 (main.jsonl): state=terminal, outcome=completed               |                     |
|         pi.live - tool done, entry=14; clear output                       |                     |
|                                                                           |                     |
|     ▶ phase=tools (reused); state=running                                 |                     |
|       Place steer: Entry 15 (main.jsonl) - pi.user, byTaskId=9            |                     |
|       Submission 13 (main.jsonl) - status=placed                          |                     |
|       pi.inbox - remove item 13                                           |                     |
|                                                                           |                     |
|     ▶ G9 (main.jsonl): state=terminal, outcome=completed                  |                     |
|       pi.live - remove tools; run.taskId=16                               |                     |
|                                                                           |                     |
| Next generation continues the run; final settlement is not shown.         |                     |
|                                                                           |                     |
```

Upstream reference: [Watching a Conversation](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md#watching-a-conversation)
and [Busy Conversations](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md#busy-conversations).
Upstream `main` is experimental; the examples here describe the pinned version.
