// collector.js — Linux telemetry and Acer controls for the CiNitro desklet.
//
// Pure Cinnamon/CJS module using only GLib/Gio. It has no St/Clutter imports,
// so it can also be loaded and tested with `cjs` outside a Cinnamon session.

const ByteArray = imports.byteArray;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;

const HWMON_PATH = "/sys/class/hwmon";
const THERMAL_PATH = "/sys/class/thermal";

const GROUP_ORDER = {
    "CPU": 10,
    "GPU": 20,
    "NVMe": 30,
    "Wi-Fi": 40,
    "ACPI": 50,
    "Thermal zones": 60,
    "Acer": 65,
    "Other": 90,
};

const HWMON_GROUP = {
    "coretemp": "CPU",
    "k10temp": "CPU",
    "zenpower": "CPU",
    "nvme": "NVMe",
    "mt7921_phy0": "Wi-Fi",
    "iwlwifi_1": "Wi-Fi",
    "acpitz": "ACPI",
    "amdgpu": "GPU",
    "radeon": "GPU",
    "nouveau": "GPU",
    "i915": "GPU",
    "xe": "GPU",
    "acer": "Acer",
};

// Linuwu-Sense's "acer" hwmon exposes three unlabeled temperature channels.
const ACER_HWMON_LABELS = {
    "temp1": "Acer CPU",
    "temp2": "Acer GPU",
    "temp3": "Acer External",
};

// Thermal zones that usually mirror hwmon sensors or are control zones.
const SKIP_THERMAL = {
    "acpitz": true,
    "x86_pkg_temp": true,
    "INT3400 Thermal": true,
};

const DEFAULT_LABELS = {
    "acpitz": "ACPI thermal zone",
    "mt7921_phy0": "Wi-Fi adapter",
    "iwlwifi_1": "Wi-Fi adapter",
};

const MIN_TEMP_C = -20.0;
const MAX_TEMP_C = 150.0;

// Order matters: it matches parseNvidiaCsv().
const NVIDIA_FIELDS = [
    "index",
    "name",
    "temperature.gpu",
    "temperature.memory",
    "utilization.gpu",
    "utilization.memory",
    "memory.used",
    "memory.total",
    "power.draw",
    "power.limit",
    "clocks.current.graphics",
    "clocks.current.memory",
    "fan.speed",
];

// ---------------------------------------------------------------------------
// Basic helpers
// ---------------------------------------------------------------------------
function clamp(value, lo, hi) {
    return Math.max(lo, Math.min(hi, value));
}

function readText(path) {
    try {
        const [ok, contents] = GLib.file_get_contents(path);
        if (!ok) return null;
        return ByteArray.toString(contents).trim();
    } catch (e) {
        return null;
    }
}

function readInt(path) {
    const raw = readText(path);
    if (raw === null || raw === "") return null;
    const value = parseInt(raw, 10);
    return isFinite(value) ? value : null;
}

function listNames(path) {
    const names = [];
    try {
        const enumerator = Gio.File.new_for_path(path).enumerate_children(
            "standard::name",
            Gio.FileQueryInfoFlags.NONE,
            null
        );
        let info;
        while ((info = enumerator.next_file(null)) !== null)
            names.push(info.get_name());
        enumerator.close(null);
    } catch (e) {
        // Missing or unreadable directory.
    }
    return names;
}

function naturalCompare(a, b) {
    const re = /(\d+|\D+)/g;
    const ap = String(a).toLowerCase().match(re) || [];
    const bp = String(b).toLowerCase().match(re) || [];
    const len = Math.max(ap.length, bp.length);
    for (let i = 0; i < len; i++) {
        if (ap[i] === undefined) return -1;
        if (bp[i] === undefined) return 1;
        const an = /^\d+$/.test(ap[i]);
        const bn = /^\d+$/.test(bp[i]);
        if (an && bn) {
            const diff = Number(ap[i]) - Number(bp[i]);
            if (diff !== 0) return diff;
        } else if (ap[i] !== bp[i]) {
            return ap[i] < bp[i] ? -1 : 1;
        }
    }
    return 0;
}

// ---------------------------------------------------------------------------
// CPU
// ---------------------------------------------------------------------------
function parseProcStat(text) {
    const result = {};
    if (!text) return result;

    const lines = String(text).split(/\r?\n/);
    for (const line of lines) {
        const match = /^(cpu\d*)\s+(.+)$/.exec(line.trim());
        if (!match) continue;
        const parts = match[2].trim().split(/\s+/).map(Number);
        if (parts.length < 4) continue;

        // user, nice, system, idle, iowait, irq, softirq, steal.
        // guest/guest_nice are deliberately excluded: Linux already counts
        // them inside user/nice.
        let total = 0;
        for (let i = 0; i < 8; i++) {
            if (isFinite(parts[i])) total += parts[i];
        }
        const idle = (isFinite(parts[3]) ? parts[3] : 0) +
                     (isFinite(parts[4]) ? parts[4] : 0);
        result[match[1]] = { total: total, idle: idle };
    }
    return result;
}

function usageBetween(prev, curr) {
    const deltaTotal = curr.total - prev.total;
    const deltaIdle = curr.idle - prev.idle;
    if (!(deltaTotal > 0) || deltaIdle < 0) return null;
    return clamp((1 - deltaIdle / deltaTotal) * 100, 0, 100);
}

function CpuSampler(statReader) {
    this._reader = typeof statReader === "function"
        ? statReader
        : function () { return readText("/proc/stat"); };
    this._prev = parseProcStat(this._reader());
}

