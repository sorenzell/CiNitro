#!/usr/bin/env bash
# CiNitro installer: Linuwu-Sense driver, permissions, required PPD
# handling, and Cinnamon desklet registration. Everything is resolved relative
# to this script; no machine-specific paths or desklet IDs are hardcoded.
set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/common.sh
source "$SCRIPT_DIR/scripts/common.sh"

SKIP_DRIVER=false
USE_LINK=false
POS_X=""
POS_Y=""
TMP_DIR=""

usage() {
    cat <<'EOF'
Usage: ./install.sh [options]

Options:
  --yes             Accept the driver installation prompt non-interactively
  --skip-driver     Install only the telemetry desklet; don't touch driver or PPD
  --link            Symlink the desklet instead of copying (development)
  --x N --y N       Initial desklet position when adding a new entry
  --help            Show this help

The script refuses to run as root. It calls sudo for system steps and will
ask for your password in the terminal.
EOF
}

cleanup() {
    if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
        rm -rf "$TMP_DIR"
    fi
}
trap cleanup EXIT

while [ $# -gt 0 ]; do
    case "$1" in
        --yes|-y) ASSUME_YES=true ;;
        --skip-driver) SKIP_DRIVER=true ;;
        --link) USE_LINK=true ;;
        --x)
            [ $# -ge 2 ] || die "--x needs a number"
            POS_X="$2"
            shift
            ;;
        --y)
            [ $# -ge 2 ] || die "--y needs a number"
            POS_Y="$2"
            shift
            ;;
        --help|-h) usage; exit 0 ;;
        *) die "Unknown option: $1 (try --help)" ;;
    esac
    shift
done

[ -z "$POS_X" ] || [[ "$POS_X" =~ ^-?[0-9]+$ ]] || die "--x must be an integer"
[ -z "$POS_Y" ] || [[ "$POS_Y" =~ ^-?[0-9]+$ ]] || die "--y must be an integer"

require_non_root_user
require_command gsettings
require_command python3
[ "$(uname -s)" = "Linux" ] || die "CiNitro requires Linux and Cinnamon."
[ -f "$DESKLET_SOURCE/metadata.json" ] || die "Desklet source not found at $DESKLET_SOURCE"
[ -f "$DESKLET_TOOL" ] || die "Helper not found at $DESKLET_TOOL"

# Preserve ownership records across reinstalls (and carry them over from the
# earlier NitroPulse desklet UUID if present).
migrate_legacy_state
DRIVER_INSTALLED_BY_US="$(state_get DRIVER_INSTALLED_BY_US)"
DRIVER_VERSION_SAVED="$(state_get DRIVER_VERSION)"
PPD_DISABLED_BY_US="$(state_get PPD_DISABLED_BY_US)"
[ -n "$DRIVER_INSTALLED_BY_US" ] || DRIVER_INSTALLED_BY_US=0
[ -n "$PPD_DISABLED_BY_US" ] || PPD_DISABLED_BY_US=0
DESKLET_ID_SAVED="$(state_get DESKLET_ID)"
GROUP_NEEDS_RELOGIN=false

