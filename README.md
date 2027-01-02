# Herdr Personal Layout

Work in progress: see [known issues](docs/known-issues.md) before installing.

Standalone Herdr layout (`layouts/personal.json`, cloned from `main` v0.1.21) and tab bar (`mods/personal-tabs`, cloned from `sheet-tabs` v0.1.21):

- **`mods/personal-agents`** — collapsible Agents section in the left sidebar. Hide affects only Agents; restore it from the command palette with **Show and expand Agents (left sidebar)**. This does not stop agents or change Workers.
- **`mods/router-quota`** — 9Router quota widget above the left sidebar footer.
- **`mods/workers`** — active-Space Workers panel alongside Files and Changes on the right.
- **`mods/kanban`** — a native Kanban dialog backed by Hermes Kanban, with an explicit board binding per local Herdr Space.

## Kanban

1. In the project Space, click **Kanban…** beside **Workers**, or choose **Open Kanban board** in the command palette. Both open the board over the current tab without adding a tab. Choose an existing board or create one with an explicit absolute project folder. Herdr's Space launch folder is not used to infer a project directory.
2. Users view the selected card's scope, worker, blockers, result and history. **Run task** is the only card action. For manual work Hermes creates a local-only card in the verified `dir:` workspace with `--initial-status blocked` and no assignee. This holds the card outside gateway dispatch, even with a default assignee configured. An untouched initial hold with no runs or handoff appears in Backlog, not Needs attention. Preserve genuine native blocks and unadopted legacy handoffs; only explicit Ready markers allow manual execution.
3. After scope, acceptance criteria and dependencies are verified, Hermes records `hermes kanban --board <slug> comment <id> --author herdr-team -- "[herdr-flow:ready] <readiness evidence>"`. **Ready** is a Herdr lane, not a native release. Updating readiness or opening the board never starts work. Use `[herdr-flow:backlog] <reason>` if scope or approval is pending, and `[herdr-flow:attention] <reason and next step>` for a blocker. Do not assign, promote or unblock a manual team card. Treat these comments as team workflow records, not an authorization boundary against someone with board write access.
4. Click **Run task** on one Ready card to approve that exact task. The helper rechecks the board, workspace, live team, readiness and dependencies. Hermes selects one accountable specialist, delegates only scoped work to available teammates, and records the actual worker turn with the matching handoff ID. Until acceptance the card stays **Awaiting worker**. After acceptance it enters **In progress**; this does not claim a worker is still live. An uncertain send stays locked: Hermes can record `[herdr-team:no-input] id=<handoff-id> <positive evidence nothing was typed>` only after confirming no delivery and no worker acceptance. The user must click Run task again; never retry automatically or infer no input from a timeout or an idle prompt.
5. For work approved in chat, Hermes records `[herdr-flow:working] <actual start evidence>` on the exact card when implementation begins, and records `[herdr-flow:review] <remaining checks>` during review or `[herdr-flow:attention] <blocker>` if interrupted. Do not use working for planning or an idle terminal. Hermes closes only after verification passes, using `hermes kanban --board <slug> complete <id> --result <evidence>` without `--force`, then reads the exact card back. Existing native Hermes runs still show **Running**, **Paused**, or **Unverified** separately from their lane. The visible board reads a coherent read-only SQLite snapshot every second (one request in flight); selected-card history refreshes when the card or its events change. In progress is workflow state, not proof of continuous worker liveness.

Native Chat/TUI switching inside Herdr is planned, not installed. It will not open Hermes Webapp or Desktop. See [same-session verification](docs/chat-tui-compatibility.md).

## Verified 9Router v0.5.123 Contract

- **Example origin (configure your own via `config.local.json` or widget Settings UI):** `http://192.168.100.10:20128` (default API path prefix `/api`).
- **Transport:**
  - **Unauthenticated:** Read-only `GET` via bounded `exec("curl", ...)` arguments (`-q` first to disable implicit `.curlrc`, `--proto =http,https`, `--max-redirs 0`, `--connect-timeout 4`, `--max-time`), validating the logical `/api/settings`, `/api/providers/client?...`, and `/api/usage/{id}` allowlist before rewriting `/api` to any configured `apiPath`. Never uses `force=1`, cookies, or implicit credentials.
  - **Authenticated (optional session-only Bearer token):** Requires `https://` Base URL, never invokes `curl`/`exec` or shell argv, and uses native `fetch` (bounded at 30s in Herdr `fetch.rs`, blocking cross-origin `Authorization` redirects and HTTPS downgrades) with `Accept: application/json` and `Authorization: Bearer <token>`. Rejects unexpected final URLs (note: same-origin server-side redirects to the same path may occur and are checked against expected origin + pathname) and performs no fallback auth.
  - **Opted-in private LAN HTTP password login (`mods/router-quota/lan-http.js`):** Allowed only for literal private IPv4 (`10/8`, `172.16/12`, `192.168/16`) or loopback (`127/8`, `[::1]`) `http://` addresses (no hostnames or public HTTP). Triggered only by user action (`Login` button on the 401 panel opens a dedicated `mode: "login"` dialog overlay displaying the exact destination and an explicit plaintext warning). Posts `{"password": ...}` to `<apiPath>/auth/login` over native `net.connect` (explicit `Host`, bounded response size and timeout, no redirects, no retries on `401`/`403`/`429`), requires `success: true` plus `Set-Cookie: auth_token=...`, sends `Cookie: auth_token=...` only to allowlisted quota `GET` endpoints, erases password input on submit/close, and clears the in-memory cookie on `Logout`, `401`/`403`, endpoint change, or reload.
  - **No persistence of secrets:** `writeTextFile` CAS writes only `baseUrl`, `apiPath`, and `refreshSeconds` to `config.local.json`. Passwords, cookies, and Bearer tokens live solely in memory—never in `shared()`, `localStorage`, overlay props, error messages, screenshots, logs, or clipboard.