CpuSampler.prototype.sample = function () {
    const curr = parseProcStat(this._reader());
    if (!curr.cpu) return { overall: null, threads: [] };

    const prev = this._prev || {};
    this._prev = curr;

    const overall = prev.cpu ? usageBetween(prev.cpu, curr.cpu) : null;
    const keys = Object.keys(curr)
        .filter(key => /^cpu\d+$/.test(key))
        .sort(naturalCompare);

    const threads = keys.map(key => ({
        index: parseInt(key.slice(3), 10),
        load: prev[key] ? usageBetween(prev[key], curr[key]) : null,
    }));

    return { overall: overall, threads: threads };
};

function parseProcCpuInfoMhz(text) {
    const re = /^cpu MHz\s*:\s*([0-9.]+)/gm;
    let match;
    let sumMhz = 0;
    let count = 0;
    while ((match = re.exec(String(text || ""))) !== null) {
        const mhz = Number(match[1]);
        if (isFinite(mhz) && mhz > 0) {
            sumMhz += mhz;
            count++;
        }
    }
    return count > 0 ? (sumMhz / count) / 1000 : null;
}

function collectCpuFrequency() {
    return new CpuFrequencySampler().sample();
}

function CpuFrequencySampler() {
    this._paths = null;
}

CpuFrequencySampler.prototype._discover = function () {
    const base = "/sys/devices/system/cpu";
    const cpus = listNames(base).filter(name => /^cpu\d+$/.test(name));
    this._paths = cpus.map(cpu => base + "/" + cpu + "/cpufreq/scaling_cur_freq");
};

CpuFrequencySampler.prototype.sample = function () {
    // The CPU directory layout is static; only the per-CPU frequency values
    // need to be read on each tick.
    if (!this._paths) this._discover();
    let sumKhz = 0;
    let count = 0;
    for (const path of this._paths) {
        const khz = readInt(path);
        if (khz !== null && khz > 0) {
            sumKhz += khz;
            count++;
        }
    }
    if (count > 0) return (sumKhz / count) / 1e6;

    // Fallback for kernels without cpufreq sysfs.
    return parseProcCpuInfoMhz(readText("/proc/cpuinfo") || "");
};

