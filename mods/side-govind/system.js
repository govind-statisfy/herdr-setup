// The machine in the sidebar: four rows (CPU, memory, disk, the largest memory holder) and, on a
// click, a popup with the detail. macOS only.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, openOverlay, closeOverlay, props, settings, window, checking } from "herdr";
import { SYSTEM_SCRIPT, parseSystem, memoryGroups, alerts, cpuLevel, diskLevel, size } from "./usage.js";
import { footprints } from "./sample.js";

const FOOTPRINTS_EVERY = 30_000;
const LEVEL_WORD = { ok: "normal", tight: "warning", high: "critical" };
const levelColor = (level, t) => ({ ok: t.ansi2, tight: t.ansi3, high: t.ansi1 })[level];
const mono = () => settings()?.font_family ?? "JetBrains Mono";
const times = (g) => (g.count > 1 ? ` ×${g.count}` : "");

// The popup has no scroll: it opens at the height of what it shows. Its sizes, in px:
const PAD = 14, GAP = 2, HEAD = 25, LINE = 19, BUTTON = 28, SPACE = 8, TOP = 5;
function popupHeight(x) {
  const power = Boolean(x?.battery) || (x?.speedLimit ?? 100) < 100;
  const heads = 3 + (power ? 1 : 0);
  const lines = 1 + TOP + 3 + TOP + 1 + (x?.battery ? 1 : 0) + ((x?.speedLimit ?? 100) < 100 ? 1 : 0);
  return 2 * PAD + heads * HEAD + lines * LINE + SPACE + BUTTON + GAP * (heads + lines + 1);
}

// Reads the machine every `every` ms while the window shows, and the memory holders (a shared,
// slower reading) while Herdr is in front.
class Reader {
  constructor(cx, every) {
    this.now = null; // parseSystem's
    this.procs = null;
    this.memory = []; // the largest memory holders, by app
    if (checking()) return;
    this.read(cx);
    this.readMemory(cx);
    cx.timer.every(every, (cx) => { if (window()?.visible) this.read(cx); });
    cx.timer.every(FOOTPRINTS_EVERY, (cx) => { if (window()?.active) this.readMemory(cx); });
  }

  read(cx) {
    if (this.reading) return;
    this.reading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", SYSTEM_SCRIPT], { timeout: 8000 });
        const now = r.code === 0 ? parseSystem(r.stdout) : null;
        if (now) { this.now = now; this.group(); cx.notify(); }
      } catch {} finally { this.reading = false; }
    });
  }

  readMemory(cx) {
    cx.spawn(async (cx) => {
      try { this.procs = (await footprints()).procs; this.group(); cx.notify(); } catch {}
    });
  }

  group() { if (this.procs) this.memory = memoryGroups(this.procs, this.now?.names); }
}

export class SystemWidget {
  constructor(cx) { this.reader = new Reader(cx, 5000); }

  row(t, label, pct, level, value) {
    return h_flex().h(13).gap(8).items_center()
      .child(div().w(28).flex_none().text_size(11.5).text_color(t.muted).child(label))
      .child(div().relative().flex_1().min_w(0).h(4).rounded(2).bg(t.hover)
        .child(div().absolute().left(0).top(0).h_full().w(`${Math.max(0, Math.min(100, pct))}%`).rounded(2).bg(levelColor(level, t))))
      .child(div().w(72).flex_none().text_right().font_family(mono()).text_size(11.5).text_color(t.foreground).child(value));
  }

