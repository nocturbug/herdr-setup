import { View, div, svg, image } from "gpui-kit";
import { Button, h_flex } from "gpui-base";
import { agents, panes, props, run, theme, home, spaces, terminals, shared, setShared, notify, checking, nextCommand } from "herdr";
// Herdr resolves modules within each mod directory. Shared with workers/model.js.
const PARKED_WORKERS_KEY = "personal.workers.parked.v1";
const HIDE_TAB = "personal.pane.hide-tab";
const TAB_DRAG = "personal.pane.tab-drag";
// Shared across headers while native park requests are still pending.
const parking = new Map();

function isParking(pane) {
  const at = parking.get(pane);
  if (at === undefined) return false;
  if (Date.now() - at < 2000) return true;
  parking.delete(pane);
  return false;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

function programInk(theme, background) {
  const rgb = [1, 3, 5].map(i => parseInt(background.slice(i, i + 2), 16));
  const linear = channel => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = weight => "#" + rgb.map(channel =>
    Math.round(channel + (ink - channel) * weight).toString(16).padStart(2, "0")
  ).join("");
  const foreground = mix(1);
  return {
    ...theme, foreground, muted: foreground, dim: mix(0.78), hover: mix(0.12),
    accent: foreground, working: foreground, blocked: foreground, done: foreground,
  };
}

export default class Pane extends View {
  init(_props, cx) {
    this.hovered = false;
    if (!checking()) cx.spawn(async cx => {
      for (;;) if (await nextCommand() === "hide-tab") this.hideTab(cx);
    });
  }

  hideTab(cx) {
    if (checking()) return;
    const request = shared(HIDE_TAB);
    const pane = props()?.pane;
    if (!request || request.pane !== pane) return;
    setShared(HIDE_TAB, null);
    const current = spaces().find(s => s.active && !s.machine && s.id === request.space);
    const rows = panes().filter(p => p.tab === request.tab);
    if (!current?.tabs.some(t => t.id === request.tab && t.active) || rows.length !== 1 || rows[0].pane !== pane) return;
    this.closePane(pane, cx, true);
  }

  /** @param {import("gpui-kit").MouseButtonEvent} e @param {import("gpui-kit").Context} cx */
  dropTab(e, cx) {
    if (checking()) return;
    const drag = shared(TAB_DRAG);
    if (!drag || Date.now() - drag.at > 30_000
      || Math.hypot(e.position.x - drag.start.x, e.position.y - drag.start.y) < 8) return;
    const active = () => spaces().find(s => s.active && !s.machine && s.id === drag.space);
    const all = panes();
    const target = all.find(p => p.pane === props()?.pane);
    const source = all.filter(p => p.tab === drag.tab);
    const space = active();
    if (!target || isParking(target.pane) || target.tab === drag.tab || !space?.tabs.some(t => t.id === target.tab && t.active)
      || !space.tabs.some(t => t.id === drag.tab) || source.length !== 1
      || source[0].pane !== drag.pane || source[0].terminal !== drag.terminal) return;
    setShared(TAB_DRAG, null);
    this.closePane(drag.pane, cx, true, (terminal) => {
      const created = terminal.created_ms;
      const deadline = Date.now() + 2000;
      const settle = () => {
        const rows = panes();
        const live = terminals().some(t => t.address === drag.terminal && t.created_ms === created && t.state === "live");
        if (!live || rows.some(p => p.terminal === drag.terminal && p.pane !== drag.pane)) return;
        if (rows.some(p => p.pane === drag.pane)) {
          if (Date.now() < deadline) cx.timer.after(40, settle);
          return;
        }
        if (isParking(target.pane) || !active()?.tabs.some(t => t.id === target.tab && t.active)
          || !rows.some(p => p.pane === target.pane && p.tab === target.tab)) {
          notify({ title: "Agent kept in Workers", body: "The destination pane is no longer active.", level: "warning" });
          return;
        }
        run("pane.focus", { pane: target.pane });
        if (panes().some(p => p.pane === target.pane && p.focused)) run("terminal.keep", { terminal: drag.terminal, place: "right" });
      };
      // ponytail: bounded checks of native park; if late, Workers can still reopen it.
      cx.timer.after(40, settle);
    });
  }

  /** @param {string} pane @param {import("gpui-kit").Context} cx @param {boolean} [agentOnly]
   * @param {(terminal: ReturnType<typeof terminals>[number]) => void} [afterPark] */
  closePane(pane, cx, agentOnly = false, afterPark) {
    if (checking()) return;
    const all = panes();
    const p = all.find(p => p.pane === pane);
    if (!p) return;
    const agent = p.terminal && agents().find(a => a.address === p.terminal);
    if (!p.terminal || (!agent && !p.program?.agent && !p.status)) {
      if (!agentOnly) run("pane.close", { pane });
      return;
    }
    const space = spaces().find(s => s.tabs.some(tab => tab.id === p.tab));
    const terminal = terminals().find(t => t.address === p.terminal && t.state === "live");
    const failed = () => notify({ title: "Agent pane not hidden", body: "Its terminal was not stopped.", level: "warning" });
    if (!space || !Number.isFinite(terminal?.created_ms)) return failed();

    for (const pending of parking.keys()) {
      if (!all.some(row => row.pane === pending)) parking.delete(pending);
    }
    const now = Date.now();
    if (isParking(pane)) return;
    parking.set(pane, now);
    const wouldRemoveSpace = (scope, rows) => !rows.some(row => !isParking(row.pane)
      && scope?.tabs.some(tab => tab.id === row.tab));
    const cancel = () => {
      parking.delete(pane);
      failed();
    };
    const park = () => {
      const current = panes();
      if (!current.some(row => row.pane === pane && row.terminal === p.terminal && row.tab === p.tab)
        || (afterPark && current.filter(row => row.tab === p.tab).length !== 1)
        || wouldRemoveSpace(spaces().find(s => s.id === space.id), current)) return cancel();
      const live = new Map(terminals().filter(t => t.state === "live").map(t => [t.address, t.created_ms]));
      if (live.get(p.terminal) !== terminal.created_ms) return cancel();
      const records = Object.fromEntries(Object.entries(shared(PARKED_WORKERS_KEY) ?? {})
        .filter(([address, record]) => live.has(address) && live.get(address) === record?.created));
      records[p.terminal] = {
        space: space.id, created: terminal.created_ms, pane,
        name: p.name || agent?.pane_name || p.program?.name,
        app: agent?.app ?? p.app, program: agent?.program ?? p.program,
      };
      setShared(PARKED_WORKERS_KEY, records);
      run("terminal.park", { terminal: p.terminal });
      afterPark?.(terminal);
    };
    if (wouldRemoveSpace(space, all)) {
      // Herdr removes a Space when its final pane goes away. Keep Workers accessible there.
      run("pane.split", { pane, direction: "right", mod: "workers" });
      cx.timer.after(100, park);
    } else {
      park();
    }
  }

  button(t, id, icon, action, tooltip = undefined) {
    return Button.new(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .when(Boolean(tooltip), (s) => s.tooltip(tooltip).accessibility_label(tooltip))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        action(cx);
      })
      .child(svg(`mods/pane/${icon}.svg`).size(14));
  }

  render() {
    const pane = props()?.pane;
    const all = panes();
    const records = checking() ? null : shared(PARKED_WORKERS_KEY);
    if (records) {
      const obsolete = all.filter(row => row.terminal && records[row.terminal]
        && records[row.terminal].pane !== row.pane);
      if (obsolete.length) {
        const next = { ...records };
        for (const row of obsolete) delete next[row.terminal];
        setShared(PARKED_WORKERS_KEY, next);
      }
    }
    const p = all.find(p => p.pane === pane);
    if (!p) return div();
    const base = theme();
    const background = p.program_background;
    const t = background ? programInk(base, background) : base;
    // A program that sets no title leaves the terminal's address ("t16"): that isn't a name.
    const title = p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
    const name = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || title || p.program?.name || "terminal";
    const pic = icon(p.program, 14, p.focused ? t.foreground : t.dim);
    const st = p.status;
    const agent = Boolean(p.terminal && (p.program?.agent || st));
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(14)
      .gap(8)
      .items_center()
      .when(!background, el => el.bg(t.background))
      .text_size(12.5)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_mouse_up("left", (e, cx) => this.dropTab(e, cx))
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) => el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic)))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(p.focused ? t.foreground : t.muted).child(name))
      .when(p.zoomed, el => el.child(h_flex().id(`ph-zoomed-${pane}`).flex_none().h(20).px(7).gap(5).items_center().rounded(6)
        .bg(t.accent + "24").text_size(11).font_medium().text_color(t.accent).cursor_pointer()
        .hover(s => s.bg(t.accent + "38")).tooltip("Show all panes")
        .on_click((_e, cx) => { cx.stop_propagation(); run("pane.zoom", { pane }); })
        .child(svg("mods/pane/unzoom.svg").size(12))
        .child(`Zoomed · ${all.filter(o => o.tab === p.tab).length} panes`)))
      .child(div().flex_1().truncate().text_color(t.dim).child(p.branch ? `${folder(p.cwd)} · ${p.branch}` : folder(p.cwd)))
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", () => run("pane.split", { direction: "right", pane }), "Split right"))
        .child(this.button(t, `ph-d-${pane}`, "split-down", () => run("pane.split", { direction: "down", pane }), "Split down"))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", () => run("pane.zoom", { pane }), p.zoomed ? "Show all panes" : "Zoom pane")))
      .when(agent || this.hovered, el => el.child(this.button(t, `ph-x-${pane}`, "close", cx => this.closePane(pane, cx),
        agent ? "Hide pane; agent keeps running" : "Close pane")));
  }
}
