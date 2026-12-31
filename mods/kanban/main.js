import { View, div } from "gpui-kit";
import { Button, v_flex, h_flex, ScrollHandle, InputState, Input } from "gpui-base";
import {
  spaces,
  checking,
  run,
  exec,
  appHome,
  readTextFile,
  home,
  pickFolder,
  openOverlay,
  closeOverlay,
  props,
  theme,
  window,
  shared,
  setShared,
  nextCommand,
} from "herdr";
import {
  BOARD_MAP_SHARED_KEY,
  boardSlug,
  boardWorkspace,
  canAccessBoard,
  canBindBoardToSpace,
  groupTasksByLane,
  isAbsoluteWorkspacePath,
  isCurrentRequest,
  isLocalScope,
  readBoardMap,
  spaceBoardSlug,
  teamHandoff,
  workspaceMatchesSpace,
} from "./model.js";
import {
  createBoard,
  hermesCliPath,
  listBoards,
  getBoardActivity,
  showTask,
  runTeamTask,
} from "./client.js";

const POLL_INTERVAL_MS = 1_000;

const LANE_DEFS = [
  { id: "backlog", title: "Backlog" },
  { id: "ready", title: "Ready" },
  { id: "running", title: "In progress" },
  { id: "attention", title: "Needs attention" },
  { id: "done", title: "Done" },
];

/** @type {Record<string, string>} */
const STATUS_DISPLAY = {
  triage: "Triage",
  todo: "Todo",
  ready: "Ready",
  running: "Running",
  blocked: "Blocked",
  scheduled: "Scheduled",
  review: "Review",
  done: "Done",
  archived: "Archived",
};

function runningTaskActivity(task, runActivity) {
  if (task?.status !== "running") return null;
  if (!task?.id || !runActivity || typeof runActivity !== "object") return "unverified";
  const state = Object.prototype.hasOwnProperty.call(runActivity, task.id) ? runActivity[task.id] : null;
  if (state === "running" || state === "paused") return state;
  return "unverified";
}

/** @type {Record<string, string>} */
const TEAM_STATUS = {
  backlog: "Backlog", ready: "Ready", reserved: "Delivery pending", delivered: "Awaiting worker",
  accepted: "In progress", working: "In progress", review: "Under review", attention: "Needs attention", uncertain: "Delivery unverified",
};

/** @param {{id: string, status: string}} task @param {Record<string, string>} runActivity @param {import('./model.js').ManualCardState | null | undefined} manual */
function formatStatusLabel(task, runActivity, manual) {
  if (manual) return TEAM_STATUS[manual.state] ?? "Unverified";
  const activity = runningTaskActivity(task, runActivity);
  if (activity === "running") return "Running";
  if (activity === "paused") return "Paused";
  if (activity === "unverified") return "Unverified";
  return STATUS_DISPLAY[task?.status] ?? String(task?.status ?? "Unknown");
}

function statusTone(t, taskOrStatus, runActivity) {
  const status = typeof taskOrStatus === "string" ? taskOrStatus : taskOrStatus?.status;
  if (status === "running") {
    const activity = typeof taskOrStatus === "string" ? null : runningTaskActivity(taskOrStatus, runActivity);
    return activity === "running" ? t.working : t.muted;
  }
  if (status === "blocked" || status === "scheduled" || status === "review") return t.blocked;
  if (status === "done") return t.done;
  if (status === "ready") return t.accent;
  return t.muted;
}

