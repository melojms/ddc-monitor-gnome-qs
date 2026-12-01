/* Thin async wrapper around the ddcutil CLI.
 *
 * DDC/CI is a slow, half-duplex bus, and two ddcutil processes poking the
 * same monitor at once make both fail. Every command therefore goes through
 * one FIFO queue. Writes can carry a key: a queued write with the same key
 * is replaced rather than repeated, so a slider dragged across its whole
 * range sends one command, not fifty.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

import GLib from "gi://GLib";
import Gio from "gi://Gio";

Gio._promisify(Gio.Subprocess.prototype, "communicate_utf8_async");

export const Vcp = {
  BRIGHTNESS: 0x10,
  CONTRAST: 0x12,
  INPUT: 0x60,
};

export class DdcError extends Error {}

const hex = (code) => code.toString(16).padStart(2, "0");

export class Ddc {
  constructor() {
    this._binary = GLib.find_program_in_path("ddcutil");
    this._cancellable = new Gio.Cancellable();
    this._queue = [];
    this._running = false;
  }

  get available() {
    return this._binary !== null;
  }

  destroy() {
    this._cancellable.cancel();
    const cancelled = new DdcError("cancelled");
    for (const job of this._queue.splice(0))
      job.waiters.forEach(({ reject }) => reject(cancelled));
  }

  get destroyed() {
    return this._cancellable.is_cancelled();
  }

  // --- queue ---------------------------------------------------------------

  _run(args, key = null) {
    if (!this._binary) return Promise.reject(new DdcError("ddcutil not found"));
    if (this.destroyed) return Promise.reject(new DdcError("cancelled"));

    return new Promise((resolve, reject) => {
      const queued = key && this._queue.find((job) => job.key === key);
      if (queued) {
        queued.args = args;
        queued.waiters.push({ resolve, reject });
      } else {
        this._queue.push({ args, key, waiters: [{ resolve, reject }] });
      }
      this._pump();
    });
  }

  async _pump() {
    if (this._running) return;
    this._running = true;

    while (this._queue.length && !this.destroyed) {
      const job = this._queue.shift();
      try {
        const stdout = await this._spawn(job.args);
        job.waiters.forEach(({ resolve }) => resolve(stdout));
      } catch (error) {
        job.waiters.forEach(({ reject }) => reject(error));
      }
    }

    this._running = false;
  }

  async _spawn(args) {
    const proc = Gio.Subprocess.new(
      [this._binary, ...args],
      Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
    );

    let stdout, stderr;
    try {
      [stdout, stderr] = await proc.communicate_utf8_async(
        null,
        this._cancellable
      );
    } catch (error) {
      if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
        throw new DdcError("cancelled");
      throw error;
    }

    if (!proc.get_successful()) {
      const detail = (stderr || stdout || "").trim();
      throw new DdcError(
        `ddcutil ${args.join(" ")}: ${detail || `exit ${proc.get_exit_status()}`}`
      );
    }
    return stdout ?? "";
  }

  // --- commands ------------------------------------------------------------

  /* Every monitor that answers DDC/CI. Laptop panels show up as "Invalid
   * display" and are dropped. */
  async detect() {
    const out = await this._run(["detect", "--terse"]);
    const displays = [];

    for (const block of out.split(/\n\s*\n/)) {
      if (!/^Display \d+/m.test(block)) continue;

      const bus = block.match(/I2C bus:\s+\/dev\/i2c-(\d+)/)?.[1];
      if (bus === undefined) continue;

      const connector = block.match(/DRM connector:\s+card\d+-(\S+)/)?.[1];
      // "GSM:LG HDR 4K:" is manufacturer:model:serial.
      const [mfg = "", model = "", serial = ""] = (
        block.match(/Monitor:\s+(.*)/)?.[1] ?? ""
      ).split(":");

      displays.push({
        bus: Number(bus),
        connector: connector ?? `i2c-${bus}`,
        model: model.trim() || mfg.trim() || connector || `Monitor on i2c-${bus}`,
        serial: serial.trim(),
      });
    }

    return displays;
  }

  /* Which of the features we care about the monitor advertises, plus the
   * named values it lists for input source. */
  async capabilities(bus) {
    const out = await this._run(["--bus", `${bus}`, "capabilities"]);
    const features = new Set();
    const inputs = [];
    let current = null;

    for (const line of out.split("\n")) {
      const feature = line.match(/^\s*Feature:\s+([0-9A-Fa-f]{2})\b/);
      if (feature) {
        current = parseInt(feature[1], 16);
        features.add(current);
        continue;
      }

      if (current !== Vcp.INPUT) continue;
      const value = line.match(/^\s+([0-9A-Fa-f]{2}):\s+(.+?)\s*$/);
      if (value) inputs.push({ code: parseInt(value[1], 16), name: value[2] });
    }

    return {
      brightness: features.has(Vcp.BRIGHTNESS),
      contrast: features.has(Vcp.CONTRAST),
      inputs: features.has(Vcp.INPUT) ? inputs : [],
    };
  }

  /* Read several features in one round trip. Returns a Map of code to
   * { current, max } for continuous features or { value } for the rest;
   * features the monitor refused are left out. */
  async get(bus, codes) {
    const out = await this._run([
      "--bus",
      `${bus}`,
      "--terse",
      "getvcp",
      ...codes.map(hex),
    ]);
    const values = new Map();

    for (const line of out.split("\n")) {
      // VCP 10 C 52 100
      const continuous = line.match(/^VCP ([0-9A-Fa-f]{2}) C (\d+) (\d+)/);
      if (continuous) {
        values.set(parseInt(continuous[1], 16), {
          current: Number(continuous[2]),
          max: Number(continuous[3]),
        });
        continue;
      }

      // VCP 60 SNC x0f
      const simple = line.match(/^VCP ([0-9A-Fa-f]{2}) SNC x([0-9A-Fa-f]+)/);
      if (simple)
        values.set(parseInt(simple[1], 16), { value: parseInt(simple[2], 16) });
    }

    return values;
  }

  set(bus, code, value) {
    return this._run(
      ["--bus", `${bus}`, "setvcp", hex(code), `${value}`],
      `set:${bus}:${code}`
    );
  }
}
