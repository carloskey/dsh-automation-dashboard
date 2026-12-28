# Task dashboard

English | [中文](README.zh.md)

![Light theme](docs/dashboard-light.png)

![Dark theme](docs/dashboard-dark.png)

<sub>Screenshots are sample data rendered from the real component, not a live capture.</sub>


A standalone sci-fi automation center for the official DSH automation tasks,
dashboard-managed CLI tasks, and read-only Linux crontab schedules. It adds a
**new** left-sidebar entry and its own `main` panel; the shipped **Automation
tasks** page keeps its registrations, its `schedules` panel key and its
`sidebar.panellist` entry untouched.

## Where it mounts

| Surface | Registration |
|:--|:--|
| Sidebar entry | `sidebar.panellist`, id `automation-dashboard`, order `20` |
| Page | `main`, key `automation-dashboard` |

The official page uses the key `schedules` at order `10`, so both entries sit in
the same list and either page can be opened without affecting the other.

## Data source

Task data comes from the official schedule Remote, this plugin's own task
store, and authenticated owner-only Host routes:

| Endpoint | Used for |
|:--|:--|
| `schedule/catalog` | every Host task: title, rule, `status`, committed `scheduledAt`, `executionActive`, `lastDelivery` |
| `schedule/history` | that task's saved delivery receipts (`scheduledAt`, `deliveredAt`, `targetSessionId`), limit 100, newest 16 tasks |
| `schedule/changed` | refresh when the Host catalog changes |
| `POST /api/automation-dashboard/metrics` | read-only turn/step/usage facts for the target Sessions named by delivery receipts |
| `GET/POST /api/automation-dashboard/cli` | create, edit, pause, resume, run, delete, and read dashboard-managed CLI tasks and their run history |
| `GET/POST /api/automation-dashboard/crontab` | the Linux current-user crontab switch, watched public schedule, and read-only job schedule |

No official task storage is touched and no execution outcome is invented. The
Host half keeps its own CLI task/run store under
`<profile>/automation-dashboard/state.json`, reads target Sessions through
`ctx.sessionQuery`, and returns only metadata (turn time, outcome, steps, token
counters); it never returns prompt or tool content. The entry is gated on
`schedule/catalog` through `ctx.remoteAccess.whenAccess`; the new Host routes are
owner-only.

## Tabs

- **Board** — unified official + CLI task KPIs, running row, alerts, efficiency
  and token readouts, official run-log tabs, and one right-hand all-task list
  with `Official` / `CLI` source badges.
- **CLI tasks** — status filters (`Enabled / Paused / Ended / All`, default
  `Enabled`), CRUD, pause/resume, run-now, prompt template, delivery condition
  and target selection, plus run history and output tails.
- **Crontab** — Linux only, default off; when on it reads only the current
  user's `crontab -l` and collects the checked jobs' public schedules. It never
  edits or executes crontab jobs.

CLI tasks use this bundle's Host scheduler (no catch-up after Host downtime),
run an absolute script path plus argument rows (added with `+`, removed with
`-`) without a shell, and record exit code, duration, and bounded output tails.
The script cwd is selected from the current DSH workspaces. Delivery
conditions are always, on failure, on success, or output regex. Fixed-session
targets first select a target workspace and then show only that workspace's
Sessions. New-session targets (reused forever, reused for 1/7/30 days from
creation, or new every run) also require a target workspace, which becomes the
new Session's cwd/workspace. Delivery uses the same followup + persistence-ack
semantics as official scheduled tasks. CLI task management, run-now, pause/
resume, and crontab access are owner-only.

The CLI task list shows the task's **related session**: the fixed target
session, the current session created for reuse (permanent or TTL), or, for a
new-session-per-run task, the latest run's session. The related session is
clickable and opens that conversation.

Root Agents can manage CLI tasks through model-facing tools:

- `cli_workspace_list`
- `cli_task_list`
- `cli_task_view`
- `cli_task_create`
- `cli_task_edit`
- `cli_task_run`
- `cli_task_logs`

The tools are hidden from delegated subagents. Because `cli_task_create` and
`cli_task_run` execute Host scripts with the user's permissions, their
descriptions require an explicit user request and the agent should read the
task and logs before changing or running anything.

## What the page computes

- **Task status** — schedule `executionActive` → running; `active` → waiting;
  `paused` → paused; `ended` → completed. The five KPI cells count total,
  running, due soon (waiting within 30 minutes), waiting, and unscheduled.
- **Execution facts** — the Host matches each `lastDelivery.messageId` to the
  target Session's `user/message`, then reads its `turn/start`, `turn/end`,
  `step/*`, and `assistant/message.usage` events. A running card shows the
  current turn's elapsed time; a failed turn raises an alert; a running turn
  older than ten minutes raises a possible-stuck alert. Overdue schedule tasks
  are marked overdue.
- **Efficiency and resources** — completed turn durations drive the average
  duration and seven-day duration trend. `assistant/message.usage` totals feed
  today's token and API-call readouts only (a completed turn counts on its end
  day; an open turn counts when it started today). Missing provider usage is
  shown as `--`, never zero. Alerts come only from target-session facts, never
  invented.
