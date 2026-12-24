# Agent Activity Efficiency Design

`herdr-web` keeps full snapshots as the coherent model for workspace, tab, pane, layout, and
selection state. Agent activity is different: status and presentation fields can change frequently,
and those changes are small. The implemented design streams those frequent activity changes as
bridge-owned deltas while retaining full snapshots for initial load, structural state, and recovery.

This implementation was influenced by efficiency concepts from the `roy-levi-amazon` fork:
https://github.com/roy-levi-amazon/herdr-web. The implemented design keeps the final subscription
ownership in the Herdr Web bridge and preserves full snapshots as the recovery path.

## Goals

- Deliver agent status and presentation changes to browsers quickly.
- Avoid rebuilding and transferring a full snapshot for routine activity changes.
- Keep Herdr event subscription details inside the bridge, not in each browser client.
- Preserve full snapshots as the authoritative recovery path.
- Make stale refresh and reconnect behavior deterministic.

## Bridge-Owned Activity Subscriptions

The bridge starts one shared activity watcher per bridge process. Browser count does not multiply
Herdr activity subscriptions. The watcher is demand-driven: it stays idle until at least one browser
holds `/ws/activity`, and releases the upstream subscription after the last activity receiver
disconnects.

The activity watcher:

- waits while no browser holds `/ws/activity`, so an idle bridge does not keep an upstream
  activity subscription open
- reads the current pane set with `pane.list` and selects only agent-bearing panes (plain shell
  panes whose agent fields and status are empty/unknown are excluded)
- subscribes to Herdr `pane.agent_status_changed` events for each selected agent pane
- waits for the subscription acknowledgement, then reads and validates a fresh pane baseline
- broadcasts `resync_required` after establishing that baseline
- converts Herdr subscription events into compact web-facing activity messages
- broadcasts those messages over a bridge-local broadcast channel
- retries with backoff if the Herdr subscription fails

A separate structural watcher also runs in the bridge. It listens for workspace, tab, pane, and
worktree structural events only so it can tell the activity watcher when the subscribed pane set may
need to be rebuilt. The activity watcher compares the new sorted pane IDs with the currently
subscribed IDs and keeps the existing subscription when the pane set is unchanged. Each structural
subscription acknowledgement also signals a membership refresh, covering changes made while
that subscription was disconnected.

```mermaid
flowchart LR
  subgraph Herdr["Herdr daemon"]
    PaneList["pane.list"]
    ActivityEvents["events.subscribe<br/>pane.agent_status_changed"]
    StructuralEvents["events.subscribe<br/>workspace/tab/pane/worktree events"]
  end

  subgraph Bridge["herdr-web bridge"]
    StructuralWatcher["Structural watcher"]
    ActivityWatcher["Activity watcher"]
    ActivityBus["Broadcast channel<br/>ActivityMessage"]
    ActivitySocket["/ws/activity"]
  end

  Browser["Browser clients"]

  StructuralWatcher --> StructuralEvents
  StructuralEvents --> StructuralWatcher
  StructuralWatcher -->|"resubscribe signal"| ActivityWatcher
  ActivityWatcher --> PaneList
  ActivityWatcher --> ActivityEvents
  ActivityEvents --> ActivityWatcher
  ActivityWatcher --> ActivityBus
  ActivityBus --> ActivitySocket
  ActivitySocket --> Browser
```

## `/ws/activity` Delta Flow

Browsers connect to `GET /ws/activity`. The route uses the same request gating as the other browser
WebSocket routes.

Normal activity messages are full replacements for the pane agent presentation fields:

```json
{
  "type": "pane.agent_status_changed",
  "pane_id": "pane-1",
  "workspace_id": "workspace-1",
  "agent_status": "working",
  "agent": "codex",
  "title": "Reviewing changes",
  "display_agent": "Codex",
  "state_labels": { "working": "Running" }
}
```

Nullable presentation fields are serialized explicitly as `null` when absent, and `state_labels` is
always an object. That keeps browser patching simple: the message replaces the pane's current agent
presentation state instead of merging sparse partial fields.

If a browser activity receiver lags behind the bridge broadcast channel, the bridge sends:

```json
{
  "type": "resync_required",
  "reason": "activity receiver lagged"
}
```

The bridge then closes that activity socket. The browser reconnects and refreshes the full snapshot.

The same message type is also broadcast with reason `activity subscription established` after
each activity subscription is established and its baseline is read, including membership-driven
resubscriptions. This requests a snapshot refresh without closing healthy browser sockets.

```mermaid
sequenceDiagram
  participant Herdr
  participant Watcher as Bridge activity watcher
  participant Bus as Bridge broadcast channel
  participant WS as /ws/activity
  participant UI as Browser snapshot state

  Watcher->>Herdr: subscribe to current pane IDs
  Herdr->>Watcher: subscription acknowledgement
  Watcher->>Herdr: pane.list for baseline
  Herdr->>Watcher: current panes
  Watcher->>Watcher: validate membership and establish baseline
  Watcher->>Bus: resync_required (subscription established)
  Bus->>WS: broadcast to connected client
  WS->>UI: resync_required (socket stays open)
  UI->>UI: request full snapshot refresh

  Herdr->>Watcher: pane.agent_status_changed
  Watcher->>Bus: ActivityMessage
  Bus->>WS: broadcast to connected client
  WS->>UI: JSON delta
  UI->>UI: validate message
  UI->>UI: patch matching pane
  UI->>UI: recompute workspace/tab aggregate status

  alt pane is unknown or message requires resync
    UI->>UI: request full snapshot refresh
  end

  alt browser receiver lags
    Bus->>WS: receiver lag error
    WS->>UI: resync_required (receiver lagged)
    WS-->>UI: close socket
    UI->>UI: reconnect and refresh full snapshot
  end
```

