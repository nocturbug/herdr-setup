import { View, div } from "gpui-kit";
import { Button, v_flex, h_flex, Progress, ProgressTrack, ProgressIndicator } from "gpui-base";
import {
  spaces,
  agents,
  panes,
  terminals,
  checking,
  exec,
  pickFolder,
  readTextFile,
  shared,
  setShared,
  appHome,
  props,
  theme,
  closeOverlay,
  nextCommand,
} from "herdr";

const BOARD_MAP_SHARED_KEY = "personal.kanban.boards.v1";
const BOARD_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PLAN_MODES = ["detect", "plan", "apply"];
const TOTAL_STEPS = 6;
const applyBySpace = new Map();

const ROLES = [
  { role: "Athena", display: "Athena - Frontend" },
  { role: "Hephaestus", display: "Hephaestus - Backend" },
  { role: "Themis", display: "Themis - Code Review" },
  { role: "Argus", display: "Argus - Debug" },
  { role: "Atlas", display: "Atlas - Heavy Tasks" },
];

function readBoardMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [spaceId, slug] of Object.entries(raw)) {
    if (typeof spaceId !== "string" || !spaceId || spaceId.includes("/")) continue;
    if (typeof slug === "string" && BOARD_SLUG_RE.test(slug)) out[spaceId] = slug;
  }
  return out;
}

function boardBinding(map, liveSpaceIds, spaceId, board) {
  if (map[spaceId] && map[spaceId] !== board) {
    throw new Error("Board changed after review. Run Review again before binding.");
  }
  const next = { ...map, [spaceId]: board };
  for (const [owner, slug] of Object.entries(map)) {
    if (owner === spaceId || slug !== board) continue;
    if (liveSpaceIds.has(owner)) {
      throw new Error(`Board "${board}" is already bound to another open Space.`);
    }
    delete next[owner];
  }
  return next;
}

function isBoardSlug(slug) {
  return typeof slug === "string" && BOARD_SLUG_RE.test(slug);
}

function isAbsolutePath(p) {
  if (typeof p !== "string") return false;
  const s = p.trim();
  if (!s || /[\r\n\0]/.test(s)) return false;
  return /^[A-Za-z]:[\\/]/.test(s) || s.startsWith("/") || /^\\\\[^\\]+\\[^\\]+/.test(s);
}

export default class ProjectTeam extends View {
  init(_props, cx) {
    const p = props();
    this.overlayId = p?.overlay ?? null;
    this.focus = cx.focus_handle();
    this.spaceId = null;
    this.spaceName = "";
    this.tabId = null;
    this.tabName = "";
    this.parent = null;
    this.parentError = null;
    this.scopeError = null;
    this.boundBoard = null;
    this.board = null;
    this.folder = "";
    this.plan = null;
    this.planBoard = null;
    this.planKey = null;
    this.result = null;
    this.busy = null;
    this.error = null;
    this.partial = null;
    this.done = false;
    this.closed = false;

    const active = spaces().find((s) => s.active) ?? null;
    if (!active || active.machine || active.id.includes("/")) {
      this.scopeError = "Initialize Project Team requires an active local Space.";
      return;
    }
    const tab = active.tabs.find((t) => t.active) ?? null;
    if (!tab) {
      this.scopeError = "No active tab in this Space.";
      return;
    }
    this.spaceId = active.id;
    this.spaceName = active.name;
    this.tabId = tab.id;
    this.tabName = tab.name;

    const located = this.locateParent();
    this.parent = located.parent;
    this.parentError = located.error;

    const rawMap = readBoardMap(shared(BOARD_MAP_SHARED_KEY));
    this.boundBoard = rawMap[this.spaceId] ?? null;
    this.board = this.boundBoard;

    if (checking()) return;
    this.focus.focus();
    if (this.parent) this.detectFolder(cx);
    cx.timer.every(750, (cx) => this.pollProgress(cx));
    cx.spawn((cx) => this.listen(cx));
  }

  async listen(cx) {
    while (!this.closed) {
      const cmd = await nextCommand();
      if (cmd === "preview") this.request("plan", cx);
      else if (cmd === "initialize") this.request("apply", cx);
    }
  }