- **Confirmed upstream endpoints (`decolua/9router` v0.5.123):**
  - `GET <apiPath>/providers/client?page=<n>&pageSize=100&accountStatus=active&sort=priority` — paginated active connections (`isActive`).
  - `GET <apiPath>/settings` — reads `quotaVisibility` (`{ [provider]: { hidden: string[] } }`), failing closed when missing or invalid.
  - `GET <apiPath>/usage/{connectionId}` — per-account quota windows (`60s` min interval; `600s` for Claude).
- **Auth & error behavior:** An unauthenticated 9Router v0.5.123 management API may return `401`. On `401`/`403`, `router-quota` clears any visible snapshot, stops automatic retries, and displays `"Quota access required"` with `"HTTP 401: Requires authorized quota endpoint. Browser sign-in alone does not authorize Herdr."` plus `Retry` and `Settings` buttons. Changing the destination (`baseUrl`/`apiPath`) or session token clears stale snapshots, cooldowns, and increments the in-flight generation. HTTP `429` triggers bounded exponential cooldown (`60s` up to `600s`).
- **Key normalization & Antigravity rules:**
  - `codex`: `payload.quotas` object map keys `session`→`5h`, `weekly`→`Weekly`, `spark_session`→`Spark (5h)`, `spark_weekly`→`Spark (Weekly)`, `review_session`→`Review (5h)`, `review_weekly`→`Review (Weekly)`, reading finite `remaining` as percentage including `0`.
  - `antigravity` / `agy`: preserves canonical `gemini_session`, `gemini_weekly`, `gemini_argon_session`, `gemini_argon_weekly`, `claude_gpt_session`, `claude_gpt_weekly` `modelKey`s and `displayName`s while suppressing grouped raw models; synthesizes Gemini/Claude fallback from smallest `remainingPercentage` when canonical session is absent (omitting `0%` fallback sharing `resetAt` with corresponding weekly), synthesizes Argon fallback only when neither Argon summary exists and it is not identical (`resetAt` + `remainingPercentage`) to shown Gemini, keeps image models independently, and keeps other models only when both Claude/GPT summaries are absent.
  - Unsupported shapes / unitless `remaining` on non-Codex providers return `null` without guessing percentages.

## Workers Behavior

- Scopes strictly to the active space (`spaces().find(s => s.active)`) using live `agents()`, `panes()`, and `terminals()`.
- Excludes plain shells and non-live terminals; isolates remote `<machine>/...` workers and avoids infinite loops on orphan/cyclic parents.
- Internal Hermes sub-agents without a live `herdr-core` terminal are not exposed by `terminals()` and are not shown or fabricated.
- Derives `Agent langsung` (`kind === 'direct'`) vs `Delegasi` (`kind === 'delegated'`) whenever an actual `parent` address exists—even if the parent is not visible or belongs to another tab—while drawing tree `parent` edges only within the same tab.
- The direct Hermes orchestrator shows no terminal actions when its pane is on the active tab. Other workers without a pane show one `Peek` action (`terminal.peek`); workers with a pane show `Open terminal` (`pane.focus`) and `Peek`. Actions recheck the live target before dispatch and never send terminal input automatically.
- In a local Personal Space, X on a tab containing just one agent hides it without stopping the terminal, like X in the agent's pane header. In Workers > Background, `Open terminal` reattaches the same session as a tab, `Peek` opens it temporarily, and `Close agent` stops it after confirmation. If the last pane would disappear, Workers takes its place.
- To move a local single-agent tab into a split, right-click its label, choose `Send to tab`, select the numbered destination tab (and pane if it contains several), then choose `Split left`, `Split right`, `Split above`, or `Split below`. This moves the live terminal, not a new process. Alternatively, select the destination tab and drag the agent tab label onto its pane header for a right split. Dragging between tab labels still reorders tabs. Mixed source tabs, Space close, and default shortcuts retain their native behavior. Hidden terminals are not marked for cold-start recovery by `terminal.park`.
- Selecting a local Antigravity/AGY worker shows account-level 5-hour and weekly quota from `agy usage --json`, refreshed at most once per minute while relevant. This uses the local CLI account, independent of the 9Router widget; other agents do not show quota bars.
- Narrow-screen fallback: `mods/personal-tabs/mod.json` registers `Toggle Workers panel` (`personal-tabs.toggle-workers`) in the command palette while preserving Windows caption buttons.