function parseCpuModel(text) {
    if (!text) return "CPU";
    const match = /model name\s*:\s*(.+)/.exec(String(text));
    if (!match) return "CPU";
    const raw = match[1].trim();

    const intel = /(i[3579]-\d+[A-Za-z0-9]*)/.exec(raw);
    if (intel) return intel[1];

    const ryzen = /(Ryzen\s+\d+\s+[A-Za-z0-9]+)/.exec(raw);
    if (ryzen) return ryzen[1];

    const cleaned = raw
        .replace(/\((R|TM|C)\)/g, "")
        .replace(/\bCPU\b/g, "")
        .replace(/\s+/g, " ")
        .trim();
    return cleaned ? cleaned.slice(0, 24) : "CPU";
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------
function parseMeminfo(text) {
    const info = {};
    if (!text) return info;
    const lines = String(text).split(/\r?\n/);
    for (const line of lines) {
        const match = /^([^:]+):\s+(\d+)/.exec(line.trim());
        if (match) info[match[1]] = Number(match[2]);
    }
    return info;
}

function memoryFromInfo(info) {
    const totalKb = info.MemTotal || 0;
    let availableKb = info.MemAvailable;
    if (availableKb === undefined) {
        availableKb = (info.MemFree || 0) + (info.Buffers || 0) +
                      (info.Cached || 0) + (info.SReclaimable || 0) -
                      (info.Shmem || 0);
    }
    availableKb = clamp(availableKb || 0, 0, totalKb);
    const usedKb = Math.max(0, totalKb - availableKb);

    const swapTotalKb = info.SwapTotal || 0;
    const swapFreeKb = Math.min(info.SwapFree || 0, swapTotalKb);
    const swapUsedKb = Math.max(0, swapTotalKb - swapFreeKb);

    return {
        totalMiB: totalKb / 1024,
        availableMiB: availableKb / 1024,
        usedMiB: usedKb / 1024,
        pct: totalKb > 0 ? (usedKb / totalKb) * 100 : null,
        swapTotalMiB: swapTotalKb / 1024,
        swapUsedMiB: swapUsedKb / 1024,
        swapPct: swapTotalKb > 0 ? (swapUsedKb / swapTotalKb) * 100 : null,
    };
}

function collectMemory() {
    return memoryFromInfo(parseMeminfo(readText("/proc/meminfo") || ""));
}

// ---------------------------------------------------------------------------
// Power consumption (Intel RAPL energy counters via powercap sysfs)
// ---------------------------------------------------------------------------
// The kernel exposes cumulative microjoule counters. Power is the delta
// between two samples divided by elapsed time. The first call only captures a
// baseline and returns null values.
function PowerSampler(io, options) {
    this.io = io || {
        read: function (path) { return readText(path); },
        list: function (path) { return listNames(path); },
    };
    this.options = Object.assign({ powercapPath: "/sys/class/powercap" }, options || {});
    this._domains = null;
    this._prev = null;
}

PowerSampler.prototype._readNumber = function (path) {
    const raw = this.io.read(path);
    if (raw === null || raw === undefined) return null;
    const text = String(raw).trim();
    if (!text) return null;
    const value = Number(text);
    return isFinite(value) ? value : null;
};

PowerSampler.prototype._discover = function () {
    const root = this.options.powercapPath;
    const names = this.io.list(root)
        .filter(name => /^intel-rapl:\d+$/.test(name))
        .sort(naturalCompare);

    const domains = [];
    for (const name of names) {
        const dir = root + "/" + name;
        const label = String(this.io.read(dir + "/name") || "").trim();
        let kind = null;
        if (/^package-\d+$/.test(label)) kind = "package";
        else if (label === "psys") kind = "platform";
        if (!kind) continue;

        const maxRaw = this.io.read(dir + "/max_energy_range_uj");
        let maxEnergy = null;
        if (maxRaw !== null && maxRaw !== undefined && String(maxRaw).trim() !== "")
            maxEnergy = Number(String(maxRaw).trim());
        if (!isFinite(maxEnergy) || maxEnergy <= 0) maxEnergy = null;

        domains.push({
            path: dir + "/energy_uj",
            kind: kind,
            maxEnergy: maxEnergy,
        });
    }
    this._domains = domains;
    return domains;
};

PowerSampler.prototype.sample = function (nowMs) {
    const now = (typeof nowMs === "number" && isFinite(nowMs)) ? nowMs : Date.now();
    if (!this._domains || !this._domains.length) this._discover();
    const domains = this._domains || [];
    if (!domains.length) return { cpuPackageW: null, platformW: null };

    const energies = domains.map(domain => this._readNumber(domain.path));
    if (!this._prev) {
        this._prev = { time: now, energies: energies };
        return { cpuPackageW: null, platformW: null };
    }

    const elapsedSec = (now - this._prev.time) / 1000;
    let cpuPackageW = null;
    let platformW = null;

    if (elapsedSec > 0) {
        for (let i = 0; i < domains.length; i++) {
            const domain = domains[i];
            const current = energies[i];
            const previous = this._prev.energies[i];
            if (current === null || previous === null) continue;

            let delta = current - previous;
            if (delta < 0) {
                // Counter wrapped at max_energy_range_uj.
                if (!domain.maxEnergy) continue;
                delta = domain.maxEnergy - previous + current;
            }
            if (!(delta >= 0)) continue;

            const watts = (delta / 1e6) / elapsedSec;
            if (!isFinite(watts) || watts < 0) continue;

            if (domain.kind === "package") {
                cpuPackageW = (cpuPackageW === null ? 0 : cpuPackageW) + watts;
            } else if (domain.kind === "platform") {
                platformW = watts;
            }
        }
    }

    this._prev = { time: now, energies: energies };
    return { cpuPackageW: cpuPackageW, platformW: platformW };
};

// ---------------------------------------------------------------------------
// Temperature sensors (hwmon + thermal zones)
// ---------------------------------------------------------------------------
function tempCFromText(raw) {
    if (raw === null || raw === undefined || String(raw).trim() === "") return null;
    const value = Number(String(raw).trim());
    if (!isFinite(value)) return null;
    const celsius = value / 1000;
    if (celsius < MIN_TEMP_C || celsius > MAX_TEMP_C) return null;
    return celsius;
}

function readTempC(path) {
    return tempCFromText(readText(path));
}

function sensorSort(a, b) {
    const ga = GROUP_ORDER[a.group] || 99;
    const gb = GROUP_ORDER[b.group] || 99;
    if (ga !== gb) return ga - gb;

    if (a.group === "CPU") {
        const ap = /^package/i.test(a.name) ? 0 : 1;
        const bp = /^package/i.test(b.name) ? 0 : 1;
        if (ap !== bp) return ap - bp;
    } else if (a.group === "NVMe") {
        const ac = /^composite/i.test(a.name) ? 0 : 1;
        const bc = /^composite/i.test(b.name) ? 0 : 1;
        if (ac !== bc) return ac - bc;
    }

    const cmp = naturalCompare(a.name, b.name);
    if (cmp !== 0) return cmp;
    return a.key < b.key ? -1 : (a.key > b.key ? 1 : 0);
}

function sensorLabel(item) {
    const name = item.name;
    if (item.group === "CPU") {
        if (/^package\s*id\s*/i.test(name))
            return name.replace(/^package\s*id\s*/i, "Package ");
        return name;
    }
    if (item.group === "NVMe") return "NVMe " + name;
    if (item.group === "Wi-Fi") return /wi-?fi/i.test(name) ? name : "Wi-Fi " + name;
    if (item.group === "Thermal zones") return "Zone " + name;
    if (item.group === "GPU") return "GPU " + name;
    // ACPI, Acer, and Other already carry enough context.
    return name;
}

// Sensor directory layouts, chip names and labels are static and expensive to
// rediscover; cache them and only read live temperature inputs on each tick.
function SensorSampler(io, options) {
    this.io = io || {
        read: function (path) { return readText(path); },
        list: function (path) { return listNames(path); },
    };
    this.options = Object.assign({
        hwmonPath: HWMON_PATH,
        thermalPath: THERMAL_PATH,
        rescanIntervalMs: 10000,
    }, options || {});
    this._layout = null;
    this._discoveredAt = 0;
}

SensorSampler.prototype._read = function (path) {
    const value = this.io.read(path);
    if (value === null || value === undefined) return null;
    return String(value).trim();
};

SensorSampler.prototype._discover = function () {
    const metas = [];

    // --- hwmon -----------------------------------------------------------
    const hwmons = this.io.list(this.options.hwmonPath)
        .filter(name => /^hwmon\d+$/.test(name))
        .sort(naturalCompare);

    for (const hwmon of hwmons) {
        const dir = this.options.hwmonPath + "/" + hwmon;
        const chip = this._read(dir + "/name") || hwmon;
        const group = HWMON_GROUP[chip] || "Other";

        const tempFiles = this.io.list(dir)
            .filter(name => /^temp\d+_input$/.test(name))
            .sort(naturalCompare);

        for (const file of tempFiles) {
            const match = /^temp(\d+)_input$/.exec(file);
            if (!match) continue;

            const num = match[1];
            let label = this._read(dir + "/temp" + num + "_label");
            if (!label && group === "Acer") label = ACER_HWMON_LABELS["temp" + num];
            if (!label) label = DEFAULT_LABELS[chip] || ("temp" + num);
            const name = group === "Other" ? (chip + ": " + label) : label;

            metas.push({
                key: "hwmon:" + hwmon + ":" + num,
                group: group,
                name: name,
                chip: chip,
                label: label,
                tempPath: dir + "/" + file,
            });
        }
    }

    // --- thermal zones ---------------------------------------------------
    const zoneCounts = {};
    const zones = this.io.list(this.options.thermalPath)
        .filter(name => /^thermal_zone\d+$/.test(name))
        .sort(naturalCompare);

    for (const zone of zones) {
        const dir = this.options.thermalPath + "/" + zone;
        const type = this._read(dir + "/type");
        if (!type || SKIP_THERMAL[type]) continue;

        zoneCounts[type] = (zoneCounts[type] || 0) + 1;
        const name = zoneCounts[type] === 1 ? type : type + " #" + zoneCounts[type];

        metas.push({
            key: "thermal:" + zone,
            group: "Thermal zones",
            name: name,
            chip: zone,
            label: name,
            tempPath: dir + "/temp",
        });
    }

    metas.sort(sensorSort);
    const seen = {};
    for (const meta of metas) {
        const groupName = meta.group + "|" + meta.name;
        seen[groupName] = (seen[groupName] || 0) + 1;
        if (seen[groupName] > 1) meta.name += " #" + seen[groupName];
        meta.label = sensorLabel(meta);
    }
    return metas;
};

SensorSampler.prototype._ensureLayout = function (nowMs) {
    const now = (typeof nowMs === "number" && isFinite(nowMs)) ? nowMs : Date.now();
    if (!this._layout ||
        now - this._discoveredAt >= Math.max(0, Number(this.options.rescanIntervalMs) || 0)) {
        this._layout = this._discover();
        this._discoveredAt = now;
    }
    return this._layout;
};

SensorSampler.prototype._readItem = function (meta) {
    const tempC = tempCFromText(this.io.read(meta.tempPath));
    if (tempC === null) return null;
    return {
        key: meta.key,
        group: meta.group,
        name: meta.name,
        chip: meta.chip,
        tempC: tempC,
        label: meta.label,
    };
};

SensorSampler.prototype.sample = function (nowMs) {
    const items = [];
    for (const meta of this._ensureLayout(nowMs)) {
        const item = this._readItem(meta);
        if (item) items.push(item);
    }
    return items;
};

// Used when only the CPU card/ring temperature is visible: read the package
// sensor (or CPU cores as fallback) instead of every hwmon/thermal sensor.
SensorSampler.prototype.sampleCpu = function (nowMs) {
    const layout = this._ensureLayout(nowMs);
    const cpu = layout.filter(meta => meta.group === "CPU");
    const packages = cpu.filter(meta => /^package/i.test(meta.name));
    const pool = packages.length ? packages : cpu;
    const items = [];
    for (const meta of pool) {
        const item = this._readItem(meta);
        if (item) items.push(item);
    }
    return items;
};

function collectSensors() {
    return new SensorSampler().sample();
}

// Hottest package reading if package sensors exist, otherwise the hottest CPU sensor.
function pickCpuTemp(sensors) {
    if (!sensors || !sensors.length) return null;
    const cpu = sensors.filter(item => item.group === "CPU");
    if (!cpu.length) return null;
    const packages = cpu.filter(item => /^package/i.test(item.name));
    const pool = packages.length ? packages : cpu;
    let hottest = null;
    for (const item of pool) {
        if (item.tempC === null || item.tempC === undefined) continue;
        if (hottest === null || item.tempC > hottest) hottest = item.tempC;
    }
    return hottest;
}

// ---------------------------------------------------------------------------
// NVIDIA GPU (asynchronous nvidia-smi query)
// ---------------------------------------------------------------------------
function parseOptionalNumber(text) {
    if (text === null || text === undefined) return null;
    const trimmed = String(text).trim();
    if (!trimmed) return null;
    if (/n\/a|not supported|unknown|error|invalid/i.test(trimmed)) return null;
    const value = Number(trimmed);
    return isFinite(value) ? value : null;
}

function normalizeTemp(value) {
    if (value === null) return null;
    if (value < MIN_TEMP_C || value > MAX_TEMP_C) return null;
    return value;
}

function normalizePct(value) {
    if (value === null) return null;
    return clamp(value, 0, 100);
}

function nonNegative(value) {
    if (value === null || value < 0) return null;
    return value;
}

function shortGpuName(name) {
    let text = String(name || "").trim();
    text = text
        .replace(/^NVIDIA\s+/i, "")
        .replace(/^GeForce\s+/i, "")
        .replace(/\s+Laptop GPU$/i, "")
        .replace(/\s+GPU$/i, "");
    return text || "GPU";
}

function parseNvidiaCsv(text) {
    const rows = [];
    if (!text) return rows;

    const lines = String(text).split(/\r?\n/).filter(line => line.trim().length > 0);
    for (const line of lines) {
        const parts = line.split(",").map(part => part.trim());
        if (parts.length < 8) continue;

        const parsedIndex = parseInt(parts[0], 10);
        const index = isFinite(parsedIndex) ? parsedIndex : rows.length;
        const name = parts[1] || "NVIDIA GPU";

        const memUsed = nonNegative(parseOptionalNumber(parts[6]));
        const memTotal = nonNegative(parseOptionalNumber(parts[7]));

        rows.push({
            index: index,
            name: name,
            shortName: shortGpuName(name),
            tempC: normalizeTemp(parseOptionalNumber(parts[2])),
            memTempC: normalizeTemp(parseOptionalNumber(parts[3])),
            load: normalizePct(parseOptionalNumber(parts[4])),
            memUtil: normalizePct(parseOptionalNumber(parts[5])),
            memUsedMiB: memUsed,
            memTotalMiB: memTotal,
            memPct: (memUsed !== null && memTotal !== null && memTotal > 0)
                ? clamp((memUsed / memTotal) * 100, 0, 100)
                : null,
            powerW: nonNegative(parseOptionalNumber(parts[8])),
            powerLimitW: nonNegative(parseOptionalNumber(parts[9])),
            clockGfx: nonNegative(parseOptionalNumber(parts[10])),
            clockMem: nonNegative(parseOptionalNumber(parts[11])),
            fanPct: normalizePct(parseOptionalNumber(parts[12])),
        });
    }

    rows.sort((a, b) => a.index - b.index);
    return rows;
}

function findNvidiaRuntimeStatusPath(devicesPath, readFn, listFn) {
    const base = devicesPath || "/sys/bus/pci/devices";
    const read = readFn || readText;
    const list = listFn || listNames;
    const names = list(base).filter(name => /^[0-9a-fA-F:.]+$/.test(name)).sort(naturalCompare);
    for (const name of names) {
        const dir = base + "/" + name;
        const vendor = String(read(dir + "/vendor") || "").trim().toLowerCase();
        if (vendor !== "0x10de") continue;
        const cls = String(read(dir + "/class") || "").trim().toLowerCase();
        if (!cls.startsWith("0x03")) continue;
        const statusPath = dir + "/power/runtime_status";
        if (read(statusPath) !== null) return statusPath;
    }
    return null;
}

function GpuPoller(command, options) {
    this._busy = false;
    this._command = command || "nvidia-smi";
    this.options = options || {};
    this._read = this.options.read || readText;
    this._runtimeStatusPath = Object.prototype.hasOwnProperty.call(this.options, "runtimeStatusPath")
        ? this.options.runtimeStatusPath
        : undefined;
    this._proc = null;
    this._timeoutId = 0;
    this._cancelCurrent = null;
}

GpuPoller.prototype.runtimeState = function () {
    if (this._runtimeStatusPath === undefined)
        this._runtimeStatusPath = findNvidiaRuntimeStatusPath();
    if (!this._runtimeStatusPath) return "unknown";
    const raw = this._read(this._runtimeStatusPath);
    if (raw === null || raw === undefined || String(raw).trim() === "") return "unknown";
    const state = String(raw).trim().toLowerCase();
    if (state === "suspended" || state === "suspending") return "suspended";
    if (state === "active" || state === "resuming") return "active";
    return "unknown";
};

GpuPoller.prototype.poll = function (callback) {
    if (this._busy) return false;
    this._busy = true;

    const argv = (Array.isArray(this.options.argv) && this.options.argv.length)
        ? this.options.argv.slice()
        : [
            this._command,
            "--query-gpu=" + NVIDIA_FIELDS.join(","),
            "--format=csv,noheader,nounits",
        ];

    let proc;
    try {
        proc = Gio.Subprocess.new(
            argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
        );
    } catch (e) {
        this._busy = false;
        callback([], "unavailable");
        return false;
    }

    this._proc = proc;
    let finished = false;
    const done = (gpus, error) => {
        if (finished) return;
        finished = true;
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        this._proc = null;
        this._busy = false;
        this._cancelCurrent = null;
        callback(gpus, error);
    };
    this._cancelCurrent = () => {
        if (finished) return;
        finished = true;
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        const p = this._proc;
        this._proc = null;
        this._busy = false;
        this._cancelCurrent = null;
        if (p) {
            try {
                p.force_exit();
            } catch (e) {
                // Process already gone.
            }
        }
    };

    const timeoutMs = Math.max(50, Number(this.options.pollTimeoutMs) || 15000);
    this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
        this._timeoutId = 0;
        if (finished) return false;
        const p = this._proc;
        if (p) {
            try {
                p.force_exit();
            } catch (e) {
                // Process already gone.
            }
        }
        done([], "unavailable");
        return false;
    });

    proc.communicate_utf8_async(null, null, (p, res) => {
        if (finished) return;
        let gpus = [];
        let error = null;
        try {
            const [, stdout] = p.communicate_utf8_finish(res);
            if (p.get_if_exited() && p.get_exit_status() === 0) {
                gpus = parseNvidiaCsv(stdout);
                if (!gpus.length) error = "no-gpu";
            } else {
                error = "unavailable";
            }
        } catch (e) {
            gpus = [];
            error = "unavailable";
        }
        done(gpus, error);
    });
    return true;
};