## Frontend Delta Patching

The browser still renders from a `Snapshot`. Activity deltas patch that snapshot in memory.

On a valid `pane.agent_status_changed` message, the browser:

- finds the pane by `pane_id`
- verifies the pane still belongs to the reported `workspace_id`
- replaces `agent_status`, `agent`, `title`, `display_agent`, and `state_labels`
- recomputes the affected workspace and tab aggregate statuses

If the pane is missing or belongs to a different workspace, the browser does not create or move the
pane from the delta. That situation means the structural snapshot is stale, so the browser requests
a full snapshot refresh.

Unknown future message types are ignored. Malformed known message types trigger a full refresh
because the browser cannot safely determine whether the current snapshot is stale.

## Full Snapshot Refresh And Recovery

Full snapshots still exist because activity deltas are intentionally narrow. A full snapshot remains
the authoritative representation of:

- workspace, tab, and pane membership
- layout snapshots
- selected pane and focus state
- structural changes
- startup and reconnect state
- recovery after missed or invalid activity deltas

The frontend uses a single-flight refresh controller so multiple refresh triggers do not create
duplicate concurrent snapshot fetches. If a refresh is already in flight, later triggers mark one
pending refresh. When the in-flight refresh completes, one follow-up refresh runs if needed.

Activity deltas are generation-stamped in a bounded browser-side log. When a full snapshot fetch was
started before newer activity deltas arrived, the browser replays newer applicable deltas onto the
fresh snapshot before publishing it. If a resync barrier was raised during the fetch, the stale
snapshot is discarded and a follow-up refresh is requested instead.

```mermaid
flowchart TD
  Start["Refresh trigger<br/>startup, /ws/events, command, reconnect, resync"]
  InFlight{"Refresh already<br/>in flight?"}
  Pending["Mark refresh pending"]
  Fetch["Fetch /api/snapshot"]
  Barrier{"Resync barrier newer<br/>than fetch generation?"}
  Discard["Discard fetched snapshot<br/>schedule one follow-up"]
  Replay["Replay newer activity deltas<br/>from activity log"]
  Publish["Publish snapshot<br/>set load state ready"]
  FollowUp{"Pending refresh?"}
  Done["Done"]

  Activity["/ws/activity delta"] --> Patch{"Can patch<br/>current snapshot?"}
  Patch -->|"yes"| Apply["Apply delta<br/>append to activity log"]
  Patch -->|"no"| Start

  Start --> InFlight
  InFlight -->|"yes"| Pending
  InFlight -->|"no"| Fetch
  Fetch --> Barrier
  Barrier -->|"yes"| Discard
  Barrier -->|"no"| Replay
  Replay --> Publish
  Publish --> FollowUp
  Discard --> FollowUp
  FollowUp -->|"yes"| Fetch
  FollowUp -->|"no"| Done
```

## Resubscribe And Reconnect Behavior

The activity subscription must be rebuilt when the pane set changes. The bridge rebuilds from
`pane.list` rather than trusting structural event payloads, because the current pane list is the
subscription source of truth.

The watcher avoids unnecessary churn:

- empty pane sets do not create empty Herdr subscription requests; the watcher waits for a local
  structural signal instead
- plain shell panes are not subscribed; `pane.agent_detected` is a structural event, so a pane that
  starts an agent triggers a membership refresh and joins the activity subscription without a
  bridge restart
- focus-only or other structural events that do not change the sorted pane ID set keep the existing
  activity subscription open
- changed pane sets close and reopen the Herdr activity subscription after a short debounce

The browser opens `/ws/activity` with reconnect backoff. Each open or reconnect requests a full
snapshot refresh through the same single-flight controller so activity changes missed while the
socket was disconnected are recovered promptly.

`/ws/events` opens a separate upstream structural subscription for each browser. Its first frame
is a bridge `resync_required` message sent after Herdr acknowledges the subscription; the browser
refreshes its snapshot on that message. A WebSocket upgrade alone does not trigger this refresh,
because the upstream subscription may still be unavailable. The bridge closes this browser socket
if its Herdr stream fails or ends, allowing the browser to reconnect and obtain a fresh snapshot.

## Error Handling

- Herdr setup failures retry with exponential backoff. Successful structural acknowledgement or
  activity subscription/baseline establishment resets the retry delay.
- Upstream `events_lost` and other error responses, EOF, or malformed JSON terminate the affected
  subscription. Shared watchers resubscribe, refresh membership/baselines, and request browser resync.
- Disconnected structural-event browser sockets release their upstream reader even when Herdr
  sends no further events; the reader checks for browser closure after a bounded read timeout.
- Activity socket receiver lag sends `resync_required` and closes the socket.
- Unknown panes, workspace mismatches, and malformed known messages trigger full snapshot refresh.
- Partial JSON lines from Herdr event streams are buffered as bytes across read timeouts and parsed
  only when a complete newline-delimited message is available.

## Why Full Snapshots Remain

Activity deltas are optimized for frequent pane agent presentation changes. They are not a complete
state stream and are not durable. Full snapshots remain necessary because they provide a coherent
state boundary for structure, layout, startup, reconnect, and recovery. The design improves the
common high-frequency path without replacing the reliable full-state path.
