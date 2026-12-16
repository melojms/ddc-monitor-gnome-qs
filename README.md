# DDC Monitor for GNOME Quick Settings

A GNOME Shell extension that controls external monitors over DDC/CI. It adds
these to Quick Settings for each detected monitor:

- a **brightness** slider and a **contrast** slider, placed under the system
  brightness slider
- an **input** chooser that lists the input sources the monitor reports, with
  the current one ticked

All the work is done by [`ddcutil`](https://www.ddcutil.com/). The extension
only provides the UI on top of it.

## Requirements

- GNOME Shell 46–48
- `ddcutil` (`sudo apt install ddcutil`)
- read/write access to `/dev/i2c-*`. Being in the `i2c` group usually covers
  this (`sudo usermod -aG i2c $USER`, then log out and back in).
- DDC/CI enabled in the monitor's on-screen menu

Check that it works from a terminal first:

```sh
ddcutil detect
ddcutil getvcp 10 12 60   # brightness, contrast, input source
```

## Install

```sh
./install.sh
gnome-extensions enable ddc-monitor@melojms
```

`install.sh` symlinks the extension into
`~/.local/share/gnome-shell/extensions`, so edits in this repo are picked up
the next time the shell restarts. On Wayland, that means logging out and back
in.

## How it behaves

- Monitors are detected when the extension starts, and again 2 s after a
  monitor is plugged in or removed. Laptop panels, which have no DDC/CI, are
  skipped.
- Current values are re-read every time Quick Settings opens, so changes made
  with the monitor's buttons show up.
- Each slider waits until you've stopped dragging for 300 ms, then sends only
  the last value. All `ddcutil` calls run one at a time, because concurrent
  DDC traffic to one monitor makes the calls fail.
- If more than one monitor is connected, each control is labelled with the
  monitor's model.
- Choosing an input sends VCP `0x60`. If you switch away from the computer
  you're on, you'll need the monitor's buttons, or this extension on the other
  machine, to switch back.

Errors are logged to the journal with a `[ddc-monitor]` prefix:

```sh
journalctl --user -f -o cat /usr/bin/gnome-shell | grep ddc-monitor
```

## Known quirks

Some LG models ignore the standard input-source code `0x60` and only switch
inputs via the manufacturer-specific feature `0xF4` with I2C source address
`0x50`. When an LG (`GSM`) monitor advertises feature `0xF4`, the extension
uses `0xF4` automatically — via `i2ctransfer` (`i2c-tools`) when available, or
`ddcutil --i2c-source-addr=0x50` on `ddcutil` 2.x — and falls back to `0x60`
otherwise. Brightness and contrast are unaffected either way.