GpuPoller.prototype.cancel = function () {
    if (this._cancelCurrent) {
        this._cancelCurrent();
        return;
    }
    if (this._timeoutId) {
        GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
    }
    this._proc = null;
    this._busy = false;
};

// ---------------------------------------------------------------------------
// Acer controls through Linuwu-Sense (thermal modes, fans, battery care)
// ---------------------------------------------------------------------------
const ACER_PROFILE_DEFS = [
    { id: "low-power", label: "Eco", rgb: [63, 185, 80], css: "#3fb950" },
    { id: "quiet", label: "Quiet", rgb: [57, 197, 207], css: "#39c5cf" },
    { id: "balanced", label: "Balanced", rgb: [88, 166, 255], css: "#58a6ff" },
    { id: "balanced-performance", label: "Performance", rgb: [240, 136, 62], css: "#f0883e" },
    { id: "performance", label: "Turbo", rgb: [248, 81, 73], css: "#f85149" },
];

const ACER_BASE_CANDIDATES = [
    "/sys/module/linuwu_sense/drivers/platform:acer-wmi/acer-wmi",
    "/sys/devices/platform/acer-wmi",
];

const FAN_MODES = ["auto", "max", "custom"];

function acerProfileInfo(id) {
    for (const profile of ACER_PROFILE_DEFS) {
        if (profile.id === id) return profile;
    }
    return null;
}

