import { View, div, svg, image, PathBuilder, Background } from "gpui-kit";
import { Button, h_flex, v_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, agents, terminals, checking, run, openOverlay, closeOverlay, props, theme, window, shared, setShared, layout, settings, nextCommand, notify } from "herdr";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "./sidebar.js";


// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const TAB_HEIGHT = 35;
const HIDE_TAB = "personal.pane.hide-tab";
const TAB_DRAG = "personal.pane.tab-drag";
// Herdr resolves modules within each mod directory. Shared with workers/model.js and personal-pane/main.js.
// Note: shared locks are advisory across mods, not atomic with native commands.
const PARKED_WORKERS_KEY = "personal.workers.parked.v1";
const PENDING_PARKS_KEY = "personal.pane.pending-parks.v1";
const ACTIVE_TRANSFER_KEY = "personal.tabs.transfer.v1";
const SEND_TAB_REQUEST = "personal.tabs.send-tab";
const SEND_DIRECTIONS = new Set(["left", "right", "up", "down"]);
const SEND_DIRECTION_ITEMS = [
  ["Split left", "left"],
  ["Split right", "right"],
  ["Split above", "up"],
  ["Split below", "down"],
];
const SEND_TIMEOUT_MS = 2000;
const SEND_POLL_MS = 40;
let transferSeq = 0;

function nextTransferToken() {
  transferSeq += 1;
  return `send-${Date.now()}-${transferSeq}-${Math.random().toString(36).slice(2, 8)}`;
}

function activeTransfer() {
  const entry = /** @type {any} */ (shared(ACTIVE_TRANSFER_KEY));
  if (!entry || typeof entry !== "object" || typeof entry.token !== "string" || !Number.isFinite(entry.until)) return null;
  if (entry.until <= Date.now()) {
    if (!checking()) setShared(ACTIVE_TRANSFER_KEY, null);
    return null;
  }
  return entry;
}

function refreshTransfer(token, until) {
  if (!token || checking()) return false;
  const entry = /** @type {any} */ (shared(ACTIVE_TRANSFER_KEY));
  if (!entry || entry.token !== token || entry.until <= Date.now()) return false;
  setShared(ACTIVE_TRANSFER_KEY, { ...entry, until });
  return true;
}

function releaseTransfer(token) {
  if (!token || checking()) return;
  const entry = /** @type {any} */ (shared(ACTIVE_TRANSFER_KEY));
  if (entry?.token === token) setShared(ACTIVE_TRANSFER_KEY, null);
}

function readPendingParks() {
  const raw = /** @type {Record<string, any> | null} */ (shared(PENDING_PARKS_KEY));
  if (!raw || typeof raw !== "object") return {};
  const now = Date.now();
  /** @type {Record<string, any>} */
  const next = {};
  let pruned = false;
  for (const [pane, entry] of Object.entries(raw)) {
    if (entry && typeof entry === "object" && typeof entry.token === "string"
      && Number.isFinite(entry.until) && entry.until > now) {
      next[pane] = entry;
    } else {
      pruned = true;
    }
  }
  if (pruned && !checking()) setShared(PENDING_PARKS_KEY, Object.keys(next).length ? next : null);
  return next;
}

function setPendingPark(pane, entry) {
  if (checking()) return;
  const next = readPendingParks();
  next[pane] = entry;
  setShared(PENDING_PARKS_KEY, next);
}

function clearPendingPark(pane, token) {
  if (!token || checking()) return;
  const raw = /** @type {Record<string, any> | null} */ (shared(PENDING_PARKS_KEY));
  if (!raw || typeof raw !== "object" || raw[pane]?.token !== token) return;
  const next = { ...raw };
  delete next[pane];
  setShared(PENDING_PARKS_KEY, Object.keys(next).length ? next : null);
}

function hasPendingPark(pane, terminal) {
  const pending = readPendingParks();
  if (pane && pending[pane]) return true;
  if (terminal && Object.values(pending).some(entry => entry.terminal === terminal)) return true;
  return false;
}

/** @param {string} _step @param {number} itemIndex */
function tabMenuScrollIndex(_step, itemIndex) {
  // The submenu header and divider sit outside the scrollable items container.
  return itemIndex;
}

/** @param {{ space: string, tab: string, pane: string, terminal: string, created: number }} req */
function sourceMatchesRequest(req) {
  if (!req || typeof req !== "object") return false;
  if (typeof req.space !== "string" || typeof req.tab !== "string"
    || typeof req.pane !== "string" || typeof req.terminal !== "string"
    || !Number.isFinite(req.created)) return false;
  const space = spaces().find(s => s.active && !s.machine && s.id === req.space);
  if (!space || !space.tabs.some(t => t.id === req.tab)) return false;
  const source = agentTabPane(req.tab, panes());
  if (!source || source.pane !== req.pane || source.terminal !== req.terminal) return false;
  return Boolean(liveTerminal(req.terminal, req.created));
}

/** @param {string} address @param {number} [created] */
function liveTerminal(address, created) {
  if (typeof address !== "string" || !address) return null;
  const term = terminals().find(t => t.address === address && t.state === "live");
  if (!term || !Number.isFinite(term.created_ms)) return null;
  if (created !== undefined && term.created_ms !== created) return null;
  return term;
}

/** @param {string} tabId @param {ReturnType<typeof spaces>[number]} space @param {ReturnType<typeof panes>} allPanes */
function sendTargets(tabId, space, allPanes) {
  if (!space || space.machine) return [];
  return space.tabs.filter(t => t.id !== tabId && allPanes.some(p => p.tab === t.id));
}

