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
  LG_INPUT: 0xf4,
};

// Many LG monitors advertise VCP 0x60 (and let you read it) but ignore writes
// to it, switching inputs only via private VCP 0xF4 with I2C source address
// 0x50 and these manufacturer values.
const LG_INPUT_CODES = new Map([
  [0x11, 0x90], // HDMI-1
  [0x12, 0x91], // HDMI-2
  [0x0f, 0xd0], // DisplayPort-1
  [0x10, 0xd1], // DisplayPort-2 / USB-C
]);

const DDC_I2C_ADDR = 0x37;
const LG_SOURCE_ADDR = 0x50;

export class DdcError extends Error {}

const hex = (code) => code.toString(16).padStart(2, "0");

export class Ddc {
  constructor() {
    this._binary = GLib.find_program_in_path("ddcutil");
    this._i2ctransfer =
      GLib.find_program_in_path("i2ctransfer") ??
      (GLib.file_test("/usr/sbin/i2ctransfer", GLib.FileTest.IS_EXECUTABLE)
        ? "/usr/sbin/i2ctransfer"
        : null);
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
    return this._enqueue([this._binary, ...args], key);
  }

  _enqueue(argv, key = null) {
    if (this.destroyed) return Promise.reject(new DdcError("cancelled"));

    return new Promise((resolve, reject) => {
      const queued = key && this._queue.find((job) => job.key === key);
      if (queued) {
        queued.argv = argv;
        queued.waiters.push({ resolve, reject });
      } else {
        this._queue.push({ argv, key, waiters: [{ resolve, reject }] });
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
        const stdout = await this._spawn(job.argv);
        job.waiters.forEach(({ resolve }) => resolve(stdout));
      } catch (error) {
        job.waiters.forEach(({ reject }) => reject(error));
      }
    }

    this._running = false;
  }

  async _spawn(argv) {
    const proc = Gio.Subprocess.new(
      argv,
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
        `${argv.join(" ")}: ${detail || `exit ${proc.get_exit_status()}`}`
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
        mfg: mfg.trim(),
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
      lgInput: features.has(Vcp.LG_INPUT),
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

  async setInput(bus, code, { lgPrivate = false } = {}) {
    const lgCode = lgPrivate ? LG_INPUT_CODES.get(code) : undefined;
    if (lgCode !== undefined) {
      const key = `set:${bus}:${Vcp.INPUT}`;
      try {
        if (this._i2ctransfer) {
          // DDC/CI Set VCP Feature packet with LG's 0x50 source address.
          const payload = [LG_SOURCE_ADDR, 0x84, 0x03, Vcp.LG_INPUT, 0x00, lgCode];
          const checksum = payload.reduce((acc, b) => acc ^ b, DDC_I2C_ADDR << 1);
          const bytes = [...payload, checksum].map((b) => `0x${hex(b)}`);
          return await this._enqueue(
            [this._i2ctransfer, "-y", `${bus}`, `w${bytes.length}@0x${hex(DDC_I2C_ADDR)}`, ...bytes],
            key
          );
        }
        return await this._run(
          [
            "--bus",
            `${bus}`,
            "--i2c-source-addr=0x50",
            "--noverify",
            "setvcp",
            hex(Vcp.LG_INPUT),
            `0x${hex(lgCode)}`,
          ],
          key
        );
      } catch (error) {
        if (error instanceof DdcError && error.message === "cancelled")
          throw error;
        // Fall through to standard VCP 0x60 if the LG private write fails.
      }
    }
    return this.set(bus, Vcp.INPUT, code);
  }
}
