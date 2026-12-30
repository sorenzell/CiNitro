#!/usr/bin/env bash
# CiNitro uninstaller: removes the desklet, restores PPD if CiNitro
# disabled it, and optionally removes the DKMS Linuwu-Sense driver it installed.
set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/common.sh
source "$SCRIPT_DIR/scripts/common.sh"

KEEP_DRIVER=false
REMOVE_DRIVER=false
PURGE_CONFIG=false

usage() {
    cat <<'EOF'
Usage: ./uninstall.sh [options]

Options:
  --yes             Don't ask confirmation questions
  --keep-driver     Keep the Linuwu-Sense kernel driver and its permissions
  --remove-driver   Remove Linuwu-Sense even if it wasn't installed by this script
  --purge-config    Also delete CiNitro's saved desklet settings and remembered positions
  --help            Show this help
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --yes|-y) ASSUME_YES=true ;;
        --keep-driver) KEEP_DRIVER=true ;;
        --remove-driver) REMOVE_DRIVER=true ;;
        --purge-config) PURGE_CONFIG=true ;;
        --help|-h) usage; exit 0 ;;
        *) die "Unknown option: $1 (try --help)" ;;
    esac
    shift
done

require_non_root_user
require_command gsettings
require_command python3

migrate_legacy_state
DESKLET_ID_SAVED="$(state_get DESKLET_ID)"
DRIVER_INSTALLED_BY_US="$(state_get DRIVER_INSTALLED_BY_US)"
DRIVER_VERSION_SAVED="$(state_get DRIVER_VERSION)"
PPD_DISABLED_BY_US="$(state_get PPD_DISABLED_BY_US)"
[ -n "$DRIVER_INSTALLED_BY_US" ] || DRIVER_INSTALLED_BY_US=0
[ -n "$PPD_DISABLED_BY_US" ] || PPD_DISABLED_BY_US=0

info "CiNitro uninstaller"
if ! confirm "Remove the CiNitro desklet from Cinnamon?"; then
    info "Cancelled."
    exit 0
fi

# --- desklet ---------------------------------------------------------------
removed_total="$(python3 "$DESKLET_TOOL" remove "$DESKLET_UUID")"
for legacy_uuid in "${LEGACY_DESKLET_UUIDS[@]}"; do
    removed_legacy="$(python3 "$DESKLET_TOOL" remove "$legacy_uuid")"
    removed_total=$((removed_total + removed_legacy))
done
if [ "$removed_total" -gt 0 ]; then
    info "Removed desklet entry from Cinnamon (${removed_total} entry/entries)."
else
    info "No CiNitro entry was present in Cinnamon's enabled-desklets list."
fi

for legacy_uuid in "" "${LEGACY_DESKLET_UUIDS[@]}"; do
    target="${DESKLET_TARGET_ROOT}/${legacy_uuid:-$DESKLET_UUID}"
    if [ -L "$target" ] || [ -d "$target" ] || [ -e "$target" ]; then
        rm -rf "$target"
        info "Removed installed desklet at $target."
    fi
done

if [ "$PURGE_CONFIG" = true ]; then
    for legacy_uuid in "" "${LEGACY_DESKLET_UUIDS[@]}"; do
        config_dir="${SPICES_CONFIG_DIR}/${legacy_uuid:-$DESKLET_UUID}"
        if [ -d "$config_dir" ]; then
            rm -rf "$config_dir"
        fi
    done
    rm -f "$POSITIONS_FILE"
    rmdir "$POSITIONS_CONFIG_DIR" 2>/dev/null || true
    info "Removed saved desklet settings."
fi

# --- restore PPD -----------------------------------------------------------
if [ "$PPD_DISABLED_BY_US" = "1" ]; then
    if ppd_unit_exists; then
        info "Restoring power-profiles-daemon..."
        sudo systemctl unmask power-profiles-daemon.service >/dev/null 2>&1 || true
        sudo systemctl enable --now power-profiles-daemon.service >/dev/null 2>&1 ||
            warn "Could not start power-profiles-daemon. Try: sudo systemctl enable --now power-profiles-daemon.service"
        info "power-profiles-daemon restored."
    else
        warn "CiNitro disabled PPD, but its systemd unit is no longer installed."
    fi
else
    info "power-profiles-daemon was not disabled by CiNitro; leaving it as-is."
fi

# --- remove Linwu-Sense driver --------------------------------------------
if [ "$KEEP_DRIVER" = true ]; then
    info "Keeping Linwu-Sense (--keep-driver)."
elif driver_present || [ "$DRIVER_INSTALLED_BY_US" = "1" ] || [ "$REMOVE_DRIVER" = true ]; then
    if confirm "Remove Linuwu-Sense (${LINUWU_PKG}) and its boot/permission files?"; then
        version="$DRIVER_VERSION_SAVED"
        if [ -z "$version" ]; then
            version="$(dkms status 2>/dev/null | sed -n 's/^linuwu[_-]sense\/\([^,]*\).*/\1/p' | head -n 1 || true)"
        fi
        info "Removing Linuwu-Sense${version:+ ${version}}..."
        sudo modprobe -r "$LINUWU_PKG" >/dev/null 2>&1 || true
        if [ -n "$version" ]; then
            sudo dkms remove -m "$LINUWU_PKG" -v "$version" --all >/dev/null 2>&1 || true
            sudo rm -rf "/usr/src/${LINUWU_PKG}-${version}"
        fi
        sudo rm -f \
            "/etc/modules-load.d/${LINUWU_PKG}.conf" \
            /etc/tmpfiles.d/linuwu_sense.conf \
            "/etc/systemd/system/${LINUWU_PKG}.service" \
            "/etc/systemd/system/multi-user.target.wants/${LINUWU_PKG}.service" \
            /etc/modprobe.d/blacklist-acer_wmi.conf
        sudo systemctl daemon-reload >/dev/null 2>&1 || true
        sudo depmod -a >/dev/null 2>&1 || true
        sudo modprobe acer_wmi >/dev/null 2>&1 || true
        info "Linuwu-Sense removed."
    else
        info "Keeping Linwu-Sense."
    fi
else
    info "Linuwu-Sense is not installed; nothing to remove."
fi

# --- state -----------------------------------------------------------------
rm -f "$STATE_FILE" "$LEGACY_STATE_FILE"
rmdir "$STATE_DIR" "$LEGACY_STATE_DIR" 2>/dev/null || true

cat <<EOF

CiNitro uninstall complete.
  Desklet removed:     yes
  PPD restored:        $([ "$PPD_DISABLED_BY_US" = "1" ] && echo yes || echo "not managed")
  Settings kept:       $([ "$PURGE_CONFIG" = true ] && echo no || echo yes)

If Cinnamon is still running, the desklet disappears immediately. Log out and
back in if PPD or kernel module changes are not yet active in your session.
EOF