/** @param {string} tabId @param {string} spaceId */
function sendMenuRequest(tabId, spaceId) {
  const space = spaces().find(s => s.active && !s.machine && s.id === spaceId);
  if (!space || !space.tabs.some(t => t.id === tabId)) return null;
  const allPanes = panes();
  const source = agentTabPane(tabId, allPanes);
  if (!source) return null;
  const term = liveTerminal(source.terminal);
  if (!term || !sendTargets(tabId, space, allPanes).length) return null;
  return { space: space.id, tab: tabId, pane: source.pane, terminal: source.terminal, created: term.created_ms };
}

/** @param {{ space: string, tab: string, pane: string, terminal: string, created: number, targetTab: string, targetPane: string, direction: string }} request */
function validateSendRequest(request) {
  if (!request || typeof request !== "object") return null;
  if (!SEND_DIRECTIONS.has(request.direction)) return null;
  if (typeof request.space !== "string" || typeof request.tab !== "string"
    || typeof request.pane !== "string" || typeof request.terminal !== "string"
    || typeof request.targetTab !== "string" || typeof request.targetPane !== "string"
    || !Number.isFinite(request.created)) return null;
  if (request.targetTab === request.tab) return null;
  const space = spaces().find(s => s.active && !s.machine && s.id === request.space);
  if (!space || !space.tabs.some(t => t.id === request.tab) || !space.tabs.some(t => t.id === request.targetTab)) return null;
  const allPanes = panes();
  const source = agentTabPane(request.tab, allPanes);
  if (!source || source.pane !== request.pane || source.terminal !== request.terminal) return null;
  const target = allPanes.find(p => p.pane === request.targetPane && p.tab === request.targetTab);
  if (!target) return null;
  const term = liveTerminal(request.terminal, request.created);
  if (!term) return null;
  const agent = agents().find(a => a.address === request.terminal);
  return { space, source, target, term, agent };
}

/** @param {ReturnType<typeof spaces>[number]["tabs"][number]} tab @param {ReturnType<typeof panes>} allPanes @param {number} fallbackIndex */
function tabMenuTitle(tab, allPanes, fallbackIndex) {
  const num = Number.isFinite(tab.index) ? tab.index : fallbackIndex;
  const lead = allPanes.find(p => p.tab === tab.id && p.program?.agent) ?? allPanes.find(p => p.tab === tab.id);
  const name = label(tab, lead);
  return !name || name === String(num) ? `Tab ${num}` : `Tab ${num} · ${name}`;
}

/** @param {ReturnType<typeof panes>[number]} p */
function paneMenuTitle(p) {
  const rawTitle = p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
  const name = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || rawTitle || p.program?.name || p.mod || "Pane";
  return p.terminal ? `${name} · ${p.terminal}` : name;
}

