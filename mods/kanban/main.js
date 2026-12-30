import { View, div } from "gpui-kit";
import { Button, v_flex, h_flex, ScrollHandle, InputState, Input, TextareaState, Textarea } from "gpui-base";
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
  assignTask,
  commentTask,
  createBacklogTask,
  createBoard,
  editTask,
  hermesCliPath,
  listAssignees,
  listBoards,
  listTasks,
  getRunActivity,
  showTask,
  runTeamTask,
  unblockTask,
} from "./client.js";

const POLL_INTERVAL_MS = 20_000;

const LANE_DEFS = [
  { id: "backlog", title: "Backlog" },
  { id: "ready", title: "Ready" },
  { id: "running", title: "In progress" },
  { id: "attention", title: "Needs attention" },
  { id: "done", title: "Done" },
];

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

// Module-private handoff between dialog overlays and the active Kanban tab; never stored in shared/storage.
let pendingDetailHandoff = null;

function runningTaskActivity(task, runActivity) {
  if (task?.status !== "running") return null;
  if (!task?.id || !runActivity || typeof runActivity !== "object") return "unverified";
  const state = Object.prototype.hasOwnProperty.call(runActivity, task.id) ? runActivity[task.id] : null;
  if (state === "running" || state === "paused") return state;
  return "unverified";
}