  locateParent() {
    const space = spaces().find((s) => s.active) ?? null;
    if (!space || space.machine || space.id.includes("/")) {
      return { parent: null, error: "Active local Space is unavailable." };
    }
    if (space.id !== this.spaceId) {
      return { parent: null, error: "The active Space changed. Close and reopen this dialog." };
    }
    const tab = space.tabs.find((t) => t.active) ?? null;
    if (!tab || tab.id !== this.tabId) {
      return { parent: null, error: "The active tab changed. Close and reopen this dialog." };
    }
    const agentsList = agents() ?? [];
    const panesList = panes() ?? [];
    const live = new Map(
      (terminals() ?? [])
        .filter((t) => t && t.state === "live" && typeof t.address === "string")
        .map((t) => [t.address, t]),
    );
    const tabPanes = new Set(
      panesList
        .filter((p) => p && p.tab === tab.id && typeof p.terminal === "string")
        .map((p) => p.terminal),
    );
    const tabAgents = new Set(
      agentsList
        .filter((a) => a && a.space === space.id && a.tab === tab.id && typeof a.address === "string")
        .map((a) => a.address),
    );
    const found = [];
    for (const [address, t] of live) {
      if (!tabPanes.has(address) && !tabAgents.has(address)) continue;
      const agent = agentsList.find((a) => a?.address === address) ?? null;
      const pane = panesList.find((p) => p?.terminal === address) ?? null;
      const keys = [
        agent?.program?.key,
        agent?.app,
        pane?.program?.key,
        pane?.app,
        t?.status?.app,
        typeof t?.program === "string" ? t.program : t?.program?.key,
      ];
      if (!keys.some((k) => typeof k === "string" && k.trim().toLowerCase() === "hermes")) continue;
      const parentAddr = typeof t.parent === "string" ? t.parent.trim() : "";
      if (parentAddr && parentAddr !== address) continue;
      found.push(address);
    }
    if (found.length === 0) {
      return { parent: null, error: "No direct Hermes agent found in the active tab." };
    }
    if (found.length > 1) {
      return { parent: null, error: "Multiple direct Hermes agents in the active tab; exactly one is required." };
    }
    return { parent: found[0], error: null };
  }

  verifyParent() {
    const located = this.locateParent();
    if (located.error) return located.error;
    if (!this.parent || located.parent !== this.parent) {
      return "The direct Hermes parent changed. Close and reopen this dialog.";
    }
    return null;
  }

  isScopeCurrent() {
    const space = spaces().find((s) => s.active) ?? null;
    if (!space || space.machine || space.id.includes("/") || space.id !== this.spaceId) return false;
    const tab = space.tabs.find((t) => t.active) ?? null;
    return Boolean(tab && tab.id === this.tabId);
  }

  contextKey() {
    return `${this.spaceId}|${this.tabId}|${this.parent}|${this.folder}`;
  }