## Development workflow

- Hermes owns analysis and verification. Keep the existing test/build pane; do not create a permanent AGY split.
- Reuse the live AGY delegate for the current Hermes terminal and checkout. If none exists, identify the current Hermes address with `herdr-app ls`, verify it with `hc get`, then launch an interactive child with `hc run --bg --keep --outlive-parent --no-notify --parent <Hermes-address> --name <unique-worker-name> --cwd <checkout> -- <agy.exe> --mode accept-edits`. Model and effort are selected from the installed CLI's supported pairs. For exact conversation recovery, use the wrapper below once the AGY conversation ID is verified. Do not add `herdr.space`/`herdr.tab` labels or use `--print`.
- Open **Workers**, select the AGY delegate under Hermes, and use **Peek** or **Open terminal** to type in the same running terminal. Dismiss Peek to return to the workspace without stopping AGY. A permanent AGY pane is opt-in only.
- Verify the worker's parent, live foreground and working directory with `hc get`; `herdr-app ls` should list its address under Hermes's `sub_agents`, not as a pane. Send only scoped editing requests to AGY and run the tests/build independently.

### Initialize a project team

1. Open the project's local Space. In the active tab, keep exactly one direct Hermes session running in the project folder (`hermes --cli --in <absolute-project-folder>`). For WIP projects, use the existing session in that folder rather than starting a duplicate.
2. Click **Team…** immediately to the right of **Files**, or search for **Initialize Project Team** in the command palette. The dialog fills the folder from the active Hermes session's verified working directory. Use **Detect again** if the session is still starting, or **Choose folder…** to select it manually. Check the path and click **Review**.
3. Check the board and roster. Once Review completes, it is disabled and **Initialize** becomes available. The progress bar shows the current step, completed checks (board plus five roles), and elapsed time. Setup reuses compatible workers under the same Hermes parent and starts only missing roles; it does not dispatch Kanban tasks. If setup stops partway through, use **Retry review** to see what was saved. Both actions lock when setup succeeds and the dialog closes automatically. Reopening Team starts a fresh review. If Atlas reports **Trust required**, the dialog stays open with instructions to review the prompt in **Workers → Atlas → Peek**.

The Windows mod is installed once: copy `mods/project-team/{main.js,mod.json,team.py,provision.py}` and `scripts/agy-resume.py` into `~/.config/herdr-app/mods/project-team/`. Set `config.local.json` there to `{"python":"<absolute path to Python executable>"}`. Keep the interpreter and installed wrapper available for cold-start recovery. Other Spaces and project files are not modified by setup.

### Named workers

| Name in Workers | Role | Scope |
| --- | --- | --- |
| `Athena - Frontend` (`athena`) | Frontend | Native UI, interaction, accessibility. Model: `kn/deepseek-v4-1-flash-1214`. |
| `Hephaestus - Backend` (`hephaestus`) | Core/backend | Data contracts, state, integrations. Model: `cx/gpt-6.1-terra[1m]`. |
| `Themis - Code Review` (`themis`) | Independent review | Read-only findings with file/line evidence and missing tests. Model: `cx/gpt-6.1-terra[1m]`. |
| `Argus - Debug` (`argus`) | Debugging | Reproduction, root cause, and a failing check; no edits unless assigned. Model: `kn/deepseek-v4-1-flash-1214`. |
| `Atlas - Heavy Tasks` (`atlas`, AGY) | Heavy implementation | Cross-module refactors, migrations, or complex fixes after requirements are settled. Retains the AGY model. |

Use `hc label <verified-child> "personal.worker-name=<display name - job>"` to update the persisted display label without changing its terminal name, model, or session. Keep the label within 32 characters.

Reserve `Atlas - Heavy Tasks` for the persistent Project Team role. Label independent AGY delegates `AGY - <task>` (for example `AGY - Kanban Status`) and keep their existing machine-unique core name. A manual delegate is not a second Atlas.

