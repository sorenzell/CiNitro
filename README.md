# CiNitro

**A native Cinnamon desktop desklet for hardware telemetry and Acer Nitro/Predator controls.**

CiNitro is a small, always-available desktop widget. It shows CPU, GPU, RAM,
and VRAM activity as compact cards or minimal rings. On supported Acer
Nitro/Predator laptops with Linuwu-Sense it also provides thermal modes, fan
control, and battery care.

- **Telemetry:** CPU/GPU/RAM/VRAM loads, temperatures, clocks, power, fan RPM,
  and all detected hardware sensors
- **Layouts:** Detailed cards with sparklines, or Minimal rings in Row or
  Square arrangement
- **Acer controls (optional):** thermal mode, fan control, battery limiter,
  backlight timeout, and automatic AC/battery profile switching
- **Works without the driver:** install telemetry-only on any Cinnamon machine;
  unavailable controls are hidden automatically

## Screenshots

### Controls

![Controls tab](docs/screenshots/controls.png)

### Telemetry

![Telemetry tab](docs/screenshots/telemetry.png)

### Minimized states

| Detailed cards | Minimal rings — Row |
|---|---|
| ![Detailed cards](docs/screenshots/compact.png)<br>Detailed cards | ![Minimal rings](docs/screenshots/minimal.png)<br>Minimal rings — Row |
| ![Minimal rings square layout](docs/screenshots/minimal-square.png)<br>Minimal rings — Square | ![Minimal rings with GPU asleep](docs/screenshots/minimal-sleep.png)<br>GPU asleep (CPU + RAM) |

## Requirements