- **Fired today** — delivery receipts whose `deliveredAt` falls on today. When
  the catalog is larger than the 16 tasks whose history is read, the readout is
  prefixed with `≥` instead of reporting a partial count as a total.
- **On-time delivery** — share of today's receipts delivered within 60 s of
  their committed `scheduledAt`; receipts with an unreadable stamp are left out
  rather than counted as late.
- **Next run** — the earliest future `scheduledAt` among `active` tasks, with a
  one-second countdown.
- **Run log** — one horizontal lane per task, grouped by the window its rule
  calls for, and those groups are tabs: `Intraday · today`, `Monthly · this
  month`, a one-shot date, and `No schedule · paused / ended`. Each tab carries
  its lane count; only the selected group's axis, lanes and scan line render,
  and the selection falls back to the first group if the chosen window
  disappears. Intraday and daily rules read **today 00:00–24:00**, weekly and
  RRULE rules read **this month**, a one-shot reads its own day. The "now" scan
  line sweeps left to right; a point turns cyan as the line reaches it, green
  once a real receipt matches it, amber if it passed without one, and stays a
  hollow outline while it is still ahead. Hovering a point shows its time, state
  and delivery lag. Lanes with more than 120 occurrences collapse into one
  density band instead of drawing every dot.
- **Derived, not read** — the Host stores only each task's next committed
  occurrence, so future points are expanded from the stored rule around that
  anchor (cron, daily, weekly, every, and the RFC 5545 subset of RRULE that
  covers `FREQ=DAILY|WEEKLY|MONTHLY|YEARLY` with `INTERVAL`, `BYDAY`,
  `BYHOUR`, `BYMINUTE`, `BYMONTHDAY`, `BYMONTH` and `UNTIL`). An RRULE outside
  that subset — `COUNT`, `BYSETPOS`, `BYWEEKNO`, `BYYEARDAY`, ordinal `BYDAY` —
  falls back to the one official occurrence instead of guessing. A past point
  older than the oldest retained receipt is shown as **unconfirmed**, not as a
  missed run, because retention (30 days / 200 records) cannot prove it ran.
  Paused and ended tasks show real receipts only, because they will not fire
  again.
- **Running task row** — the left side shows only what is executing right now;
  the former "other tasks" row is gone. When the row holds more cards than fit,
  it holds still for five seconds, then spends 2.2 s easing one card left: the
  outgoing strip drifts out under the left edge while the incoming strip fades
  in from the right, both moving together, so a card the two strips share keeps
  its pixel. The change is therefore continuous — no blank frame, no hard cut,
  no double image. A row that fits its cards never moves; under a reduced-motion
  preference the row still advances, but swaps in place without the glide. A
  scrollable row can also be dragged left or right with a mouse, pen or touch.
- **Running + alerts** — the running-task row and the alerts panel share one
  row and split the left workspace evenly. Each alert names the affected task
  before its failure/stuck/overdue reason.
- **All tasks column** — a right-hand vertical list includes every task,
  including the running one. Running tasks lead, then every other task by its
  committed next occurrence (soonest first); paused and ended tasks close the
  list. Rows are colour-coded: running cyan, a waiting task within 30 minutes of
  its next occurrence amber (`soon`), later waiting tasks neutral, paused/ended
  grey, and overdue/failed red. Each row shows the rule, next time (or
  "no schedule"), a relative countdown, and its status. The column scrolls
  independently, is sticky on wide screens, and stacks below the main content
  on narrow screens. Clicking a row opens the official Automation tasks page.
- **One-screen workspace** — on a desktop viewport the dashboard fits the
  available height: the left running row + run log and the right all-tasks
  column stretch to the same bottom edge. The right task list scrolls inside its
  panel, and the run log keeps its tabs, axis and legend fixed while its lanes
  area scrolls; the outer page does not grow a second scrollbar. Narrow screens
  and very short viewports fall back to page scrolling.

## Theme

The page follows the app theme: light is the base palette, and an ancestor
carrying `data-ds-dark-theme` swaps every colour through CSS variables — deep
space in dark, a light technical readout in light. Status hues stay the same in
both (teal / amber / green / magenta) but are darkened for contrast on light
surfaces, and glows are reduced to a hint.

## States

First load shows a reading block, never an "empty catalog" claim. A failed
first read shows the failure with **Retry**; a failed refresh keeps the last
data and says it is stale. Empty catalog and empty receipt placeholders appear
only after a successful read, and the empty catalog offers a button that opens
the official **Automation tasks** panel.

## Install

Requires DSH `>= 0.2.2-rc.3` (developed and verified against `0.2.2-rc.5`).

**Recommended — in the GUI:** open **Plugins → Add plugin**, paste
`github:carloskey/dsh-automation-dashboard`, confirm, then enable the row if it
lands disabled. That one flow installs the package and selects it as a bundle
layer, so there is nothing else to do. Reload the page once.

**From a shell:** `dsh plugin` only runs pnpm, so the bundle has to be selected
as well:

```sh
dsh plugin --profile web add github:carloskey/dsh-automation-dashboard
# then append "@carloskey/dsh-automation-dashboard" to dsh.profile.bundles
# in ~/.dsh/profiles/web/package.json
```

No build step, no dependencies, no install script.
