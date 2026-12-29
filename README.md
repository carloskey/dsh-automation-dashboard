# Task dashboard

English | [中文](README.zh.md)

![Light theme](docs/dashboard-light.png)

![Dark theme](docs/dashboard-dark.png)


<sub>Screenshots are sample data rendered from the real component, not a live capture.</sub>


A standalone sci-fi automation center for the official DSH automation tasks,
dashboard-managed prompt tasks, CLI tasks, and read-only Linux crontab schedules. It adds a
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
| `GET/POST /api/automation-dashboard/cli` | create, edit, pause, resume, run, delete, and read dashboard-managed prompt/CLI tasks and their shared run history |
| `GET/POST /api/automation-dashboard/crontab` | the Linux current-user crontab switch, watched public schedule, and read-only job schedule |

No official task storage is touched and no execution outcome is invented. The
Host half keeps its own prompt/CLI task/run store under
`<profile>/automation-dashboard/state.json`, reads target Sessions through
`ctx.sessionQuery`, and returns only metadata (turn time, outcome, steps, token
counters); it never returns prompt or tool content. The entry is gated on
`schedule/catalog` through `ctx.remoteAccess.whenAccess`; the new Host routes are
owner-only.

## Tabs

- **Board** — unified official + prompt + CLI task KPIs, running row, alerts, efficiency
  and token readouts, official run-log tabs, and one right-hand all-task list
  with `Official` / `Prompt` / `CLI` source badges.
- **Prompt tasks** — status filters, CRUD, pause/resume, run-now, prompt text,
  RRULE/multi-time schedule and target selection, plus delivery history.
  Prompt tasks only deliver prompts; they never execute scripts. A restart
  catches up only the latest missed occurrence, unlike CLI tasks. TTL and
  every-run targets can archive the previous Session; the option can also be
  edited on an already-bound TTL task.
- **CLI tasks** — status filters (`Enabled / Paused / Ended / All`, default
  `Enabled`), CRUD, pause/resume, run-now, prompt template, delivery condition
  and target selection, plus run history and output tails. The same RRULE and
  TTL/archiving controls as prompt tasks are available here.
- **Run-log lanes** include prompt and CLI tasks alongside official tasks,
  marked with `PROMPT` and `CLI` badges; run points distinguish delivered,
  failed, and skipped runs. A skipped CLI run is a solid slate point: the
  script executed successfully, but its delivery condition or empty prompt
  skipped delivery. Within each group, running lanes lead, waiting lanes follow
  their next occurrence time, and paused/ended lanes without a next occurrence
  sort by title.
- **Crontab** — Linux only, default off; when on it reads only the current
  user's `crontab -l` and collects the checked jobs' public schedules. It never
  edits or executes crontab jobs.

CLI tasks use this bundle's Host scheduler (no catch-up after Host downtime),
run an absolute script path plus argument rows (added with `+`, removed with
`-`) without a shell, and record exit code, duration, and bounded output tails.
The script cwd is selected from the current DSH workspaces. Delivery
conditions are always, on failure, on success, or output regex. Fixed-session
targets first select a target workspace and then show only that workspace's
Sessions. New-session targets (reused forever, reused for 1/7/30/60/90/180 days from
creation, or new every run) also require a target workspace, which becomes the
new Session's cwd/workspace. Delivery uses the same followup + persistence-ack
semantics as official scheduled tasks. CLI task management, run-now, pause/
resume, and crontab access are owner-only.
TTL and every-run targets can opt into `Archive the old session on rotation`:
after the new session is created, the old session is archived; a running old
session skips archiving and raises an alert. Manual `New session` on a TTL task
also archives the old session.

Both task tabs share schedule kinds: `cron`, one-shot `at`, `daily`, `weekly`,
`every` (fixed interval), and official-style `rrule` (two-line DTSTART/RRULE).
The `rrule` kind uses `@deepseek-ai/dsh-util-time`'s RRULE parser, including
time zones, BYSETPOS, BYHOUR, BYMINUTE, BYDAY, COUNT and UNTIL. The prompt task
tab uses the same target/session
state machine as CLI tasks. Prompt tasks catch up only the latest missed
occurrence on Host restart; CLI tasks do not catch up.

An RRULE task is a **single task** even when the rule fires multiple times per
day. The official two-line expression is stored verbatim and used by the Host;
for example the workday report can schedule 09:00, 13:30 and 17:30 with:

```text
DTSTART;TZID=Asia/Shanghai:20261123T170000
RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9,13,17;BYMINUTE=0,30;BYSETPOS=1,4,6
```