/** @param {string} tab @param {ReturnType<typeof panes>} all */
function agentTabPane(tab, all) {
  const rows = all.filter(p => p.tab === tab);
  const p = rows[0];
  return rows.length === 1 && p.terminal && (p.program?.agent || p.status) ? p : null;
}

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// Black or white text, whichever reads better on a program's background.
function inkOn(hex) {
  const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map(i => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map(i => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

function shownPanel(panel, body) {
  return panel && !panel.hidden ? body?.active ?? null : null;
}

function savedPanels() {
  try {
    const panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) return panels;
  } catch {}
  return {};
}

export default class Tabs extends View {
  init(_props, cx) {
    // Opened as the popup listing tabs scrolled out of view.
    if (props()?.hidden) {
      this.menu = { ids: props().hidden, at: 0, focus: cx.focus_handle(), scroll: ScrollHandle.new() };
      this.menu.focus.focus();
      return;
    }
    if (props()?.tabMenu) {
      this.tabMenu = {
        request: props().tabMenu,
        step: "root",
        targetTab: null,
        targetPane: null,
        selectedId: "rename",
        at: 0,
        focus: cx.focus_handle(),
        scroll: ScrollHandle.new(),
      };
      this.tabMenu.focus.focus();
      return;
    }
    this.pressed = null;
    this.sending = new Map();
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    this.shown = [];
    this.widths = new Map();
    this.edges = { left: [], right: [] };
    this.lastQuotaPx = null;

    if (!checking()) {
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "toggle-workers") {
            const root = layout();
            if (!findNode(root, "workers")) continue;
            const space = spaces().find((p) => p.active);
            const panel = findNode(root, "panel");
            const body = findNode(root, "panel-body");
            const now = shownPanel(panel, body);
            this.choosePanel(space, now === "workers" ? null : "workers", cx);
            cx.notify();
          } else if (cmd === "show-agents") {
            const agentsNode = findNode(layout(), "agents");
            if (agentsNode?.content?.mod !== "personal-agents") continue;
            run("layout.show", { id: "agents" });
            run("layout.resize", { id: "agents", weight: 1 });
            cx.notify();
          } else if (cmd === "send-tab") {
            const request = /** @type {any} */ (shared(SEND_TAB_REQUEST));
            setShared(SEND_TAB_REQUEST, null);
            if (request) this.sendToTab(request, cx);
          }
        }
      });
    }
  }

  // The scroll position only settles after layout: look once things have moved.
  measure(cx) {
    if (!this.shown.length || this.measuring) return;
    this.measuring = cx.timer.after(30, cx => {
      this.measuring = null;
      // Size observers schedule a fresh measurement when the strip gets space.
      const next = this.hidden(), key = e => `${e.left}|${e.right}`;
      if (key(next) !== key(this.edges)) { this.edges = next; cx.notify(); }
    });
  }

  // Tabs at least partly scrolled out of view on each side, nearest first.
  hidden() {
    const off = this.scroll.offset().x, view = this.scroll.viewport_size().width;
    const left = [], right = [];
    if (view <= 0) return { left, right };
    let x = 0;
    for (const { id } of this.shown) {
      const w = this.widths.get(id);
      if (w === undefined) return this.edges;
      if (x < off - 1) left.unshift(id);
      else if (x + w > off + view + 1) right.push(id);
      x += w;
    }
    return { left, right };
  }

  savePanel(space, value) {
    const panels = savedPanels();
    if (checking() || panels[space] === value) return;
    localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: value }));
  }

  showPanel(value, cx) {
    const pending = { want: value };
    this.pending = pending;
    // The commands and a reset can both land before the next paint.
    cx.timer.after(1000, cx => {
      if (this.pending !== pending) return;
      this.pending = null;
      cx.notify();
    });
    if (value) {
      run("layout.select", { stack: "panel-body", child: value });
      run("layout.show", { id: "panel" });
    } else {
      run("layout.hide", { id: "panel" });
    }
  }

  choosePanel(space, value, cx) {
    if (space) this.savePanel(space.id, value);
    this.showPanel(value, cx);
  }

  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    // Only on a switch from rail, or while hidden: a visible sidebar being dragged narrow is the user's.
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The first space follows the saved layout clicks. Only a space switch
  // restores a panel from the tab row's own store.
  syncPanel(space, panel, body, enabled, cx) {
    if (!space || !panel) return;
    const now = shownPanel(panel, body);
    const stored = savedPanels()[space.id];
    if (space.id !== this.space) {
      const switching = this.space !== undefined;
      this.space = space.id;
      this.pending = null;
      const want = enabled.includes(stored) ? stored : null;
      if (switching && want !== now) {
        this.showPanel(want, cx);
        return;
      }
    }
    if (this.pending && this.pending.want !== now) return;
    this.pending = null;
    // Keep choices for panels available in a different composition.
    if (now !== null || typeof stored !== "string" || enabled.includes(stored)) {
      this.savePanel(space.id, now);
    }
  }

  renderMenu(t) {
    const close = () => closeOverlay(props().overlay);
    const allPanes = panes();
    const tabs = (spaces().find(s => s.active)?.tabs ?? []).filter(tab => this.menu.ids.includes(tab.id));
    const pick = tab => { close(); run("tab.select", { id: tab.id }); };
    return v_flex().id("hidden-tabs").track_focus(this.menu.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .when(tabs.length > 9, el => el.h(300).overflow_y_scrollbar().mode("hover").track_scroll(this.menu.scroll))
      .on_key_down((e, cx) => {
        if (e.key === "escape") close();
        else if ((e.key === "up" || e.key === "down") && tabs.length) {
          this.menu.at = (this.menu.at + (e.key === "down" ? 1 : tabs.length - 1)) % tabs.length;
          if (tabs.length > 9) this.menu.scroll.scroll_to_item(this.menu.at);
        }
        else if (e.key === "enter") { if (tabs[this.menu.at]) pick(tabs[this.menu.at]); }
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(tabs.map((tab, i) => {
        const lead = allPanes.find(p => p.tab === tab.id && p.program?.agent) ?? allPanes.find(p => p.tab === tab.id);
        const program = lead?.program;
        return h_flex().id(`hidden-tab-${tab.id}`).h(31).px(8).gap(9).rounded(7).items_center().flex_none()
          .text_color(t.foreground).when(i === this.menu.at, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
          .on_click(() => pick(tab))
          .child(div().size(14).flex_none().when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14))))
          .child(div().flex_1().min_w(0).truncate().child(label(tab, lead)))
          .when(tab.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
          .when(tab.status === "blocked" || tab.status === "done", el => el.child(div().size(6).rounded(3).flex_none().bg(t[tab.status])));
      }));
  }

  /** @param {string} id @param {string} spaceId */
  openTabMenu(id, spaceId) {
    const request = !checking() && !activeTransfer() && sendMenuRequest(id, spaceId);
    if (request && !hasPendingPark(request.pane, request.terminal)) {
      openOverlay({ mod: "personal-tabs", kind: "popup", width: 240, props: { tabMenu: request } });
    } else {
      openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id, space: spaceId } } });
    }
  }

  /** @returns {{ id: string, label: string, kind: string, tabId?: string, paneId?: string, direction?: string }[]} */
  tabMenuItems() {
    const tm = this.tabMenu;
    if (!tm) return [];
    const req = tm.request;
    if (tm.step === "root") {
      const eligible = !activeTransfer() && sendMenuRequest(req.tab, req.space);
      const canSend = Boolean(eligible && eligible.pane === req.pane
        && eligible.terminal === req.terminal && eligible.created === req.created
        && !hasPendingPark(req.pane, req.terminal));
      return [
        { id: "rename", label: "Rename", kind: "action" },
        { id: "new", label: "New tab", kind: "action" },
        ...(canSend ? [{ id: "send", label: "Send to tab", kind: "submenu" }] : []),
        { id: "close", label: "Close", kind: "close" },
      ];
    }
    if (activeTransfer() || !sourceMatchesRequest(req) || hasPendingPark(req.pane, req.terminal)) return [];
    const space = spaces().find(s => s.active && !s.machine && s.id === req.space);
    const allPanes = panes();
    if (tm.step === "tabs") {
      return sendTargets(req.tab, space, allPanes).map(tab => ({
        id: `tab:${tab.id}`,
        tabId: tab.id,
        label: tabMenuTitle(tab, allPanes, space.tabs.indexOf(tab) + 1),
        kind: "submenu",
      }));
    }
    if (tm.step === "panes") {
      if (!space.tabs.some(t => t.id === tm.targetTab)) return [];
      return allPanes.filter(p => p.tab === tm.targetTab && !hasPendingPark(p.pane, p.terminal)).map(p => ({
        id: `pane:${p.pane}`,
        paneId: p.pane,
        label: paneMenuTitle(p),
        kind: "submenu",
      }));
    }
    if (tm.step === "direction") {
      const hasTarget = space.tabs.some(t => t.id === tm.targetTab)
        && allPanes.some(p => p.pane === tm.targetPane && p.tab === tm.targetTab && !hasPendingPark(p.pane, p.terminal));
      if (!hasTarget) return [];
      return SEND_DIRECTION_ITEMS.map(([labelText, direction]) => ({
        id: `dir:${direction}`,
        direction,
        label: labelText,
        kind: "direction",
      }));
    }
    return [];
  }

  /** @param {{ id: string }[]} list */
  syncTabMenuSelection(list) {
    const tm = this.tabMenu;
    if (!tm || !list.length) {
      if (tm) { tm.selectedId = null; tm.at = -1; }
      return -1;
    }
    if (!tm.selectedId) {
      tm.at = -1;
      return -1;
    }
    const idx = list.findIndex(it => it.id === tm.selectedId);
    tm.at = idx;
    if (idx < 0) tm.selectedId = null;
    return idx;
  }

  tabMenuBack() {
    const tm = this.tabMenu;
    if (!tm || tm.step === "root") return false;
    if (tm.step === "direction") {
      const destPanes = panes().filter(p => p.tab === tm.targetTab);
      if (destPanes.length > 1) {
        tm.step = "panes";
      } else {
        tm.step = "tabs";
        tm.targetTab = null;
      }
      tm.targetPane = null;
    } else if (tm.step === "panes") {
      tm.step = "tabs";
      tm.targetTab = null;
      tm.targetPane = null;
    } else {
      tm.step = "root";
      tm.targetTab = null;
      tm.targetPane = null;
    }
    const list = this.tabMenuItems();
    tm.selectedId = list[0]?.id ?? null;
    tm.at = list.length ? 0 : -1;
    return true;
  }

  /** @param {number} index @param {string} [expectedId] */
  chooseTabMenuItem(index, expectedId) {
    const tm = this.tabMenu;
    if (!tm) return false;
    const items = this.tabMenuItems();
    const item = expectedId ? items.find(it => it.id === expectedId) : items[index];
    if (!item) {
      if (expectedId && tm.selectedId === expectedId) { tm.selectedId = null; tm.at = -1; }
      return false;
    }
    const req = tm.request;
    const close = () => closeOverlay(props()?.overlay);
    const stale = () => {
      close();
      notify({ title: "Tab move cancelled", body: "The source or destination is no longer valid.", level: "warning" });
    };
    if (tm.step === "root") {
      if (!sourceMatchesRequest(req)) { stale(); return false; }
      if (item.id === "rename") { close(); run("tab.rename", { id: req.tab }); return true; }
      if (item.id === "new") { close(); run("tab.new", { space: req.space }); return true; }
      if (item.id === "close") { close(); run("tab.close", { id: req.tab }); return true; }
      if (item.id === "send") {
        const eligible = !activeTransfer() && sendMenuRequest(req.tab, req.space);
        if (!eligible || eligible.pane !== req.pane || eligible.terminal !== req.terminal
          || eligible.created !== req.created || hasPendingPark(req.pane, req.terminal)) {
          stale();
          return false;
        }
        tm.step = "tabs";
        const nextItems = this.tabMenuItems();
        tm.selectedId = nextItems[0]?.id ?? null;
        tm.at = nextItems.length ? 0 : -1;
        return true;
      }
      return false;
    }
    if (tm.step === "tabs") {
      const destPanes = panes().filter(p => p.tab === item.tabId && !hasPendingPark(p.pane, p.terminal));
      if (!destPanes.length) { stale(); return false; }
      tm.targetTab = item.tabId;
      if (destPanes.length === 1) {
        tm.targetPane = destPanes[0].pane;
        tm.step = "direction";
      } else {
        tm.targetPane = null;
        tm.step = "panes";
      }
      const nextItems = this.tabMenuItems();
      tm.selectedId = nextItems[0]?.id ?? null;
      tm.at = nextItems.length ? 0 : -1;
      return true;
    }
    if (tm.step === "panes") {
      if (!panes().some(p => p.pane === item.paneId && p.tab === tm.targetTab && !hasPendingPark(p.pane, p.terminal))) {
        stale();
        return false;
      }
      tm.targetPane = item.paneId;
      tm.step = "direction";
      const nextItems = this.tabMenuItems();
      tm.selectedId = nextItems[0]?.id ?? null;
      tm.at = nextItems.length ? 0 : -1;
      return true;
    }
    if (tm.step === "direction") {
      const request = {
        space: req.space,
        tab: req.tab,
        pane: req.pane,
        terminal: req.terminal,
        created: req.created,
        targetTab: tm.targetTab,
        targetPane: tm.targetPane,
        direction: item.direction,
      };
      if (activeTransfer() || hasPendingPark(req.pane, req.terminal)
        || hasPendingPark(tm.targetPane, null) || !validateSendRequest(request)) {
        stale();
        return false;
      }
      setShared(SEND_TAB_REQUEST, { ...request, at: Date.now() });
      close();
      run("personal-tabs.send-tab");
      return true;
    }
    return false;
  }

  /** @param {string} key */
  tabMenuKey(key) {
    const tm = this.tabMenu;
    if (!tm) return false;
    const list = this.tabMenuItems();
    const cur = this.syncTabMenuSelection(list);
    if (key === "escape") {
      if (tm.step !== "root") this.tabMenuBack();
      else closeOverlay(props()?.overlay);
      return true;
    }
    if ((key === "left" || key === "backspace") && tm.step !== "root") {
      this.tabMenuBack();
      return true;
    }
    if ((key === "up" || key === "down") && list.length) {
      const next = cur < 0
        ? (key === "down" ? 0 : list.length - 1)
        : (cur + (key === "down" ? 1 : list.length - 1)) % list.length;
      tm.at = next;
      tm.selectedId = list[next].id;
      if (list.length > 9) tm.scroll?.scroll_to_item?.(tabMenuScrollIndex(tm.step, next));
      return true;
    }
    if (key === "enter" || (key === "right" && tm.step !== "direction")) {
      if (!tm.selectedId) return true;
      this.chooseTabMenuItem(-1, tm.selectedId);
      return true;
    }
    return false;
  }

  renderTabMenu(t) {
    const tm = this.tabMenu;
    const list = this.tabMenuItems();
    const selectedIdx = this.syncTabMenuSelection(list);
    const title = tm.step === "tabs" ? "Send to tab" : tm.step === "panes" ? "Choose pane" : tm.step === "direction" ? "Split direction" : null;
    const itemRows = v_flex().id("tab-send-items").w_full().min_h(0)
      .when(list.length > 9, el => el.h(300).overflow_y_scrollbar().mode("hover").track_scroll(tm.scroll))
      .when(tm.step !== "root" && list.length === 0, el => el
        .child(div().px(8).py(6).text_size(12).text_color(t.dim).child("No longer available")))
      .children(list.map((it, i) => v_flex()
        .when(i > 0 && it.kind === "close", el => el.child(div().mx(7).my(4).h(1).bg(t.border)))
        .child(h_flex().id(`tab-send-item-${i}`).h(31).px(8).gap(9).rounded(7).items_center().justify_between().flex_none()
          .text_color(t.foreground).when(i === selectedIdx, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => { this.chooseTabMenuItem(i, it.id); cx.notify(); })
          .child(div().flex_1().min_w(0).truncate().child(it.label))
          .when(it.kind === "submenu", el => el.child(div().flex_none().text_color(t.dim).child("›"))))));
    return v_flex().id("tab-send-menu").track_focus(tm.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (!this.tabMenuKey(e.key)) return;
        cx.stop_propagation();
        cx.notify();
      })
      .when(Boolean(title), el => el
        .child(h_flex().id("tab-send-back").h(28).px(8).gap(6).rounded(7).items_center().flex_none()
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
          .on_click((_e, cx) => { this.tabMenuBack(); cx.notify(); })
          .child(div().flex_none().child("‹"))
          .child(div().flex_1().min_w(0).truncate().font_medium().child(title)))
        .child(div().mx(7).my(4).h(1).bg(t.border)))
      .child(itemRows);
  }

  /** @param {{ space: string, tab: string, pane: string, terminal: string, created: number, targetTab: string, targetPane: string, direction: string }} request @param {import("gpui-kit").Context} cx */
  sendToTab(request, cx) {
    if (checking()) return false;
    // Serialize ALL Send/transfer operations globally, even disjoint ones.
    if (activeTransfer()) return false;
    const valid = validateSendRequest(request);
    if (!valid) return false;
    if (hasPendingPark(request.pane, request.terminal) || hasPendingPark(request.targetPane, valid.target.terminal)) return false;
    if (!this.sending) this.sending = new Map();
    const now = Date.now();
    for (const [id, entry] of this.sending) {
      if (entry.deadline <= now) this.sending.delete(id);
    }
    if (this.sending.size > 0) return false;

    const { space, source, term, agent } = valid;
    const keepPlace = request.direction === "up" || request.direction === "down" ? "down" : "right";
    const needSwap = request.direction === "left" || request.direction === "up";
    const token = nextTransferToken();
    const opId = Symbol("send-tab");
    const op = {
      token,
      terminal: request.terminal,
      pane: request.pane,
      targetPane: request.targetPane,
      deadline: now + SEND_TIMEOUT_MS,
    };
    this.sending.set(opId, op);
    setShared(ACTIVE_TRANSFER_KEY, {
      token,
      kind: "send",
      space: request.space,
      tab: request.tab,
      pane: request.pane,
      terminal: request.terminal,
      created: request.created,
      targetTab: request.targetTab,
      targetPane: request.targetPane,
      direction: request.direction,
      at: now,
      until: op.deadline,
    });
    setPendingPark(source.pane, {
      terminal: source.terminal,
      created: term.created_ms,
      at: now,
      until: op.deadline,
      token,
    });

    let active = true;
    const cleanupLocal = () => {
      this.sending.delete(opId);
      clearPendingPark(source.pane, token);
    };
    const finish = () => {
      active = false;
      cleanupLocal();
      releaseTransfer(token);
      return false;
    };
    const isOwned = deadline => {
      if (!active) return false;
      if (Date.now() >= deadline) {
        if (liveTerminal(request.terminal, request.created) && !panes().some(p => p.terminal === request.terminal)) {
          notify({ title: "Agent kept in Workers", body: "Moving the agent timed out; reopen it from Workers.", level: "warning" });
        }
        finish();
        return false;
      }
      const transfer = activeTransfer();
      if (!transfer || transfer.token !== token) {
        active = false;
        cleanupLocal();
        return false;
      }
      return true;
    };
    const activeSpace = () => spaces().find(s => s.active && !s.machine && s.id === request.space);
    const keptInWorkers = body => notify({ title: "Agent kept in Workers", body, level: "warning" });

    const live = new Map(terminals().filter(t => t.state === "live").map(t => [t.address, t.created_ms]));
    const records = Object.fromEntries(Object.entries(shared(PARKED_WORKERS_KEY) ?? {})
      .filter(([address, record]) => live.has(address) && live.get(address) === record?.created));
    records[source.terminal] = {
      space: space.id, created: term.created_ms, pane: source.pane,
      name: source.name || agent?.pane_name || source.program?.name,
      app: agent?.app ?? source.app, program: agent?.program ?? source.program,
    };
    setShared(PARKED_WORKERS_KEY, records);
    run("terminal.park", { terminal: source.terminal });

    let parkDeadline = Date.now() + SEND_TIMEOUT_MS;
    let focusIssued = false;
    let focusRetried = false;
    let focusDeadline = 0;
    let keepDeadline = 0;

    const waitForKeep = () => {
      if (!active) return;
      if (Date.now() >= keepDeadline) {
        if (liveTerminal(request.terminal, request.created)) {
          if (panes().some(p => p.terminal === request.terminal)) {
            notify({ title: "Could not verify agent placement", body: "The move timed out. The terminal is still live.", level: "warning" });
          } else {
            keptInWorkers("Moving the agent timed out; reopen it from Workers.");
          }
        }
        finish();
        return;
      }
      const transfer = activeTransfer();
      if (!transfer || transfer.token !== token) {
        active = false;
        cleanupLocal();
        return;
      }
      const rows = panes();
      const attached = rows.find(p => p.terminal === request.terminal);
      if (!attached) {
        if (Date.now() < keepDeadline && liveTerminal(request.terminal, request.created)) {
          cx.timer.after(SEND_POLL_MS, waitForKeep);
          return;
        }
        if (liveTerminal(request.terminal, request.created)) {
          keptInWorkers("Moving the agent timed out; reopen it from Workers.");
        }
        finish();
        return;
      }
      if (!liveTerminal(request.terminal, request.created)) {
        notify({
          title: "Could not verify agent placement",
          body: "The agent identity changed while attaching.",
          level: "warning",
        });
        finish();
        return;
      }
      const currentSpace = activeSpace();
      const attachedSpace = spaces().find(s => s.tabs.some(t => t.id === attached.tab));
      const inRequestedScope = Boolean(
        currentSpace
        && attachedSpace?.id === request.space
        && attached.tab === request.targetTab
        && attached.pane !== request.pane
        && attached.pane !== request.targetPane
      );
      const destPane = rows.find(p => p.pane === request.targetPane && p.tab === request.targetTab);
      if (!inRequestedScope || !destPane) {
        notify({
          title: "Agent attached elsewhere",
          body: !inRequestedScope
            ? "The terminal stayed live in a different tab or Space."
            : "The destination pane changed before placement could be verified.",
          level: "warning",
        });
        finish();
        return;
      }
      if (!needSwap) {
        finish();
        return;
      }
      const targetTabActive = Boolean(currentSpace.tabs.some(t => t.id === request.targetTab && t.active));
      if (!targetTabActive) {
        notify({
          title: "Agent attached without swap",
          body: "Could not verify the requested tab to complete the swap.",
          level: "warning",
        });
        finish();
        return;
      }
      run("pane.swap", { pane: attached.pane, target: request.targetPane });
      finish();
    };

    const focusAndKeep = () => {
      if (!isOwned(focusIssued ? focusDeadline : parkDeadline)) return;
      if (!liveTerminal(request.terminal, request.created)) { finish(); return; }
      const rows = panes();
      if (rows.some(p => p.terminal === request.terminal)) { finish(); return; }
      const currentSpace = activeSpace();
      const destTabActive = currentSpace?.tabs.some(t => t.id === request.targetTab && t.active);
      const destPane = rows.find(p => p.pane === request.targetPane && p.tab === request.targetTab);
      if (!currentSpace || !destPane || hasPendingPark(request.targetPane, destPane.terminal)) {
        keptInWorkers("The destination pane is no longer active.");
        finish();
        return;
      }
      if (!focusIssued) {
        focusIssued = true;
        focusDeadline = Date.now() + SEND_TIMEOUT_MS;
        op.deadline = focusDeadline;
        if (!refreshTransfer(token, focusDeadline)) { active = false; cleanupLocal(); return; }
        if (!destTabActive) run("tab.select", { id: request.targetTab });
        run("pane.focus", { pane: request.targetPane });
      }
      if (!isOwned(focusDeadline)) return;
      const afterRows = panes();
      const afterSpace = activeSpace();
      const afterActive = afterSpace?.tabs.some(t => t.id === request.targetTab && t.active);
      const afterFocused = afterRows.some(p => p.pane === request.targetPane && p.tab === request.targetTab && p.focused);
      const afterDest = afterRows.find(p => p.pane === request.targetPane && p.tab === request.targetTab);
      if (!afterSpace || !afterDest || hasPendingPark(request.targetPane, afterDest.terminal)) {
        keptInWorkers("The destination pane is no longer active.");
        finish();
        return;
      }
      if (!afterActive || !afterFocused) {
        if (afterActive && !afterFocused && !focusRetried) {
          focusRetried = true;
          run("pane.focus", { pane: request.targetPane });
        }
        if (Date.now() < focusDeadline) {
          cx.timer.after(SEND_POLL_MS, focusAndKeep);
          return;
        }
        keptInWorkers("The destination pane could not be focused.");
        finish();
        return;
      }
      if (!liveTerminal(request.terminal, request.created) || afterRows.some(p => p.terminal === request.terminal)) {
        finish();
        return;
      }
      keepDeadline = Date.now() + SEND_TIMEOUT_MS;
      op.deadline = keepDeadline;
      if (!refreshTransfer(token, keepDeadline)) { active = false; cleanupLocal(); return; }
      run("terminal.keep", { terminal: request.terminal, place: keepPlace });
      cx.timer.after(SEND_POLL_MS, waitForKeep);
    };

    const waitForPark = () => {
      if (!active) return;
      const transfer = activeTransfer();
      if (Date.now() >= parkDeadline) {
        if (!panes().some(p => p.pane === request.pane) && liveTerminal(request.terminal, request.created)) {
          keptInWorkers("Moving the agent timed out; reopen it from Workers.");
        }
        finish();
        return;
      }
      if (!transfer || transfer.token !== token) {
        active = false;
        cleanupLocal();
        return;
      }
      if (!liveTerminal(request.terminal, request.created)) { finish(); return; }
      const rows = panes();
      if (rows.some(p => p.terminal === request.terminal && p.pane !== request.pane)) { finish(); return; }
      if (rows.some(p => p.pane === request.pane)) {
        cx.timer.after(SEND_POLL_MS, waitForPark);
        return;
      }
      focusAndKeep();
    };

    cx.timer.after(SEND_POLL_MS, waitForPark);
    return true;
  }

  /** @param {string} id @param {string} spaceId */
  closeTab(id, spaceId) {
    if (checking()) return;
    const space = spaces().find(s => s.active && s.id === spaceId);
    if (!space?.tabs.some(t => t.id === id && t.active)) return;
    const p = !space.machine && agentTabPane(id, panes());
    if (!p) return run("tab.close", { id });
    setShared(HIDE_TAB, { space: space.id, tab: id, pane: p.pane });
    run("personal-pane.hide-tab");
  }

  /** @param {string} id @param {ReturnType<typeof spaces>[number]} space @param {import("gpui-kit").MouseButtonEvent} e */
  pressTab(id, space, e) {
    this.pressed = id;
    const source = !space.machine && e.click_count === 1 && agentTabPane(id, panes());
    if (source) setShared(TAB_DRAG, { space: space.id, tab: id, pane: source.pane, terminal: source.terminal, start: e.position, at: Date.now() });
    else if (shared(TAB_DRAG)) setShared(TAB_DRAG, null);
    if (e.click_count === 2) run("tab.rename", { id });
  }

  render(cx) {
    const t = theme();
    if (this.menu) return this.renderMenu(t);
    if (this.tabMenu) return this.renderTabMenu(t);
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    const allPanes = panes();
    const root = layout(), sidebar = findNode(root, SIDEBAR.id), w = window();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    const quotaNode = findNode(root, "quota");
    if (quotaNode && !checking()) {
      const desiredQuotaPx = !sidebar?.hidden && !expanded(sidebar?.size?.px) ? 44 : 200;
      if (quotaNode.size?.px !== desiredQuotaPx && this.lastQuotaPx !== desiredQuotaPx) {
        this.lastQuotaPx = desiredQuotaPx;
        run("layout.resize", { id: "quota", px: desiredQuotaPx });
      } else if (quotaNode.size?.px === desiredQuotaPx) {
        this.lastQuotaPx = desiredQuotaPx;
      }
    }
    // With the sidebar gone the sheet would touch the window's edge: give it the same margin as on the right.
    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden))
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const availablePanels = shared("workspace.panels") ?? ["files", "changes"];
    const enabled = [...new Set([
      ...availablePanels.filter(p => p === "files" || p === "changes"),
      ...(findNode(root, "workers") ? ["workers"] : []),
    ])];
    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    const captions = w?.buttons ? 3 * (windows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 : captions;
    const tabRoom = rowWidth - left - right - restore - captionWidth - 28;
    // Keep room for the active tab before giving any of it to the panels.
    const panelWidths = (enabled.includes("files") ? 64 : 0)
      + (enabled.includes("changes") ? 86 : 0)
      + (enabled.includes("workers") ? 84 : 0)
      + 80 + 66;
    const iconWidths = (enabled.length + 2) * 32;
    const panelLabels = tabRoom >= 110 + panelWidths;
    const panelIcons = panelLabels || tabRoom >= 110 + iconWidths;
    const tabWidth = tabRoom - (panelLabels ? panelWidths : panelIcons ? iconWidths : 0);
    const narrowTab = tabWidth < 145;

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, icon, label, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, el => el.bg(t.raised)).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(action).child(icon);
    // A full-screen program that paints its own background (black, say) fills the sheet under the
    // active tab: the tab takes that color too, so it still reads as part of the sheet.
    const onSheet = allPanes.filter(p => p.tab === selected);
    const sheetColor = (onSheet.find(p => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const foot = side => svg(`mods/personal-tabs/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetColor ?? t.background);
    const item = (c, i) => {
      const agent = space && !space.machine && agentTabPane(c.id, allPanes);
      const lead = allPanes.find(p => p.tab === c.id && p.program?.agent) ?? allPanes.find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      const programSheet = c.active && sheetColor;
      const ink = c.active ? sheetInk ?? t.foreground : t.muted;
      const squeeze = c.active && narrowTab;
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .when(c.active, el => el.bg(sheetColor ?? t.background).font_medium()
          .when(Number.isFinite(tabWidth), tab => tab.max_w(Math.max(0, tabWidth - (compact ? 0 : 18))).tooltip(name)))
        .when(Boolean(agent) && (space?.tabs.length ?? 0) > 1, el => el.tooltip(`${name} · Drag onto another tab's pane header to split`))
        .when(!programSheet, el => el.hover(s => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressTab(c.id, space, e); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from && from !== c.id && shown.some(tab => tab.id === from)) run("tab.move", { id: from, index: i + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openTabMenu(c.id, space.id); })
        .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(c.active ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(!squeeze && Boolean(c.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(!squeeze && (c.status === "blocked" || c.status === "done"), el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active && !squeeze, el => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover(s => s.text_color(ink))
          .accessibility_label(agent ? "Hide agent tab" : "Close tab")
          .tooltip(agent ? "Hide tab; agent keeps running" : "Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); this.closeTab(c.id, space.id); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(c.active && !compact, el => el.px(9))
        // A rename or status dot on this or an earlier tab can push the active one out.
        .on_size_change((size, cx) => {
          this.widths.set(c.id, size.width / settings().zoom);
          if (i <= active) { this.scroll.scroll_to_item(active); cx.notify(); }
          this.measure(cx);
        })
        .child(tab)
        .when(c.active && !compact, el => el.child(foot("left").left(0)))
        .when(c.active && !compact, el => el.child(foot("right").right(0)));
    };
    this.shown = shown;
    const ids = new Set(shown.map(tab => tab.id));
    for (const id of this.widths.keys()) if (!ids.has(id)) this.widths.delete(id);
    if (!shown.length) {
      this.measuring?.cancel();
      this.measuring = null;
      this.edges = { left: [], right: [] };
    }
    const shape = `${[...ids]}|${selected}|${this.rowWidth}`;
    if (shape !== this.shape) { this.shape = shape; this.measure(cx); }
    const hiddenLeft = this.edges.left.filter(id => ids.has(id)), hiddenRight = this.edges.right.filter(id => ids.has(id));
    // How many tabs are off that side; a click lists them.
    const more = (side, hidden) => div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center().when(side === "left", el => el.mr(4)).when(side === "right", el => el.ml(4).mr(6))
      .child(h_flex().id(`more-${side}`).h(22).px(7).items_center().rounded(11).text_size(11.5).font_medium()
        .bg(t.raised).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
        .accessibility_label(`${hidden.length} more tabs`).tooltip(`${hidden.length} more`)
        .on_mouse_down("left", stop).on_click(() => openOverlay({ mod: "personal-tabs", kind: "popup", width: 220,
          height: Math.min(310, hidden.length * 31 + 10), props: { hidden } }))
        .child(side === "left" ? `‹ ${hidden.length}` : `${hidden.length} ›`));
    const rect = PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();
    const fade = side => div().absolute().top(0).h_full().w(36).when(side === "left", el => el.left(0)).when(side === "right", el => el.right(0))
      .child(globalThis.window.paint_path(rect, Background.linear_gradient(side === "left" ? 270 : 90, `${t.chrome}00`, t.chrome)).absolute().top(0).left(0).size_full());
    const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    this.syncPanel(space, panel, body, enabled, cx);
    const panelButton = (id, label, icon, onClick) => {
      const on = !onClick && Boolean(panel && !panel.hidden && body?.active === id);
      return Button.new(`panel-${id}`).selected(on).h(28).px(9).gap(6).flex_none().flex().items_center().rounded(7)
        .accessibility_label(label).when(!panelLabels, el => el.tooltip(label))
        .text_size(12.5).when(on, el => el.bg(t.selected)).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).focus(s => s.border_1().border_color(t.accent)).on_mouse_down("left", stop)
        .on_click(onClick ?? ((_e, cx) => this.choosePanel(space, on ? null : id, cx))).child(svg(icon).size(14)).when(panelLabels, el => el.child(label));
    };
    const windowIcon = name => svg(`mods/tabs/win-${name}.svg`).size(windows && !compact ? 16 : 14);
    const captionSize = compact ? 20 : windows ? 28 : 22;
    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      .on_window_mouse_move(e => { if (e.pressed_button !== "left") this.pressed = null; })
      .on_window_mouse_up("left", (_e, cx) => {
        const drag = /** @type {{ at: number } | null} */ (shared(TAB_DRAG));
        // The destination header gets the release before this cleanup runs.
        if (drag) cx.timer.after(0, () => {
          if (/** @type {{ at: number } | null} */ (shared(TAB_DRAG))?.at === drag.at) setShared(TAB_DRAG, null);
        });
      })
      .on_mouse_down_out(() => { if (shared(TAB_DRAG)) setShared(TAB_DRAG, null); })
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel((e, cx) => { this.wheel(e); this.measure(cx); })
      .when(Boolean(sidebar?.hidden), el => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .when(hiddenLeft.length > 0, el => el.child(more("left", hiddenLeft)))
      .child(div().relative().flex_initial().min_w(0).h_full()
        .child(h_flex().id("tab-scroll").h_full().items_end().overflow_x_scroll().track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } this.measure(cx); })
          .children(shown.map(item)))
        .when(hiddenLeft.length > 0, el => el.child(fade("left")))
        .when(hiddenRight.length > 0, el => el.child(fade("right"))))
      .when(hiddenRight.length > 0, el => el.child(more("right", hiddenRight)))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(panelIcons, el => el.child(panelButton("project-team", "Team…", "mods/personal-tabs/team.svg", () => run("mod.open", { name: "project-team" }))))
        .when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
        .when(panelIcons && enabled.includes("workers"), el => el.child(panelButton("workers", "Workers", "mods/workers/workers.svg")))
        .when(panelIcons, el => el.child(panelButton("kanban", "Kanban", "mods/personal-tabs/kanban.svg", () => run("mod.open", { name: "kanban" }))))
        .when(w?.buttons, el => el.child(h_flex().ml(compact ? 0 : 16).gap(compact ? 4 : 8).flex_none()
          .child(button("minimize", windowIcon("min"), "Minimize", () => run("window.minimize"), !windows, captionSize))
          .child(button("maximize", windowIcon(w.maximized ? "restore" : "max"), w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), !windows, captionSize))
          .child(button("close-window", windowIcon("close"), "Close window", () => run("window.close"), !windows, captionSize)))));
  }
}
