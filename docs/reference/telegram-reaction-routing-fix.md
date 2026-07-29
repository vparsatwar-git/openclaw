---
summary: "Upstream issue and PR draft for cache-backed Telegram forum reaction routing"
read_when:
  - Preparing or reviewing the Telegram native reaction routing fix
  - Comparing source and observed-version evidence for wrong-topic reactions
title: "Telegram forum reactions route to General instead of their originating topic"
---

# Telegram forum reactions route to General instead of their originating topic

This is an upstream-ready issue and pull request draft. It records the bug,
evidence boundaries, approved architecture, verification plan, and explicit
non-goals.

## Issue draft

### Bug-form fields

| Field                                   | Draft value                                                                                               |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Title                                   | `[Bug]: Telegram forum reactions route to General instead of their originating topic`                     |
| Bug type                                | `Behavior bug (incorrect output/state without crash)`                                                     |
| Beta release blocker                    | `No`                                                                                                      |
| OpenClaw version                        | `2026.6.11 B2 (behavior observed only; bundle/source identity unconfirmed)`                               |
| Operating system                        | `NOT_ENOUGH_INFO`                                                                                         |
| Install method                          | `NOT_ENOUGH_INFO`                                                                                         |
| Model                                   | `NOT_ENOUGH_INFO`                                                                                         |
| Provider / routing chain                | `NOT_ENOUGH_INFO`                                                                                         |
| Additional provider/model setup details | `NOT_ENOUGH_INFO`                                                                                         |
| Logs                                    | `NOT_ENOUGH_INFO`                                                                                         |
| Screenshots, recordings, and evidence   | `NOT_ENOUGH_INFO`                                                                                         |
| Impact and severity                     | `NOT_ENOUGH_INFO`                                                                                         |
| Additional information                  | Use the contract, version-evidence, approved-solution, and regression-coverage sections below as context. |

### Summary

Telegram `MessageReactionUpdated` identifies the chat and target message but
does not include `message_thread_id`. OpenClaw treated that wire omission as
proof that every forum reaction belonged to General and constructed the
`:topic:1` route.

That fallback premise is obsolete. The Telegram handler already owns a bounded
message cache keyed by `(accountId, chatId, messageId)`, and cached message
nodes preserve their resolved thread. A reaction is therefore an incomplete
wire envelope with recoverable internal routing context, not a chat-level
event.

### Minimal reproduction

1. Configure a Telegram forum with at least one non-General topic and set
   `reactionNotifications: "all"`. Alternatively, keep the default `own` mode
   and use a message sent by OpenClaw.
2. Let OpenClaw observe or send message `M` in topic `T`, where `T != 1`.
3. Add an emoji reaction to `M`.
4. Inspect the system event session route.

Before the fix, the reaction was enqueued to `:topic:1`. The expected route is
`:topic:T`.

### Expected behavior

- Look up the target by account, chat, and message ID before topic
  authorization or route resolution.
- Route a cache hit through the recovered topic and its configured agent or
  conversation binding.
- Treat cached thread `1` as known General.
- For a known forum with unavailable thread context, skip enqueue and emit a
  bounded operator-visible warning. Do not guess General.
- Keep direct chats and non-forum groups on their existing routes.

### Actual behavior before the fix

The reaction handler called the forum-thread resolver with an explicit missing
thread. The generic message helper correctly maps a missing thread on a forum
message to General, but a reaction cache miss means **unknown**, not
**known General**. The resulting event could cross topic-specific allowlists,
agent ownership, workspaces, memory, and session history.

This is an event-envelope and routing-contract violation, not a cosmetic log
issue. Telegram topics are isolated as
`agent:<agentId>:telegram:group:<chatId>:topic:<threadId>`, and a topic may
select a different agent.

### Contract and dependency evidence