function acerProfileLabel(id) {
    const info = acerProfileInfo(id);
    return info ? info.label : (id || "");
}

function acerProfileIds() {
    return ACER_PROFILE_DEFS.map(profile => profile.id);
}

// On battery the Acer firmware only accepts Eco and Balanced.
function acerProfileAllowed(id, onAc) {
    if (onAc !== false) return true;
    return id === "low-power" || id === "balanced";
}

function parseFanSpeed(text) {
    if (text === null || text === undefined) return null;
    const match = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(String(text));
    if (!match) return null;
    return {
        cpu: clamp(parseInt(match[1], 10), 0, 100),
        gpu: clamp(parseInt(match[2], 10), 0, 100),
    };
}

function classifyFanMode(fanSpeed) {
    if (!fanSpeed) return null;
    if (fanSpeed.cpu === 0 && fanSpeed.gpu === 0) return "auto";
    if (fanSpeed.cpu === 100 && fanSpeed.gpu === 100) return "max";
    return "custom";
}

function pickAcerProfile(preferred, choices, batteryOnly) {
    const known = (choices || []).filter(id => acerProfileInfo(id) !== null);
    const isUsable = id => id &&
        known.indexOf(id) !== -1 &&
        (!batteryOnly || acerProfileAllowed(id, false));

    for (const id of preferred) {
        if (isUsable(id)) return id;
    }
    for (const profile of ACER_PROFILE_DEFS) {
        if (isUsable(profile.id)) return profile.id;
    }
    return null;
}