export default class Kanban extends View {
  init(_props, cx) {
    const p = props();
    this.overlayId = p?.overlay ?? null;
    this.mode = p?.mode ?? null;

    if (this.mode) {
      this.initOverlay(p, cx);
      return;
    }

    const initialActiveSpace = spaces().find((s) => s.active) ?? null;
    this.spaceId = typeof p?.spaceId === "string"
      ? p.spaceId
      : initialActiveSpace && isLocalScope(initialActiveSpace)
        ? initialActiveSpace.id
        : null;
    this.handle = cx.focus_handle();
    this.detailScroll = ScrollHandle.new();
    this.inFlightGen = null;
    this.manualRefresh = false;
    this.detailInFlight = false;
    this.detailRefreshPending = false;
    this.mutating = false;
    this.generation = 0;
    this.scopeGeneration = 0;
    this.detailGeneration = 0;
    this.renderedScopeKey = "";
    /** @type {{slug: string, default_workdir?: string|null}|null} */
    this.boundBoard = null;
    this.boards = [];
    this.boardsLoaded = false;
    this.boardsLoading = false;
    this.showBoardPicker = false;
    /** @type {import('./client.js').BoardCard[]} */
    this.tasks = [];
    this.tasksLoaded = false;
    this.runActivity = {};
    /** @type {Record<string, import('./model.js').ManualCardState>} */
    this.teamFlow = {};
    this.selectedTaskId = null;
    this.detail = null;
    this.error = null;
    this.actionError = null;
    this.narrowLane = "backlog";
    this.rowWidth = 1000;

    if (checking()) return;

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          this.handle.focus();
          cx.notify();
        } else if (cmd === "new-board") {
          if (this.isBoardVisible() && !this.mutating) {
            this.openNewBoard();
            cx.notify();
          }
        } else if (cmd === "refresh") {
          const active = this.activeScope();
          const nextKey = active.space ? `${active.space.id}::${active.board ?? ""}` : "";
          if (nextKey !== this.renderedScopeKey) this.resetForScope(nextKey);
          if (this.showBoardPicker) this.refreshBoards(cx);
          this.refreshTasks(cx, { manual: true });
          cx.notify();
        }
      }
    });

    this.handle.focus();

    if (this.canLoadBoard()) this.refreshTasks(cx);

    cx.timer.every(POLL_INTERVAL_MS, (cx) => {
      if (this.canLoadBoard() && !this.mutating) {
        this.refreshTasks(cx);
      }
    });
  }

  initOverlay(p, cx) {
    const activeSpace = spaces().find((s) => s.active) ?? null;
    this.overlayScope = {
      spaceId: typeof p?.spaceId === "string" ? p.spaceId : activeSpace?.id ?? null,
    };
    this.overlayFocus = cx.focus_handle();
    this.overlayState = {
      saving: false,
      error: null,
    };

    if (this.mode === "new-board") {
      const slugInput = InputState.new({
        placeholder: "board-slug (lowercase kebab-case)",
        value: "",
      });
      const workdirInput = InputState.new({
        placeholder: "Absolute workspace folder (e.g. F:/Project/...)",
        value: "",
      });
      const nameInput = InputState.new({
        placeholder: "Display name (optional)",
        value: "",
      });
      this.overlayInputs = { slug: slugInput, workdir: workdirInput, name: nameInput };
      if (!checking()) slugInput.focus();
    } else {
      this.overlayInputs = {};
    }
  }

  releaseOverlayInputs() {
    if (this.overlayInputs) {
      for (const input of Object.values(this.overlayInputs)) {
        try { input?.release(); } catch {}
      }
      this.overlayInputs = null;
    }
    try { this.overlayFocus?.release(); } catch {}
    this.overlayFocus = null;
  }

  closeCurrentOverlay() {
    this.releaseOverlayInputs();
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  async close() {
    if (this.mode) {
      this.releaseOverlayInputs();
    }
  }

  closeBoardOverlay() {
    if (this.overlayId) {
      closeOverlay(this.overlayId);
    }
  }

  activeScope() {
    const space = spaces().find((s) => s.active) ?? null;
    if (!space || !isLocalScope(space)) {
      return { space: null, spaceId: null, board: null, generation: this.generation };
    }
    if (!this.spaceId || space.id !== this.spaceId) {
      return { space: null, spaceId: null, board: null, generation: this.generation };
    }
    const board = spaceBoardSlug(shared(BOARD_MAP_SHARED_KEY), space);
    return { space, spaceId: space.id, board, generation: this.generation };
  }

  resetForScope(scopeKey) {
    this.renderedScopeKey = scopeKey;
    this.boundBoard = null;
    this.inFlightGen = null;
    this.manualRefresh = false;
    this.detailInFlight = false;
    this.detailRefreshPending = false;
    this.mutating = false;
    this.generation += 1;
    this.scopeGeneration += 1;
    this.detailGeneration += 1;
    this.tasks = [];
    this.tasksLoaded = false;
    this.runActivity = {};
    this.teamFlow = {};
    this.selectedTaskId = null;
    this.detail = null;
    this.error = null;
    this.actionError = null;
  }

  isBoardVisible() {
    if (checking()) return false;
    if (window()?.visible === false) return false;
    const { space } = this.activeScope();
    return Boolean(space);
  }

  canLoadBoard() {
    if (!this.isBoardVisible()) return false;
    const { space, board } = this.activeScope();
    return Boolean(space && canAccessBoard(space, board));
  }

  cliPath() {
    return hermesCliPath(home(), window()?.platform);
  }

  refreshBoards(cx) {
    if (checking() || this.boardsLoading) return;
    const path = this.cliPath();
    if (!path) {
      this.error = "Hermes CLI path is unavailable";
      cx.notify();
      return;
    }
    this.boardsLoading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const list = await listBoards({ exec, hermesPath: path });
        this.boards = list;
        this.boardsLoaded = true;
      } catch (err) {
        this.error = String(err?.message || "Failed to list Kanban boards");
      } finally {
        this.boardsLoading = false;
        cx.notify();
      }
    });
  }

  /** @param {import('gpui-kit').Context} cx */
  refreshTasks(cx, { force = false, manual = false } = {}) {
    if (checking()) return;
    if (this.mutating && !force) return;
    const scope = this.activeScope();
    if (!scope.space || !canAccessBoard(scope.space, scope.board)) return;
    const key = `${scope.spaceId}::${scope.board}`;
    if (this.renderedScopeKey !== key) this.resetForScope(key);
    if (this.inFlightGen === this.generation) {
      if (manual) {
        this.manualRefresh = true;
        cx.notify();
      }
      return;
    }

    const req = { spaceId: scope.spaceId, board: scope.board, generation: ++this.generation };
    this.inFlightGen = req.generation;
    this.manualRefresh = manual;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const root = String(appHome() ?? "").replace(/[\\/]+$/, "");
        const cfg = JSON.parse(await readTextFile(`${root}/mods/project-team/config.local.json`));
        if (!isCurrentRequest(this.activeScope(), req)) return;
        const { board: boardMeta, tasks: list, activity, flow } = await getBoardActivity({
          space: scope.space, board: scope.board,
          appRoot: root, python: cfg?.python, exec,
        });
        if (!isCurrentRequest(this.activeScope(), req)) return;
        const selectedChanged = this.selectedTaskId && (
          JSON.stringify(this.tasks.find(t => t.id === this.selectedTaskId)) !== JSON.stringify(list.find(t => t.id === this.selectedTaskId))
          || JSON.stringify(this.teamFlow[this.selectedTaskId]) !== JSON.stringify(flow[this.selectedTaskId])
        );
        this.tasks = list;
        this.boundBoard = boardMeta;
        this.error = null;
        this.tasksLoaded = true;
        this.runActivity = activity;
        this.teamFlow = flow;
        if (this.selectedTaskId && !list.some((t) => t.id === this.selectedTaskId)) {
          this.selectedTaskId = null;
          this.detail = null;
        } else if (this.selectedTaskId && (force || this.manualRefresh || selectedChanged || !this.detail)) {
          if (!this.detailInFlight) this.loadTaskDetail(this.selectedTaskId, cx);
          else if (force || this.manualRefresh || selectedChanged) this.detailRefreshPending = true;
        }
      } catch (err) {
        if (!isCurrentRequest(this.activeScope(), req)) return;
        this.runActivity = {};
        this.error = String(err?.message || "Failed to load Kanban tasks");
      } finally {
        if (this.inFlightGen === req.generation) {
          this.inFlightGen = null;
          this.manualRefresh = false;
        }
        cx.notify();
      }
    });

  }

  loadTaskDetail(id, cx) {
    if (checking() || !id) return;
    const scope = this.activeScope();
    if (!scope.space || !canAccessBoard(scope.space, scope.board)) return;
    const path = this.cliPath();
    if (!path) return;

    const req = { spaceId: scope.spaceId, board: scope.board, generation: ++this.detailGeneration };
    this.detailInFlight = true;
    this.detailRefreshPending = false;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const data = await showTask({
          space: scope.space,
          board: scope.board,
          taskId: id,
          exec,
          hermesPath: path,
        });
        const cur = this.activeScope();
        if (
          !cur.space
          || cur.spaceId !== req.spaceId
          || cur.board !== req.board
          || this.detailGeneration !== req.generation
          || this.selectedTaskId !== id
        ) {
          return;
        }
        this.detail = data;
      } catch (err) {
        const cur = this.activeScope();
        if (
          cur.space
          && cur.spaceId === req.spaceId
          && cur.board === req.board
          && this.detailGeneration === req.generation
          && this.selectedTaskId === id
        ) {
          this.actionError = String(err?.message || "Failed to load task details");
        }
      } finally {
        if (this.detailGeneration === req.generation) {
          this.detailInFlight = false;
          const cur = this.activeScope();
          if (this.detailRefreshPending && !this.mutating && this.selectedTaskId === id
            && cur.spaceId === req.spaceId && cur.board === req.board) {
            this.loadTaskDetail(id, cx);
          }
        }
        cx.notify();
      }
    });
  }

  bindBoard(slug, cx) {
    const { space } = this.activeScope();
    if (!space) return;
    let valid;
    try {
      valid = boardSlug(slug);
    } catch {
      return;
    }
    const rawMap = readBoardMap(shared(BOARD_MAP_SHARED_KEY));
    if (!canBindBoardToSpace(rawMap, space.id, valid)) {
      this.error = `Board "${valid}" is already bound to another space.`;
      cx.notify();
      return;
    }
    setShared(BOARD_MAP_SHARED_KEY, { ...rawMap, [space.id]: valid });
    this.resetForScope(`${space.id}::${valid}`);
    this.showBoardPicker = false;
    cx.notify();
    this.refreshTasks(cx);
  }

  runMutation(task, boardWorkdir, label, fn, cx) {
    if (checking() || this.error || this.mutating || this.selectedTaskId !== task.id || this.teamFlow?.[task.id]?.state !== "ready") return;
    const scope = this.activeScope();
    if (!scope.space || !canAccessBoard(scope.space, scope.board)) return;
    if (!boardWorkdir || !workspaceMatchesSpace(task, boardWorkdir)) {
      this.actionError = `Workspace mismatch: ${label} via Hermes CLI or dashboard.`;
      cx.notify();
      return;
    }
    const req = {
      spaceId: scope.spaceId,
      board: scope.board,
      scopeGeneration: this.scopeGeneration,
      taskId: task.id,
    };
    // A pre-delivery detail response cannot overwrite the returned handoff.
    this.detailGeneration += 1;
    this.detailInFlight = false;
    this.mutating = true;
    this.actionError = null;
    cx.notify();

    cx.spawn(async (cx) => {
      let shouldRefresh = false;
      try {
        const res = await fn(scope);
        const cur = this.activeScope();
        if (!cur.space || cur.spaceId !== req.spaceId || cur.board !== req.board || this.scopeGeneration !== req.scopeGeneration) {
          return;
        }
        if (this.selectedTaskId === req.taskId) {
          this.detail = res;
        }
        shouldRefresh = true;
      } catch (err) {
        const cur = this.activeScope();
        if (cur.space && cur.spaceId === req.spaceId && cur.board === req.board && this.scopeGeneration === req.scopeGeneration) {
          if (this.selectedTaskId === req.taskId) {
            // Delivery may have been recorded even if the helper timed out. Require fresh detail before another action.
            this.detail = null;
            this.detailGeneration += 1;
            this.detailInFlight = false;
            this.actionError = err instanceof Error ? err.message : "Could not run this card";
          }
        }
      } finally {
        if (this.scopeGeneration === req.scopeGeneration) {
          this.mutating = false;
          if (shouldRefresh) this.refreshTasks(cx, { force: true });
        }
        cx.notify();
      }
    });
  }

  openNewBoard() {
    if (checking()) return;
    const { space, spaceId } = this.activeScope();
    if (!space) return;
    openOverlay({
      mod: "kanban",
      kind: "dialog",
      modal: true,
      width: 500,
      height: 390,
      props: { mode: "new-board", spaceId },
    });
  }

  overlayScopeChanged() {
    return spaces().find((s) => s.active)?.id !== this.overlayScope.spaceId;
  }

  pickNewBoardFolder(cx) {
    if (checking() || this.overlayState.saving) return;
    cx.spawn(async (cx) => {
      try {
        const picked = await pickFolder({ prompt: "Choose Kanban workspace folder" });
        if (picked && this.overlayInputs?.workdir) {
          this.overlayInputs.workdir.set_value(picked);
          this.overlayState.error = null;
          cx.notify();
        }
      } catch {}
    });
  }

  submitOverlay(cx) {
    if (checking() || this.mode !== "new-board" || this.overlayState.saving || this.overlayScopeChanged() || !this.overlayInputs) return;
    const targetScope = { ...this.overlayScope };
    const targetSpace = spaces().find((s) => s.id === targetScope.spaceId && isLocalScope(s)) ?? null;
    if (!targetSpace) {
      this.overlayState.error = "Local project space is unavailable";
      cx.notify();
      return;
    }
    const path = this.cliPath();
    if (!path) {
      this.overlayState.error = "Hermes CLI path is unavailable";
      cx.notify();
      return;
    }

    this.overlayState.saving = true;
    this.overlayState.error = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        if (this.mode === "new-board") {
          const slug = this.overlayInputs.slug.value().trim();
          const workdir = this.overlayInputs.workdir.value().trim();
          const name = this.overlayInputs.name.value().trim();
          if (!isAbsoluteWorkspacePath(workdir)) {
            throw new Error("Absolute workspace folder path is required");
          }
          const currentMap = readBoardMap(shared(BOARD_MAP_SHARED_KEY));
          if (!canBindBoardToSpace(currentMap, targetSpace.id, slug)) {
            throw new Error(`Kanban board "${slug}" is already bound to another space`);
          }
          const created = await createBoard({
            slug,
            name: name || undefined,
            defaultWorkdir: workdir,
            exec,
            hermesPath: path,
          });
          if (!this.overlayInputs) return;
          if (this.overlayScopeChanged()) {
            this.overlayState.saving = false;
            this.overlayState.error = "Space changed before binding could be applied.";
            cx.notify();
            return;
          }
          const latestMap = readBoardMap(shared(BOARD_MAP_SHARED_KEY));
          if (!canBindBoardToSpace(latestMap, targetSpace.id, created.slug)) {
            throw new Error(`Kanban board "${created.slug}" is already bound to another space`);
          }
          setShared(BOARD_MAP_SHARED_KEY, { ...latestMap, [targetSpace.id]: created.slug });
          this.closeCurrentOverlay();
          run("kanban.refresh");
          return;
        }

      } catch (err) {
        if (!this.overlayInputs) return;
        this.overlayState.saving = false;
        this.overlayState.error = String(err?.message || "Failed to save Kanban change");
        cx.notify();
      }
    });
  }

  renderOverlay() {
    const t = theme();
    const changed = this.overlayScopeChanged();
    const state = this.overlayState;
    if (this.mode !== "new-board") return div();

    return v_flex()
      .id("kanban-overlay")
      .track_focus(this.overlayFocus)
      .size_full()
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          this.closeCurrentOverlay();
          cx.stop_propagation();
        }
      })
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(14).font_semibold().child("New Kanban board"))
          .child(
            Button.new("kanban-overlay-close")
              .px(6)
              .py(2)
              .rounded(4)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .accessibility_label("Close dialog")
              .on_click(() => this.closeCurrentOverlay())
              .child("✕"),
          ),
      )
      .when(this.mode === "new-board", (el) =>
        el
          .child(div().text_size(11.5).font_medium().child("Board slug"))
          .child(Input.new(this.overlayInputs.slug).h(32).px(10).rounded(6).border_1().border_color(t.input).bg(t.background).text_color(t.foreground))
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .child(div().text_size(11.5).font_medium().child("Workspace folder (required absolute path)"))
              .child(
                Button.new("kanban-board-browse")
                  .h(22)
                  .px(8)
                  .rounded(5)
                  .flex()
                  .items_center()
                  .bg(t.raised)
                  .text_color(t.foreground)
                  .text_size(11)
                  .on_click((_e, cx) => this.pickNewBoardFolder(cx))
                  .child("Browse…"),
              ),
          )
          .child(Input.new(this.overlayInputs.workdir).h(32).px(10).rounded(6).border_1().border_color(t.input).bg(t.background).text_color(t.foreground))
          .child(div().text_size(11.5).font_medium().child("Display name (optional)"))
          .child(Input.new(this.overlayInputs.name).h(32).px(10).rounded(6).border_1().border_color(t.input).bg(t.background).text_color(t.foreground)),
      )
      .when(changed, (el) =>
        el.child(div().text_size(11).text_color(t.blocked).child("Space or board changed since opening. Close and reopen before saving.")),
      )
      .when(Boolean(state.error), (el) =>
        el.child(div().text_size(11).text_color(t.blocked).child(state.error)),
      )
      .child(div().flex_1())
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .child(
            Button.new("kanban-overlay-cancel")
              .h(28)
              .px(12)
              .rounded(6)
              .flex()
              .items_center()
              .bg(t.raised)
              .text_color(t.foreground)
              .hover((s) => s.bg(t.hover))
              .on_click(() => this.closeCurrentOverlay())
              .child("Cancel"),
          )
          .child(
            Button.new("kanban-overlay-save")
              .h(28)
              .px(12)
              .rounded(6)
              .flex()
              .items_center()
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .font_medium()
              .disabled(state.saving || changed)
              .on_click((_e, cx) => this.submitOverlay(cx))
              .child(state.saving ? "Saving…" : "Save"),
          ),
      );
  }

  renderCard(t, task) {
    const selected = this.selectedTaskId === task.id;
    const manual = task.status === "blocked" ? this.teamFlow?.[task.id] : null;
    const tone = manual?.state === "ready" ? t.accent : manual && manual.state !== "attention" ? t.muted : statusTone(t, task, this.runActivity);
    return Button.new(`kanban-card-${task.id}`)
      .selected(selected)
      .w_full()
      .p(8)
      .rounded(7)
      .bg(selected ? t.selected : t.surface)
      .border_1()
      .border_color(selected ? t.accent : t.border)
      .hover((s) => s.bg(t.hover))
      .focus((s) => s.border_1().border_color(t.accent))
      .on_click((_e, cx) => {
        this.selectedTaskId = task.id;
        this.actionError = null;
        this.loadTaskDetail(task.id, cx);
      })
      .child(
        v_flex()
          .w_full()
          .gap(4)
          .child(div().text_size(12).font_medium().text_color(t.foreground).child(task.title || "(untitled)"))
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .gap(6)
              .child(div().text_size(10.5).text_color(tone).child(formatStatusLabel(task, this.runActivity, manual)))
              .when(Boolean(manual?.worker || task.assignee), (el) =>
                el.child(div().truncate().text_size(10.5).text_color(t.dim).child(manual?.worker || `@${task.assignee}`)),
              ),
          ),
      );
  }

  renderDetail(t, boardWorkdir) {
    const selectedDetail = this.detail?.task?.id === this.selectedTaskId ? this.detail : null;
    const task = this.tasks.find((item) => item.id === this.selectedTaskId) ?? selectedDetail?.task ?? null;
    if (!task) return null;

    const hasBoardWorkdir = Boolean(boardWorkdir);
    const wsOk = hasBoardWorkdir && workspaceMatchesSpace(task, boardWorkdir);
    const handoff = teamHandoff(selectedDetail);
    const manual = task.status === "blocked" ? this.teamFlow?.[task.id] : null;
    // Polling must not disable a loaded card; the delivery helper revalidates it before sending.
    const canRun = wsOk && !this.error && !this.mutating && !!selectedDetail && manual?.state === "ready"
      && !handoff.locked && !task.assignee;
    const runNote = this.mutating ? null
      : !wsOk ? null
      : !selectedDetail ? this.actionError ? null : "Loading card details…"
      : manual?.state === "backlog" ? manual.reason || "Waiting for scope review or approval."
      : task.assignee ? "Owned by a Hermes profile; not a manual team card."
      : manual?.state === "attention" ? manual.reason
      : manual?.state === "review" ? manual.reason || "Awaiting review or verification."
      : manual?.state === "accepted" ? "Worker accepted; current activity is not verified here."
      : manual?.state === "working" ? manual.reason || "Implementation started; current activity is not verified here."
      : handoff.worker ? `Recorded handoff: ${handoff.worker}`
      : handoff.phase === "delivered" || manual?.state === "delivered" ? "Delivered to Hermes; awaiting worker acceptance."
      : handoff.locked || manual?.state === "reserved" || manual?.state === "uncertain" ? "Delivery pending or uncertain. Check Hermes before retrying."
      : task.status === "done" ? null
      : !canRun ? "This card is not Ready for manual execution."
      : null;
    const summaryText = task.result || selectedDetail?.latest_summary || null;
    const comments = selectedDetail?.comments ?? [];
    const runs = selectedDetail?.runs ?? [];
    const events = selectedDetail?.events ?? [];

    return v_flex()
      .id("kanban-detail")
      .w(320)
      .flex_none()
      .h_full()
      .min_h(0)
      .border_l(1)
      .border_color(t.border)
      .bg(t.surface)
      .p(12)
      .gap(8)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(8)
          .child(div().min_w(0).truncate().font_semibold().text_size(13).child(task.title))
          .child(
            Button.new("kanban-detail-close")
              .px(6)
              .py(2)
              .rounded(4)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                this.selectedTaskId = null;
                this.detail = null;
                cx.notify();
              })
              .child("✕"),
          ),
      )
      .child(
        div()
          .text_size(11)
          .text_color(statusTone(t, task, this.runActivity))
          .child(`${task.id} · ${formatStatusLabel(task, this.runActivity, manual)} · ${manual?.worker || handoff.worker || (task.assignee ? `@${task.assignee}` : "Unassigned")}`),
      )
      .child(
        div()
          .truncate()
          .text_size(10.5)
          .text_color(wsOk ? t.dim : t.blocked)
          .child(`Task workspace: ${task.workspace_kind || "-"}${task.workspace_path ? ` (${task.workspace_path})` : ""}`),
      )
      .when(!this.tasksLoaded && !hasBoardWorkdir, (el) =>
        el.child(div().text_size(10.5).text_color(t.dim).child("Loading board workspace metadata…")),
      )
      .when(this.tasksLoaded && !boardWorkdir, (el) =>
        el.child(
          div()
            .p(6)
            .rounded(5)
            .bg(t.background)
            .text_size(10.5)
            .text_color(t.blocked)
            .child("Board workspace is not configured."),
        ),
      )
      .when(hasBoardWorkdir && !wsOk, (el) =>
        el.child(
          div()
            .p(6)
            .rounded(5)
            .bg(t.background)
            .text_size(10.5)
            .text_color(t.blocked)
            .child(`Task workspace does not match board workspace (${boardWorkdir}).`),
        ),
      )
      .child(
        Button.new("kanban-btn-run-team")
          .h(30).px(10).rounded(6).items_center()
          .bg(t.raised)
          .border_1().border_color(canRun ? t.accent : t.border)
          .text_color(canRun ? t.foreground : t.muted)
          .when(canRun, (button) => button
            .hover((s) => s.bg(t.hover))
            .focus((s) => s.border_color(t.foreground)))
          .disabled(!canRun)
          .accessibility_label("Run task with project team")
          .on_click((_e, cx) => {
            if (!canRun) return;
            this.runMutation(task, boardWorkdir, "Run task", async (scope) => {
              const root = String(appHome() ?? "").replace(/[\\/]+$/, "");
              const cfg = JSON.parse(await readTextFile(`${root}/mods/project-team/config.local.json`));
              const current = this.activeScope();
              if (current.spaceId !== scope.spaceId || current.board !== scope.board || this.selectedTaskId !== task.id) {
                throw new Error("Project or card changed before delivery. Select it again.");
              }
              return runTeamTask({ space: scope.space, board: scope.board, taskId: task.id, appRoot: root, python: cfg?.python, exec });
            }, cx);
          })
          .child(this.mutating ? "Sending…" : task.status === "done" ? "Completed" : handoff.worker ? "Sent to worker" : handoff.phase === "delivered" ? "Sent to team" : handoff.locked ? "Delivery pending" : "Run task"),
      )
      .when(Boolean(runNote), (el) => el.child(div().text_size(11).text_color(t.muted).child(runNote)))
      .when(Boolean(this.actionError), (el) =>
        el.child(div().text_size(11).text_color(t.blocked).child(this.actionError)),
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .track_scroll(this.detailScroll)
          .gap(8)
          .when(Boolean(task.body), (el) =>
            el.child(
              v_flex()
                .gap(2)
                .child(div().text_size(10.5).font_medium().text_color(t.dim).child("Description"))
                .child(div().text_size(11.5).text_color(t.foreground).child(task.body)),
            ),
          )
          .when(Boolean(summaryText), (el) =>
            el.child(
              v_flex()
                .gap(2)
                .child(div().text_size(10.5).font_medium().text_color(t.dim).child(task.result ? "Result" : "Latest summary"))
                .child(div().text_size(11.5).text_color(t.foreground).child(summaryText)),
            ),
          )
          .child(
            v_flex()
              .gap(3)
              .child(div().text_size(10.5).font_medium().text_color(t.dim).child(`Comments (${comments.length})`))
              .children(
                comments.map((c, idx) =>
                  div()
                    .id(`kanban-comment-${idx}`)
                    .p(6)
                    .rounded(5)
                    .bg(t.background)
                    .text_size(11)
                    .child(`${c.author}: ${c.body}`),
                ),
              ),
          )
          .when(runs.length > 0, (el) =>
            el.child(
              v_flex()
                .gap(2)
                .child(div().text_size(10.5).font_medium().text_color(t.dim).child(`Runs (${runs.length})`))
                .children(
                  runs.slice(-5).map((r) =>
                    div()
                      .text_size(10.5)
                      .text_color(t.muted)
                      .child(`#${r.id} ${r.outcome || r.status || "active"} @${r.profile || "-"}`),
                  ),
                ),
            ),
          )
          .when(events.length > 0, (el) =>
            el.child(
              v_flex()
                .gap(2)
                .child(div().text_size(10.5).font_medium().text_color(t.dim).child(`Events (${events.length})`))
                .children(
                  events.slice(-8).map((ev) =>
                    div().text_size(10.5).text_color(t.dim).child(`${ev.kind}${ev.payload ? ` ${ev.payload}` : ""}`),
                  ),
                ),
            ),
          ),
      );
  }

  /** @param {Record<string, string>} t */
  renderRefreshButton(t) {
    return Button.new("kanban-refresh")
      .h(26).px(9).rounded(6).flex().items_center()
      .bg(/** @type {`#${string}`} */ (t.raised))
      .text_color(/** @type {`#${string}`} */ (this.manualRefresh || this.mutating ? t.muted : t.foreground))
      .text_size(11.5)
      .disabled(Boolean(this.manualRefresh || this.mutating))
      .on_click((_e, cx) => {
        if (this.manualRefresh || this.mutating) return;
        if (this.showBoardPicker) this.refreshBoards(cx);
        this.refreshTasks(cx, { manual: true });
      })
      .child(this.manualRefresh ? "Refreshing…" : "Refresh");
  }

  render() {
    if (this.mode) {
      return this.renderOverlay();
    }

    const t = theme();
    const { space, board } = this.activeScope();
    const rawSpace = spaces().find((s) => s.active) ?? null;

    if (!rawSpace || !isLocalScope(rawSpace) || !this.spaceId || rawSpace.id !== this.spaceId) {
      return v_flex()
        .id("kanban-view")
        .track_focus(this.handle)
        .size_full()
        .p(16)
        .gap(12)
        .bg(t.background)
        .text_color(t.foreground)
        .on_key_down((e, cx) => {
          if (e.key === "escape" && this.overlayId) {
            this.closeBoardOverlay();
            cx.stop_propagation();
          }
        })
        .child(
          h_flex()
            .items_center()
            .justify_between()
            .child(div().font_semibold().text_size(13.5).child("Kanban"))
            .when(Boolean(this.overlayId), (el) =>
              el.child(
                Button.new("kanban-close")
                  .h(26)
                  .px(9)
                  .rounded(6)
                  .flex()
                  .items_center()
                  .bg(t.raised)
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .text_size(11.5)
                  .accessibility_label("Close Kanban")
                  .on_click(() => this.closeBoardOverlay())
                  .child("Close"),
              ),
            ),
        )
        .child(
          div()
            .text_size(12.5)
            .text_color(t.dim)
            .child(
              rawSpace && !isLocalScope(rawSpace)
                ? "Kanban is local-only and unavailable on remote spaces."
                : "Switch back to this project's space to view its Kanban board.",
            ),
        );
    }

    const scopeKey = `${space.id}::${board ?? ""}`;
    if (scopeKey !== this.renderedScopeKey) {
      this.resetForScope(scopeKey);
    }

    const rawBoardMap = readBoardMap(shared(BOARD_MAP_SHARED_KEY));
    const hasBoard = canAccessBoard(space, board);
    const boardMeta = hasBoard && this.boundBoard?.slug === board ? this.boundBoard : null;
    const boardWorkdir = boardWorkspace(boardMeta);
    const workspaceBanner = !hasBoard
      ? null
      : !this.tasksLoaded
        ? "Workspace: loading board metadata…"
        : boardWorkdir
          ? `Workspace: ${boardWorkdir}`
          : "Workspace: not configured (read-only)";

    const { lanes, unknown } = groupTasksByLane(this.tasks, this.teamFlow);
    const narrow = (this.rowWidth ?? 1000) < 780;

    return v_flex()
      .id("kanban-view")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(12.5)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.overlayId) {
          this.closeBoardOverlay();
          cx.stop_propagation();
        }
      })
      .on_size_change(({ width }, cx) => {
        if (width && width !== this.rowWidth) {
          this.rowWidth = width;
          cx.notify();
        }
      })
      .child(
        h_flex()
          .flex_none()
          .px(14)
          .py(10)
          .gap(8)
          .items_center()
          .justify_between()
          .border_b(1)
          .border_color(t.border)
          .child(
            v_flex()
              .min_w(0)
              .gap(2)
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .child(div().font_semibold().text_size(13.5).child(`Kanban / ${space.name}`))
                  .when(hasBoard, (el) =>
                    el.child(div().px(6).py(1).rounded(4).bg(t.raised).text_size(11).text_color(t.muted).child(board)),
                  ),
              )
              .when(Boolean(workspaceBanner), (el) =>
                el.child(
                  div()
                    .truncate()
                    .text_size(11)
                    .text_color(/** @type {`#${string}`} */ (this.tasksLoaded && !boardWorkdir ? t.blocked : t.dim))
                    .child(workspaceBanner),
                ),
              ),
          )
          .child(
            h_flex()
              .flex_none()
              .gap(6)
              .items_center()
              .child(
                Button.new("kanban-boards-toggle")
                  .h(26)
                  .px(9)
                  .rounded(6)
                  .flex()
                  .items_center()
                  .bg(t.raised)
                  .text_color(t.foreground)
                  .text_size(11.5)
                  .on_click((_e, cx) => {
                    this.showBoardPicker = !this.showBoardPicker;
                    if (this.showBoardPicker) this.refreshBoards(cx);
                    cx.notify();
                  })
                  .child(hasBoard ? "Board" : "Choose board"),
              )
              .child(
                Button.new("kanban-new-board")
                  .h(26)
                  .px(9)
                  .rounded(6)
                  .flex()
                  .items_center()
                  .bg(t.raised)
                  .text_color(t.foreground)
                  .text_size(11.5)
                  .on_click(() => this.openNewBoard())
                  .child("New board"),
              )
              .when(hasBoard, (el) => el.child(this.renderRefreshButton(t)))
              .when(Boolean(this.overlayId), (el) =>
                el.child(
                  Button.new("kanban-close")
                    .h(26)
                    .px(9)
                    .rounded(6)
                    .flex()
                    .items_center()
                    .bg(t.raised)
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .text_size(11.5)
                    .accessibility_label("Close Kanban")
                    .on_click(() => this.closeBoardOverlay())
                    .child("Close"),
                ),
              ),
          ),
      )
      .when(this.showBoardPicker, (el) =>
        el.child(
          h_flex()
            .flex_none()
            .px(14)
            .py(8)
            .gap(6)
            .overflow_x_scroll()
            .border_b(1)
            .border_color(t.border)
            .bg(t.surface)
            .when(this.boardsLoading && !this.boardsLoaded, (row) =>
              row.child(div().text_size(11.5).text_color(t.dim).child("Loading Hermes boards…")),
            )
            .when(this.boardsLoaded && this.boards.length === 0, (row) =>
              row.child(div().text_size(11.5).text_color(t.dim).child("No boards found. Create a board explicitly.")),
            )
            .children(
              this.boards.map((b) => {
                const bindable = canBindBoardToSpace(rawBoardMap, space.id, b.slug);
                return Button.new(`kanban-pick-${b.slug}`)
                  .h(24)
                  .px(8)
                  .rounded(5)
                  .flex()
                  .items_center()
                  .flex_none()
                  .disabled(!bindable)
                  .bg(b.slug === board ? t.selected : t.raised)
                  .text_color(bindable ? t.foreground : t.dim)
                  .text_size(11)
                  .on_click((_e, cx) => this.bindBoard(b.slug, cx))
                  .child(`${b.slug} (${b.total ?? 0})${bindable ? "" : " · bound elsewhere"}`);
              }),
            ),
        ),
      )
      .when(Boolean(this.error), (el) =>
        el.child(
          div()
            .flex_none()
            .px(14)
            .py(6)
            .bg(t.surface)
            .border_b(1)
            .border_color(t.border)
            .text_size(11)
            .text_color(t.blocked)
            .child(this.error),
        ),
      )
      .when(unknown.length > 0, (el) =>
        el.child(
          div()
            .flex_none()
            .px(14)
            .py(6)
            .bg(t.surface)
            .border_b(1)
            .border_color(t.border)
            .text_size(11)
            .text_color(t.blocked)
            .child(`Compatibility warning: ${unknown.length} task(s) with unsupported status (${unknown.map((u) => `${u.id}:${u.status}`).join(", ")})`),
        ),
      )
      .when(!hasBoard, (el) =>
        el.child(
          v_flex()
            .flex_1()
            .p(16)
            .gap(8)
            .child(div().font_medium().child("No Kanban board linked to this project space"))
            .child(div().text_size(11.5).text_color(t.dim).child("Choose an existing board or create a new board explicitly. No default fallback is used."))
            .child(
              h_flex()
                .gap(8)
                .child(
                  Button.new("kanban-empty-choose")
                    .h(26)
                    .px(10)
                    .rounded(6)
                    .flex()
                    .items_center()
                    .bg(t.solid)
                    .text_color(t.solid_foreground)
                    .text_size(11.5)
                    .on_click((_e, cx) => {
                      this.showBoardPicker = true;
                      this.refreshBoards(cx);
                      cx.notify();
                    })
                    .child("Choose board"),
                )
                .child(
                  Button.new("kanban-empty-create")
                    .h(26)
                    .px(10)
                    .rounded(6)
                    .flex()
                    .items_center()
                    .bg(t.raised)
                    .text_color(t.foreground)
                    .text_size(11.5)
                    .on_click(() => this.openNewBoard())
                    .child("New board"),
                ),
            ),
        ),
      )
      .when(hasBoard && !this.tasksLoaded && !this.error, (el) =>
        el.child(div().p(16).text_color(/** @type {`#${string}`} */ (t.dim)).child("Loading Kanban…")),
      )
      .when(hasBoard && this.tasksLoaded, (el) =>
        el.child(
          h_flex()
            .flex_1()
            .min_h(0)
            .child(
              v_flex()
                .flex_1()
                .min_w(0)
                .h_full()
                .min_h(0)
                .when(narrow, (col) =>
                  col.child(
                    h_flex()
                      .flex_none()
                      .px(12)
                      .py(6)
                      .gap(4)
                      .border_b(1)
                      .border_color(t.border)
                      .children(
                        LANE_DEFS.map((lane) => {
                          const on = this.narrowLane === lane.id;
                          return Button.new(`kanban-lane-tab-${lane.id}`)
                            .h(24)
                            .px(8)
                            .rounded(5)
                            .flex()
                            .items_center()
                            .bg(on ? t.selected : t.raised)
                            .text_color(on ? t.foreground : t.muted)
                            .text_size(11)
                            .on_click((_e, cx) => {
                              this.narrowLane = lane.id;
                              cx.notify();
                            })
                            .child(`${lane.title} (${lanes[lane.id].length})`);
                        }),
                      ),
                  ),
                )
                .child(
                  h_flex()
                    .flex_1()
                    .min_h(0)
                    .p(10)
                    .gap(10)
                    .children(
                      (narrow ? LANE_DEFS.filter((l) => l.id === this.narrowLane) : LANE_DEFS).map((lane) => {
                        const items = lanes[lane.id];
                        return v_flex()
                          .id(`kanban-lane-${lane.id}`)
                          .flex_1()
                          .min_w(0)
                          .h_full()
                          .min_h(0)
                          .rounded(8)
                          .bg(t.surface)
                          .border_1()
                          .border_color(t.border)
                          .p(8)
                          .gap(6)
                          .child(
                            h_flex()
                              .flex_none()
                              .items_center()
                              .justify_between()
                              .child(div().text_size(11.5).font_semibold().text_color(t.muted).child(lane.title))
                              .child(div().text_size(11).text_color(t.dim).child(String(items.length))),
                          )
                          .child(
                            v_flex()
                              .flex_1()
                              .min_h(0)
                              .overflow_y_scrollbar()
                              .gap(6)
                              .when(items.length === 0, (col) =>
                                col.child(div().text_size(11).text_color(t.dim).child("Empty")),
                              )
                              .children(items.map((task) => this.renderCard(t, task))),
                          );
                      }),
                    ),
                ),
            )
            .when(Boolean(this.selectedTaskId), (row) => {
              const detailEl = this.renderDetail(t, boardWorkdir);
              return detailEl ? row.child(detailEl) : row;
            }),
        ),
      );
  }
}