  detectFolder(cx) {
    if (checking() || this.busy || this.closed || this.verifyParent()) return;
    this.busy = "detect";
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const out = await this.runProvision("detect");
        if (this.closed || this.verifyParent()) return;
        if (out?.space_id !== this.spaceId || out?.parent !== this.parent || !isAbsolutePath(out?.folder)) {
          throw new Error("Could not verify the Hermes project folder.");
        }
        this.folder = out.folder;
        this.detected = true;
      } catch (err) {
        this.error = String(err?.message || "Could not detect the folder. Choose it manually or retry.");
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  chooseFolder(cx) {
    if (checking() || this.busy || this.done) return;
    this.busy = "folder";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const picked = await pickFolder({ prompt: "Choose project folder" });
        if (!this.closed && this.isScopeCurrent() && isAbsolutePath(picked)) {
          this.folder = picked.trim();
          this.detected = false;
          this.plan = null;
          this.planBoard = null;
          this.planKey = null;
          this.error = null;
          this.partial = null;
          this.board = this.boundBoard;
        }
      } catch (err) {
        this.error = String(err?.message || "Folder picker failed");
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  async runProvision(mode) {
    if (!PLAN_MODES.includes(mode)) throw new Error("Unsupported provision mode.");
    const base = String(appHome() ?? "").replace(/[\\/]+$/, "");
    if (!base) throw new Error("Herdr app home is unavailable.");
    if (/[\r\n\0]/.test(base)) throw new Error("Herdr app home path is invalid.");
    const cfgRaw = await readTextFile(`${base}/mods/project-team/config.local.json`);
    let cfg = null;
    try {
      cfg = cfgRaw ? JSON.parse(cfgRaw) : null;
    } catch {
      cfg = null;
    }
    const py = typeof cfg?.python === "string" ? cfg.python.trim() : "";
    if (!py || /[\r\n\0]/.test(py) || !(/^[A-Za-z]:[\\/]/.test(py) || py.startsWith("/"))) {
      throw new Error("config.local.json needs an absolute python path.");
    }
    const script = `${base}/mods/project-team/provision.py`;
    const argv = [script, mode, this.spaceId, this.parent, this.folder, JSON.stringify(readBoardMap(shared(BOARD_MAP_SHARED_KEY)))];
    const timeout = mode === "apply" ? 240_000 : 30_000;
    if (mode === "apply") {
      if (applyBySpace.has(this.spaceId)) throw new Error("Initialization for this Space is already running.");
      const id = Date.now().toString(16).padStart(12, "0")
        + Math.floor(Math.random() * 2 ** 48).toString(16).padStart(12, "0");
      this.progressPath = `${base}/data/project-team/progress-${id}.json`;
      applyBySpace.set(this.spaceId, this.progressPath);
      argv.push("--expected-board", this.planBoard, "--progress-id", id);
    }
    let res;
    try {
      res = await exec(py, argv, { timeout: timeout });
    } finally {
      if (mode === "apply" && applyBySpace.get(this.spaceId) === this.progressPath) applyBySpace.delete(this.spaceId);
    }
    const stdout = String(res?.stdout ?? "").trim();
    if (!res || res.code !== 0) {
      let detail;
      try { detail = JSON.parse(stdout)?.error; } catch {}
      throw new Error(typeof detail === "string" ? detail.slice(0, 400) : "Provisioning failed. Run Review again before retrying.");
    }
    if (!stdout) throw new Error("provision returned no output.");
    try {
      return JSON.parse(stdout);
    } catch {
      throw new Error("provision returned invalid JSON.");
    }
  }

  request(mode, cx) {
    if (checking() || this.busy || this.done) return;
    if (mode === "plan") {
      if (!this.folder) {
        this.error = "Choose the project folder with the folder picker first.";
        cx.notify();
        return;
      }
      if (!this.partial && this.readyToInitialize()) return;
    }
    if (mode === "apply" && (this.partial || !this.readyToInitialize())) return;
    const parentErr = this.verifyParent();
    if (parentErr) {
      this.parentError = parentErr;
      this.error = parentErr;
      cx.notify();
      return;
    }
    if (!this.isScopeCurrent()) {
      this.error = "The active Space or tab changed. Close and reopen this dialog.";
      cx.notify();
      return;
    }
    if (!isAbsolutePath(this.folder)) {
      this.error = "Choose an absolute project folder with the folder picker.";
      cx.notify();
      return;
    }
    this.busy = mode;
    if (mode === "apply") {
      this.progress = { completed: 0, total: TOTAL_STEPS, message: "Checking the project and Kanban board…" };
      this.progressPath = null;
      this.startedAt = Date.now();
      this.elapsed = 0;
    }
    this.error = null;
    this.partial = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const out = await this.runProvision(mode);
        if (this.closed || !this.isScopeCurrent() || this.verifyParent()) {
          throw new Error("Space, tab, or Hermes parent changed. Reopen the dialog to inspect the result.");
        }
        if (mode === "plan") {
          if (
            !out || typeof out !== "object"
            || out.space_id !== this.spaceId
            || out.parent !== this.parent
            || typeof out.folder !== "string" || !out.folder.trim()
            || !isBoardSlug(out.board)
            || !out.roster || typeof out.roster !== "object"
            || !out.roster.existing
            || !Array.isArray(out.roster.missing)
          ) {
            throw new Error("Invalid plan result from provision script.");
          }
          this.plan = out.roster;
          this.planBoard = out.board;
          this.board = out.board;
          this.folder = out.folder;
          this.planKey = this.contextKey();
        } else {
          this.handleApplyResult(out);
        }
      } catch (err) {
        const msg = String(err?.message || "Provision request failed");
        if (mode === "apply") {
          this.partial = `Partial failure: ${msg}`;
        } else {
          this.error = msg;
          this.plan = null;
          this.planBoard = null;
          this.planKey = null;
        }
      } finally {
        if (this.busy === mode) this.busy = null;
        cx.notify();
      }
    });
  }

  handleApplyResult(out) {
    if (
      !out || typeof out !== "object"
      || out.space_id !== this.spaceId
      || out.parent !== this.parent
      || out.folder !== this.folder
      || !isBoardSlug(out.board)
      || !out.workers || typeof out.workers !== "object"
    ) {
      throw new Error("Team initialization returned an incomplete result.");
    }
    for (const r of ROLES) {
      const w = out.workers[r.role];
      if (!w || typeof w !== "object" || typeof w.address !== "string" || !w.address.trim()) {
        throw new Error(`Worker ${r.role} is missing from the apply result.`);
      }
    }
    if (!this.isScopeCurrent()) {
      throw new Error("Team initialized, but the active Space or tab changed before binding. Reopen the dialog.");
    }
    const parentErr = this.verifyParent();
    if (parentErr) throw new Error(`Team initialized, but the parent changed before binding. ${parentErr}`);
    if (out.board !== this.planBoard) throw new Error("Board changed after review. Run Review again before binding.");
    const rawMap = readBoardMap(shared(BOARD_MAP_SHARED_KEY));
    const liveSpaceIds = new Set(spaces().map((s) => s.id));
    const next = boardBinding(rawMap, liveSpaceIds, this.spaceId, out.board);
    setShared(BOARD_MAP_SHARED_KEY, next);
    const readback = readBoardMap(shared(BOARD_MAP_SHARED_KEY));
    if (readback[this.spaceId] !== out.board || Object.entries(readback).some(([id, slug]) => id !== this.spaceId && slug === out.board)) {
      throw new Error("Board binding read-back did not match.");
    }
    this.result = out;
    this.progress = { completed: TOTAL_STEPS, total: TOTAL_STEPS,
      message: out.workers.Atlas.needs_trust ? "Setup saved · Atlas needs folder trust" : "Project team verified" };
    this.elapsed = Math.floor((Date.now() - this.startedAt) / 1000);
    this.board = out.board;
    this.plan = null;
    this.planBoard = null;
    this.planKey = null;
    this.partial = null;
    this.error = null;
    this.done = true;
    if (!out.workers.Atlas.needs_trust) this.close();
  }

  readyToInitialize() {
    return Boolean(
      this.plan
      && this.planBoard
      && this.planKey === this.contextKey()
      && this.isScopeCurrent()
      && !this.done,
    );
  }

  pollProgress(cx) {
    if (this.closed || this.busy !== "apply") return;
    this.elapsed = Math.floor((Date.now() - this.startedAt) / 1000);
    cx.notify();
    if (!this.progressPath || this.readingProgress) return;
    const path = this.progressPath;
    this.readingProgress = true;
    cx.spawn(async (cx) => {
      try {
        const value = JSON.parse(await readTextFile(this.progressPath));
        if (!this.closed && this.busy === "apply" && path === this.progressPath
          && value?.total === TOTAL_STEPS && Number.isInteger(value.completed)
          && value.completed >= this.progress.completed && value.completed <= TOTAL_STEPS
          && typeof value.message === "string" && value.message.length <= 160) {
          this.progress = value;
          cx.notify();
        }
      } catch {
        // The scoped snapshot may not exist yet or may be removed at completion.
      } finally {
        this.readingProgress = false;
      }
    });
  }

  renderProgress(t) {
    const { completed, total, message } = this.progress;
    const percent = completed * 100 / total;
    return v_flex().gap(6).p(8).rounded(6).bg(t.surface)
      .child(h_flex().gap(8).justify_between()
        .child(div().min_w(0).text_color(t.foreground).child(message))
        .child(div().flex_none().text_color(t.muted).child(`${completed}/${total} · ${this.elapsed}s`)))
      .child(Progress.new("project-team-progress").value(percent).accessibility_label("Project team setup progress")
        .child(ProgressTrack.new().w_full().h(6).rounded(3).bg(t.raised).overflow_hidden()
          .child(ProgressIndicator.new().w(`${percent}%`).h_full().bg(t.accent))));
  }

  roleStatus() {
    const existing = new Set();
    const missing = new Set();
    const plan = this.plan;
    if (plan) {
      const ex = plan.existing;
      if (Array.isArray(ex)) {
        for (const item of ex) {
          const role = typeof item === "string" ? item : item?.role;
          if (role) existing.add(role);
        }
      } else if (ex && typeof ex === "object") {
        for (const role of Object.keys(ex)) existing.add(role);
      }
      for (const item of plan.missing ?? []) {
        const role = typeof item === "string" ? item : item?.role;
        if (role) missing.add(role);
      }
    }
    return { existing, missing };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.focus?.release?.();
    } catch {}
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  renderInfoRow(t, label, value, tone) {
    return h_flex()
      .items_center()
      .gap(8)
      .child(div().w(62).flex_none().text_size(11).text_color(t.muted).child(label))
      .child(div().min_w(0).truncate().text_size(11.5).text_color(tone ?? t.foreground).child(value));
  }

  render() {
    const t = theme();
    const busy = Boolean(this.busy);
    const scopeErr = this.scopeError || (this.isScopeCurrent() ? null : "Active Space or tab changed. Close and reopen this dialog.");
    const live = this.scopeError ? { parent: this.parent, error: this.parentError } : this.locateParent();
    const parentErr = scopeErr ? null : (live.error || (this.parent && live.parent !== this.parent ? "The direct Hermes parent changed. Close and reopen this dialog." : this.parentError));
    const { existing, missing } = this.roleStatus();
    const canReview = !busy && !scopeErr && !parentErr && Boolean(this.parent) && Boolean(this.folder) && !this.done && (Boolean(this.partial) || !this.readyToInitialize());
    const canInitialize = !busy && !scopeErr && !parentErr && !this.partial && this.readyToInitialize();
    const notice = this.busy === "detect" ? "Detecting the Hermes working directory…"
      : this.busy === "plan" ? "Checking the board and existing workers…"
      : this.detected ? "Folder detected from the active Hermes session." : null;

    return v_flex()
      .id("project-team-dialog")
      .track_focus(this.focus)
      .size_full()
      .min_h(0)
      .p(16)
      .gap(10)
      .rounded(8)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (!busy) this.close();
          cx.stop_propagation();
        }
      })
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(14).font_semibold().child("Initialize Project Team"))
          .child(
            Button.new("project-team-close")
              .px(6)
              .py(2)
              .rounded(4)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .accessibility_label("Close dialog")
              .disabled(busy)
              .on_click(() => this.close())
              .child("✕"),
          ),
      )
      .child(v_flex().id("project-team-body").flex_1().min_h(0).overflow_y_scrollbar().gap(8)
      .when(Boolean(scopeErr), (el) =>
        el.child(div().text_size(11).text_color(t.blocked).child(scopeErr)),
      )
      .when(Boolean(parentErr), (el) =>
        el.child(div().text_size(11).text_color(t.blocked).child(parentErr)),
      )
      .child(this.renderInfoRow(t, "Space", this.spaceName ? `${this.spaceName} · tab ${this.tabName}` : "(unavailable)"))
      .child(this.renderInfoRow(t, "Parent", this.parent || "(not found)", this.parent ? undefined : t.blocked))
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .child(div().w(62).flex_none().text_size(11).text_color(t.muted).child("Folder"))
          .child(
            div()
              .min_w(0)
              .flex_1()
              .truncate()
              .text_size(11.5)
              .text_color(this.folder ? t.foreground : t.blocked)
              .tooltip(this.folder || "Choose a project folder")
              .child(this.folder || "Not detected"),
          )
          .when(!this.folder && !!this.parent && !scopeErr && !parentErr, (el) => el.child(
            Button.new("project-team-redetect").px(8).h(24)
              .disabled(busy).accessibility_label("Detect project folder again")
              .on_click((_e, cx) => this.detectFolder(cx)).child("Detect again"),
          ))
          .child(
            Button.new("project-team-pick-folder")
              .h(24)
              .px(8)
              .rounded(5)
              .flex()
              .items_center()
              .gap(4)
              .bg(t.raised)
              .text_color(t.foreground)
              .text_size(11)
              .accessibility_label("Choose project folder")
              .disabled(busy || this.done)
              .on_click((_e, cx) => this.chooseFolder(cx))
              .child("Choose folder…"),
          ),
      )
      .child(this.renderInfoRow(t, "Board", this.board || "(pending review)", this.board ? undefined : t.muted))
      .child(
        v_flex()
          .gap(4)
          .p(8)
          .rounded(6)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .child(div().text_size(11).font_medium().text_color(t.muted).child("Planned worker roles"))
          .children(
            ROLES.map((r) => {
              const isExisting = existing.has(r.role);
              const isMissing = missing.has(r.role);
              const worker = this.result?.workers?.[r.role];
              const status = worker
                ? worker.needs_trust ? "Trust required" : `${worker.reused ? "Reused" : "Initialized"} · ${worker.address}`
                : isExisting
                  ? "Existing"
                  : isMissing
                    ? this.busy === "apply" && this.progress.role === r.role ? "Setting up…" : "To create"
                    : "Not reviewed";
              const tone = worker?.needs_trust ? t.blocked : (worker || isExisting) ? t.done : isMissing ? t.accent : t.dim;
              return h_flex()
                .items_center()
                .justify_between()
                .gap(8)
                .child(div().truncate().text_size(11.5).child(r.display))
                .child(div().flex_none().text_size(11).text_color(tone).child(status));
            }),
          ),
      )
      .when(this.busy === "apply" || Boolean(this.result), (el) => el.child(this.renderProgress(t)))
      .when(this.busy !== "apply" && !this.result && Boolean(notice), (el) =>
        el.child(div().text_size(11).text_color(t.muted).child(notice)),
      )
      .when(Boolean(this.partial), (el) =>
        el.child(
          div()
            .p(8)
            .rounded(6)
            .bg(t.background)
            .border_1()
            .border_color(t.blocked)
            .text_size(11)
            .text_color(t.blocked)
            .child(this.partial),
        ),
      )
      .when(Boolean(this.error), (el) =>
        el.child(div().text_size(11).text_color(t.blocked).child(this.error)),
      )
      .when(Boolean(this.result), (el) =>
        el.child(
          div()
            .p(8)
            .rounded(6)
            .bg(t.background)
            .text_size(11)
            .text_color(t.done)
            .child(this.result.workers.Atlas.needs_trust
              ? `Board ${this.result.board} is linked. Open Workers > Atlas > Peek and review the folder trust prompt.`
              : `Project team ready on board ${this.result.board}. Board binding saved for this Space.`),
        ),
      )
      )
      .child(
        h_flex()
          .justify_end()
          .items_center()
          .gap(8)

          .child(
            Button.new("project-team-preview")
              .h(28)
              .px(12)
              .rounded(6)
              .flex()
              .items_center()
              .bg(canReview ? t.raised : t.surface)
              .text_color(canReview ? t.foreground : t.muted)
              .when(canReview, (el) => el.hover((s) => s.bg(t.hover)))
              .accessibility_label("Review project team")
              .disabled(!canReview)
              .on_click((_e, cx) => this.request("plan", cx))
              .child(this.busy === "plan" ? "Reviewing…" : this.partial ? "Retry review" : "Review"),
          )
          .child(
            Button.new("project-team-initialize")
              .h(28)
              .px(12)
              .rounded(6)
              .flex()
              .items_center()
              .bg(canInitialize ? t.solid : t.raised)
              .text_color(canInitialize ? t.solid_foreground : t.muted)
              .font_medium()
              .accessibility_label("Initialize project team")
              .disabled(!canInitialize)
              .on_click((_e, cx) => this.request("apply", cx))
              .child(this.busy === "apply" ? "Initializing…" : "Initialize"),
          ),
      );
  }
}
