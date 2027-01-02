import { View, div, svg, image } from "gpui-kit";
import { Button, v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, agents, panes, terminals, theme, run, checking, nextCommand, layout, window, props, exec, home, shared } from "herdr";
import { workersInSpace, workerRows, resolveWorkerAction, workerActions, activeTabIdOf, PARKED_WORKERS_KEY } from "./model.js";
import { isAgyWorker, parseAgyQuota, agyCliPath } from "./agy-quota.js";

const AGY_QUOTA_MIN_INTERVAL_MS = 60_000;
const AGY_QUOTA_TIMEOUT_MS = 10_000;
// Advisory cross-mod reservation shared with personal-tabs and personal-pane.
const ACTIVE_TRANSFER_KEY = "personal.tabs.transfer.v1";

function hasActiveTransfer() {
  const entry = /** @type {any} */ (shared(ACTIVE_TRANSFER_KEY));
  return Boolean(entry && typeof entry === "object" && typeof entry.token === "string"
    && Number.isFinite(entry.until) && entry.until > Date.now());
}

const STATUS_LABEL = {
  working: "Working",
  blocked: "Needs you",
  done: "Finished",
  idle: "Idle",
  unknown: "Unknown",
};

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function panelVisible() {
  const root = layout();
  const panel = findNode(root, "panel");
  const body = findNode(root, "panel-body");
  return Boolean(panel && !panel.hidden && body?.active === "workers");
}

function formatSince(since, now) {
  if (typeof since !== "number" || !Number.isFinite(since)) return "—";
  const mins = Math.max(0, Math.floor((now - since) / 60000));
  if (mins < 1) return "<1m";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).flex_none();
}