  // The fourth row: what needs the person now, else the app that holds the most memory.
  last(t, x) {
    const alert = alerts(x)[0], top = this.reader.memory[0];
    if (alert) return div().h(15).text_size(11.5).truncate().text_color(levelColor(alert.level, t)).child(alert.text);
    return h_flex().h(15).gap(8).items_center()
      .child(div().w(28).flex_none().text_size(11.5).text_color(t.muted).child("Top"))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(top ? `${top.name}${times(top)}` : "…"))
      .child(div().flex_none().font_family(mono()).text_size(11.5).text_color(t.foreground).child(top ? size(top.value) : ""));
  }

  render(t, rail) {
    const x = this.reader.now;
    const el = v_flex().id("system-usage").size_full().justify_center().cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click(() => openOverlay({ mod: "side-govind", kind: "popup", width: 320, height: popupHeight(x), props: { menu: "system" } }));
    if (!x) return el.px(rail ? 0 : 16).when(rail, (d) => d.items_center()).child(div().text_size(11.5).text_color(t.dim).child(rail ? "—" : "No reading yet"));
    const disk = x.disk;
    if (rail) {
      const cell = (pct, level) => div().text_size(10.5).font_semibold().text_color(levelColor(level, t)).child(`${Math.round(pct)}%`);
      return el.items_center().gap(2).tooltip(`CPU ${Math.round(x.cpu)}% · memory ${Math.round(x.mem)}%${disk ? ` · disk ${Math.round(disk.pct)}%` : ""}`)
        .child(cell(x.cpu, cpuLevel(x.cpu))).child(cell(x.mem, x.pressure))
        .when(Boolean(disk), (d) => d.child(cell(disk.pct, diskLevel(disk))));
    }
    return el.px(16).gap(5)
      .child(this.row(t, "CPU", x.cpu, cpuLevel(x.cpu), `${Math.round(x.cpu)}%`))
      .child(this.row(t, "Mem", x.mem, x.pressure, `swap ${size(x.swap)}`))
      .when(Boolean(disk), (d) => d.child(this.row(t, "Disk", disk.pct, diskLevel(disk), `${size(disk.free)} free`)))
      .child(this.last(t, x));
  }
}

export class SystemPopup {
  constructor(cx) {
    this.reader = new Reader(cx, 3000);
    this.focus = cx.focus_handle();
    this.focus.focus();
  }

  render(t) {
    const x = this.reader.now;
    const close = () => closeOverlay(props().overlay);
    const head = (title, value, level = "ok") => h_flex().h(HEAD).flex_none().pt(8).gap(8).items_center()
      .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child(title.toUpperCase()))
      .child(div().flex_none().font_family(mono()).text_size(12).text_color(level === "ok" ? t.foreground : levelColor(level, t)).child(value));
    const line = (label, value) => h_flex().h(LINE).flex_none().gap(8).items_center().text_size(12)
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(label))
      .child(div().flex_none().font_family(mono()).text_color(t.muted).child(value));
    const el = v_flex().id("system-popup").track_focus(this.focus).size_full().min_h(0).p(PAD).gap(GAP).bg(t.popover)
      .on_key_down((e, cx) => { if (e.key === "escape") { close(); cx.stop_propagation(); } });
    if (!x) return el.child(div().text_size(12).text_color(t.dim).child("Reading…"));
    const battery = x.battery;
    return el
      .child(head("CPU", `${Math.round(x.cpu)}% of ${x.cores} cores`, cpuLevel(x.cpu)))
      .child(line("Load, 1 / 5 / 15 min", x.load.map((n) => n.toFixed(1)).join("  ")))
      .children(x.topCpu.map((g) => line(`${g.name}${times(g)}`, `${Math.round(g.value)}%`)))
      .child(head("Memory", `${size(x.used)} of ${size(x.ram)}`, x.pressure))
      .child(line("Pressure", LEVEL_WORD[x.pressure]))
      .child(line("Swap used", size(x.swap)))
      .child(line("Compressed", size(x.compressed)))
      .children(this.reader.memory.map((g) => line(`${g.name}${times(g)}`, size(g.value))))
      .when(Boolean(x.disk), (d) => d
        .child(head("Disk", `${size(x.disk.free)} free`, diskLevel(x.disk)))
        .child(line("Used", `${size(x.disk.total - x.disk.free)} of ${size(x.disk.total)} (${Math.round(x.disk.pct)}%)`)))
      .when(Boolean(battery) || x.speedLimit < 100, (d) => d
        .child(head("Power", battery ? `${battery.pct}%` : "", battery && !battery.charging && battery.pct <= 20 ? "tight" : "ok"))
        .when(Boolean(battery), (p) => p.child(line("Battery", battery.charging ? "on AC power" : "on battery")))
        .when(x.speedLimit < 100, (p) => p.child(line("CPU speed limit (thermal)", `${x.speedLimit}%`))))
      .child(div().flex_1().min_h(SPACE))
      .child(div().id("system-activity-monitor").h(BUTTON).flex_none().flex().items_center().justify_center().rounded(7).text_size(12)
        .bg(t.raised).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click(() => { exec("open", ["-a", "Activity Monitor"]).catch(() => {}); close(); })
        .child("Open Activity Monitor"));
  }
}