function formatStatusLabel(task, runActivity) {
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
    this.detailInFlight = false;
    this.mutating = false;
    this.generation = 0;
    this.scopeGeneration = 0;
    this.detailGeneration = 0;
    this.renderedScopeKey = "";
    this.boards = [];
    this.boardsLoaded = false;
    this.boardsLoading = false;
    this.showBoardPicker = false;
    this.tasks = [];
    this.tasksLoaded = false;
    this.runActivity = {};
    this.selectedTaskId = null;
    this.detail = null;
    this.assignees = [];
    this.assigneesLoaded = false;
    this.confirmUnblock = false;
    this.assignPickerOpen = false;
    this.selectedAssignee = null;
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
            this.openTaskOverlay("new-board");
            cx.notify();
          }
        } else if (cmd === "new-task") {
          if (this.canLoadBoard() && this.boardsLoaded && !this.mutating) {
            const { board } = this.activeScope();
            const boardMeta = this.boards.find((b) => b.slug === board) ?? null;
            if (boardWorkspace(boardMeta)) {
              this.openTaskOverlay("new-task");
              cx.notify();
            }
          }
        } else if (cmd === "refresh") {
          const handoff = pendingDetailHandoff;
          pendingDetailHandoff = null;
          const active = this.activeScope();
          const nextKey = active.space ? `${active.space.id}::${active.board ?? ""}` : "";
          if (nextKey !== this.renderedScopeKey) {
            this.resetForScope(nextKey);
          }
          if (handoff && active.space && handoff.spaceId === active.spaceId && handoff.board === active.board) {
            if (handoff.detail?.task?.id) {
              this.selectedTaskId = handoff.detail.task.id;
              this.detail = handoff.detail;
            } else if (handoff.taskId) {
              this.selectedTaskId = handoff.taskId;
            }
            if (handoff.notice) {
              this.actionError = handoff.notice;
            }
          }
          this.refreshBoards(cx);
          this.refreshTasks(cx);
          cx.notify();
        }
      }
    });

    this.handle.focus();

    if (this.isBoardVisible()) {
      this.refreshBoards(cx);
      this.refreshTasks(cx);
    }

    cx.timer.every(POLL_INTERVAL_MS, (cx) => {
      if (this.canLoadBoard() && !this.mutating) {
        if (!this.boardsLoaded) this.refreshBoards(cx);
        this.refreshTasks(cx);
      }
    });
  }

  initOverlay(p, cx) {
    const activeSpace = spaces().find((s) => s.active) ?? null;
    const currentBoard = spaceBoardSlug(shared(BOARD_MAP_SHARED_KEY), activeSpace);
    this.overlayScope = {
      spaceId: typeof p?.spaceId === "string" ? p.spaceId : activeSpace?.id ?? null,
      board: typeof p?.board === "string" ? p.board : currentBoard,
      boardWorkdir: typeof p?.boardWorkdir === "string" ? p.boardWorkdir : "",
      taskId: typeof p?.taskId === "string" ? p.taskId : null,
    };
    this.overlayFocus = cx.focus_handle();
    this.overlayState = {
      saving: false,
      error: null,
      idempotencyKey: `herdr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    };

    if (this.mode === "new-task" || this.mode === "edit-task") {
      const titleInput = InputState.new({
        placeholder: "Task title (single line, max 160 chars)",
        value: typeof p?.title === "string" ? p.title : "",
      });
      const bodyInput = TextareaState.new({
        placeholder: "Description / notes (optional)",
        value: typeof p?.body === "string" ? p.body : "",
        rows: 4,
      });
      bodyInput.set_soft_wrap(true);
      this.overlayInputs = { title: titleInput, body: bodyInput };
      if (!checking()) titleInput.focus();
    } else if (this.mode === "comment-task") {
      const textInput = TextareaState.new({
        placeholder: "Comment text",
        value: "",
        rows: 4,
      });
      textInput.set_soft_wrap(true);
      this.overlayInputs = { text: textInput };
      if (!checking()) textInput.focus();
    } else if (this.mode === "new-board") {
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
    this.inFlightGen = null;
    this.detailInFlight = false;
    this.mutating = false;
    this.generation += 1;
    this.scopeGeneration += 1;
    this.detailGeneration += 1;
    this.tasks = [];
    this.tasksLoaded = false;
    this.runActivity = {};
    this.selectedTaskId = null;
    this.detail = null;
    this.assignees = [];
    this.assigneesLoaded = false;
    this.confirmUnblock = false;
    this.assignPickerOpen = false;
    this.selectedAssignee = null;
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

  refreshTasks(cx, { force = false } = {}) {
    if (checking()) return;
    if (this.mutating && !force) return;
    const scope = this.activeScope();
    if (!scope.space || !canAccessBoard(scope.space, scope.board)) return;
    if (this.inFlightGen === this.generation) return;

    const path = this.cliPath();
    if (!path) {
      this.error = "Hermes CLI path is unavailable";
      cx.notify();
      return;
    }

    const req = { spaceId: scope.spaceId, board: scope.board, generation: ++this.generation };
    this.renderedScopeKey = `${scope.spaceId}::${scope.board ?? ""}`;
    this.inFlightGen = req.generation;
    this.runActivity = {};
    this.error = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const list = await listTasks({
          space: scope.space,
          board: scope.board,
          exec,
          hermesPath: path,
        });
        if (!isCurrentRequest(this.activeScope(), req)) return;
        this.tasks = list;
        this.tasksLoaded = true;
        this.runActivity = {};
        this.error = null;

        if (this.selectedTaskId && !list.some((t) => t.id === this.selectedTaskId)) {
          this.selectedTaskId = null;
          this.detail = null;
        }

        const runningIds = list
          .filter((item) => item?.status === "running" && typeof item?.id === "string")
          .map((item) => item.id);
        if (runningIds.length > 0) {
          try {
            let boardMeta = this.boards.find((b) => b.slug === scope.board) ?? null;
            if (!boardMeta?.db_path) {
              const boards = await listBoards({ exec, hermesPath: path });
              if (!isCurrentRequest(this.activeScope(), req)) return;
              if (!this.boardsLoaded) {
                this.boards = boards;
                this.boardsLoaded = true;
              }
              boardMeta = boards.find((b) => b.slug === scope.board) ?? null;
            }
            const dbPath = typeof boardMeta?.db_path === "string" ? boardMeta.db_path : "";
            if (dbPath) {
              const root = String(appHome() ?? "").replace(/[\\/]+$/, "");
              const cfg = JSON.parse(await readTextFile(`${root}/mods/project-team/config.local.json`));
              if (!isCurrentRequest(this.activeScope(), req)) return;
              const activity = await getRunActivity({
                space: scope.space,
                board: scope.board,
                dbPath,
                taskIds: runningIds,
                appRoot: root,
                python: cfg?.python,
                exec,
                timeoutMs: 4000,
              });
              if (!isCurrentRequest(this.activeScope(), req)) return;
              this.runActivity = activity;
            }
          } catch {
            if (isCurrentRequest(this.activeScope(), req)) {
              this.runActivity = {};
            }
          }
        }
      } catch (err) {
        if (!isCurrentRequest(this.activeScope(), req)) return;
        this.runActivity = {};
        this.error = String(err?.message || "Failed to load Kanban tasks");
      } finally {
        if (this.inFlightGen === req.generation) {
          this.inFlightGen = null;
        }
        cx.notify();
      }
    });

    if (this.selectedTaskId) {
      this.loadTaskDetail(this.selectedTaskId, cx);
    }
  }

  loadTaskDetail(id, cx) {
    if (checking() || !id) return;
    const scope = this.activeScope();
    if (!scope.space || !canAccessBoard(scope.space, scope.board)) return;
    const path = this.cliPath();
    if (!path) return;

    const req = { spaceId: scope.spaceId, board: scope.board, generation: ++this.detailGeneration };
    this.detailInFlight = true;
    this.actionError = null;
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
    this.refreshBoards(cx);
    this.refreshTasks(cx);
  }

  loadAssignees(cx) {
    if (checking()) return;
    const scope = this.activeScope();
    if (!scope.space || !canAccessBoard(scope.space, scope.board)) return;
    const path = this.cliPath();
    if (!path) return;

    const req = { spaceId: scope.spaceId, board: scope.board, generation: this.generation };
    cx.spawn(async (cx) => {
      try {
        const profiles = await listAssignees({
          space: scope.space,
          board: scope.board,
          exec,
          hermesPath: path,
        });
        if (!isCurrentRequest(this.activeScope(), req)) return;
        this.assignees = profiles;
        this.assigneesLoaded = true;
        if (profiles.length && !profiles.includes(this.selectedAssignee)) {
          this.selectedAssignee = profiles[0];
        }
      } catch (err) {
        if (isCurrentRequest(this.activeScope(), req)) {
          this.actionError = String(err?.message || "Failed to load assignee profiles");
        }
      } finally {
        cx.notify();
      }
    });
  }

  runMutation(task, boardWorkdir, label, fn, cx) {
    if (checking() || this.mutating) return;
    const scope = this.activeScope();
    if (!scope.space || !canAccessBoard(scope.space, scope.board)) return;
    if (!this.boardsLoaded || !boardWorkdir || !workspaceMatchesSpace(task, boardWorkdir)) {
      this.actionError = `Workspace mismatch: ${label} via Hermes CLI or dashboard.`;
      cx.notify();
      return;
    }
    const path = this.cliPath();
    if (!path) return;

    const req = {
      spaceId: scope.spaceId,
      board: scope.board,
      scopeGeneration: this.scopeGeneration,
      taskId: task.id,
    };
    this.mutating = true;
    this.actionError = null;
    cx.notify();

    cx.spawn(async (cx) => {
      let shouldRefresh = false;
      try {
        const res = await fn(scope, path);
        const cur = this.activeScope();
        if (!cur.space || cur.spaceId !== req.spaceId || cur.board !== req.board || this.scopeGeneration !== req.scopeGeneration) {
          return;
        }
        this.confirmUnblock = false;
        this.assignPickerOpen = false;
        if (this.selectedTaskId === req.taskId) {
          if (res.readbackVerified) {
            this.detail = res;
          } else if (res.writeAcknowledged) {
            this.actionError = `${label} saved; readback failed — click Refresh to confirm.`;
          }
        }
        shouldRefresh = true;
      } catch (err) {
        const cur = this.activeScope();
        if (cur.space && cur.spaceId === req.spaceId && cur.board === req.board && this.scopeGeneration === req.scopeGeneration) {
          if (label === "Run task" && this.selectedTaskId === req.taskId) {
            // Delivery may have been recorded even if the helper timed out. Require fresh detail before another action.
            this.detail = null;
            this.detailGeneration += 1;
            this.detailInFlight = false;
          }
          this.actionError = String(err?.message || `Failed to ${label} task`);
        }
      } finally {
        this.mutating = false;
        if (shouldRefresh) {
          this.refreshTasks(cx, { force: true });
        }
        cx.notify();
      }
    });
  }

  openTaskOverlay(mode, extra = {}) {
    if (checking()) return;
    const { space, spaceId, board } = this.activeScope();
    if (!space) return;
    const boardMeta = this.boards.find((b) => b.slug === board) ?? null;
    openOverlay({
      mod: "kanban",
      kind: "dialog",
      modal: true,
      width: 500,
      height: mode === "comment-task" ? 290 : 390,
      props: {
        mode,
        spaceId,
        board,
        boardWorkdir: boardWorkspace(boardMeta) ?? "",
        ...extra,
      },
    });
  }

  overlayScopeChanged() {
    const activeSpace = spaces().find((s) => s.active) ?? null;
    if (!activeSpace || activeSpace.id !== this.overlayScope.spaceId) return true;
    if (this.mode === "new-board") return false;
    const currentBoard = spaceBoardSlug(shared(BOARD_MAP_SHARED_KEY), activeSpace);
    return currentBoard !== this.overlayScope.board;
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
    if (checking() || this.overlayState.saving || this.overlayScopeChanged() || !this.overlayInputs) return;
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

        if (this.mode === "new-task") {
          if (!isAbsoluteWorkspacePath(targetScope.boardWorkdir)) {
            throw new Error("Board default_workdir must be configured before creating tasks");
          }
          const title = this.overlayInputs.title.value();
          const body = this.overlayInputs.body.value();
          const created = await createBacklogTask({
            space: targetSpace,
            board: targetScope.board,
            title,
            body,
            idempotencyKey: this.overlayState.idempotencyKey,
            workspaceDir: targetScope.boardWorkdir,
            exec,
            hermesPath: path,
          });
          let detail = null;
          let notice = null;
          try {
            detail = await showTask({
              space: targetSpace,
              board: targetScope.board,
              taskId: created.id,
              exec,
              hermesPath: path,
            });
          } catch {
            notice = "Task created; readback failed — click Refresh to confirm.";
          }
          if (!this.overlayInputs) return;
          if (this.overlayScopeChanged()) {
            this.overlayState.saving = false;
            this.overlayState.error = "Space or board changed; handoff skipped for stale view.";
            cx.notify();
            return;
          }
          pendingDetailHandoff = {
            spaceId: targetSpace.id,
            board: targetScope.board,
            taskId: created.id,
            detail,
            notice,
          };
          this.closeCurrentOverlay();
          run("kanban.refresh");
          return;
        }

        if (this.mode === "edit-task") {
          const title = this.overlayInputs.title.value();
          const body = this.overlayInputs.body.value();
          const res = await editTask({
            space: targetSpace,
            board: targetScope.board,
            taskId: targetScope.taskId,
            title,
            body,
            exec,
            hermesPath: path,
          });
          if (!this.overlayInputs) return;
          if (this.overlayScopeChanged()) {
            this.overlayState.saving = false;
            this.overlayState.error = "Space or board changed; handoff skipped for stale view.";
            cx.notify();
            return;
          }
          pendingDetailHandoff = {
            spaceId: targetSpace.id,
            board: targetScope.board,
            taskId: targetScope.taskId,
            detail: res.readbackVerified ? res : null,
            notice: res.readbackVerified ? null : "Task updated; readback failed — click Refresh to confirm.",
          };
          this.closeCurrentOverlay();
          run("kanban.refresh");
          return;
        }

        if (this.mode === "comment-task") {
          const text = this.overlayInputs.text.value();
          const res = await commentTask({
            space: targetSpace,
            board: targetScope.board,
            taskId: targetScope.taskId,
            text,
            exec,
            hermesPath: path,
          });
          if (!this.overlayInputs) return;
          if (this.overlayScopeChanged()) {
            this.overlayState.saving = false;
            this.overlayState.error = "Space or board changed; handoff skipped for stale view.";
            cx.notify();
            return;
          }
          pendingDetailHandoff = {
            spaceId: targetSpace.id,
            board: targetScope.board,
            taskId: targetScope.taskId,
            detail: res.readbackVerified ? res : null,
            notice: res.readbackVerified ? null : "Comment saved; readback failed — click Refresh to confirm.",
          };
          this.closeCurrentOverlay();
          run("kanban.refresh");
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
    const heading = this.mode === "new-board"
      ? "New Kanban board"
      : this.mode === "new-task"
        ? "New task (Blocked)"
        : this.mode === "edit-task"
          ? `Edit task ${this.overlayScope.taskId ?? ""}`
          : `Comment on ${this.overlayScope.taskId ?? ""}`;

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
          .child(div().text_size(14).font_semibold().child(heading))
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
      .when(this.mode === "new-task", (el) =>
        el.child(
          div()
            .text_size(11)
            .text_color(t.muted)
            .child(`Board: ${this.overlayScope.board} · Workspace: ${this.overlayScope.boardWorkdir || "(none)"} · Initial status: Blocked (local-only)`),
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
      .when(this.mode === "new-task" || this.mode === "edit-task", (el) =>
        el
          .child(div().text_size(11.5).font_medium().child("Title"))
          .child(Input.new(this.overlayInputs.title).h(32).px(10).rounded(6).border_1().border_color(t.input).bg(t.background).text_color(t.foreground))
          .child(div().text_size(11.5).font_medium().child("Description"))
          .child(Textarea.new(this.overlayInputs.body).h(96).px(10).py(6).rounded(6).border_1().border_color(t.input).bg(t.background).text_color(t.foreground)),
      )
      .when(this.mode === "comment-task", (el) =>
        el
          .child(div().text_size(11.5).font_medium().child("Comment"))
          .child(Textarea.new(this.overlayInputs.text).h(96).px(10).py(6).rounded(6).border_1().border_color(t.input).bg(t.background).text_color(t.foreground)),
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
    const tone = statusTone(t, task, this.runActivity);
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
        this.confirmUnblock = false;
        this.assignPickerOpen = false;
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
              .child(div().text_size(10.5).text_color(tone).child(formatStatusLabel(task, this.runActivity)))
              .when(Boolean(task.assignee), (el) =>
                el.child(div().truncate().text_size(10.5).text_color(t.dim).child(`@${task.assignee}`)),
              ),
          ),
      );
  }

  renderDetail(t, boardWorkdir) {
    const selectedDetail = this.detail?.task?.id === this.selectedTaskId ? this.detail : null;
    const task = selectedDetail?.task ?? this.tasks.find((item) => item.id === this.selectedTaskId) ?? null;
    if (!task) return null;

    const hasBoardWorkdir = this.boardsLoaded && Boolean(boardWorkdir);
    const wsOk = hasBoardWorkdir && workspaceMatchesSpace(task, boardWorkdir);
    const handoff = teamHandoff(selectedDetail);
    const canUnblock = !!selectedDetail && !handoff.locked && (task.status === "blocked" || task.status === "scheduled");
    const initialBlock = selectedDetail?.events?.filter((e) => e.kind === "blocked").at(-1)?.payload?.reason === "initial_status";
    const eligibleStatus = task.status === "todo" || task.status === "ready"
      || (task.status === "blocked" && initialBlock && selectedDetail?.runs?.length === 0);
    const canRun = wsOk && !this.mutating && !this.detailInFlight && !!selectedDetail
      && !handoff.locked && !task.assignee && !task.session_id && eligibleStatus;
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
                this.confirmUnblock = false;
                this.assignPickerOpen = false;
                cx.notify();
              })
              .child("✕"),
          ),
      )
      .child(
        div()
          .text_size(11)
          .text_color(statusTone(t, task, this.runActivity))
          .child(`${task.id} · ${formatStatusLabel(task, this.runActivity)} · ${task.assignee ? `@${task.assignee}` : "Unassigned"}`),
      )
      .child(
        div()
          .truncate()
          .text_size(10.5)
          .text_color(wsOk ? t.dim : t.blocked)
          .child(`Task workspace: ${task.workspace_kind || "-"}${task.workspace_path ? ` (${task.workspace_path})` : ""}`),
      )
      .when(!this.boardsLoaded, (el) =>
        el.child(div().text_size(10.5).text_color(t.dim).child("Loading board workspace metadata…")),
      )
      .when(this.boardsLoaded && !boardWorkdir, (el) =>
        el.child(
          div()
            .p(6)
            .rounded(5)
            .bg(t.background)
            .text_size(10.5)
            .text_color(t.blocked)
            .child("Board has no default_workdir configured (list/edit/comment only). Set via Hermes CLI to create, unblock, or assign."),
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
            .child(`Task workspace does not match board workspace (${boardWorkdir}); release or assign via Hermes CLI or dashboard.`),
        ),
      )
      .child(
        Button.new("kanban-btn-run-team")
          .h(30).px(10).rounded(6).items_center()
          .bg(canRun ? t.solid : t.raised)
          .text_color(canRun ? t.solid_foreground : t.muted)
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
          .child(this.mutating ? "Please wait…" : task.status === "done" ? "Completed" : handoff.worker ? "Sent to worker" : handoff.phase === "delivered" ? "Sent to team" : handoff.locked ? "Delivery pending" : "Run task"),
      )
      .when(!!selectedDetail && !handoff.locked && !eligibleStatus && task.status === "blocked", (el) =>
        el.child(div().text_size(11).text_color(t.blocked).child("Task has a real blocker or previous run. Resolve it before running.")))
      .when(!!selectedDetail && !handoff.locked && !!task.assignee, (el) =>
        el.child(div().text_size(11).text_color(t.muted).child("Assigned to a Hermes profile; team delivery is disabled.")))
      .when(handoff.locked, (el) => el.child(div().text_size(11).text_color(t.muted).child(
        handoff.worker ? `Worker: ${handoff.worker}`
          : handoff.phase === "delivered" ? "Delivered to Hermes · awaiting worker selection"
          : "Delivery pending or uncertain · inspect Hermes before retrying"
      )))
      .child(
        h_flex()
          .gap(6)
          .child(
            Button.new("kanban-btn-edit")
              .h(24)
              .px(8)
              .rounded(5)
              .flex()
              .items_center()
              .bg(t.raised)
              .text_color(t.foreground)
              .text_size(11)
              .on_click(() => this.openTaskOverlay("edit-task", { taskId: task.id, title: task.title, body: task.body ?? "" }))
              .child("Edit"),
          )
          .child(
            Button.new("kanban-btn-comment")
              .h(24)
              .px(8)
              .rounded(5)
              .flex()
              .items_center()
              .bg(t.raised)
              .text_color(t.foreground)
              .text_size(11)
              .on_click(() => this.openTaskOverlay("comment-task", { taskId: task.id }))
              .child("Comment"),
          )
          .when(canUnblock, (el) =>
            el.child(
              Button.new("kanban-btn-unblock")
                .h(24)
                .px(8)
                .rounded(5)
                .flex()
                .items_center()
                .bg(t.raised)
                .text_color(t.foreground)
                .text_size(11)
                .disabled(!wsOk || this.mutating)
                .on_click((_e, cx) => {
                  this.confirmUnblock = !this.confirmUnblock;
                  this.assignPickerOpen = false;
                  cx.notify();
                })
                .child("Unblock"),
            ),
          )
          .child(
            Button.new("kanban-btn-assign")
              .h(24)
              .px(8)
              .rounded(5)
              .flex()
              .items_center()
              .bg(t.raised)
              .text_color(t.foreground)
              .text_size(11)
              .disabled(!wsOk || this.mutating || !selectedDetail || handoff.locked)
              .on_click((_e, cx) => {
                this.assignPickerOpen = !this.assignPickerOpen;
                this.confirmUnblock = false;
                if (this.assignPickerOpen) this.loadAssignees(cx);
                cx.notify();
              })
              .child("Assign"),
          ),
      )
      .when(this.confirmUnblock && wsOk && canUnblock, (el) =>
        el.child(
          v_flex()
            .p(8)
            .gap(6)
            .rounded(6)
            .bg(t.background)
            .border_1()
            .border_color(t.border)
            .child(
              div()
                .text_size(11)
                .text_color(t.foreground)
                .child(
                  task.assignee
                    ? `Unblocking moves ${task.id} to Ready. Ready + Assigned (@${task.assignee}) can start running automatically in the Hermes gateway.`
                    : `Unblocking moves ${task.id} to Ready.`,
                ),
            )
            .child(
              h_flex()
                .gap(6)
                .child(
                  Button.new("kanban-unblock-confirm")
                    .h(24)
                    .px(8)
                    .rounded(5)
                    .flex()
                    .items_center()
                    .bg(t.solid)
                    .text_color(t.solid_foreground)
                    .text_size(11)
                    .disabled(this.mutating)
                    .on_click((_e, cx) =>
                      this.runMutation(
                        task,
                        boardWorkdir,
                        "Unblock",
                        (scope, path) => unblockTask({ space: scope.space, board: scope.board, taskId: task.id, exec, hermesPath: path }),
                        cx,
                      ),
                    )
                    .child(this.mutating ? "Unblocking…" : "Confirm unblock"),
                )
                .child(
                  Button.new("kanban-unblock-cancel")
                    .h(24)
                    .px(8)
                    .rounded(5)
                    .flex()
                    .items_center()
                    .bg(t.raised)
                    .text_color(t.foreground)
                    .text_size(11)
                    .on_click((_e, cx) => {
                      this.confirmUnblock = false;
                      cx.notify();
                    })
                    .child("Cancel"),
                ),
            ),
        ),
      )
      .when(this.assignPickerOpen && wsOk && !!selectedDetail && !handoff.locked, (el) =>
        el.child(
          v_flex()
            .p(8)
            .gap(6)
            .rounded(6)
            .bg(t.background)
            .border_1()
            .border_color(t.border)
            .child(
              div()
                .text_size(10.5)
                .text_color(t.blocked)
                .child("Warning: Ready + Assigned tasks may start running automatically when the Hermes gateway dispatcher ticks."),
            )
            .when(!this.assigneesLoaded, (box) =>
              box.child(div().text_size(11).text_color(t.dim).child("Loading on-disk profiles…")),
            )
            .when(this.assigneesLoaded && this.assignees.length === 0, (box) =>
              box.child(div().text_size(11).text_color(t.dim).child("No on-disk Hermes profiles found.")),
            )
            .when(this.assignees.length > 0, (box) =>
              box.child(
                h_flex()
                  .gap(4)
                  .overflow_x_scroll()
                  .children(
                    this.assignees.map((profile) => {
                      const on = this.selectedAssignee === profile;
                      return Button.new(`kanban-prof-${profile}`)
                        .h(22)
                        .px(8)
                        .rounded(5)
                        .flex()
                        .items_center()
                        .flex_none()
                        .bg(on ? t.selected : t.raised)
                        .text_color(t.foreground)
                        .text_size(11)
                        .on_click((_e, cx) => {
                          this.selectedAssignee = profile;
                          cx.notify();
                        })
                        .child(profile);
                    }),
                  ),
              ),
            )
            .child(
              h_flex()
                .gap(6)
                .child(
                  Button.new("kanban-assign-confirm")
                    .h(24)
                    .px(8)
                    .rounded(5)
                    .flex()
                    .items_center()
                    .bg(t.solid)
                    .text_color(t.solid_foreground)
                    .text_size(11)
                    .disabled(!this.selectedAssignee || this.mutating)
                    .on_click((_e, cx) =>
                      this.runMutation(
                        task,
                        boardWorkdir,
                        "Assign",
                        (scope, path) => assignTask({
                          space: scope.space,
                          board: scope.board,
                          taskId: task.id,
                          profile: this.selectedAssignee,
                          exec,
                          hermesPath: path,
                        }),
                        cx,
                      ),
                    )
                    .child(this.mutating ? "Assigning…" : "Confirm assign"),
                )
                .child(
                  Button.new("kanban-assign-cancel")
                    .h(24)
                    .px(8)
                    .rounded(5)
                    .flex()
                    .items_center()
                    .bg(t.raised)
                    .text_color(t.foreground)
                    .text_size(11)
                    .on_click((_e, cx) => {
                      this.assignPickerOpen = false;
                      cx.notify();
                    })
                    .child("Cancel"),
                ),
            ),
        ),
      )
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
    const boardMeta = hasBoard ? this.boards.find((b) => b.slug === board) ?? null : null;
    const boardWorkdir = boardWorkspace(boardMeta);
    const workspaceBanner = !hasBoard
      ? null
      : !this.boardsLoaded
        ? "Workspace: loading board metadata…"
        : boardWorkdir
          ? `Workspace: ${boardWorkdir}`
          : "Workspace: not configured (read/edit/comment only; set via CLI)";

    const { lanes, unknown } = groupTasksByLane(this.tasks);
    const narrow = (this.rowWidth ?? 1000) < 780;
    const refreshing = this.inFlightGen === this.generation;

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
                    .text_color(this.boardsLoaded && !boardWorkdir ? t.blocked : t.dim)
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
                  .on_click(() => this.openTaskOverlay("new-board"))
                  .child("New board"),
              )
              .when(hasBoard, (el) =>
                el.child(
                  Button.new("kanban-refresh")
                    .h(26)
                    .px(9)
                    .rounded(6)
                    .flex()
                    .items_center()
                    .bg(t.raised)
                    .text_color(t.foreground)
                    .text_size(11.5)
                    .disabled(refreshing)
                    .on_click((_e, cx) => {
                      this.refreshBoards(cx);
                      this.refreshTasks(cx);
                    })
                    .child(refreshing ? "Refreshing…" : "Refresh"),
                ),
              )
              .when(hasBoard, (el) =>
                el.child(
                  Button.new("kanban-new-task")
                    .h(26)
                    .px(10)
                    .rounded(6)
                    .flex()
                    .items_center()
                    .bg(t.solid)
                    .text_color(t.solid_foreground)
                    .font_medium()
                    .text_size(11.5)
                    .disabled(!this.boardsLoaded || !boardWorkdir)
                    .on_click(() => this.openTaskOverlay("new-task"))
                    .child("New task"),
                ),
              )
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
                    .on_click(() => this.openTaskOverlay("new-board"))
                    .child("New board"),
                ),
            ),
        ),
      )
      .when(hasBoard, (el) =>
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