configure_acer_permissions() {
    local control_dir canonical_control tmpfile
    control_dir="$(find_acer_control_dir || true)"
    [ -n "$control_dir" ] || die "Linuwu-Sense loaded, but no nitro_sense/predator_sense directory was found."
    canonical_control="$(readlink -f "$control_dir")"

    if ! getent group linuwu_sense >/dev/null; then
        sudo groupadd linuwu_sense
    fi
    if ! id -nG "$USER" | tr ' ' '\n' | grep -qx linuwu_sense; then
        sudo usermod -aG linuwu_sense "$USER"
        warn "Added $USER to the linuwu_sense group."
    fi
    if ! id -nG | tr ' ' '\n' | grep -qx linuwu_sense; then
        GROUP_NEEDS_RELOGIN=true
    fi

    tmpfile="$(mktemp)"
    local file
    for file in fan_speed battery_limiter backlight_timeout; do
        if [ -e "$canonical_control/$file" ]; then
            printf 'f %s/%s 0660 root linuwu_sense\n' "$canonical_control" "$file" >> "$tmpfile"
        fi
    done
    if [ -e /sys/firmware/acpi/platform_profile ]; then
        local profile_path
        profile_path="$(readlink -f /sys/firmware/acpi/platform_profile)"
        printf 'f %s 0660 root linuwu_sense\n' "$profile_path" >> "$tmpfile"
    fi

    # RAPL energy counters are root-only by default (0400). Grant read access
    # to the linuwu_sense group so the desklet can compute CPU/platform watts.
    local rapl rapl_name rapl_path
    for rapl in /sys/class/powercap/intel-rapl:*; do
        [ -d "$rapl" ] || continue
        rapl_name="$(cat "$rapl/name" 2>/dev/null || true)"
        case "$rapl_name" in
            package-*|psys) ;;
            *) continue ;;
        esac
        [ -e "$rapl/energy_uj" ] || continue
        rapl_path="$(readlink -f "$rapl/energy_uj")"
        printf 'f %s 0440 root linuwu_sense\n' "$rapl_path" >> "$tmpfile"
    done
    sudo install -m 0644 "$tmpfile" /etc/tmpfiles.d/linuwu_sense.conf
    rm -f "$tmpfile"
    sudo systemd-tmpfiles --create /etc/tmpfiles.d/linuwu_sense.conf ||
        warn "systemd-tmpfiles reported errors; checking permissions below."

    if [ "$GROUP_NEEDS_RELOGIN" = true ]; then
        warn "Log out and back in before using CiNitro controls: your current session is not yet in the linuwu_sense group."
    else
        local path
        for path in \
            "$canonical_control/fan_speed" \
            "$canonical_control/battery_limiter" \
            "$canonical_control/backlight_timeout" \
            /sys/firmware/acpi/platform_profile; do
            if [ -e "$path" ] && [ ! -w "$path" ]; then
                warn "Not writable by $USER yet: $path"
                warn "If this is platform_profile, make sure systemd-tmpfiles applied /etc/tmpfiles.d/linuwu_sense.conf."
            fi
        done
        for rapl in /sys/class/powercap/intel-rapl:*; do
            [ -d "$rapl" ] || continue
            rapl_name="$(cat "$rapl/name" 2>/dev/null || true)"
            case "$rapl_name" in
                package-*|psys) ;;
                *) continue ;;
            esac
            if [ -e "$rapl/energy_uj" ] && [ ! -r "$rapl/energy_uj" ]; then
                warn "Not readable by $USER yet: $rapl/energy_uj (RAPL power sensors)"
            fi
        done
    fi
}