// Decide what to do when the AC/battery state settles. The caller supplies the
// previous stable power state (null on first sample), the stable current state,
// and remembered profiles. No writes happen here; the desklet applies `target`.
function acerPowerTransition(input) {
    const wasOnAc = input.wasOnAc === true ? true : (input.wasOnAc === false ? false : null);
    const onAc = input.onAc === true ? true : (input.onAc === false ? false : null);
    const current = input.currentProfile || null;
    const choices = input.choices || [];
    const lastAc = input.lastAcProfile || null;
    const lastBattery = input.lastBatteryProfile || null;

    const result = {
        target: null,
        reason: null,
        rememberAc: null,
        rememberBattery: null,
        forceWrite: false,
    };
    if (onAc === null || current === null) return result;

    const currentSupported = acerProfileInfo(current) !== null &&
        choices.indexOf(current) !== -1;
    if (!currentSupported) return result;

    if (wasOnAc === null) {
        // First stable sample after startup. On some EC-based Acer models the
        // kernel driver reports a cached default instead of reading the real
        // hardware mode after boot. Apply the remembered mode for the current
        // power source and force the write even when the reported mode already
        // matches, so hardware, kernel state, and the header badge agree.
        if (onAc === true) {
            const restore = pickAcerProfile([lastAc, "balanced"], choices, false);
            if (restore) {
                result.rememberAc = restore;
                result.target = restore;
                result.reason = "ac-initial";
                result.forceWrite = true;
            }
            return result;
        }

        const target = pickAcerProfile([lastBattery, "balanced", "low-power"], choices, true);
        if (!acerProfileAllowed(current, false)) result.rememberAc = current;
        if (target) {
            result.rememberBattery = target;
            result.target = target;
            result.reason = "battery-initial";
            result.forceWrite = true;
        }
        return result;
    }

    if (onAc === true) {
        if (wasOnAc === false) {
            const restore = pickAcerProfile([lastAc, "balanced"], choices, false);
            if (restore) {
                result.rememberAc = restore;
                if (restore !== current) {
                    result.target = restore;
                    result.reason = "ac-plugged";
                }
            }
        }
        return result;
    }

    // On battery. During normal operation a mode that is already battery-safe
    // is kept untouched; the remembered battery profile stays whatever the
    // user configured or picked.
    if (acerProfileAllowed(current, false)) return result;

    // Current mode is AC-only (Quiet / Performance / Turbo). Only react to an
    // AC -> battery transition, never retry on every steady-state tick.
    if (wasOnAc !== true) return result;

    result.rememberAc = current;
    const target = pickAcerProfile([lastBattery, "balanced", "low-power"], choices, true);
    if (target) {
        result.rememberBattery = target;
        if (target !== current) {
            result.target = target;
            result.reason = "ac-unplugged";
        }
    }
    return result;
}

function friendlyWriteError(stderr) {
    const text = String(stderr || "");
    if (/permission denied/i.test(text)) return "Permission denied — check linuwu_sense group access";
    if (/read-only file system/i.test(text)) return "Read-only file system";
    if (/no such file or directory/i.test(text)) return "Control is unavailable";
    if (/invalid argument/i.test(text)) return "Invalid value";
    if (/not supported/i.test(text)) return "Operation not supported by firmware";
    const line = text.trim().split(/\r?\n/).pop() || "";
    const match = /:\s*([^:]+)$/.exec(line);
    return (match ? match[1] : line) || "Write failed";
}

// Direct file replacement (Gio.File.replace) does not work on sysfs/procfs,
// so writes go through a tiny POSIX shell redirection with the value passed as
// a separate argument (never interpolated into the shell program).
function writeSysfs(path, text) {
    if (!path) return { ok: false, error: "Control is unavailable" };
    const value = String(text).replace(/[\r\n]/g, "");
    const argv = [
        "/bin/sh",
        "-c",
        "printf '%s\\n' \"$1\" > \"$2\"",
        "cinitro-write",
        value,
        path,
    ];
    try {
        const result = GLib.spawn_sync(null, argv, null, GLib.SpawnFlags.DEFAULT, null);
        if (!result[0]) return { ok: false, error: "Could not start write helper" };
        if (result[3] !== 0) {
            const stderr = result[2] ? ByteArray.toString(result[2]) : "";
            return { ok: false, error: friendlyWriteError(stderr) };
        }
        return { ok: true };
    } catch (e) {
        return { ok: false, error: String(e.message || e) };
    }
}

const DEFAULT_ACER_IO = {
    read: function (path) { return readText(path); },
    write: function (path, text) { return writeSysfs(path, text); },
    exists: function (path) {
        try {
            return GLib.file_test(path, GLib.FileTest.EXISTS);
        } catch (e) {
            return false;
        }
    },
    list: function (path) { return listNames(path); },
};

