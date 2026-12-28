#!/usr/bin/env bash
# Shared helpers for the CiNitro installer and uninstaller.
# Repository and user paths are always derived at runtime.

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
DESKLET_NAME="CiNitro"
DESKLET_UUID="cinitro@local"
LEGACY_DESKLET_UUID="nitropulse@local"
DESKLET_SOURCE="$REPO_DIR/$DESKLET_UUID"
DESKLET_TARGET_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/cinnamon/desklets"
DESKLET_TARGET="$DESKLET_TARGET_ROOT/$DESKLET_UUID"
LEGACY_DESKLET_TARGET="$DESKLET_TARGET_ROOT/$LEGACY_DESKLET_UUID"
SPICES_CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/cinnamon/spices"
DESKLET_CONFIG_DIR="$SPICES_CONFIG_DIR/$DESKLET_UUID"
LEGACY_DESKLET_CONFIG_DIR="$SPICES_CONFIG_DIR/$LEGACY_DESKLET_UUID"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/cinitro"
STATE_FILE="$STATE_DIR/install-state"
POSITIONS_CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/cinitro"
POSITIONS_FILE="$POSITIONS_CONFIG_DIR/positions.json"
LEGACY_STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/nitropulse"
LEGACY_STATE_FILE="$LEGACY_STATE_DIR/install-state"
DESKLET_TOOL="$REPO_DIR/scripts/cinnamon_desklets.py"

LINUWU_PKG="linuwu_sense"
LINUWU_REPO_URL="https://github.com/0x7375646F/Linuwu-Sense.git"
LINUWU_COMMIT="4483b6c38b9bb963ac9ada9ca476578e0c63cc08"

ASSUME_YES=false

info() {
    printf '==> %s\n' "$*"
}

warn() {
    printf 'WARNING: %s\n' "$*" >&2
}

die() {
    printf 'ERROR: %s\n' "$*" >&2
    exit 1
}

require_command() {
    command -v "$1" >/dev/null 2>&1 || die "Required command not found: $1"
}

confirm() {
    local prompt="$1"
    local reply=""
    if [ "$ASSUME_YES" = "true" ]; then
        return 0
    fi
    if [ -r /dev/tty ]; then
        read -r -p "$prompt [y/N] " reply </dev/tty || reply=""
    else
        read -r -p "$prompt [y/N] " reply || reply=""
    fi
    case "$reply" in
        y|Y|yes|YES|Yes) return 0 ;;
        *) return 1 ;;
    esac
}

require_non_root_user() {
    [ "$(id -u)" -ne 0 ] || die "Run this script as your desktop user, not with sudo or as root. It calls sudo only for system steps."
    [ -n "${HOME:-}" ] || die "HOME is not set."
}

state_get() {
    local key="$1"
    [ -f "$STATE_FILE" ] || return 0
    sed -n "s/^${key}=//p" "$STATE_FILE" | tail -n 1
}

state_write() {
    mkdir -p "$STATE_DIR"
    local tmp="$STATE_FILE.tmp"
    : > "$tmp"
    local pair
    for pair in "$@"; do
        printf '%s\n' "$pair" >> "$tmp"
    done
    mv "$tmp" "$STATE_FILE"
}

migrate_legacy_state() {
    [ -f "$STATE_FILE" ] && return 0
    [ -f "$LEGACY_STATE_FILE" ] || return 0
    mkdir -p "$STATE_DIR"
    cp -a "$LEGACY_STATE_FILE" "$STATE_FILE"
    info "Migrated install state from $LEGACY_STATE_DIR."
}

driver_loaded() {
    lsmod 2>/dev/null | awk '{print $1}' | grep -qx "$LINUWU_PKG"
}

driver_present() {
    driver_loaded && return 0
    [ -d "/sys/module/$LINUWU_PKG" ] && return 0
    if command -v dkms >/dev/null 2>&1; then
        dkms status 2>/dev/null | grep -Eq "^${LINUWU_PKG}[/_]"
        return $?
    fi
    return 1
}

find_acer_control_dir() {
    local base name
    for base in \
        "/sys/module/$LINUWU_PKG/drivers/platform:acer-wmi/acer-wmi" \
        "/sys/devices/platform/acer-wmi"; do
        for name in nitro_sense predator_sense; do
            if [ -d "$base/$name" ]; then
                printf '%s\n' "$base/$name"
                return 0
            fi
        done
    done
    return 1
}

driver_works() {
    driver_loaded &&
        find_acer_control_dir >/dev/null 2>&1 &&
        [ -e /sys/firmware/acpi/platform_profile ]
}

ppd_unit_exists() {
    command -v systemctl >/dev/null 2>&1 || return 1
    systemctl list-unit-files power-profiles-daemon.service 2>/dev/null |
        grep -q '^power-profiles-daemon\.service'
}

ppd_is_active() {
    command -v systemctl >/dev/null 2>&1 || return 1
    systemctl is-active --quiet power-profiles-daemon.service 2>/dev/null
}

ppd_is_masked() {
    [ "$(systemctl is-enabled power-profiles-daemon.service 2>/dev/null || true)" = "masked" ]
}


