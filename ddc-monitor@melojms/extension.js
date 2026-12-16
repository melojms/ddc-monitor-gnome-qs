/* Quick Settings controls for external monitors over DDC/CI: a brightness
 * and a contrast slider per monitor, placed under the system brightness
 * slider, and an input-source chooser among the toggles.
 *
 * Monitors are found with `ddcutil detect` when the extension starts and
 * again after a hot-plug. Values are re-read every time Quick Settings
 * opens, so changes made with the monitor's own buttons show up.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

import GLib from "gi://GLib";
import Gio from "gi://Gio";
import GObject from "gi://GObject";
import St from "gi://St";
import Clutter from "gi://Clutter";
import Pango from "gi://Pango";

import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";
import * as QuickSettings from "resource:///org/gnome/shell/ui/quickSettings.js";

import { Ddc, DdcError, Vcp } from "./ddc.js";

// Long enough that a drag sends one write, short enough to feel live.
const WRITE_DEBOUNCE_MS = 300;
// Monitors need a moment after a hot-plug before DDC answers.
const REDETECT_DELAY_MS = 2000;
// After switching input the monitor is busy re-syncing; read back later.
const INPUT_READBACK_MS = 1500;

// The Quick Settings grid is two columns wide; sliders span both.
const FULL_WIDTH = 2;

const INPUT_ICON = "video-display-symbolic";
const BRIGHTNESS_ICON = "display-brightness-symbolic";
const CONTRAST_ICON = "ddc-contrast-symbolic.svg";

const logError = (error) => {
  if (error instanceof DdcError && error.message === "cancelled") return;
  console.warn(`[ddc-monitor] ${error.message}`);
};

const FeatureSlider = GObject.registerClass(
  class FeatureSlider extends QuickSettings.QuickSlider {
    _init({ label, accessibleName, onChange, ...iconProps }) {
      super._init(iconProps);

      this._onChange = onChange;
      this._max = 100;
      this._timeoutId = 0;

      // QuickSlider has no title; without one this would look identical to
      // the laptop's own brightness slider right above it.
      this._label = new St.Label({
        text: label,
        style_class: "ddc-monitor-label",
        y_align: Clutter.ActorAlign.CENTER,
      });
      this._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
      const icon = this._iconButton;
      if (icon) icon.get_parent().insert_child_above(this._label, icon);

      this.slider.accessible_name = accessibleName;
      this._changedId = this.slider.connect("notify::value", () =>
        this._schedule()
      );
    }

    /* Whether the user is mid-change; a read-back now would fight them. */
    get busy() {
      return this._timeoutId !== 0 || this.slider._dragging === true;
    }

    setValue(current, max) {
      if (max > 0) this._max = max;
      this.slider.block_signal_handler(this._changedId);
      this.slider.value = Math.min(1, Math.max(0, current / this._max));
      this.slider.unblock_signal_handler(this._changedId);
    }

    _schedule() {
      if (this._timeoutId) GLib.Source.remove(this._timeoutId);
      this._timeoutId = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        WRITE_DEBOUNCE_MS,
        () => {
          this._timeoutId = 0;
          this._onChange(Math.round(this.slider.value * this._max));
          return GLib.SOURCE_REMOVE;
        }
      );
    }

    destroy() {
      if (this._timeoutId) GLib.Source.remove(this._timeoutId);
      this._timeoutId = 0;
      super.destroy();
    }
  }
);

const InputToggle = GObject.registerClass(
  class InputToggle extends QuickSettings.QuickMenuToggle {
    _init({ title, model, inputs, onSelect }) {
      super._init({
        title,
        subtitle: "",
        iconName: INPUT_ICON,
        toggleMode: false,
      });

      this.menu.setHeader(INPUT_ICON, model, "Input source");

      this._items = new Map();
      for (const { code, name } of inputs) {
        const item = new PopupMenu.PopupMenuItem(name);
        item.connect("activate", () => onSelect(code));
        this.menu.addMenuItem(item);
        this._items.set(code, { item, name });
      }

      // The tile itself has nothing to toggle, so it opens the list too.
      this.connect("clicked", () => this.menu.open());
    }

    setCurrent(code) {
      for (const [itemCode, { item }] of this._items)
        item.setOrnament(
          itemCode === code ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE
        );
      this.subtitle =
        this._items.get(code)?.name ?? `Unknown (0x${code.toString(16)})`;
    }
  }
);

/* The controls for one physical monitor. */
class MonitorControls {
  constructor(ddc, display, caps, { labelled, contrastIcon }) {
    this._ddc = ddc;
    this._bus = display.bus;
    this._lgPrivateInput = display.mfg === "GSM" && caps.lgInput;
    this._readbackId = 0;

    const suffix = labelled ? ` · ${display.model}` : "";
    const name = (feature) => `${feature} (${display.model})`;

    this.sliders = [];
    if (caps.brightness) {
      this._brightness = new FeatureSlider({
        iconName: BRIGHTNESS_ICON,
        label: `Brightness${suffix}`,
        accessibleName: name("Brightness"),
        onChange: (value) => this._write(Vcp.BRIGHTNESS, value),
      });
      this.sliders.push(this._brightness);
    }
    if (caps.contrast) {
      this._contrast = new FeatureSlider({
        gicon: contrastIcon,
        label: `Contrast${suffix}`,
        accessibleName: name("Contrast"),
        onChange: (value) => this._write(Vcp.CONTRAST, value),
      });
      this.sliders.push(this._contrast);
    }

    this.toggles = [];
    if (caps.inputs.length) {
      this._input = new InputToggle({
        title: labelled ? display.model : "Input",
        model: display.model,
        inputs: caps.inputs,
        onSelect: (code) => this._selectInput(code),
      });
      this.toggles.push(this._input);
    }
  }