function AcerProvider(io, options) {
    this.io = io || DEFAULT_ACER_IO;
    this.options = Object.assign({
        platformProfile: "/sys/firmware/acpi/platform_profile",
        platformProfileChoices: "/sys/firmware/acpi/platform_profile_choices",
        acerBases: ACER_BASE_CANDIDATES,
        hwmonPath: HWMON_PATH,
        powerSupplyPath: "/sys/class/power_supply",
    }, options || {});
    this._controlDir = null;
    this._power = null;
    this._fanHwmonDir = null;
    this._fanHwmonCheckedAt = 0;
}

AcerProvider.prototype._read = function (path) {
    if (!path) return null;
    const value = this.io.read(path);
    if (value === null || value === undefined) return null;
    return String(value).trim();
};

AcerProvider.prototype._readInt = function (path) {
    const text = this._read(path);
    if (text === null || text === "") return null;
    const value = parseInt(text, 10);
    return isFinite(value) ? value : null;
};

AcerProvider.prototype._readBool = function (path) {
    const value = this._readInt(path);
    return value === null ? null : value !== 0;
};

AcerProvider.prototype._discoverControlDir = function () {
    if (this._controlDir && this.io.exists(this._controlDir)) return this._controlDir;
    this._controlDir = null;
    const bases = this.options.acerBases || [];
    for (const base of bases) {
        for (const name of ["nitro_sense", "predator_sense"]) {
            const dir = base + "/" + name;
            if (this.io.exists(dir)) {
                this._controlDir = dir;
                return dir;
            }
        }
    }
    return null;
};

AcerProvider.prototype._discoverPower = function () {
    if (this._power) return this._power;

    let acOnline = this.options.acOnline || null;
    let batteryCapacity = this.options.batteryCapacity || null;
    let batteryStatus = this.options.batteryStatus || null;

    if (this.options.powerSupplyPath && (!acOnline || !batteryCapacity)) {
        const names = this.io.list(this.options.powerSupplyPath);
        for (const name of names) {
            const dir = this.options.powerSupplyPath + "/" + name;
            const type = this._read(dir + "/type");
            if (!acOnline && type === "Mains") acOnline = dir + "/online";
            if (!batteryCapacity && type === "Battery") {
                batteryCapacity = dir + "/capacity";
                batteryStatus = dir + "/status";
            }
        }
    }

    this._power = {
        acOnline: acOnline,
        batteryCapacity: batteryCapacity,
        batteryStatus: batteryStatus,
    };
    return this._power;
};

AcerProvider.prototype._findFanHwmonDir = function () {
    const hwmonPath = this.options.hwmonPath;
    if (!hwmonPath) return null;
    if (this._fanHwmonDir && this.io.exists(this._fanHwmonDir))
        return this._fanHwmonDir;

    const now = Date.now();
    if (!this._fanHwmonDir && this._fanHwmonCheckedAt &&
        now - this._fanHwmonCheckedAt < 10000) {
        return null;
    }

    this._fanHwmonDir = null;
    this._fanHwmonCheckedAt = now;
    const names = this.io.list(hwmonPath)
        .filter(name => /^hwmon\d+$/.test(name))
        .sort(naturalCompare);

    let fallback = null;
    for (const name of names) {
        const dir = hwmonPath + "/" + name;
        const fan1 = this._readInt(dir + "/fan1_input");
        const fan2 = this._readInt(dir + "/fan2_input");
        if (fan1 === null && fan2 === null) continue;

        const chip = this._read(dir + "/name") || "";
        if (/acer|linuwu/i.test(chip)) {
            this._fanHwmonDir = dir;
            return dir;
        }
        if (!fallback) fallback = dir;
    }
    this._fanHwmonDir = fallback;
    return fallback;
};

AcerProvider.prototype._readFanRpm = function () {
    const dir = this._findFanHwmonDir();
    if (!dir) return [null, null];
    return [this._readInt(dir + "/fan1_input"), this._readInt(dir + "/fan2_input")];
};

AcerProvider.prototype.readState = function (includeControls, includeFan) {
    const full = includeControls !== false;
    const fan = full || includeFan === true;
    const choicesText = this._read(this.options.platformProfileChoices);
    const choices = choicesText ? choicesText.split(/\s+/).filter(Boolean) : [];

    let profile = this._read(this.options.platformProfile);
    if (profile) profile = profile.split(/\s+/)[0] || null;

    const power = this._discoverPower();
    const acValue = power.acOnline ? this._readInt(power.acOnline) : null;
    const onAc = acValue === null ? null : acValue > 0;
    let batteryPct = null;
    let batteryStatus = null;
    if (full) {
        const rawPct = power.batteryCapacity ? this._readInt(power.batteryCapacity) : null;
        batteryPct = rawPct === null ? null : clamp(rawPct, 0, 100);
        batteryStatus = power.batteryStatus ? this._read(power.batteryStatus) : null;
    }

    const controlDir = this._discoverControlDir();
    let fanSpeed = null;
    let batteryLimiter = null;
    let backlightTimeout = null;
    if (full && controlDir) {
        fanSpeed = parseFanSpeed(this._read(controlDir + "/fan_speed"));
        batteryLimiter = this._readBool(controlDir + "/battery_limiter");
        backlightTimeout = this._readBool(controlDir + "/backlight_timeout");
    }

    const fanRpm = fan ? this._readFanRpm() : [null, null];
    const hasKnownProfile = choices.some(id => acerProfileInfo(id) !== null);
    let hasControl = false;
    if (controlDir) {
        for (const file of ["fan_speed", "battery_limiter", "backlight_timeout"]) {
            if (this.io.exists(controlDir + "/" + file)) {
                hasControl = true;
                break;
            }
        }
    }
    const hasFan = !!this._findFanHwmonDir();
    const available = !!(hasKnownProfile || hasControl || hasFan);

    return {
        available: available,
        controlDir: controlDir,
        profile: profile,
        profileChoices: choices,
        onAc: onAc,
        batteryPct: batteryPct,
        batteryStatus: batteryStatus,
        fanSpeed: fanSpeed,
        fanMode: classifyFanMode(fanSpeed),
        fanRpm: fanRpm,
        batteryLimiter: batteryLimiter,
        backlightTimeout: backlightTimeout,
    };
};