Telegram's
[`MessageReactionUpdated`](https://core.telegram.org/bots/api#messagereactionupdated)
contract contains `chat`, `message_id`, an optional actor, date, and old/new
reaction arrays. It does not contain `message_thread_id`.

OpenClaw already has the missing fact:

- `extensions/telegram/src/bot-handlers.runtime.ts` creates `messageCache` in
  the same handler closure as `bot.on("message_reaction")`.
- `extensions/telegram/src/message-cache.ts` keys entries by account, chat, and
  message ID and stores the resolved `threadId`.
- Normal inbound, edited, and bot-outbound message paths record that thread.
- `extensions/telegram/src/conversation-route.ts` is the canonical route
  resolver for topic agents and configured/runtime conversation bindings.
- `extensions/telegram/src/bot/helpers.ts` maps an absent thread to General for
  actual forum message envelopes; that default must not be applied to an
  unresolved reaction envelope.

### Version evidence

| Version or build          | Evidence basis                                                                                                                           | Conclusion                                                                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026.5.28                 | Tagged source `v2026.5.28` at `e93216080aa1f425d3ab127014603eba8e365b2d`; handler, cache, helper, and docs inspected                     | **Source-confirmed affected.** The forced General fallback exists even though the same handler owns recoverable cached thread context.                |
| 2026.6.11 B1              | Minified installed-bundle inspection only; no trustworthy artifact hash-to-source or preimage mapping was supplied                       | **Unconfirmed.** Do not claim affected, fixed, or source-equivalent. The existence of source tag `v2026.6.11` does not identify this installed build. |
| 2026.6.11 B2              | Wrong-topic behavior observation only                                                                                                    | **Behavior observed only.** Do not infer implementation, source equivalence, or byte identity.                                                        |
| 2026.7.2 worktree         | Pre-fix source at `1b313dc4d414966d5e8ae72d6e35135dc70c406c`; `package.json` reports `2026.7.2`                                          | **Source-confirmed affected** before this change.                                                                                                     |
| `upstream/main` local ref | Local ref `d9778b38b35f939ed28051a6654cace8f5b69ed1`; relevant handler, cache, and Telegram-doc blobs matched the affected worktree base | **Source-confirmed affected at that exact local ref.** Refresh the SHA before making a claim about newer remote main.                                 |

### Existing-solutions preflight

The cache, Telegram route resolver, system-event queue, and typed plugin-hook
runner already provide the required seams. No external service or custom
bridge is needed.

There was no existing `reaction_received` plugin hook. Reusing
`message_received` would fabricate text-message semantics and expose its much
broader content and identity envelope. Sibling reaction implementations in
Matrix, Slack, Discord, Mattermost, and iMessage already establish the useful
`added`/`removed` delta vocabulary and route-before-enqueue ordering.

### Approved solution

1. Keep the existing notification-mode and bot-actor gates.
2. Derive added and removed standard-emoji deltas.
3. For a forum update, read the closure-local message cache and validate its
   thread using the Telegram-owned thread parser.
4. On unavailable thread context, warn with only account, chat, message, and a
   stable reason; then return without authorization, enqueue, or plugin-hook
   emission.
5. Pass the recovered thread into topic-scoped authorization.
6. Resolve the forum session through the canonical Telegram conversation route,
   including topic agent and conversation binding behavior.
7. Keep the existing human-readable system event for additions.
8. Emit one observation-only `reaction_received` hook for each added or removed
   emoji delta.

### Minimal hook contract

```typescript
// Illustrative field shape. The public type is the inline
// PluginHookHandlerMap["reaction_received"] handler contract.
type ReactionReceivedHandler = (
  event: {
    messageId: string;
    threadId?: string | number;
    action: "added" | "removed";
    emoji: string;
    actorId?: string;
  },
  ctx: {
    channelId: string;
    accountId?: string;
    conversationId: string;
    sessionKey: string;
  },
) => Promise<void> | void;
```

`actorId`, when available, is the already-authorized opaque provider-native
actor identifier. It is not an anonymity guarantee. The contract
intentionally excludes the raw update, chat and user objects, chat title, date,
names, usernames, message content, config, old/new raw reaction arrays, tokens,
and an open-ended metadata field.

### Regression coverage

- A cached non-General forum message authorizes and routes the reaction to its
  exact topic and topic-configured agent.
- A forum cache miss enqueues nothing, emits no hook, and produces a bounded
  warning without actor/display/raw-update data.
- A strict hook-payload assertion proves that unrelated raw update and PII
  fields are absent.
- A cached General message still routes to `:topic:1`.
- Existing direct-chat and non-forum group behavior remains compatible.
- A removal emits a structured removal delta without creating the legacy
  addition-only system event.

### Documentation and non-goals

Update `docs/channels/telegram.md` to describe cache-backed recovery and the
explicit miss behavior. Document `reaction_received` in the public plugin-hook
reference.

This change does **not** add log tailing, a second bot, token handling,
BotFather setup, administrator-right instructions, raw-log allowlisting,
redaction exceptions, or a byte patch against an installed bundle.

## Pull request draft

**Title:** `fix(telegram): keep reaction notifications in the originating forum topic`

### What Problem This Solves

Telegram reaction updates omit `message_thread_id`, and the Telegram handler
previously converted that omission into a General-topic route. Reactions to
messages in non-General forum topics could therefore enter the wrong
authorization, agent, workspace, memory, and session context.

### Why This Change Was Made

The Telegram handler already owns a message cache keyed by account, chat, and
message ID. This change carries that prepared thread fact into authorization
and canonical conversation routing. It distinguishes known General
(`threadId=1`) from unknown context and fails loudly and safely on the latter.

It also introduces a minimal, typed `reaction_received` observation hook so
downstream feedback does not need raw Telegram updates or log parsing.

### User Impact

Reaction notifications for observed forum messages stay in the originating
topic, including its topic-specific agent or binding. Old, unobserved, evicted,
or otherwise unresolved forum targets are skipped with an operator warning
instead of being misdelivered to General. Direct chats, non-forum groups, and
known General messages keep their established behavior.

### Evidence

- Focused Telegram regression tests cover non-General recovery, topic-scoped
  authorization/routing, cache-miss degradation, strict payload privacy,
  known General, removals, and non-forum compatibility.
- Plugin runner coverage proves `reaction_received` registration and dispatch.
- Telegram's official Bot API schema confirms that the wire update omits the
  thread field.
- The version table above keeps tagged-source, minified-bundle, and observed
  behavior evidence separate.

## Design and operations for any temporary carry

No installed-bundle carry is implemented here. If maintainers later authorize a
temporary byte-level carry, its design must include all of these gates:

1. Exact product version, artifact hash, and byte-preimage checks before any
   mutation.
2. Idempotence: an already-applied carry is detected and left unchanged.
3. A durable backup plus an exercised rollback procedure.
4. A post-update assertion that verifies the expected preimage or patched
   behavior after every product update.
5. One controlled reaction in a non-General test topic with route verification.
6. An alert when an update removes the carry, changes the preimage, or makes
   the assertion inconclusive.

Failure of any gate must stop the operation without modifying the artifact.
