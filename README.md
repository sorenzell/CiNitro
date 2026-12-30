# CiNitro

**Telemetry and Acer controls for the Cinnamon desktop.**

CiNitro is a native Cinnamon desklet that combines a compact hardware monitor
with NitroSense-style controls for supported Acer Nitro and Predator laptops:

- CPU / GPU load, temperature, clocks, power draw, and rolling sparklines
- RAM / VRAM usage and swap
- Two layouts: **Detailed cards** with sparklines and meters, or **Minimal
  rings** — open load gauges with no plots, arranged either **4 in a row**
  (CPU GPU RAM VRAM) or **2×2 square** (CPU RAM / GPU VRAM); expanded details
  always use 4 in a row. When the NVIDIA GPU is asleep, GPU/VRAM rings hide
  and the collapsed desklet compacts to two rings (CPU + RAM) while staying
  anchored inside the monitor work area.
- Every hwmon and thermal-zone temperature sensor, including Linuwu-Sense's
  Acer CPU/GPU/external EC sensors
- Acer thermal modes reported by the firmware: **Eco, Quiet, Balanced,
  Performance**, plus **Turbo** where exposed (`low-power`, `quiet`, `balanced`,
  `balanced-performance`, `performance`)
- Automatic AC/battery profile switching with separately remembered AC and
  battery modes
- Fan control: **Auto, Max, Custom CPU/GPU duty**, plus live fan RPM
- Battery care: **80% charge limiter** and **keyboard backlight timeout**
- Works with the desktop: native desklet layer, Show Desktop, dragging, snapping

Unsupported controls are hidden automatically. Without the optional driver,
CiNitro still works as a telemetry-only desklet.

![Compact view](docs/screenshots/compact.png)

Minimal rings layout, selectable from **OPTIONS** in the header:

![Minimal rings view](docs/screenshots/minimal.png)

Two ring arrangements are available from **OPTIONS → Ring layout**:

```text
Row (4 across):  CPU  GPU  RAM  VRAM
Square (2×2):    CPU  RAM
                 GPU  VRAM
```

Expanded details always switch the rings to the 4-in-a-row layout. Square mode keeps the same small ring diameter and uses a compact square card with compact header (about 205×213 px at width setting 370).

![Minimal rings square layout](docs/screenshots/minimal-square.png)

When the NVIDIA GPU is runtime-suspended, the GPU/VRAM rings hide and the
collapsed desklet compacts to CPU + RAM rings. Resizing is edge-anchored so it
stays inside the current monitor’s work area (including right-edge and bottom
placements):

![Minimal rings with GPU asleep](docs/screenshots/minimal-sleep.png)

## Requirements