AcerProvider.prototype.setProfile = function (profileId) {
    const info = acerProfileInfo(profileId);
    if (!info) return { ok: false, error: "Unknown thermal mode" };

    const state = this.readState();
    if (state.profileChoices.indexOf(profileId) === -1)
        return { ok: false, error: "Mode not supported by this laptop" };
    if (!acerProfileAllowed(profileId, state.onAc))
        return { ok: false, error: "Plug in AC power to use " + info.label };

    return this._writeControl(this.options.platformProfile, profileId);
};

AcerProvider.prototype.setFanMode = function (mode, cpuDuty, gpuDuty) {
    const controlDir = this._discoverControlDir();
    if (!controlDir) return { ok: false, error: "Fan control is unavailable" };

    let value = null;
    if (mode === "auto") {
        value = "0,0";
    } else if (mode === "max") {
        value = "100,100";
    } else if (mode === "custom") {
        const cpu = Number(cpuDuty);
        const gpu = Number(gpuDuty);
        const valid = isFinite(cpu) && isFinite(gpu) &&
            Math.floor(cpu) === cpu && Math.floor(gpu) === gpu &&
            cpu >= 1 && cpu <= 100 && gpu >= 1 && gpu <= 100;
        if (!valid) return { ok: false, error: "Fan duty must be between 1 and 100%" };
        value = cpu + "," + gpu;
    } else {
        return { ok: false, error: "Unknown fan mode" };
    }

    return this._writeControl(controlDir + "/fan_speed", value);
};

AcerProvider.prototype._writeBoolControl = function (file, enabled, label) {
    const controlDir = this._discoverControlDir();
    if (!controlDir) return { ok: false, error: label + " is unavailable" };
    const path = controlDir + "/" + file;
    if (!this.io.exists(path)) return { ok: false, error: label + " is unavailable" };
    return this.io.write(path, enabled ? "1" : "0");
};

AcerProvider.prototype.setBatteryLimiter = function (enabled) {
    return this._writeBoolControl("battery_limiter", !!enabled, "Battery limiter");
};

AcerProvider.prototype.setBacklightTimeout = function (enabled) {
    return this._writeBoolControl("backlight_timeout", !!enabled, "Backlight timeout");
};

AcerProvider.prototype._writeControl = function (path, value) {
    if (!path) return { ok: false, error: "Control is unavailable" };
    return this.io.write(path, String(value));
};

// ---------------------------------------------------------------------------
// Collector facade and formatting helpers
// ---------------------------------------------------------------------------
function TelemetryCollector() {
    this.cpu = new CpuSampler();
    this.cpuModel = parseCpuModel(readText("/proc/cpuinfo") || "");
    this.freq = new CpuFrequencySampler();
    this.sensors = new SensorSampler();
    this.gpuPoller = new GpuPoller();
    this.acer = new AcerProvider();
    this.power = new PowerSampler();
}

TelemetryCollector.prototype.snapshot = function (options) {
    const opts = options || {};
    const fullSensors = opts.fullSensors !== false;
    const includeFreq = opts.includeFreq !== false;
    const includeControls = opts.includeControls !== false;
    const includeFan = opts.includeFan === true;
    return {
        timestamp: Date.now(),
        cpuModel: this.cpuModel,
        cpu: this.cpu.sample(),
        freqGhz: includeFreq ? this.freq.sample() : null,
        memory: collectMemory(),
        power: this.power.sample(),
        sensors: fullSensors ? this.sensors.sample() : this.sensors.sampleCpu(),
        acer: this.acer.readState(includeControls, includeFan),
    };
};

TelemetryCollector.prototype.pollGpu = function (callback) {
    return this.gpuPoller.poll(callback);
};

TelemetryCollector.prototype.gpuRuntimeState = function () {
    return this.gpuPoller.runtimeState();
};

TelemetryCollector.prototype.destroy = function () {
    this.gpuPoller.cancel();
};

function cToF(celsius) {
    return celsius * 9 / 5 + 32;
}

function formatTemperature(celsius, unit) {
    if (celsius === null || celsius === undefined || !isFinite(celsius)) return "—";
    if (unit === "fahrenheit") return Math.round(cToF(celsius)) + "°F";
    return Math.round(celsius) + "°C";
}

// Thresholds are always evaluated in Celsius.
function temperatureColor(celsius) {
    if (celsius === null || celsius === undefined || !isFinite(celsius)) return "#8b949e";
    if (celsius >= 85) return "#f85149";
    if (celsius >= 75) return "#f0883e";
    if (celsius >= 60) return "#d29922";
    return "#3fb950";
}

function formatPercent(value, decimals) {
    if (value === null || value === undefined || !isFinite(value)) return "—%";
    return value.toFixed(decimals || 0) + "%";
}

// MiB -> GiB number string, without the unit. Small non-zero values keep two
// decimals so idle VRAM usage (e.g. 11 MiB) is not flattened to 0.0.
function formatGB(mib) {
    if (mib === null || mib === undefined || !isFinite(mib)) return "—";
    const gib = mib / 1024;
    if (gib > 0 && gib < 0.1) return gib.toFixed(2);
    return gib.toFixed(1);
}

function formatWatts(watts) {
    if (watts === null || watts === undefined || !isFinite(watts)) return "— W";
    return watts.toFixed(1) + " W";
}