install_driver() {
    require_command git
    require_command dkms
    require_command make
    require_command gcc
    require_command sudo
    [ -d "/lib/modules/$(uname -r)/build" ] ||
        die "Kernel headers for $(uname -r) are missing. Install matching linux-headers and dkms, then retry."
    [ "$(uname -s)" = "Linux" ] || die "Linuwu-Sense is Linux-only."

    info "Fetching Linuwu-Sense at pinned commit ${LINUWU_COMMIT:0:10}..."
    TMP_DIR="$(mktemp -d)"
    local source_dir="$TMP_DIR/Linuwu-Sense"
    git clone --quiet "$LINUWU_REPO_URL" "$source_dir" ||
        die "Could not clone Linuwu-Sense. Check your network or rerun with --skip-driver."
    git -C "$source_dir" checkout --quiet "$LINUWU_COMMIT" ||
        die "Could not check out pinned Linuwu-Sense commit $LINUWU_COMMIT."

    local version
    version="$(sed -n 's/^PACKAGE_VERSION="\(.*\)"/\1/p' "$source_dir/dkms.conf" | head -n 1)"
    [ -n "$version" ] || die "Could not determine the Linuwu-Sense version from dkms.conf."
    DRIVER_VERSION_SAVED="$version"
    local source_target="/usr/src/${LINUWU_PKG}-${version}"

    info "Building Linuwu-Sense ${version} for kernel $(uname -r) with DKMS..."
    sudo modprobe -r "$LINUWU_PKG" >/dev/null 2>&1 || true
    sudo dkms remove -m "$LINUWU_PKG" -v "$version" --all >/dev/null 2>&1 || true
    sudo rm -rf "$source_target"
    sudo mkdir -p "$source_target"
    sudo cp -a "$source_dir/dkms.conf" "$source_dir/dkms-sign.sh" "$source_dir/Makefile" "$source_dir/src" "$source_target/"
    sudo find "$source_target/src" \
        \( -name '*.o' -o -name '*.ko' -o -name '*.mod*' -o -name '*.cmd' \
           -o -name 'Module.symvers' -o -name 'modules.order' \) -delete

    sudo dkms add -m "$LINUWU_PKG" -v "$version" ||
        die "DKMS could not add Linuwu-Sense ${version}."
    sudo dkms build -m "$LINUWU_PKG" -v "$version" ||
        die "DKMS build failed. See the build output above."
    sudo dkms install -m "$LINUWU_PKG" -v "$version" --force ||
        die "DKMS install failed."

    printf 'blacklist acer_wmi\n' | sudo tee /etc/modprobe.d/blacklist-acer_wmi.conf >/dev/null
    printf '%s\n' "$LINUWU_PKG" | sudo tee "/etc/modules-load.d/${LINUWU_PKG}.conf" >/dev/null
    sudo modprobe -r acer_wmi >/dev/null 2>&1 || true
    sudo modprobe -r "$LINUWU_PKG" >/dev/null 2>&1 || true
    if ! sudo modprobe "$LINUWU_PKG"; then
        sudo dmesg | tail -n 20 >&2 || true
        die "Failed to load $LINUWU_PKG. See kernel messages above."
    fi
    sleep 2

    if [ -f "$source_dir/linuwu_sense.service" ]; then
        sudo install -m 0644 "$source_dir/linuwu_sense.service" "/etc/systemd/system/${LINUWU_PKG}.service"
        sudo systemctl daemon-reload >/dev/null 2>&1 || true
        sudo systemctl enable "${LINUWU_PKG}.service" >/dev/null 2>&1 || true
    fi

    DRIVER_INSTALLED_BY_US=1
    configure_acer_permissions

    if ! driver_works; then
        die "Linuwu-Sense loaded, but Acer controls did not appear. Check: sudo dmesg | grep -i linuwu"
    fi
    info "Linuwu-Sense ${version} is active (DKMS module ${LINUWU_PKG}/${version})."
}

handle_ppd() {
    if ! ppd_unit_exists; then
        info "power-profiles-daemon is not installed; no PPD conflict to resolve."
        return 0
    fi
    if [ "$PPD_DISABLED_BY_US" = "1" ] && ppd_is_masked; then
        info "power-profiles-daemon is already disabled by CiNitro."
        return 0
    fi
    if ppd_is_masked; then
        info "power-profiles-daemon is already masked; leaving it untouched."
        return 0
    fi
    if ! driver_works; then
        die "Linuwu-Sense is not active; cannot configure required PPD handling."
    fi

    cat >&2 <<'EOF'

    WARNING: power-profiles-daemon (PPD) is REQUIRED to be disabled for
    CiNitro Acer controls.
    ------------------------------------------------------------------
    PPD and CiNitro both write /sys/firmware/acpi/platform_profile.
    Leaving PPD active would let it overwrite the thermal mode selected
    in CiNitro and show a different mode in Cinnamon's panel.

    The installer will therefore stop, disable, and mask PPD:
      sudo systemctl disable --now power-profiles-daemon.service
      sudo systemctl mask power-profiles-daemon.service

    Cinnamon's panel "Power Modes" menu will disappear. CiNitro
    becomes the only controller of CiNitro's three thermal modes
    (Quiet / Balanced / Performance).

    Only the telemetry-only install (--skip-driver) leaves PPD running.

    PPD is restored automatically by ./uninstall.sh, or manually with:
      sudo systemctl unmask power-profiles-daemon.service
      sudo systemctl enable --now power-profiles-daemon.service
    ------------------------------------------------------------------

EOF
    info "Disabling and masking power-profiles-daemon (required for Acer controls)..."
    sudo systemctl disable --now power-profiles-daemon.service >/dev/null 2>&1 || true
    sudo systemctl mask power-profiles-daemon.service >/dev/null
    sudo systemctl stop power-profiles-daemon.service >/dev/null 2>&1 || true
    ppd_is_masked || die "Failed to mask power-profiles-daemon. CiNitro Acer controls require PPD to be disabled."
    PPD_DISABLED_BY_US=1
    info "power-profiles-daemon disabled and masked."
}

