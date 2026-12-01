#!/usr/bin/env bash
# Symlink the GNOME extension into place, so edits in this repo take effect
# without a reinstall (after a shell restart).
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="ddc-monitor@melojms"
EXT_DIR="${HOME}/.local/share/gnome-shell/extensions"

if ! command -v ddcutil >/dev/null; then
    echo "warning: ddcutil is not installed (sudo apt install ddcutil)" >&2
fi

if [[ ! -w /dev/i2c-0 ]] && ! id -nG | grep -qw i2c; then
    echo "warning: no access to /dev/i2c-*; add yourself to the i2c group" >&2
fi

mkdir -p "${EXT_DIR}"
ln -sfn "${REPO}/${UUID}" "${EXT_DIR}/${UUID}"
echo "linked ${EXT_DIR}/${UUID}"
echo "enable with: gnome-extensions enable ${UUID}  (needs a logout/login on Wayland)"