- Linux with **Cinnamon 6.x** (developed on Cinnamon 6.6 / Linux Mint 22.3)
- `bash`, `python3`, `gsettings` for installation
- For Acer controls:
  - A laptop supported by [Linuwu-Sense](https://github.com/0x7375646F/Linuwu-Sense)
    (the Acer Nitro ANV15-51 is supported)
  - Matching kernel headers, `dkms`, `make`, `gcc`, `git`, and network access
  - `sudo` access; the installer calls `sudo` only for system steps
- For NVIDIA telemetry: `nvidia-smi` (NVIDIA driver). Other GPUs simply show
  as unavailable for now.

## Installation

Do **not** run the whole installer with `sudo`; run it as your desktop user and
let it ask for your password when needed.

```bash
git clone <repository-url> cinitro
cd cinitro
./install.sh
```

The interactive installer:

1. Offers to install the pinned **Linuwu-Sense** kernel module via DKMS.
2. **Warns, then disables and masks `power-profiles-daemon` (PPD)** — required
   whenever Acer controls are installed; see below.
3. Sets group permissions for the Acer control files.
4. Copies the desklet into Cinnamon's user desklet folder and registers it,
   preserving your other desklets, IDs, and positions.
5. Saves an install state file so `uninstall.sh` can undo its changes.

If an earlier install used the legacy `cinitro@local` or `nitropulse@local`
UUID, the installer carries over its desklet entry (ID and position), saved
settings, and install state automatically, then removes the old copy.

### Options

```text
--yes             Accept the driver installation prompt non-interactively
--skip-driver     Install only the telemetry desklet; don't touch driver or PPD
--link            Symlink the desklet instead of copying (development)
--x N --y N       Initial desklet position when adding a new entry
--help            Show help
```

If you are installing on a machine without Acer controls, use:

```bash
./install.sh --skip-driver
```

### PPD requirement

When Linwu-Sense is active, both PPD and CiNitro can write Acer thermal
modes through the same kernel interface. Leaving PPD running would let it
overwrite CiNitro's thermal-mode selection and show a conflicting mode in
Cinnamon's panel, so **disabling PPD is required for CiNitro's Acer
controls**. There is no option to keep PPD enabled while installing them.

After showing a warning, the installer runs:

```bash
sudo systemctl disable --now power-profiles-daemon.service
sudo systemctl mask power-profiles-daemon.service
sudo systemctl stop power-profiles-daemon.service
```

**What changes:** Cinnamon's panel *Power Modes* menu (powered by PPD) goes
away, and CiNitro becomes the only controller of Acer thermal modes.

- If PPD is not installed or is already masked, the installer leaves it alone.
- If you want a **telemetry-only** desklet with PPD still running, use
  `./install.sh --skip-driver` (or decline the driver prompt). CiNitro then
  hides the CONTROLS tab and never touches PPD.
- If the driver is installed but PPD masking fails, installation stops before
  the desklet is registered.

`./uninstall.sh` restores PPD automatically if CiNitro disabled it. To undo
it manually:

```bash
sudo systemctl unmask power-profiles-daemon.service
sudo systemctl enable --now power-profiles-daemon.service
```

## Using CiNitro

The header has an **OPTIONS** drop-down and a **DETAILS** button:

- **OPTIONS** — switch between **Detailed cards** and **Minimal rings**, choose
  **Ring layout: Row / Square**, or open **Configure…**. The menu is fully
  clickable outside the card bounds and closes when clicking elsewhere.
- **DETAILS** — expand or collapse controls and telemetry. Expanding opens the
  **CONTROLS** tab by default (or **TELEMETRY** when Acer controls are
  unavailable); while expanded the button reads **LESS ▴**.

A thermal-mode badge appears in the header when Acer controls are available.

- **Layouts**
  - **Detailed cards** (default): CPU / GPU / RAM cards with rolling sparklines,
    live loads, temperatures, clocks, VRAM meter, and fan RPM.
  - **Remembered collapsed positions:** each collapsed state keeps its own
    top-left position (`detailed`, `minimal-row`, `minimal-square`, and
    `minimal-sleep`), stored in `~/.config/cinitro/positions.json`. Dragging
    updates the current state; switching states moves to that state’s saved
    spot (clamped to the monitor work area), and automatic resizing never
    overwrites saved positions. Collapsing from expanded returns to the saved
    position for that state.
  - **Minimal rings**: open circular load gauges — no plots. Each ring's arc
    shows load or usage; the centre shows CPU/GPU temperature and RAM/VRAM
    used in GB. Collapsed layouts can be arranged **Row** (4 across, CPU GPU
    RAM VRAM) or **Square** (2×2: CPU RAM / GPU VRAM, same small rings in a
    compact square card). When details are
    expanded, rings always use the **4-in-a-row** layout above the details.
    When the GPU is runtime-suspended, GPU/VRAM are hidden and the collapsed
    view compacts to balanced **CPU + RAM** rings with a compact header while
    keeping **CINITRO**, the thermal badge, **OPTIONS**, and **DETAILS**
    visible. Width/height changes are anchored to the nearest horizontal/vertical
    edge of the monitor work area, so placements near the right side or bottom
    stay on screen; user drags become the new anchor and automatic shifts are
    not persisted. Opening **DETAILS** expands below the ring row at the
    configured width.
- **CONTROLS** tab
  - **Thermal mode:** firmware-reported modes — **Eco**, **Quiet**, **Balanced**,
    **Performance**, plus **Turbo** on models that expose it. On battery, only
    Eco and Balanced remain enabled; the firmware rejects Quiet, Performance,
    and Turbo until AC power is connected.
  - **Power-source switching:** enabled by default. On startup, CiNitro applies
    the remembered mode for the current power source and writes it once so the
    badge, kernel driver, and firmware state agree (some EC-based Acer models
    otherwise report a cached default after boot). When AC is unplugged while
    an AC-only mode is active, CiNitro waits for the power state to settle
    (about one polling interval) and switches to the remembered battery mode
    (Balanced by default). When AC returns, it restores the remembered AC mode.
    A transient status line explains each automatic switch. During normal
    operation, modes that are already battery-safe are left untouched. This
    can be disabled in settings.
  - **Fan control:** Auto / Max / Custom modes. In Auto and Max the header
    shows a live `CPU … · GPU … RPM` summary and the slider rows are hidden.
    Choosing Custom reveals one draggable slider per fan, shown alongside its
    duty percentage and live RPM. Sliders cover 20–100% in 5% steps and the
    scroll wheel steps by 5%. Changing to Eco or Quiet can reset fans to Auto;
    the widget follows the hardware.
  - **Battery care:** battery percentage / AC state, *Limit charge to 80%*,
    and *Backlight timeout (30 s)* when exposed by the driver.
  - Errors such as missing permissions or a firmware rejection appear in a
    transient status line.
- **TELEMETRY** tab
  - **Power consumption:** CPU package and GPU wattage, plus platform (`psys`)
    when the firmware exposes a plausible value
  - **Fan speeds:** read-only CPU and GPU fan RPM readouts duplicated from the
    Controls fan section; hidden when no fan channels are available
  - Per-logical-thread CPU loads, aligned in two fixed-width columns
  - All temperature sensors: CPU package/cores, Acer EC sensors, NVMe, Wi-Fi,
    ACPI, thermal zones, and any extra hwmon sensors, colour-coded by
    temperature and aligned in two fixed-width columns

When no Acer controls are available, the tabs are hidden and expanding shows
the telemetry details directly.

### Settings

Right-click the desklet → **Configure…**, or run:

```bash
xlet-settings desklet cinitro@sorenzell -i <instance-id>
```

| Setting | Default | Notes |
|---|---|---|
| Expanded view | off | Opened/collapsed by the **DETAILS** button; opens CONTROLS by default |
| Layout | Detailed cards | Detailed cards with plots, or minimal rings without plots |
| Minimal ring layout | Row (4 across) | Collapsed minimal rings: Row or compact Square (2×2, small rings); expanded details always use Row |
| Refresh interval | 1.0 s | 0.5–5 s; GPU polling is asynchronous and slows when collapsed (2× detailed, 4× rings-only, minimums 2 s / 4 s) |
| Temperature unit | Celsius | Fahrenheit converts the display only |
| List all temperature sensors in Telemetry tab | on | Shortens the telemetry panel when off |
| Custom CPU / GPU fan duty | 40% | Slider positions for Custom mode; updated when sliders move |
| Automatically switch thermal mode with AC power | on | Fall back on unplug, restore remembered AC mode on replug |
| Remembered AC mode | Balanced | Restored when AC connects; updated when you pick a mode on AC |
| Remembered battery mode | Balanced | Used when unplugging from an AC-only mode; updated when you pick Eco/Balanced on battery |
| Widget width | 380 px | 320–560 px content width |
| Background opacity | 88% | 40–100% |

![Controls tab](docs/screenshots/controls.png)

Fan sliders appear only while Custom mode is active:

![Custom fan sliders](docs/screenshots/custom-fans.png)

![Telemetry tab](docs/screenshots/telemetry.png)

## Data sources

| Metric | Source |
|---|---|
| CPU load | `/proc/stat` deltas, overall and per logical CPU |
| CPU model / frequency | `/proc/cpuinfo`, `cpufreq/scaling_cur_freq` (with `cpu MHz` fallback) |
| RAM / swap | `/proc/meminfo` (`used = MemTotal - MemAvailable`) |
| CPU / board temperatures | `/sys/class/hwmon/hwmon*/temp*_input` + labels, `/sys/class/thermal/thermal_zone*` |
| NVIDIA GPU | async `nvidia-smi --query-gpu=… --format=csv,noheader,nounits`, only while the dGPU is awake (PCI `power/runtime_status`), at the active expanded/collapsed cadence |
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
  CPU package reading). Some laptops expose an unreliable `psys` counter that
  reads below package power, so CiNitro hides it instead of showing a
  misleading total.