migrate_legacy_desklet_settings() {
    local old_uuid old_file new_file
    new_file="$DESKLET_CONFIG_DIR/$DESKLET_UUID.json"
    [ -f "$new_file" ] && return 1
    for old_uuid in "${LEGACY_DESKLET_UUIDS[@]}"; do
        old_file="$SPICES_CONFIG_DIR/$old_uuid/$old_uuid.json"
        if [ -f "$old_file" ]; then
            mkdir -p "$DESKLET_CONFIG_DIR"
            cp -a "$old_file" "$new_file"
            info "Migrated saved desklet settings from $old_uuid."
            return 0
        fi
    done
    return 1
}

install_desklet() {
    migrate_legacy_desklet_settings || true

    info "Installing CiNitro desklet (copy mode)..."
    mkdir -p "$DESKLET_TARGET_ROOT"
    rm -rf "$DESKLET_TARGET"
    if [ "$USE_LINK" = true ]; then
        ln -s "$DESKLET_SOURCE" "$DESKLET_TARGET"
        info "Linked desklet from $DESKLET_SOURCE (development mode)."
    else
        cp -a "$DESKLET_SOURCE" "$DESKLET_TARGET"
    fi

    local existing entry_id x y migrated legacy_uuid had_current=false
    if python3 "$DESKLET_TOOL" position "$DESKLET_UUID" >/dev/null 2>&1; then
        had_current=true
    fi
    for legacy_uuid in "${LEGACY_DESKLET_UUIDS[@]}"; do
        if python3 "$DESKLET_TOOL" position "$legacy_uuid" >/dev/null 2>&1; then
            migrated="$(python3 "$DESKLET_TOOL" replace-uuid "$legacy_uuid" "$DESKLET_UUID")"
            entry_id="$(awk '{print $1}' <<< "$migrated")"
            x="$(awk '{print $2}' <<< "$migrated")"
            y="$(awk '{print $3}' <<< "$migrated")"
            if [ "$had_current" = false ]; then
                info "Migrated Cinnamon desklet entry (ID $entry_id at $x,$y) from $legacy_uuid."
                had_current=true
            else
                info "Removed duplicate legacy desklet entry for $legacy_uuid."
            fi
        fi
    done

    existing="$(python3 "$DESKLET_TOOL" position "$DESKLET_UUID" || true)"
    if [ -n "$existing" ]; then
        entry_id="$(awk '{print $1}' <<< "$existing")"
        x="$(awk '{print $2}' <<< "$existing")"
        y="$(awk '{print $3}' <<< "$existing")"
        if [ -n "$POS_X" ] || [ -n "$POS_Y" ]; then
            [ -n "$POS_X" ] || POS_X="$x"
            [ -n "$POS_Y" ] || POS_Y="$y"
            python3 "$DESKLET_TOOL" set-position "$DESKLET_UUID" "$POS_X" "$POS_Y" >/dev/null
            x="$POS_X"
            y="$POS_Y"
        fi
        DESKLET_ID_SAVED="$entry_id"
        if command -v gdbus >/dev/null 2>&1; then
            gdbus call --session --dest org.Cinnamon --object-path /org/Cinnamon \
                --method org.Cinnamon.ReloadXlet "$DESKLET_UUID" DESKLET >/dev/null 2>&1 ||
                warn "Cinnamon is not running or did not reload the desklet; it will load on next login."
        fi
        info "Updated existing desklet entry (ID $entry_id at $x,$y)."
        info "If you updated collector.js, restart Cinnamon or log out/in to refresh the cached module."
    else
        if [ -z "$POS_X" ] || [ -z "$POS_Y" ]; then
            local position auto_x auto_y
            position="$(python3 "$DESKLET_TOOL" next-position --width 414 --height 950 --margin 16)"
            auto_x="$(awk '{print $1}' <<< "$position")"
            auto_y="$(awk '{print $2}' <<< "$position")"
            [ -n "$POS_X" ] || POS_X="$auto_x"
            [ -n "$POS_Y" ] || POS_Y="$auto_y"
        fi
        existing="$(python3 "$DESKLET_TOOL" ensure "$DESKLET_UUID" --x "$POS_X" --y "$POS_Y")"
        entry_id="$(awk '{print $1}' <<< "$existing")"
        x="$(awk '{print $2}' <<< "$existing")"
        y="$(awk '{print $3}' <<< "$existing")"
        DESKLET_ID_SAVED="$entry_id"
        POS_X="$x"
        POS_Y="$y"
        info "Registered CiNitro desklet (ID $entry_id at $x,$y)."
    fi
    DESKLET_ID_SAVED="$entry_id"
    POS_X="$x"
    POS_Y="$y"

    local legacy_config_dir legacy_target
    for legacy_uuid in "${LEGACY_DESKLET_UUIDS[@]}"; do
        legacy_config_dir="$SPICES_CONFIG_DIR/$legacy_uuid"
        if [ -f "$DESKLET_CONFIG_DIR/$DESKLET_UUID.json" ] && [ -d "$legacy_config_dir" ]; then
            rm -rf "$legacy_config_dir"
            info "Removed legacy settings directory for $legacy_uuid."
        fi
        legacy_target="$DESKLET_TARGET_ROOT/$legacy_uuid"
        if [ -L "$legacy_target" ] || [ -d "$legacy_target" ] || [ -e "$legacy_target" ]; then
            rm -rf "$legacy_target"
            info "Removed legacy desklet copy for $legacy_uuid."
        fi
    done
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
info "CiNitro installer"
info "Repository: $REPO_DIR"

if [ "$SKIP_DRIVER" = true ]; then
    info "--skip-driver: installing telemetry-only desklet; driver and PPD are untouched."
else
    NEED_DRIVER=true
    if driver_works && dkms status 2>/dev/null | grep -q "^${LINUWU_PKG}/"; then
        NEED_DRIVER=false
        info "A DKMS-managed Linuwu-Sense driver is already active."
    fi
    if [ "$NEED_DRIVER" = true ]; then
        warn "CiNitro controls require Linuwu-Sense, an unofficial kernel module"
        warn "reverse-engineered for Acer Nitro/Predator laptops (GPL-3.0, installed from GitHub)."
        if confirm "Install/update Linuwu-Sense ${LINUWU_PKG} via DKMS now?"; then
            install_driver
        else
            SKIP_DRIVER=true
            info "Skipping Linuwu-Sense: installing telemetry-only desklet."
        fi
    else
        configure_acer_permissions
    fi
    if [ "$SKIP_DRIVER" != true ]; then
        handle_ppd
    fi
fi

install_desklet

state_write \
    "DESKLET_ID=${DESKLET_ID_SAVED:-}" \
    "POSITION_X=${POS_X:-}" \
    "POSITION_Y=${POS_Y:-}" \
    "INSTALL_MODE=$([ "$USE_LINK" = true ] && echo link || echo copy)" \
    "DRIVER_INSTALLED_BY_US=$DRIVER_INSTALLED_BY_US" \
    "DRIVER_VERSION=$DRIVER_VERSION_SAVED" \
    "PPD_DISABLED_BY_US=$PPD_DISABLED_BY_US"

if [ -f "$LEGACY_STATE_FILE" ]; then
    rm -f "$LEGACY_STATE_FILE"
    rmdir "$LEGACY_STATE_DIR" 2>/dev/null || true
fi

cat <<EOF

CiNitro installation complete.
  Desklet:        ${DESKLET_TARGET}
  Enabled list:   ${DESKLET_UUID}:${DESKLET_ID_SAVED}:${POS_X}:${POS_Y}
  Driver:         $([ "$DRIVER_INSTALLED_BY_US" = "1" ] && echo "Linuwu-Sense ${DRIVER_VERSION_SAVED} (DKMS)" || echo "not installed by this run")
  PPD disabled:   $([ "$PPD_DISABLED_BY_US" = "1" ] && echo yes || echo no)
  State file:     ${STATE_FILE}

Use the OPTIONS menu in the widget header to pick layout and ring arrangement.
Use the DETAILS button to open CONTROLS / TELEMETRY.
Run ./uninstall.sh to remove the desklet and restore PPD.
EOF

if [ "$GROUP_NEEDS_RELOGIN" = true ]; then
    cat <<'EOF'

NEXT STEP: log out and back in once so your desktop session picks up the
linuwu_sense group. Until then, CiNitro can read controls but writes may
fail with "Permission denied".
EOF
fi