The task editor offers a schedule kind `RRULE` with a two-line textarea. The
model-facing `prompt_task_*` and `cli_task_*` schemas accept
`{ "kind": "rrule", "rrule": "..." }`. The Host computes the next occurrence
with the shared DSH RRULE implementation so the two-line semantics, time zone
and `BYSETPOS` selection match official scheduling.

The CLI task list shows the task's **related session**: the fixed target
session, the current session created for reuse (permanent or TTL), or, for a
new-session-per-run task, the latest run's session. The related session is
clickable and opens that conversation.
Permanent/TTL new-session targets follow the official-style state transition:
the first successful session creation rewrites the target to the bound Session
and stores a `permanent` or `ttl` reuse policy. The target selector shows the
related current session and still offers `new session, reuse forever` /
`new session, reuse N days`; choosing one, or using `New session`, resets the
target to creation mode and the next delivery creates a fresh session. TTL also
shows reuse-until/expired state and rotates on expiry.

`new_once` now reserves a `sessionId` when the task is created, so the create
tool and the task view return `target.sessionId` immediately. The first
delivery creates that reserved Session and then rewrites the target to
`kind: "session"`; later deliveries reuse it. `new_once_ttl` and per-run `new`
still allocate their Session on the first delivery.

TTL is measured from the current Session's creation time, not from task creation
or the last run: `expiresAt = session.createdAt + N × 24h`. Expiry is not a
background timer. The next delivery that actually creates a Session performs the
rotation, binds the new Session, and starts a fresh TTL. A paused task or a CLI
task whose delivery condition is not met does not rotate until a real delivery
occurs. The allowed TTL values are `1, 7, 30, 60, 90, 180` days.

`Archive the old session on rotation` is available for TTL targets and for
every-run targets:

- TTL rotation archives the previous bound Session after the new Session is
  created and bound.
- Every-run targets archive the previous run's Session after the next run
  creates its Session.
- Manual `New session` on a TTL task archives the old Session immediately.
- If the old Session is still running, archiving is skipped, the new Session is
  still used, and the board raises an alert. Archive failures are also reported
  without blocking delivery.
- Archiving is global: other tasks or entry points that still reference that
  Session will also stop seeing it.

The flag is stored on the task as `archiveOldSession`; it can be set through the
task editor and through the prompt/CLI model tools. It defaults to off.

Root Agents can manage CLI tasks through model-facing tools:

- `cli_workspace_list`
- `cli_task_list`
- `cli_task_view`
- `cli_task_create`
- `cli_task_edit`
- `cli_task_run`
- `cli_task_logs`

Prompt tasks have parallel tools: `prompt_task_list`, `prompt_task_view`,
`prompt_task_create`, `prompt_task_edit`, `prompt_task_run`, and
`prompt_task_logs`. `cli_workspace_list` is shared.
Prompt/CLI task create/edit inputs include the `rrule` schedule and the
`archiveOldSession` boolean; TTL days accept `1, 7, 30, 60, 90, 180`.

The tools are hidden from delegated subagents. Because `cli_task_create` and
`cli_task_run` execute Host scripts with the user's permissions, their
descriptions require an explicit user request and the agent should read the
task and logs before changing or running anything.

## Run feedback and run history

`Run now` returns as soon as the Host has accepted the run; the UI does not
pretend the script has finished. The clicked button becomes disabled and reads
`Running`, and a toast says the run was submitted. The panel refreshes that task
once per second until `running` becomes false, then replaces the toast with the
outcome:

- CLI: completed and delivered, failed with exit code, timed out, or completed
  without delivery.
- Prompt: prompt delivered or prompt delivery failed.

The final toast includes a `Logs` action that switches the filter to `All` and
opens that task's run history. Toasts fade after about six seconds; a long run
shows the submitted toast first and the outcome toast later.

Prompt and CLI runs share the Host's `cliRuns` store. CLI runs keep stdout,
stderr, exit code, duration, timeout and delivery status; prompt runs keep the
delivery record and have no stdout or exit code. The Host retains at most 80
shared run records, the task history view shows the newest 12, and each output
stream is capped at 16 KiB. Older records are dropped from the state file.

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
  `BYHOUR`, `BYMINUTE`, `BYSECOND`, `BYMONTHDAY`, `BYMONTH`, `BYSETPOS` and
  `UNTIL`). This browser timeline subset is narrower than the Host parser: an
  RRULE outside it — `COUNT`, `BYWEEKNO`, `BYYEARDAY`, ordinal `BYDAY` — falls
  back to the one committed occurrence instead of guessing. A past point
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

Requires DSH `>= 0.3.0-rc.4` (developed and verified against `0.3.0-rc.4`).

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

No build step and no install script. The RRULE dependency
`@deepseek-ai/dsh-util-time` is declared in `package.json` and locked in
`package-lock.json`.