- Polling `nvidia-smi` wakes the dGPU, so CiNitro checks the NVIDIA PCI
  device's `power/runtime_status` and does not poll while it is runtime-suspended;
  GPU fields show `asleep` until an application wakes the GPU. Collapsed layouts
  poll more slowly and pause after idle samples so the dGPU can suspend again.
  You can also raise the refresh interval when running on battery.
- Acer controls are capability-detected from sysfs. Missing controls show as
  unavailable instead of breaking the widget.
- GPU TGP unlocking / GPU overclocking is not implemented.

## How it works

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
- The widget reads telemetry synchronously each tick and polls `nvidia-smi`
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
inherits the group. Until then, controls read correctly but writes report
`Permission denied` and RAPL wattage appears as `— W`. RAPL files are root-only
(`0400`) on many kernels, so without the read permission the power section
simply hides the unavailable CPU/platform values; GPU power still works.

## Tests

```bash
cjs tests/test_collector.js
```

The suite covers CPU delta maths, memory parsing, temperature conversion and
thresholds, NVIDIA CSV parsing (including `[N/A]` and multi-GPU rows), sensor
selection, Acer profile/fan helpers, an in-memory fake sysfs tree for
`AcerProvider` read/write/error paths, and a real-system collector pass.

## Troubleshooting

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

## Uninstall

```bash
./uninstall.sh
```

The uninstaller removes only CiNitro from Cinnamon's enabled list, removes
the installed desklet copy, restores `power-profiles-daemon` if CiNitro
disabled it, and asks before removing Linwu-Sense whenever the driver is
present (including when it was installed outside this script).

```text
--yes             Don't ask confirmation questions
--keep-driver     Keep Linuwu-Sense and its permissions
--remove-driver   Remove Linuwu-Sense even if it wasn't installed by this script
--purge-config    Also delete saved CiNitro desklet settings and remembered positions
```

## Credits and license

- CiNitro is released under the **MIT License**; see
  [`LICENSE`](LICENSE).
- Acer hardware controls depend on
  [Linuwu-Sense](https://github.com/0x7375646F/Linuwu-Sense), an independent
  GPL-3.0 project installed separately by `install.sh`; it is not bundled in
  this repository.
- Acer, NitroSense, PredatorSense, and Cinnamon are trademarks of their
  respective owners. CiNitro is an independent community project.