Hermes specialists use per-session `/model <exact-id> --provider custom`, never `--global`. Preserve the existing saved session IDs on recovery so each specialist retains its model. The orchestrator keeps its own default. DeepSeek handles UI iteration and diagnostic searches; Terra handles core invariants and independent review. This is a role-based starting point, not a benchmark of the local router.

Open **Workers → select name → Peek**. Hermes hands off a `herdr-layout` Kanban card ID, acceptance criteria, and exact file scope. Coordinate the interface before parallel frontend/backend edits and never give two workers overlapping write scope. Hermes runs final tests and updates the card. These are interactive Herdr terminals, not Kanban assignee profiles; they do not pick or start work automatically. Terminal addresses can change; use `hc ls --table` and verify the parent before reusing or restarting a worker.

### Cold start recovery (Windows)

- Keep the native core state under `%LOCALAPPDATA%/herdr-core/default`. Herdr core 0.1.23 recovers kept terminals automatically on its next start. Create persistent delegates with `--keep --outlive-parent`; the latter preserves child workers when the parent program ends. Ordinary explicit exit/kill remains final.
- Hermes reports an authenticated OSC 7577 command with its exact saved session ID and working directory. Reuse that session rather than opening a new chat. Verify the recorded resume command is present before replacing an old terminal. On Windows with Herdr Core 0.1.23, leave the stock shell/prompt hook enabled: a custom PowerShell `-Command` can prevent recovery even when the record exists. See [cold recovery diagnosis and rollback](docs/herdr-cold-resume.md).
- AGY does not currently report an OSC 7577 resume command. `scripts/agy-resume.py` wraps an existing, explicitly verified AGY conversation, reports its own exact restart command, then runs AGY interactively with the original console. Example: `hc run --bg --keep --outlive-parent --no-notify --parent <Hermes-address> --name atlas --label personal.worker-name=Atlas --cwd <checkout> -- <absolute-python.exe> <absolute-checkout>/scripts/agy-resume.py <absolute-agy.exe> <verified-conversation-uuid> --model <model> --effort <effort> --mode accept-edits`. Never substitute `--continue` or infer an ID from recency. If switching AGY conversations, re-arm the wrapper with the new exact ID; it cannot follow an internal conversation switch. Keep the wrapper path and interpreter available.
- Recovery restores saved conversations, not the exact running process, unsaved input, or guaranteed completion of an interrupted tool call. Reconcile an interrupted task against its Kanban card before continuing. No prompts or tasks are replayed by this setup. Do not stop the production core to test recovery; use a separate `HC_SESSION` and private scratch XDG directories under the user profile.
- Verification: `python -m unittest discover -s tests -p test_agy_resume.py`, `node --test tests/*.test.mjs`, and an isolated core stop/start fixture with a signed OSC 7577 report. The actual worker conversations were reopened by exact ID and their new native resume records checked without rebooting the production machine.

## Testing, Install & Rollback

### Unit Tests (Workspace)
```sh
node --test tests/*.test.mjs
```

### Install into Active Herdr Home (`~/.config/herdr-app`)
1. Back up any existing custom `layouts/personal*` or `mods/{router-quota,workers,personal-tabs,personal-agents,kanban,personal-pane}` files (preserve any existing `mods/router-quota/config.local.json`).
2. Copy `mods/{router-quota,workers,personal-tabs,personal-agents,kanban,personal-pane}` and `layouts/personal.{json,svg}` to the matching paths under `~/.config/herdr-app/` (do not copy `tests/`, `.backup/`, `.qa/`, or `.hermes/`). Keep the existing Hermes Kanban database; do not copy the QA board.
3. Ensure `~/.config/herdr-app/mods/router-quota/config.local.json` exists with your authorized origin (see `mods/router-quota/config.example.json`; `{"baseUrl":"http://192.168.100.10:20128","refreshSeconds":60}` without committing secrets).
4. Validate each mod and switch layout:
   ```sh
   herdr-app check ~/.config/herdr-app/mods/router-quota
   herdr-app check ~/.config/herdr-app/mods/workers
   herdr-app check ~/.config/herdr-app/mods/personal-tabs
   herdr-app check ~/.config/herdr-app/mods/personal-agents
   herdr-app check ~/.config/herdr-app/mods/kanban
   herdr-app check ~/.config/herdr-app/mods/personal-pane
   herdr-app do layout.switch '{"name":"personal"}'
   herdr-app status
   ```
   Expected: `layout: personal`, `errors: []`.

### Rollback
1. Switch back to the shipped layout:
   ```sh
   herdr-app do layout.switch '{"name":"main"}'
   herdr-app status
   ```
2. Reopen any agents under Workers > Background before removing the Personal layout. Optionally remove `~/.config/herdr-app/layouts/personal.{json,svg}` and `~/.config/herdr-app/mods/{router-quota,workers,personal-tabs,personal-agents,kanban,personal-pane}` (leave `layouts/.state` and active terminals untouched).