export default class Workers extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.filterBySpace = new Map();
    this.selectedBySpace = new Map();
    this.confirmClose = null;
    this.actionError = null;
    this.agyQuota = {
      inFlight: false,
      lastAttemptAt: 0,
      data: null,
      error: null,
    };

    if (checking()) return;

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          this.handle.focus();
          this.maybeFetchSelectedAgyQuota(cx);
          cx.notify();
        }
      }
    });

    cx.timer.every(30000, (cx) => {
      if (window()?.visible && panelVisible()) {
        this.maybeFetchSelectedAgyQuota(cx);
        cx.notify();
      }
    });
  }

  getFilter(spaceId) {
    return (spaceId && this.filterBySpace.get(spaceId)) || "all";
  }

  setFilter(spaceId, value, cx) {
    if (!spaceId) return;
    this.filterBySpace.set(spaceId, value);
    this.confirmClose = null;
    this.actionError = null;
    cx.notify();
  }

  selectWorker(spaceId, address, cx) {
    if (!spaceId) return;
    this.selectedBySpace.set(spaceId, address);
    this.confirmClose = null;
    this.actionError = null;
    cx.notify();
    this.maybeFetchSelectedAgyQuota(cx);
  }

  maybeFetchSelectedAgyQuota(cx) {
    if (checking()) return;
    const space = spaces().find((s) => s.active) ?? null;
    const addr = space ? this.selectedBySpace.get(space.id) ?? null : null;
    if (!space || !addr) return;
    const workers = workersInSpace(space, agents(), panes(), terminals(), shared(PARKED_WORKERS_KEY));
    const selected = workers.find((w) => w.address === addr) ?? null;
    if (!selected || !isAgyWorker(selected)) return;
    this.fetchAgyQuota(cx);
  }

  fetchAgyQuota(cx) {
    if (checking() || this.agyQuota.inFlight) return;
    const now = Date.now();
    if (this.agyQuota.lastAttemptAt && now - this.agyQuota.lastAttemptAt < AGY_QUOTA_MIN_INTERVAL_MS) {
      return;
    }

    const cmd = agyCliPath(home(), window()?.platform);
    this.agyQuota.lastAttemptAt = now;
    if (!cmd) {
      this.agyQuota.error = "AGY quota unavailable";
      cx.notify();
      return;
    }

    this.agyQuota.inFlight = true;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const res = await exec(cmd, ["usage", "--json"], { timeout: AGY_QUOTA_TIMEOUT_MS });
        if (!res || res.code !== 0) {
          this.agyQuota.error = "AGY quota unavailable";
          return;
        }
        const parsed = parseAgyQuota(res.stdout);
        if (!parsed) {
          this.agyQuota.error = "AGY quota unavailable";
          return;
        }
        this.agyQuota.data = parsed;
        this.agyQuota.error = null;
      } catch {
        this.agyQuota.error = "AGY quota unavailable";
      } finally {
        this.agyQuota.inFlight = false;
        cx.notify();
      }
    });
  }

  quotaColor(t, pct) {
    if (pct === null) return t.dim;
    if (pct <= 0) return t.blocked;
    if (pct < 30) return t.blocked;
    if (pct <= 70) return t.working;
    return t.done;
  }

  renderAgyQuota(t) {
    const q = this.agyQuota;
    const groups = q.data?.groups ?? [];
    const showGroupNames = groups.length > 1;
    const statusText = q.inFlight && !q.data
      ? "Loading…"
      : q.error && q.data
        ? "Stale"
        : q.inFlight
          ? "Refreshing…"
          : null;

    return v_flex()
      .p(8)
      .gap(5)
      .rounded(6)
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(6)
          .child(div().text_size(10.5).font_medium().text_color(t.muted).child("Account-level AGY quota"))
          .when(Boolean(statusText), (el) =>
            el.child(div().flex_none().text_size(10).text_color(q.error && q.data ? t.blocked : t.dim).child(statusText)),
          ),
      )
      .when(!q.data && Boolean(q.error), (el) =>
        el.child(div().text_size(10.5).text_color(t.dim).child(q.error)),
      )
      .when(!q.data && !q.error && !q.inFlight, (el) =>
        el.child(div().text_size(10.5).text_color(t.dim).child("No quota data yet")),
      )
      .when(groups.length > 0, (el) =>
        el.children(
          groups.map((group) =>
            v_flex()
              .gap(4)
              .when(showGroupNames && Boolean(group.name), (g) =>
                g.child(div().truncate().text_size(10).font_medium().text_color(t.dim).child(group.name)),
              )
              .children(
                group.buckets.map((bucket) => {
                  const pct = typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
                    ? Math.round(Math.max(0, Math.min(1, bucket.remaining_fraction)) * 100)
                    : null;
                  const barColor = this.quotaColor(t, pct);
                  const windowLabel = bucket.label || (bucket.window === "5h" ? "5h" : "Weekly");
                  return v_flex()
                    .gap(2)
                    .child(
                      h_flex()
                        .items_center()
                        .justify_between()
                        .gap(6)
                        .child(div().text_size(10.5).text_color(t.muted).child(windowLabel))
                        .child(div().flex_none().text_size(10.5).font_medium().text_color(barColor).child(pct !== null ? `${pct}%` : "—")),
                    )
                    .when(pct !== null, (row) =>
                      row.child(
                        div()
                          .w_full()
                          .h(3)
                          .rounded(2)
                          .bg(t.raised)
                          .overflow_hidden()
                          .child(div().h_full().w(`${pct}%`).bg(barColor)),
                      ),
                    );
                }),
              ),
          ),
        ),
      );
  }

  triggerAction(action, selectedAddress, selectionSpaceId, cx) {
    if (checking()) return;
    const activeSpace = spaces().find((s) => s.active) ?? null;
    const pending = this.confirmClose;
    this.confirmClose = null;
    if (action === "cancel-close") return cx.notify();
    if (hasActiveTransfer()) {
      this.actionError = "Tab transfer in progress";
      cx.notify();
      return;
    }
    const resolution = resolveWorkerAction(
      action === "confirm-close" ? "close" : action,
      selectedAddress,
      selectionSpaceId,
      activeSpace,
      agents(),
      panes(),
      terminals(),
      shared(PARKED_WORKERS_KEY),
    );
    if (!resolution.ok) {
      this.actionError = resolution.reason === "already-open"
        ? null
        : "Selected worker is no longer active in this space";
      cx.notify();
      return;
    }
    this.actionError = null;
    const { address, created } = resolution.target;
    if (action === "close") {
      this.confirmClose = { space: selectionSpaceId, address, created };
      return cx.notify();
    }
    if (action === "confirm-close" && (pending?.space !== selectionSpaceId
      || pending.address !== address || pending.created !== created
      || this.selectedBySpace.get(selectionSpaceId) !== address)) return cx.notify();
    run(resolution.command, resolution.args);
    cx.notify();
  }

  statusColor(t, status) {
    if (status === "working") return t.working;
    if (status === "blocked") return t.blocked;
    if (status === "done") return t.done;
    if (status === "idle") return t.idle ?? t.dim;
    return t.unknown ?? t.dim;
  }

  render(cx) {
    const t = theme();
    const bare = props()?.bare === true;
    const space = spaces().find((s) => s.active) ?? null;
    const allAgents = agents();
    const allPanes = panes();
    const allTerminals = terminals();
    const workers = workersInSpace(space, allAgents, allPanes, allTerminals, shared(PARKED_WORKERS_KEY));
    const filter = this.getFilter(space?.id);
    const { counts, groups } = workerRows(space, workers, filter);

    const flatRows = groups.flatMap((g) => g.rows);
    const storedSelected = space ? this.selectedBySpace.get(space.id) ?? null : null;
    const selectedWorker = workers.find((w) => w.address === storedSelected) ?? null;
    const now = Date.now();

    const filterBtn = (id, label, count) => {
      const on = filter === id;
      const text = typeof count === "number" && id !== "all" ? `${label} ${count}` : label;
      return Button.new(`workers-filter-${id}`)
        .selected(on)
        .h(24)
        .px(8)
        .rounded(6)
        .flex()
        .items_center()
        .text_size(11.5)
        .accessibility_label(`Filter workers: ${label}`)
        .when(on, (el) => el.bg(t.selected).text_color(t.foreground).font_medium())
        .when(!on, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .focus((s) => s.border_1().border_color(t.accent))
        .on_click((_e, cx) => this.setFilter(space?.id, id, cx))
        .child(text);
    };

    const summaryParts = [];
    if (counts.working > 0) summaryParts.push(`${counts.working} working`);
    if (counts.blocked > 0) summaryParts.push(`${counts.blocked} needs you`);
    if (counts.done > 0) summaryParts.push(`${counts.done} finished`);
    if (counts.idle > 0) summaryParts.push(`${counts.idle} idle`);
    if (counts.unknown > 0) summaryParts.push(`${counts.unknown} unknown`);
    const summaryText = summaryParts.length ? summaryParts.join(" · ") : "No active workers";

    const moveSelection = (delta, cx) => {
      if (!space || flatRows.length === 0) return;
      const idx = flatRows.findIndex((r) => r.worker.address === selectedWorker?.address);
      const nextIdx = idx < 0
        ? (delta > 0 ? 0 : flatRows.length - 1)
        : (idx + delta + flatRows.length) % flatRows.length;
      const next = flatRows[nextIdx].worker;
      this.selectWorker(space.id, next.address, cx);
      this.scroll.scroll_to_item(nextIdx);
    };

    const activeTabId = activeTabIdOf(space);
    const selectedTab = selectedWorker
      ? space?.tabs?.find((tb) => tb.id === selectedWorker.tab) ?? null
      : null;

    return v_flex()
      .id("workers-panel")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "down") {
          moveSelection(1, cx);
          cx.stop_propagation();
        } else if (e.key === "up") {
          moveSelection(-1, cx);
          cx.stop_propagation();
        } else if (e.key === "enter" && selectedWorker && space) {
          const actions = workerActions(selectedWorker, activeTabId);
          if (actions.length > 0) {
            this.triggerAction(actions[0].id, selectedWorker.address, space.id, cx);
            cx.stop_propagation();
          }
        }
      })
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .text_color(t.foreground)
      .text_size(12.5)
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(
        v_flex()
          .flex_none()
          .px(12)
          .pt(bare ? 8 : 12)
          .pb(8)
          .gap(6)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .gap(8)
              .child(
                h_flex()
                  .min_w(0)
                  .items_center()
                  .gap(6)
                  .child(div().font_semibold().text_size(13).child("Workers"))
                  .when(Boolean(space?.name), (el) =>
                    el.child(div().min_w(0).truncate().text_color(t.dim).child(`/ ${space.name}`)),
                  ),
              )
              .child(div().flex_none().text_size(11).text_color(t.dim).child(`${counts.total}`)),
          )
          .child(div().truncate().text_size(11).text_color(t.muted).child(summaryText))
          .child(
            h_flex()
              .gap(4)
              .items_center()
              .child(filterBtn("all", "All", counts.total))
              .child(filterBtn("working", "Working", counts.working))
              .child(filterBtn("attention", "Attention", counts.attention)),
          ),
      )
      .child(
        v_flex()
          .id("workers-list")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .track_scroll(this.scroll)
          .p(8)
          .gap(8)
          .when(!space, (el) =>
            el.child(div().p(8).text_size(12).text_color(t.dim).child("No active space")),
          )
          .when(Boolean(space) && workers.length === 0, (el) =>
            el.child(div().p(8).text_size(12).text_color(t.dim).child("No workers in this space")),
          )
          .when(Boolean(space) && workers.length > 0 && groups.length === 0, (el) =>
            el.child(div().p(8).text_size(12).text_color(t.dim).child("No workers match this filter")),
          )
          .children(
            groups.map((group) => {
              const tabName = group.tab.named ? group.tab.name : `Tab ${group.tab.name}`;
              return v_flex()
                .id(`worker-tab-${group.tab.id}`)
                .gap(3)
                .child(
                  div()
                    .px(6)
                    .py(2)
                    .text_size(11)
                    .font_medium()
                    .text_color(t.dim)
                    .truncate()
                    .child(tabName),
                )
                .children(
                  group.rows.map(({ worker: w, depth }) => {
                    const isSelected = selectedWorker?.address === w.address;
                    const pic = appIcon(w.program, 14, t);
                    const tone = this.statusColor(t, w.status);
                    const kindLabel = w.kind === "delegated" ? "Delegasi" : "Agent langsung";
                    const titleText = w.title || "No task title reported";
                    return Button.new(`worker-${w.address}`)
                      .selected(isSelected)
                      .w_full()
                      .px(8)
                      .py(6)
                      .pl(8 + Math.min(depth, 4) * 14)
                      .rounded(7)
                      .flex()
                      .items_center()
                      .accessibility_label(`${w.name}, ${kindLabel}, ${STATUS_LABEL[w.status] ?? w.status}`)
                      .when(isSelected, (el) => el.bg(t.selected))
                      .when(!isSelected, (el) => el.hover((s) => s.bg(t.hover)))
                      .focus((s) => s.border_1().border_color(t.accent))
                      .on_click((_e, cx) => this.selectWorker(space.id, w.address, cx))
                      .child(
                        v_flex()
                          .w_full()
                          .gap(3)
                          .child(
                            h_flex()
                              .w_full()
                              .items_center()
                              .gap(6)
                              .when(depth > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("└")))
                              .when(Boolean(pic), (el) => el.child(pic))
                              .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.foreground).child(w.name))
                              .child(
                                div()
                                  .flex_none()
                                  .px(5)
                                  .py(1)
                                  .rounded(4)
                                  .bg(t.raised)
                                  .text_size(10)
                                  .text_color(w.kind === "delegated" ? t.accent : t.muted)
                                  .child(kindLabel),
                              ),
                          )
                          .child(
                            h_flex()
                              .w_full()
                              .items_center()
                              .gap(6)
                              .when(w.status === "working", (el) =>
                                el.child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(tone).spin(900)),
                              )
                              .when(w.status !== "working", (el) =>
                                el.child(div().size(6).rounded(3).flex_none().bg(tone)),
                              )
                              .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(w.title ? t.muted : t.dim).child(titleText))
                              .child(div().flex_none().text_size(10.5).text_color(tone).child(STATUS_LABEL[w.status] ?? w.status))
                              .child(div().flex_none().text_size(10.5).text_color(t.dim).child(formatSince(w.since, now))),
                          ),
                      );
                  }),
                );
            }),
          ),
      )
      .child(
        v_flex()
          .flex_none()
          .p(12)
          .gap(6)
          .border_t(1)
          .border_color(t.border)
          .bg(t.surface)
          .when(!selectedWorker, (el) =>
            el.child(div().text_size(11.5).text_color(t.dim).child("Select a worker to inspect details and open or peek its terminal.")),
          )
          .when(Boolean(selectedWorker), (el) => {
            const w = selectedWorker;
            const kindLabel = w.kind === "delegated" ? "Delegasi" : "Agent langsung";
            const tabLabel = w.parked ? "Background" : selectedTab ? (selectedTab.named ? selectedTab.name : `Tab ${selectedTab.name}`) : w.tab;
            const pending = this.confirmClose;
            const confirming = w.parked && pending?.space === space?.id
              && pending?.address === w.address && pending?.created === w.created;
            const actions = confirming
              ? [{ id: "confirm-close", label: "Stop agent" }, { id: "cancel-close", label: "Cancel" }]
              : workerActions(w, activeTabId);
            const showAgyQuota = isAgyWorker(w);
            return el.child(
              v_flex()
                .gap(5)
                .child(
                  h_flex()
                    .items_center()
                    .justify_between()
                    .gap(8)
                    .child(div().min_w(0).truncate().font_semibold().text_color(t.foreground).child(w.name))
                    .child(
                      div()
                        .flex_none()
                        .px(5)
                        .py(1)
                        .rounded(4)
                        .bg(t.raised)
                        .text_size(10)
                        .text_color(w.kind === "delegated" ? t.accent : t.muted)
                        .child(kindLabel),
                    ),
                )
                .child(
                  div()
                    .truncate()
                    .text_size(11)
                    .text_color(t.dim)
                    .child([w.program?.name, tabLabel, w.address].filter(Boolean).join(" · ")),
                )
                .when(Boolean(w.parent), (inner) =>
                  inner.child(div().truncate().text_size(11).text_color(t.dim).child(`Parent: ${w.parent}`)),
                )
                .child(
                  div()
                    .text_size(11.5)
                    .text_color(w.title ? t.foreground : t.dim)
                    .child(w.title || "No task title reported"),
                )
                .when(Boolean(w.cwd), (inner) =>
                  inner.child(div().truncate().text_size(11).text_color(t.dim).child(w.cwd)),
                )
                .when(showAgyQuota, (inner) => inner.child(this.renderAgyQuota(t)))
                .when(Boolean(this.actionError), (inner) =>
                  inner.child(div().text_size(11).text_color(t.blocked).child(this.actionError)),
                )
                .when(confirming, (inner) =>
                  inner.child(div().text_size(11).text_color(t.foreground).child("Stop this agent? Its sub-agents may stop too.")),
                )
                .when(actions.length > 0, (inner) =>
                  inner.child(
                    h_flex()
                      .pt(2)
                      .gap(4)
                      .children(
                        actions.map((act) => {
                          const isOpen = act.id === "open";
                          return Button.new(`workers-${act.id}`)
                            .h(26)
                            .px(7)
                            .rounded(6)
                            .flex()
                            .items_center()
                            .text_size(11.5)
                            .accessibility_label(act.label)
                            .focus((s) => s.border_1().border_color(t.accent))
                            .when(isOpen, (b) => b.bg(t.solid).text_color(t.solid_foreground).font_medium())
                            .when(!isOpen, (b) => b.bg(t.raised).text_color(t.foreground).hover((s) => s.bg(t.hover)))
                            .on_click((_e, cx) => space && this.triggerAction(act.id, w.address, space.id, cx))
                            .child(act.label);
                        }),
                      ),
                  ),
                ),
            );
          }),
      );
  }
}