- Linux with **Cinnamon 6.x** (developed on Cinnamon 6.6 / Linux Mint 22.3)
- `bash`, `python3`, and `gsettings` for installation
- For **NVIDIA telemetry:** the NVIDIA driver and `nvidia-smi`
- For **Acer controls:**
  - A laptop supported by [Linuwu-Sense](https://github.com/0x7375646F/Linuwu-Sense)
    (Acer Nitro ANV15-51 is supported)
  - Matching kernel headers, `dkms`, `make`, `gcc`, `git`, network access, and
    `sudo` access

Other GPUs currently show as unavailable. CiNitro telemetry still works on
machines without Acer controls.

## Installation

Run the installer as your normal desktop user, **not** with `sudo`. It asks for
your password only for system steps.

### With Acer controls

```bash
git clone https://github.com/sorenzell/CiNitro.git cinitro
cd cinitro
./install.sh
```

The installer:

1. Offers to install the pinned **Linuwu-Sense** kernel module via DKMS.
2. Sets group permissions for the Acer control files.
3. Disables and masks **power-profiles-daemon (PPD)** when Acer controls are
   installed, because both programs write the same thermal profile.
4. Copies the desklet into Cinnamon's user desklet folder, registers it, and
   preserves other desklets, IDs, and positions.
5. Saves install state so `./uninstall.sh` can undo its changes.

If an earlier install used the legacy `cinitro@local` or `nitropulse@local`
UUID, the installer migrates its entry, settings, and state automatically.

### Telemetry only (no driver or PPD changes)

```bash
./install.sh --skip-driver
```

Use this on non-Acer machines, or when you only want hardware monitoring. The
CONTROLS tab stays hidden and PPD is not touched.

### Installer options

```text
--yes             Accept the driver installation prompt non-interactively
--skip-driver     Install only the telemetry desklet; don't touch driver or PPD
--link            Symlink the desklet instead of copying (development)
--x N --y N       Initial desklet position when adding a new entry
--help            Show help
```

> **PPD note:** On supported Acer laptops, CiNitro's Acer controls require
> PPD to be disabled. `./uninstall.sh` restores PPD automatically. See
> [Power-profiles-daemon (PPD)](#power-profiles-daemon-ppd) for details.

## Using CiNitro

- **CINITRO** title opens the project's GitHub repository.
- **OPTIONS** in the header switches between **Detailed cards** and
  **Minimal rings**, changes the ring layout (**Row** or **Square**), and opens
  **Configure…**. The menu is fully clickable outside the card bounds.
- **DETAILS** expands or collapses the desklet. Expanded view opens
  **CONTROLS** by default, or **TELEMETRY** when Acer controls are unavailable;
  the button changes to **LESS ▴**.
- A thermal-mode badge appears in the header when Acer controls are available.
  Click it to cycle through the supported thermal modes for the current power
  source.
- When the NVIDIA GPU is runtime-suspended, GPU/VRAM rings hide and the
  collapsed desklet compacts to CPU + RAM rings without polling `nvidia-smi`.

Without Acer controls the tab bar is hidden and **TELEMETRY** opens directly.

## Details and reference

### Layouts and remembered positions

- **Detailed cards** (default): CPU, GPU, and RAM cards with live values,
  rolling sparklines, clocks, VRAM meter, and fan RPM.
- **Minimal rings:** open circular load gauges without plots. Each ring's arc
  shows load or usage; the center shows CPU/GPU temperature and RAM/VRAM used
  in GB. Collapsed minimal views — including the 4-ring Row — use a compact
  header without the title; expanded details use the usual full header.
  - **Row:** CPU GPU RAM VRAM (4 across).
  - **Square:** 2×2 layout, CPU RAM / GPU VRAM, using the same small ring
    diameter.
  - Expanded details always use the 4-in-a-row arrangement.
- **Remembered collapsed positions:** each collapsed state (`detailed`,
  `minimal-row`, `minimal-square`, `minimal-sleep`) keeps its own top-left
  position in `~/.config/cinitro/positions.json`. Dragging updates the current
  state. Switching states returns to that state's saved spot, clamped to the
  monitor work area. Resizing is edge-anchored so the widget stays on screen,
  including near right and bottom edges. Automatic shifts never overwrite saved
  positions.

### Controls tab

Available only when Acer controls are detected.

- **Thermal mode:** firmware-reported modes — **Eco**, **Quiet**, **Balanced**,
  **Performance**, plus **Turbo** on models that expose it. On battery only Eco
  and Balanced remain enabled; the firmware rejects the AC-only modes.
- **Power-source switching:** enabled by default. On startup and after system
  suspend/resume CiNitro applies the remembered mode for the current power
  source and writes it once so the badge, kernel driver, and firmware state
  agree. When AC is unplugged while an AC-only mode is active, CiNitro waits
  for power to settle and switches to the remembered battery mode. When AC
  returns it restores the remembered AC mode. Modes already safe for battery
  are left untouched during normal operation.
- **Fan control:** Auto / Max / Custom. Auto and Max show a live
  `CPU … · GPU … RPM` summary. Custom reveals one draggable slider per fan
  (20–100% in 5% steps, scroll wheel steps by 5%). Changing to Eco or Quiet can
  reset fans to Auto in the driver; the widget follows the hardware.
- **Battery care:** battery percentage / AC state, *Limit charge to 80%*, and
  *Backlight timeout (30 s)* when exposed by the driver.
- Missing permissions or firmware rejections appear in a transient status line.

Fan sliders appear only while Custom mode is active:

![Custom fan sliders](docs/screenshots/custom-fans.png)

### Telemetry tab

- **Power consumption:** CPU package and GPU wattage, plus platform (`psys`)
  when the firmware exposes a plausible value.
- **Fan speeds:** read-only CPU and GPU fan RPM readouts duplicated from the
  Controls fan section; hidden when no fan channels are available.
- **CPU threads:** per-logical-thread loads in two fixed-width columns.
- **Temperature sensors:** CPU package/cores, Acer EC sensors, NVMe, Wi-Fi,
  ACPI, thermal zones, and any extra hwmon sensors, color-coded by temperature.

### Settings

Right-click the desklet → **Configure…**, or run:

```bash
xlet-settings desklet cinitro@sorenzell -i <instance-id>
```

| Setting | Default | Notes |
|---|---|---|
| Expanded view | off | Opened/collapsed by **DETAILS**; opens CONTROLS by default |
| Layout | Detailed cards | Detailed cards with plots, or minimal rings without plots |
| Minimal ring layout | Row (4 across) | Collapsed minimal rings: Row or compact Square (2×2); expanded details always use Row |
| Refresh interval | 1.0 s | 0.5–5 s; GPU polling slows when collapsed (2× detailed, 4× rings-only, minimums 2 s / 4 s) |
| Temperature unit | Celsius | Fahrenheit converts the display only |
| List all temperature sensors in Telemetry tab | on | Shortens the telemetry panel when off |
| Custom CPU / GPU fan duty | 40% | Slider positions for Custom mode; updated when sliders move |
| Automatically switch thermal mode with AC power | on | Fall back on unplug, restore remembered AC mode on replug |
| Remembered AC mode | Balanced | Restored when AC connects; updated when you pick a mode on AC |
| Remembered battery mode | Balanced | Used when unplugging from an AC-only mode; updated when you pick Eco/Balanced on battery |
| Widget width | 380 px | 320–560 px content width |
| Background opacity | 88% | 40–100% |

### Power-profiles-daemon (PPD)

When Linuwu-Sense is active, both PPD and CiNitro can write Acer thermal modes
through `/sys/firmware/acpi/platform_profile`. Leaving PPD running would let it
overwrite CiNitro's selection and show a conflicting mode in Cinnamon's panel,
so **disabling PPD is required for CiNitro's Acer controls**. There is no option
to keep PPD enabled while installing them.

After showing a warning, the installer runs:

```bash
sudo systemctl disable --now power-profiles-daemon.service
sudo systemctl mask power-profiles-daemon.service
sudo systemctl stop power-profiles-daemon.service
```

Cinnamon's panel *Power Modes* menu goes away and CiNitro becomes the only
controller of the Acer thermal modes.

- If PPD is not installed or is already masked, the installer leaves it alone.
- For a telemetry-only desklet with PPD still running, use
  `./install.sh --skip-driver` (or decline the driver prompt).
- If the driver is installed but PPD masking fails, installation stops before
  registering the desklet.

`./uninstall.sh` restores PPD automatically if CiNitro disabled it. To undo it
manually:

```bash
sudo systemctl unmask power-profiles-daemon.service
sudo systemctl enable --now power-profiles-daemon.service
```

### Data sources

| Metric | Source |
|---|---|
| CPU load | `/proc/stat` deltas, overall and per logical CPU |
| CPU model / frequency | `/proc/cpuinfo`, `cpufreq/scaling_cur_freq` (with `cpu MHz` fallback) |
| RAM / swap | `/proc/meminfo` (`used = MemTotal - MemAvailable`) |
| CPU / board temperatures | `/sys/class/hwmon/hwmon*/temp*_input` + labels, `/sys/class/thermal/thermal_zone*` |
| NVIDIA GPU | async `nvidia-smi --query-gpu=… --format=csv,noheader,nounits`, only while the dGPU is awake (PCI `power/runtime_status`) |
| Acer thermal modes | `/sys/firmware/acpi/platform_profile` |
| Acer fan control / battery care | Linuwu-Sense `nitro_sense/` or `predator_sense/` attributes |
| CPU / GPU fan RPM | hwmon `fan1_input` / `fan2_input` from Linuwu-Sense |
| CPU package / platform power | Intel RAPL `/sys/class/powercap/intel-rapl:*/energy_uj` deltas over time |
| GPU power | `power.draw` from the same `nvidia-smi` query |

Notes:

- GPU metrics cover the NVIDIA GPU. The Intel iGPU on hybrid laptops does not
  expose a usable load sensor here and is not shown.
- Fields reported as `N/A` by `nvidia-smi` (for example GPU memory temperature,
  power limit, and fan speed on some laptop GPUs) are omitted.
- CPU package power comes from the Intel RAPL `package-*` counter; platform
  power uses `psys` when the firmware reports a plausible value (at least the
  CPU package reading). Unreliable `psys` values are hidden.
- Polling `nvidia-smi` wakes the dGPU, so CiNitro checks the NVIDIA PCI
  device's `power/runtime_status` and does not poll while it is
  runtime-suspended; GPU fields show `asleep` until an application wakes it.
  Collapsed layouts poll more slowly and pause after idle samples so the dGPU
  can suspend again. Raising the refresh interval also helps on battery.
- Acer controls are capability-detected from sysfs. Missing controls show as
  unavailable instead of breaking the widget.
- GPU TGP unlocking / GPU overclocking is not implemented.

### How it works

```text
.
├── install.sh
├── uninstall.sh
├── scripts/
│   ├── common.sh                 # shared installer helpers
│   └── cinnamon_desklets.py      # safe enabled-desklets list edits
├── cinitro@sorenzell/            # the Cinnamon desklet (UUID = folder name)
│   ├── metadata.json
│   ├── desklet.js                # St/Clutter UI, Cairo sparklines, controls
│   ├── collector.js              # pure GLib/Gio telemetry + Acer provider
│   ├── stylesheet.css
│   └── settings-schema.json
├── tests/
│   └── test_collector.js
├── docs/screenshots/
├── LICENSE                       # MIT License
└── README.md
```

- `collector.js` has **no St/Clutter imports**, so it runs directly under `cjs`
  in the test suite outside Cinnamon.
- Telemetry is read synchronously each tick; `nvidia-smi` is polled
  asynchronously so the Cinnamon UI thread never blocks on subprocesses.
  Sensor/fan discovery is cached, hidden layout sections are not updated, and
  unchanged labels/styles are left untouched to keep idle CPU usage low.
- Acer writes are validated in the collector (profile choices, AC restrictions,
  fan duty bounds) and sent directly to sysfs using the `linuwu_sense` group.
- The desklet itself never calls `systemctl` or handles root privileges.

### Permissions

The installer adds your user to the `linuwu_sense` group and configures group
write access (`0660 root:linuwu_sense`) through
`/etc/tmpfiles.d/linuwu_sense.conf` for:

- `nitro_sense/fan_speed` (or `predator_sense/fan_speed`)
- `nitro_sense/battery_limiter`
- `nitro_sense/backlight_timeout`
- `/sys/firmware/acpi/platform_profile`
- `energy_uj` for the `package-*` and `psys` Intel RAPL domains
  (`0440 root:linuwu_sense`, read-only)

If you were just added to `linuwu_sense`, log out and back in once so Cinnamon
inherits the group. Until then controls read correctly but writes report
`Permission denied` and RAPL wattage appears as `— W`. Without RAPL read
permission the power section hides unavailable CPU/platform values while GPU
power still works.

### Tests

```bash
cjs tests/test_collector.js
```

The suite covers CPU delta maths, memory parsing, temperature conversion and
thresholds, NVIDIA CSV parsing (including `[N/A]` and multi-GPU rows), sensor
selection, Acer profile/fan helpers, an in-memory fake sysfs tree for
`AcerProvider` read/write/error paths, and a real-system collector pass.

### Troubleshooting

| Symptom | Fix |
|---|---|
| No thermal badge or tabs | Ensure `lsmod \| grep linuwu_sense` shows the module and `/sys/firmware/acpi/platform_profile` exists. Check `dkms status`. |
| Controls show `Permission denied` | Log out and back in after joining `linuwu_sense`; verify `id -nG` includes it. Check `/etc/tmpfiles.d/linuwu_sense.conf` and run `sudo systemd-tmpfiles --create /etc/tmpfiles.d/linuwu_sense.conf`. |
| Thermal modes on battery missing | Firmware only accepts Balanced on battery; Quiet and Performance are dimmed until AC is connected. |
| Thermal mode reverts | PPD is probably active again. Disable and mask PPD as shown above, or re-run `./install.sh`. |
| Fan mode switches to Auto by itself | Quiet (or another profile change) can reset fans to Auto in the driver. Press Auto/Max/Custom again to change it. |
| GPU shows `asleep` | Normal when NVIDIA runtime power management has suspended the dGPU; GPU metrics resume when an application wakes it. |
| GPU shows unavailable | Install/check the NVIDIA driver so `nvidia-smi` works. |
| Cinnamon logs module errors after update | Restart Cinnamon or log out/in. Desklet JavaScript is reloaded, but `collector.js` is cached by Cinnamon's module loader. |

### Uninstall

```bash
./uninstall.sh
```

The uninstaller removes only CiNitro from Cinnamon's enabled list, removes the
installed desklet copy, restores `power-profiles-daemon` if CiNitro disabled it,
and asks before removing Linuwu-Sense whenever the driver is present (including
when installed outside this script).

```text
--yes             Don't ask confirmation questions
--keep-driver     Keep Linuwu-Sense and its permissions
--remove-driver   Remove Linuwu-Sense even if it wasn't installed by this script
--purge-config    Also delete saved CiNitro desklet settings and remembered positions
```

### Credits and license

- CiNitro is released under the **MIT License**; see [`LICENSE`](LICENSE).
- Acer hardware controls depend on
  [Linuwu-Sense](https://github.com/0x7375646F/Linuwu-Sense), an independent
  GPL-3.0 project installed separately by `install.sh`; it is not bundled in
  this repository.
- Acer, NitroSense, PredatorSense, and Cinnamon are trademarks of their
  respective owners. CiNitro is an independent community project.