  get items() {
    return [...this.sliders, ...this.toggles];
  }

  destroy() {
    if (this._readbackId) GLib.Source.remove(this._readbackId);
    this._readbackId = 0;
    for (const item of this.items) {
      // The menu lives in the Quick Settings overlay, not inside the item,
      // so it would outlive it.
      item.menu?.destroy();
      item.destroy();
    }
    this.sliders = [];
    this.toggles = [];
  }

  async refresh() {
    const codes = [];
    if (this._brightness) codes.push(Vcp.BRIGHTNESS);
    if (this._contrast) codes.push(Vcp.CONTRAST);
    if (this._input) codes.push(Vcp.INPUT);
    if (!codes.length) return;

    let values;
    try {
      values = await this._ddc.get(this._bus, codes);
    } catch (error) {
      logError(error);
      return;
    }
    if (this._ddc.destroyed) return;

    for (const [slider, code] of [
      [this._brightness, Vcp.BRIGHTNESS],
      [this._contrast, Vcp.CONTRAST],
    ]) {
      const value = values.get(code);
      if (slider && value && !slider.busy) slider.setValue(value.current, value.max);
    }

    const input = values.get(Vcp.INPUT);
    // Some monitors put flags in the high byte; the source is the low one.
    if (this._input && input) this._input.setCurrent(input.value & 0xff);
  }

  async _write(code, value) {
    try {
      await this._ddc.set(this._bus, code, value);
    } catch (error) {
      logError(error);
      this.refresh();
    }
  }

  async _selectInput(code) {
    this._input.setCurrent(code);
    try {
      await this._ddc.setInput(this._bus, code, {
        lgPrivate: this._lgPrivateInput,
      });
    } catch (error) {
      logError(error);
    }

    if (this._readbackId) GLib.Source.remove(this._readbackId);
    this._readbackId = GLib.timeout_add(
      GLib.PRIORITY_DEFAULT,
      INPUT_READBACK_MS,
      () => {
        this._readbackId = 0;
        this.refresh();
        return GLib.SOURCE_REMOVE;
      }
    );
  }
}

export default class DdcMonitorExtension extends Extension {
  enable() {
    this._ddc = new Ddc();
    this._monitors = [];
    this._generation = 0;
    this._redetectId = 0;
    this._contrastIcon = Gio.FileIcon.new(
      Gio.File.new_for_path(
        GLib.build_filenamev([this.path, "icons", CONTRAST_ICON])
      )
    );

    if (!this._ddc.available) {
      console.warn("[ddc-monitor] ddcutil is not installed; nothing to do.");
      return;
    }

    const quickSettings = Main.panel.statusArea.quickSettings;
    quickSettings.menu.connectObject(
      "open-state-changed",
      (_menu, open) => {
        if (open) this._monitors.forEach((m) => m.refresh());
      },
      this
    );
    Main.layoutManager.connectObject(
      "monitors-changed",
      () => this._scheduleDetect(),
      this
    );

    this._detect();
  }

  disable() {
    Main.panel.statusArea.quickSettings.menu.disconnectObject(this);
    Main.layoutManager.disconnectObject(this);

    if (this._redetectId) GLib.Source.remove(this._redetectId);
    this._redetectId = 0;

    this._generation++;
    this._monitors?.forEach((m) => m.destroy());
    this._monitors = null;

    this._ddc?.destroy();
    this._ddc = null;
    this._contrastIcon = null;
  }

  _scheduleDetect() {
    if (this._redetectId) GLib.Source.remove(this._redetectId);
    this._redetectId = GLib.timeout_add(
      GLib.PRIORITY_DEFAULT,
      REDETECT_DELAY_MS,
      () => {
        this._redetectId = 0;
        this._detect();
        return GLib.SOURCE_REMOVE;
      }
    );
  }

  async _detect() {
    const generation = ++this._generation;
    const ddc = this._ddc;

    const found = [];
    try {
      for (const display of await ddc.detect()) {
        try {
          found.push({ display, caps: await ddc.capabilities(display.bus) });
        } catch (error) {
          logError(error);
        }
      }
    } catch (error) {
      logError(error);
      return;
    }

    // Disabled, or a newer detection started while this one was waiting.
    if (generation !== this._generation) return;

    this._monitors.forEach((m) => m.destroy());
    this._monitors = found.map(
      ({ display, caps }) =>
        new MonitorControls(ddc, display, caps, {
          labelled: found.length > 1,
          contrastIcon: this._contrastIcon,
        })
    );

    this._place();
    this._monitors.forEach((m) => m.refresh());
  }

  /* Sliders go right under the system brightness slider, toggles where
   * external indicators' toggles go. Both anchors are shell internals, so
   * fall back to appending if they are missing. */
  _place() {
    const quickSettings = Main.panel.statusArea.quickSettings;
    const menu = quickSettings.menu;

    let after = quickSettings._brightness?.quickSettingsItems?.at(-1) ?? null;
    for (const slider of this._monitors.flatMap((m) => m.sliders)) {
      const sibling = after?.get_next_sibling() ?? null;
      if (sibling) menu.insertItemBefore(slider, sibling, FULL_WIDTH);
      else menu.addItem(slider, FULL_WIDTH);
      after = slider;
    }

    const toggleSibling =
      quickSettings._backgroundApps?.quickSettingsItems?.at(-1) ?? null;
    for (const toggle of this._monitors.flatMap((m) => m.toggles)) {
      if (toggleSibling) menu.insertItemBefore(toggle, toggleSibling, 1);
      else menu.addItem(toggle, 1);
    }
  }
}
