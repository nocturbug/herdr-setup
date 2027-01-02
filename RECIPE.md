# Personal

A personal Herdr layout with a collapsible left Agents section, a 9Router quota widget, a right Workers inspector beside Files and Changes, and a native Kanban dialog backed by Hermes. The terminal surface and default shortcuts are unchanged.

![Personal](layouts/personal.svg)

**What you see:**
- **Left sidebar (`sidebar`):** Shipped `sidebar-top` (46px), Spaces and the `personal-agents` clone under `sidebar-lists`, a 200px `quota` block (`mods/router-quota`, shrinking to 44px in rail mode `< 160px`), and the shipped `sidebar-footer` (32px). Collapse shrinks just Agents; Hide releases its space to Spaces. Recover from the palette with `Show and expand Agents (left sidebar)`.
- **Top bar (`tabs`):** Cloned `mods/personal-tabs` (46px, `window_drag: true`) showing space tabs, the `+` button, and `Files`, `Changes`, and `Workers` panel buttons, followed by native Windows caption controls. The Kanban… button sits after Workers and opens the same dialog as the command palette; it does not create a tab.
- **Main area (`main`):** Active tab terminal surface (`content.tab: "active"`) with `personal-pane` headers cloned from `sheet-pane`. X hides a live agent's pane; Workers > Background can reopen or stop the same terminal. Workers replaces the pane if it was the Space's last one.
- **Right panel (`panel` / `panel-body`, default 368px):** Stack with `files`, `changes`, and `workers` (`mods/workers`, `bare: true`).

**How it behaves:**
- **Workers (`mods/workers`):** Displays live direct agents (`Agent langsung`) and delegated terminals (`Delegasi`, derived whenever a real `parent` address exists even if the parent is absent or in another tab, while tree edges render only within the same tab) grouped by tab, with status counts (`working`, `needs you`, `finished`, `idle`, `unknown`), `All`/`Working`/`Attention` filters, keyboard Up/Down/Enter navigation, and explicit `Open terminal` (`pane.focus` or `terminal.peek`) and `Peek` (`terminal.peek`) actions. Internal Hermes sub-agents without a `herdr-core` terminal are not shown. Selecting a row inspects details without stealing focus or sending terminal input.
- **9Router Quota (`mods/router-quota`):** Polls `<apiPath>/providers/client`, `<apiPath>/settings`, and `<apiPath>/usage/{id}` (default `/api`, single-flight, max 2 concurrent usage calls, `60s` default / `600s` Claude cadence, no `force=1`). Includes an in-widget `Settings` dialog (`openOverlay` `mode: "settings"`) for Base URL, API Path Prefix, and optional masked HTTPS-only session Bearer token, plus an opted-in private LAN HTTP `Login` dialog (`openOverlay` `mode: "login"`, shown on the 401 panel only for literal private IPv4/loopback `http://` addresses with destination + plaintext warning, `POST <apiPath>/auth/login` over native `net.connect` requiring `success: true` + `auth_token` cookie, `Logout` button while active, cleared on `401`/`403`, endpoint change, or reload). Prunes disabled accounts and `quotaVisibility` hidden rows immediately and fails closed on missing/invalid metadata. On HTTP `401`/`403`, clears any visible snapshot, pauses automatic retries, and renders `"Quota access required"` with `Login` (when private LAN HTTP), `Retry`, and `Settings`. HTTP `429` triggers bounded exponential cooldown (`60s`–`600s`). In `< 160px` rail mode, renders compact `9R` + `⚙` buttons.

**Built from:**
- `layouts/personal.json` (cloned from `main` v0.1.21) and `layouts/personal.svg`.
- `mods/personal-tabs/` (`mod.json`, `main.js`, `sidebar.js`, `foot-*.svg` cloned from `sheet-tabs` v0.1.21) adding `workers` panel width/button, `personal-tabs.toggle-workers` command palette entry, and `quota` rail height sync (`layout.resize`).
- `mods/workers/` (`mod.json`, `main.js`, `model.js`, `workers.svg`) using `gpui-kit`, `gpui-base` (`Button`, `v_flex`, `h_flex`, `ScrollHandle`), and `herdr` (`spaces`, `agents`, `panes`, `terminals`, `theme`, `run`, `checking`, `nextCommand`, `layout`, `window`, `props`).
- `mods/router-quota/` (`mod.json`, `main.js`, `model.js`, `config.js`, `source.js`, `lan-http.js`, `config.example.json`) using `InputState`/`Input` + `openOverlay` for Settings/Login dialogs, `writeTextFile` CAS, bounded `exec("curl", ...)` GET for unauthenticated reads (`-q` first, `--max-redirs 0`, `--proto =http,https`), native `fetch` (Herdr 30s timeout, cross-origin Authorization/downgrade blocked) for HTTPS Bearer reads, and native `net.connect` (`lanHttp`) for opted-in literal private LAN HTTP login + `auth_token` cookie GET reads.

**Watch out:**
- Requires `mods/router-quota/config.local.json` (`baseUrl`) in the active Herdr app folder before live polling starts; never calls `exec()` when absent/invalid. An unauthenticated `401` is never bypassed.
- Internal Hermes workers/sub-agents without a live `herdr-core` terminal are not exposed by `terminals()` and are not shown.
- Must pass `herdr-app check` on each mod in an active Herdr home context (`checking()` guards I/O and command loops).

**Done when:**
- `node --test tests/*.test.mjs` passes (`workers.test.mjs`, `quota.test.mjs`, `quota-config.test.mjs`, `quota-login.test.mjs`, `layout.test.mjs`).
- `herdr-app check` exits `0` for `workers`, `router-quota`, and `personal-tabs`, and `herdr-app do layout.switch '{"name":"personal"}'` produces `errors: []` in `herdr-app status` (rollback: `herdr-app do layout.switch '{"name":"main"}'`).
- `layouts/personal.json` preserves `main`, `files`, and `changes` while placing `quota` before `sidebar-footer`, `workers` in `panel-body`, and `personal-tabs` in `tabs`.
