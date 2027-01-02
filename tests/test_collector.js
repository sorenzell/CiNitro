#!/usr/bin/env cjs
// test_collector.js — unit/integration checks for the CiNitro collector.
// Run from the repository root:  cjs tests/test_collector.js

const GLib = imports.gi.GLib;
const System = imports.system;

const scriptPath = imports.system.programInvocationName || "tests/test_collector.js";
const scriptAbs = GLib.canonicalize_filename(scriptPath, GLib.get_current_dir());
const projectDir = GLib.path_get_dirname(GLib.path_get_dirname(scriptAbs));
const deskletDir = GLib.build_filenamev([projectDir, "cinitro@sorenzell"]);
imports.searchPath.unshift(deskletDir);
const C = imports.collector;

let passed = 0;
let failed = 0;

function check(condition, message) {
    if (condition) {
        passed++;
    } else {
        failed++;
        printerr("FAIL: " + message);
    }
}

function checkEqual(actual, expected, message) {
    check(actual === expected, message + " (expected " + JSON.stringify(expected) +
          ", got " + JSON.stringify(actual) + ")");
}

function checkClose(actual, expected, epsilon, message) {
    check(actual !== null && actual !== undefined && Math.abs(actual - expected) <= epsilon,
          message + " (expected " + expected + " ± " + epsilon + ", got " + actual + ")");
}

function section(name) {
    print("\n[" + name + "]");
}

// ---------------------------------------------------------------------------
section("CPU load");
// ---------------------------------------------------------------------------
const baseStat = [
    "cpu  100 0 50 1000 50 0 0 0 0 0",
    "cpu0 50 0 25 500 25 0 0 0 0 0",
    "cpu1 50 0 25 500 25 0 0 0 0 0",
].join("\n");

const nextStat = [
    "cpu  160 0 62 1080 50 8 0 0 0 0",
    "cpu0 80 0 30 560 25 5 0 0 0 0",
    "cpu1 80 0 32 520 25 3 0 0 0 0",
].join("\n");

const statQueue = [baseStat, nextStat, nextStat];
const sampler = new C.CpuSampler(() => statQueue.shift());

const first = sampler.sample();
checkClose(first.overall, 50, 0.001, "aggregate CPU load over delta");
checkEqual(first.threads.length, 2, "two logical CPUs reported");
checkEqual(first.threads[0].index, 0, "thread 0 index");
checkEqual(first.threads[1].index, 1, "thread 1 index");
checkClose(first.threads[0].load, 40, 0.001, "cpu0 load");
checkClose(first.threads[1].load, 66.6667, 0.001, "cpu1 load");

const unchanged = sampler.sample();
checkEqual(unchanged.overall, null, "zero delta yields null load");
checkEqual(unchanged.threads[0].load, null, "zero delta per-thread yields null load");

const parsed = C.parseProcStat("cpu  1 2 3 4 5 6 7 8 9 10\nintr 123\n");
checkEqual(parsed.cpu.total, 36, "guest times excluded from CPU total");
checkEqual(parsed.cpu.idle, 9, "idle includes iowait");

checkEqual(C.parseCpuModel("model name\t: 13th Gen Intel(R) Core(TM) i7-13620H\n"),
           "i7-13620H", "Intel model shortened");
checkEqual(C.parseCpuModel("model name\t: AMD Ryzen 7 5800H with Radeon Graphics\n"),
           "Ryzen 7 5800H", "AMD model shortened");
checkEqual(C.parseCpuModel(""), "CPU", "missing CPU model fallback");

// ---------------------------------------------------------------------------
section("Memory");
// ---------------------------------------------------------------------------
const memInfo = C.parseMeminfo([
    "MemTotal:       16777216 kB",
    "MemFree:         2097152 kB",
    "MemAvailable:    4194304 kB",
    "Buffers:         1048576 kB",
    "Cached:          5242880 kB",
    "SwapTotal:       2097152 kB",
    "SwapFree:        1048576 kB",
].join("\n"));
const mem = C.memoryFromInfo(memInfo);
checkClose(mem.totalMiB, 16384, 0.001, "total memory");
checkClose(mem.usedMiB, 12288, 0.001, "used memory = total - available");
checkClose(mem.availableMiB, 4096, 0.001, "available memory");
checkClose(mem.pct, 75, 0.001, "memory percent");
checkClose(mem.swapTotalMiB, 2048, 0.001, "swap total");
checkClose(mem.swapUsedMiB, 1024, 0.001, "swap used");
checkClose(mem.swapPct, 50, 0.001, "swap percent");

// Older kernels without MemAvailable.
const fallbackInfo = C.parseMeminfo([
    "MemTotal:       16777216 kB",
    "MemFree:         2097152 kB",
    "Buffers:         1048576 kB",
    "Cached:          5242880 kB",
    "SReclaimable:    1048576 kB",
    "Shmem:           1048576 kB",
    "SwapTotal:              0 kB",
    "SwapFree:               0 kB",
].join("\n"));
const fallbackMem = C.memoryFromInfo(fallbackInfo);
checkClose(fallbackMem.availableMiB, 8192, 0.001, "MemAvailable fallback formula");
checkClose(fallbackMem.pct, 50, 0.001, "fallback memory percent");
checkEqual(fallbackMem.swapPct, null, "no swap yields null swap percent");

// ---------------------------------------------------------------------------
section("Power consumption (RAPL)");
// ---------------------------------------------------------------------------
function makePowerIo(initial) {
    const files = Object.assign({}, initial);
    return {
        files: files,
        io: {
            read(path) {
                return Object.prototype.hasOwnProperty.call(files, path) ? files[path] : null;
            },
            list(path) {
                const prefix = path.endsWith("/") ? path : path + "/";
                const names = new Set();
                for (const key of Object.keys(files)) {
                    if (!key.startsWith(prefix)) continue;
                    const rest = key.slice(prefix.length);
                    const name = rest.split("/")[0];
                    if (name) names.add(name);
                }
                return Array.from(names);
            },
        },
    };
}

const powerFake = makePowerIo({
    "/fake/powercap/intel-rapl:0/name": "package-0\n",
    "/fake/powercap/intel-rapl:0/energy_uj": "1000000\n",
    "/fake/powercap/intel-rapl:0/max_energy_range_uj": "100000000\n",
    "/fake/powercap/intel-rapl:1/name": "psys\n",
    "/fake/powercap/intel-rapl:1/energy_uj": "5000000\n",
    "/fake/powercap/intel-rapl:1/max_energy_range_uj": "100000000\n",
    "/fake/powercap/intel-rapl:0:0/name": "core\n",
    "/fake/powercap/intel-rapl:0:0/energy_uj": "999999999\n",
});
const powerSampler = new C.PowerSampler(powerFake.io, { powercapPath: "/fake/powercap" });
let power = powerSampler.sample(1000);
checkEqual(power.cpuPackageW, null, "first RAPL sample is a baseline");
checkEqual(power.platformW, null, "first RAPL platform sample is a baseline");

powerFake.files["/fake/powercap/intel-rapl:0/energy_uj"] = "13000000\n";
powerFake.files["/fake/powercap/intel-rapl:1/energy_uj"] = "30000000\n";
power = powerSampler.sample(2000);
checkClose(power.cpuPackageW, 12, 0.001, "CPU package watts from energy delta");
checkClose(power.platformW, 25, 0.001, "platform (psys) watts from energy delta");

powerFake.files["/fake/powercap/intel-rapl:0/energy_uj"] = "43000000\n";
powerFake.files["/fake/powercap/intel-rapl:1/energy_uj"] = "70000000\n";
power = powerSampler.sample(4000);
checkClose(power.cpuPackageW, 15, 0.001, "CPU package watts over two seconds");
checkClose(power.platformW, 20, 0.001, "platform watts over two seconds");

// Counter wraparound.
const wrapFake = makePowerIo({
    "/fake/powercap/intel-rapl:0/name": "package-0\n",
    "/fake/powercap/intel-rapl:0/energy_uj": "99000000\n",
    "/fake/powercap/intel-rapl:0/max_energy_range_uj": "100000000\n",
});
const wrapSampler = new C.PowerSampler(wrapFake.io, { powercapPath: "/fake/powercap" });
wrapSampler.sample(1000);
wrapFake.files["/fake/powercap/intel-rapl:0/energy_uj"] = "4000000\n";
power = wrapSampler.sample(2000);
checkClose(power.cpuPackageW, 5, 0.001, "RAPL counter wraparound handled");
checkEqual(power.platformW, null, "missing psys yields null platform power");

const emptyPower = new C.PowerSampler(makePowerIo({}).io, { powercapPath: "/fake/powercap" });
power = emptyPower.sample(1000);
checkEqual(power.cpuPackageW, null, "missing powercap yields null CPU power");
checkEqual(power.platformW, null, "missing powercap yields null platform power");

checkEqual(C.formatWatts(12.34), "12.3 W", "format watts decimal");
checkEqual(C.formatWatts(null), "— W", "format missing watts");
checkEqual(C.formatWatts(0), "0.0 W", "format zero watts");

// ---------------------------------------------------------------------------
section("Formatting and thresholds");
// ---------------------------------------------------------------------------
checkEqual(C.formatTemperature(62.4, "celsius"), "62°C", "round Celsius");
checkEqual(C.formatTemperature(36.7, "fahrenheit"), "98°F", "convert Celsius to Fahrenheit");
checkEqual(C.formatTemperature(100, "fahrenheit"), "212°F", "boiling point in Fahrenheit");
checkEqual(C.formatTemperature(null, "celsius"), "—", "missing temperature");
checkEqual(C.formatPercent(7.84, 1), "7.8%", "percent one decimal");
checkEqual(C.formatPercent(42.6, 0), "43%", "percent rounded");
checkEqual(C.formatPercent(null, 1), "—%", "missing percent");
checkEqual(C.formatPercent(0.18, 1), "0.2%", "tiny VRAM percent uses one decimal");
checkEqual(C.formatGB(2458), "2.4", "MiB to GiB formatting");
checkEqual(C.formatGB(31794), "31.0", "31 GiB formatting");
checkEqual(C.formatGB(6144), "6.0", "VRAM formatting");
checkEqual(C.formatGB(11), "0.01", "tiny non-zero VRAM keeps two decimals");
checkEqual(C.formatGB(0), "0.0", "zero VRAM keeps one decimal");
checkEqual(C.formatGB(null), "—", "missing GB");

checkEqual(C.temperatureColor(59.9), "#3fb950", "cool temp colour");
checkEqual(C.temperatureColor(60), "#d29922", "warm temp colour");
checkEqual(C.temperatureColor(75), "#f0883e", "hot temp colour");
checkEqual(C.temperatureColor(85), "#f85149", "critical temp colour");
checkEqual(C.temperatureColor(null), "#8b949e", "missing temp colour");

// ---------------------------------------------------------------------------
section("NVIDIA CSV parser");
// ---------------------------------------------------------------------------
const csv = [
    "0, NVIDIA GeForce RTX 3050 6GB Laptop GPU, 36.78, N/A, 17, N/A, 1536, 6144, 5.02, [N/A], 210, 405, [N/A]",
    "1, NVIDIA GeForce RTX 4090, 55, 70, 99, 42, 20480, 24564, 320.5, 450, 2520, 10501, 45",
].join("\n");
const gpus = C.parseNvidiaCsv(csv);
checkEqual(gpus.length, 2, "two GPUs parsed");
checkEqual(gpus[0].index, 0, "GPU 0 index");
checkEqual(gpus[0].shortName, "RTX 3050 6GB", "laptop GPU name shortened");
checkClose(gpus[0].tempC, 36.78, 0.001, "GPU temperature");
checkEqual(gpus[0].memTempC, null, "N/A memory temperature is null");
checkEqual(gpus[0].load, 17, "GPU load");
checkEqual(gpus[0].memUtil, null, "N/A memory utilization is null");
checkClose(gpus[0].memPct, 25, 0.001, "VRAM percentage");
checkClose(gpus[0].powerW, 5.02, 0.001, "GPU power draw");
checkEqual(gpus[0].powerLimitW, null, "N/A power limit is null");
checkEqual(gpus[0].clockGfx, 210, "graphics clock");
checkEqual(gpus[0].clockMem, 405, "memory clock");
checkEqual(gpus[0].fanPct, null, "N/A fan speed is null");

checkEqual(gpus[1].shortName, "RTX 4090", "desktop GPU name shortened");
checkClose(gpus[1].memPct, 83.3737, 0.01, "second GPU VRAM percentage");
checkEqual(gpus[1].powerLimitW, 450, "second GPU power limit");
checkEqual(gpus[1].fanPct, 45, "second GPU fan speed");

checkEqual(C.parseNvidiaCsv("").length, 0, "empty GPU output");
checkEqual(C.parseNvidiaCsv("NVIDIA-SMI has failed\n").length, 0, "error text ignored");

function runPoller(poller) {
    const loop = GLib.MainLoop.new(null, false);
    let done = false;
    let result = null;
    let timeoutId = 0;
    const finish = (gpus, error) => {
        done = true;
        result = { gpus: gpus, error: error };
        if (timeoutId) {
            GLib.source_remove(timeoutId);
            timeoutId = 0;
        }
        loop.quit();
    };
    timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
        timeoutId = 0;
        if (!done) {
            done = true;
            result = { gpus: [], error: "timeout" };
        }
        loop.quit();
        return false;
    });
    poller.poll(finish);
    if (!done) loop.run();
    return result;
}

const missingGpu = runPoller(new C.GpuPoller("/nonexistent/nvidia-smi-utw-test"));
checkEqual(missingGpu.gpus.length, 0, "missing nvidia-smi returns no GPUs");
checkEqual(missingGpu.error, "unavailable", "missing nvidia-smi reported as unavailable");

const emptyGpu = runPoller(new C.GpuPoller("/bin/true"));
checkEqual(emptyGpu.gpus.length, 0, "empty nvidia-smi output returns no GPUs");
checkEqual(emptyGpu.error, "no-gpu", "empty nvidia-smi output reported as no-gpu");

const slowGpu = runPoller(new C.GpuPoller("/bin/true", {
    argv: ["/bin/sleep", "2"],
    pollTimeoutMs: 150,
}));
checkEqual(slowGpu.gpus.length, 0, "hung nvidia-smi returns no GPUs");
checkEqual(slowGpu.error, "unavailable", "hung nvidia-smi times out as unavailable");

const liveGpu = runPoller(new C.GpuPoller());
if (liveGpu.gpus.length) {
    print("  nvidia-smi: " + liveGpu.gpus[0].shortName + ", " +
          C.formatTemperature(liveGpu.gpus[0].tempC, "celsius") + ", load " +
          C.formatPercent(liveGpu.gpus[0].load, 0) + ", VRAM " +
          C.formatGB(liveGpu.gpus[0].memUsedMiB) + " / " +
          C.formatGB(liveGpu.gpus[0].memTotalMiB) + " GB");
} else {
    print("  nvidia-smi unavailable on this system (" + liveGpu.error + "), skipped");
}

// ---------------------------------------------------------------------------
section("GPU runtime power state");
// ---------------------------------------------------------------------------
const fakePciFiles = {
    "/fake/pci/0000:00:02.0/vendor": "0x8086\n",
    "/fake/pci/0000:00:02.0/class": "0x030000\n",
    "/fake/pci/0000:00:02.0/power/runtime_status": "active\n",
    "/fake/pci/0000:01:00.0/vendor": "0x10de\n",
    "/fake/pci/0000:01:00.0/class": "0x030000\n",
    "/fake/pci/0000:01:00.0/power/runtime_status": "suspended\n",
    "/fake/pci/0000:01:00.1/vendor": "0x10de\n",
    "/fake/pci/0000:01:00.1/class": "0x040300\n",
};
const fakePciRead = path => Object.prototype.hasOwnProperty.call(fakePciFiles, path)
    ? fakePciFiles[path] : null;
const fakePciList = path => path === "/fake/pci"
    ? ["0000:00:02.0", "0000:01:00.0", "0000:01:00.1"] : [];
checkEqual(
    C.findNvidiaRuntimeStatusPath("/fake/pci", fakePciRead, fakePciList),
    "/fake/pci/0000:01:00.0/power/runtime_status",
    "runtime-status discovery picks the NVIDIA display function"
);
const suspendedStatePoller = new C.GpuPoller("/bin/true", {
    runtimeStatusPath: "/fake/status",
    read: () => "suspended\n",
});
checkEqual(suspendedStatePoller.runtimeState(), "suspended", "suspended dGPU state detected");
const activeStatePoller = new C.GpuPoller("/bin/true", {
    runtimeStatusPath: "/fake/status",
    read: () => "active\n",
});
checkEqual(activeStatePoller.runtimeState(), "active", "active dGPU state detected");
const resumingStatePoller = new C.GpuPoller("/bin/true", {
    runtimeStatusPath: "/fake/status",
    read: () => "resuming\n",
});
checkEqual(resumingStatePoller.runtimeState(), "active", "resuming dGPU treated as active");
const unknownStatePoller = new C.GpuPoller("/bin/true", {
    runtimeStatusPath: null,
});
checkEqual(unknownStatePoller.runtimeState(), "unknown", "missing runtime status is unknown");

// ---------------------------------------------------------------------------
section("Sensor selection");
// ---------------------------------------------------------------------------
const syntheticSensors = [
    { group: "CPU", name: "Core 0", tempC: 91 },
    { group: "CPU", name: "Package id 0", tempC: 84 },
    { group: "CPU", name: "Core 4", tempC: 72 },
    { group: "NVMe", name: "Composite", tempC: 40 },
];
checkEqual(C.pickCpuTemp(syntheticSensors), 84, "package sensor preferred over hotter core");
checkEqual(C.pickCpuTemp(syntheticSensors.slice(0, 1).concat(syntheticSensors.slice(2))), 91,
           "hottest CPU sensor when no package sensor exists");
checkEqual(C.pickCpuTemp([{ group: "NVMe", name: "Composite", tempC: 40 }]), null,
           "no CPU sensors yields null");
checkEqual(C.pickCpuTemp([]), null, "empty sensors yields null");

// ---------------------------------------------------------------------------
section("Acer profile helpers");
// ---------------------------------------------------------------------------
checkEqual(C.acerProfileLabel("low-power"), "Eco", "Eco label");
checkEqual(C.acerProfileLabel("quiet"), "Quiet", "Quiet label");
checkEqual(C.acerProfileLabel("balanced"), "Balanced", "Balanced label");
checkEqual(C.acerProfileLabel("balanced-performance"), "Performance", "Performance label");
checkEqual(C.acerProfileLabel("performance"), "Turbo", "Turbo label");
checkEqual(C.acerProfileLabel("mystery"), "mystery", "unknown profile label fallback");
checkEqual(C.acerProfileIds().join(","), "low-power,quiet,balanced,balanced-performance,performance",
           "thermal profile cycle order");

check(C.acerProfileAllowed("low-power", false), "Eco allowed on battery");
check(C.acerProfileAllowed("balanced", false), "Balanced allowed on battery");
check(!C.acerProfileAllowed("quiet", false), "Quiet blocked on battery");
check(!C.acerProfileAllowed("balanced-performance", false), "Performance blocked on battery");
check(!C.acerProfileAllowed("performance", false), "Turbo blocked on battery");
check(C.acerProfileAllowed("performance", true), "Turbo allowed on AC");
check(C.acerProfileAllowed("performance", null), "unknown AC state does not block");

const fanAuto = C.parseFanSpeed("0,0\n");
checkEqual(C.classifyFanMode(fanAuto), "auto", "0,0 classifies as auto");
checkEqual(C.classifyFanMode(C.parseFanSpeed("100,100")), "max", "100,100 classifies as max");
const fanCustom = C.parseFanSpeed("45, 60");
checkEqual(fanCustom.cpu, 45, "custom CPU fan duty parsed");
checkEqual(fanCustom.gpu, 60, "custom GPU fan duty parsed");
checkEqual(C.classifyFanMode(fanCustom), "custom", "mixed duties classify as custom");
checkEqual(C.classifyFanMode(C.parseFanSpeed("0,50")), "custom", "single-fan custom duty is custom");
checkEqual(C.parseFanSpeed("garbage"), null, "invalid fan speed is null");
checkEqual(C.parseFanSpeed("50"), null, "single-value fan speed is null");
checkEqual(C.classifyFanMode(null), null, "missing fan speed has no mode");

// ---------------------------------------------------------------------------
section("Acer power-source transitions");
// ---------------------------------------------------------------------------
const choices4 = ["low-power", "quiet", "balanced", "balanced-performance"];
const choices5 = choices4.concat(["performance"]);
let trans;

// First stable sample after boot restores the remembered profile for the
// current power source and forces the write to sync kernel/hardware state.
trans = C.acerPowerTransition({
    wasOnAc: null, onAc: true, currentProfile: "balanced",
    choices: choices4, lastAcProfile: "quiet", lastBatteryProfile: "low-power",
});
checkEqual(trans.target, "quiet", "initial AC restores remembered AC profile");
checkEqual(trans.reason, "ac-initial", "initial AC reason");
checkEqual(trans.rememberAc, "quiet", "initial AC keeps remembered AC profile");
checkEqual(trans.rememberBattery, null, "initial AC leaves battery memory alone");
checkEqual(trans.forceWrite, true, "initial AC forces driver sync write");

trans = C.acerPowerTransition({
    wasOnAc: null, onAc: true, currentProfile: "quiet", choices: choices4,
});
checkEqual(trans.target, "balanced", "initial AC without memory restores default Balanced");
checkEqual(trans.rememberAc, "balanced", "initial AC default is remembered");
checkEqual(trans.forceWrite, true, "initial AC default syncs driver state");

// First stable sample on battery.
trans = C.acerPowerTransition({
    wasOnAc: null, onAc: false, currentProfile: "balanced", choices: choices4,
    lastAcProfile: "quiet", lastBatteryProfile: "low-power",
});
checkEqual(trans.target, "low-power", "initial battery restores remembered battery mode");
checkEqual(trans.reason, "battery-initial", "initial battery reason");
checkEqual(trans.rememberAc, null, "initial battery-safe mode does not overwrite AC memory");
checkEqual(trans.rememberBattery, "low-power", "initial battery remembers configured battery mode");
checkEqual(trans.forceWrite, true, "initial battery forces driver sync write");

trans = C.acerPowerTransition({
    wasOnAc: null, onAc: false, currentProfile: "low-power", choices: choices4,
    lastAcProfile: "quiet", lastBatteryProfile: "low-power",
});
checkEqual(trans.target, "low-power", "initial battery still syncs when reported mode matches");
checkEqual(trans.forceWrite, true, "matching initial battery mode is force-written");

trans = C.acerPowerTransition({
    wasOnAc: null, onAc: false, currentProfile: "quiet", choices: choices4,
    lastAcProfile: "quiet", lastBatteryProfile: "low-power",
});
checkEqual(trans.target, "low-power", "stale Quiet on battery switches to remembered battery mode");
checkEqual(trans.reason, "battery-initial", "stale startup profile reason");
checkEqual(trans.rememberAc, "quiet", "stale Quiet is remembered for AC return");
checkEqual(trans.rememberBattery, "low-power", "remembered battery target kept");
checkEqual(trans.forceWrite, true, "stale startup profile syncs driver state");

trans = C.acerPowerTransition({
    wasOnAc: null, onAc: false, currentProfile: "quiet", choices: choices4,
    lastBatteryProfile: "bogus",
});
checkEqual(trans.target, "balanced", "invalid remembered battery mode falls back to Balanced");
checkEqual(trans.rememberBattery, "balanced", "fallback battery mode is normalized");
checkEqual(trans.forceWrite, true, "fallback battery mode syncs driver state");

// AC -> battery transition.
trans = C.acerPowerTransition({
    wasOnAc: true, onAc: false, currentProfile: "quiet", choices: choices4,
    lastAcProfile: "quiet", lastBatteryProfile: "low-power",
});
checkEqual(trans.target, "low-power", "unplugging from Quiet uses remembered battery mode");
checkEqual(trans.reason, "ac-unplugged", "unplug transition reason");
checkEqual(trans.rememberAc, "quiet", "unplugging from Quiet remembers Quiet for AC");
checkEqual(trans.rememberBattery, "low-power", "unplugging uses remembered battery mode");

trans = C.acerPowerTransition({
    wasOnAc: true, onAc: false, currentProfile: "balanced-performance", choices: choices4,
    lastBatteryProfile: "balanced",
});
checkEqual(trans.target, "balanced", "unplugging from Performance falls back to Balanced");
checkEqual(trans.rememberAc, "balanced-performance", "Performance is remembered as AC mode");
checkEqual(trans.reason, "ac-unplugged", "Performance unplug reason");

trans = C.acerPowerTransition({
    wasOnAc: true, onAc: false, currentProfile: "balanced", choices: choices4,
    lastAcProfile: "quiet", lastBatteryProfile: "low-power",
});
checkEqual(trans.target, null, "unplugging from Balanced does not write a profile");
checkEqual(trans.forceWrite, false, "steady battery-safe unplug does not force a write");
checkEqual(trans.rememberAc, null, "unplugging from Balanced keeps configured AC memory");
checkEqual(trans.rememberBattery, null, "unplugging from Balanced keeps configured battery memory");

trans = C.acerPowerTransition({
    wasOnAc: true, onAc: false, currentProfile: "low-power", choices: choices4,
});
checkEqual(trans.target, null, "unplugging from Eco does not write a profile");

// Battery -> AC transition.
trans = C.acerPowerTransition({
    wasOnAc: false, onAc: true, currentProfile: "balanced", choices: choices4,
    lastAcProfile: "quiet", lastBatteryProfile: "low-power",
});
checkEqual(trans.target, "quiet", "plugging AC restores remembered AC mode");
checkEqual(trans.reason, "ac-plugged", "AC plug transition reason");
checkEqual(trans.rememberAc, "quiet", "restored AC mode kept");

trans = C.acerPowerTransition({
    wasOnAc: false, onAc: true, currentProfile: "low-power", choices: choices4,
    lastAcProfile: "performance", lastBatteryProfile: "low-power",
});
checkEqual(trans.target, "balanced", "unsupported remembered AC mode falls back to Balanced");
checkEqual(trans.rememberAc, "balanced", "AC fallback memory normalized");

trans = C.acerPowerTransition({
    wasOnAc: false, onAc: true, currentProfile: "balanced", choices: choices5,
    lastAcProfile: "performance",
});
checkEqual(trans.target, "performance", "Turbo restores on models that expose it");
checkEqual(trans.rememberAc, "performance", "Turbo kept as remembered AC mode");

trans = C.acerPowerTransition({
    wasOnAc: false, onAc: true, currentProfile: "low-power", choices: choices4,
    lastAcProfile: "low-power",
});
checkEqual(trans.target, null, "no write when restored AC mode is already active");
checkEqual(trans.rememberAc, "low-power", "already-active AC mode remains remembered");

// Steady state and unknown inputs.
trans = C.acerPowerTransition({
    wasOnAc: true, onAc: true, currentProfile: "quiet", choices: choices4,
    lastAcProfile: "balanced",
});
checkEqual(trans.target, null, "steady AC never writes a profile");
checkEqual(trans.rememberAc, null, "steady AC does not overwrite configured memory");

trans = C.acerPowerTransition({
    wasOnAc: false, onAc: false, currentProfile: "quiet", choices: choices4,
    lastBatteryProfile: "low-power",
});
checkEqual(trans.target, null, "steady battery does not retry unsupported profile writes");
checkEqual(trans.rememberBattery, null, "steady battery does not overwrite memory");

trans = C.acerPowerTransition({
    wasOnAc: true, onAc: null, currentProfile: "quiet", choices: choices4,
});
checkEqual(trans.target, null, "unknown AC state never switches");
checkEqual(trans.rememberAc, null, "unknown AC state remembers nothing");

trans = C.acerPowerTransition({
    wasOnAc: true, onAc: false, currentProfile: null, choices: choices4,
});
checkEqual(trans.target, null, "unreadable current profile causes no write");

trans = C.acerPowerTransition({
    wasOnAc: true, onAc: false, currentProfile: "mystery", choices: choices4,
});
checkEqual(trans.target, null, "unknown firmware profile is left untouched");

trans = C.acerPowerTransition({
    wasOnAc: null, onAc: false, currentProfile: "quiet", choices: ["quiet"],
    lastBatteryProfile: "balanced",
});
checkEqual(trans.target, null, "no battery-safe choice means no invalid write");
checkEqual(trans.rememberAc, "quiet", "AC-only choice remains remembered for AC");
checkEqual(trans.forceWrite, false, "unsupported initial battery choice does not force a write");

// ---------------------------------------------------------------------------
section("AcerProvider with fake sysfs");
// ---------------------------------------------------------------------------
function makeFakeAcer() {
    const files = {
        "/fake/platform_profile": "balanced\n",
        "/fake/platform_profile_choices": "low-power quiet balanced balanced-performance performance\n",
        "/fake/ac/online": "1\n",
        "/fake/bat/capacity": "100\n",
        "/fake/bat/status": "Full\n",
        "/fake/acer/nitro_sense/fan_speed": "0,0\n",
        "/fake/acer/nitro_sense/battery_limiter": "0\n",
        "/fake/acer/nitro_sense/backlight_timeout": "0\n",
        "/fake/hwmon/hwmon0/name": "acer_wmi\n",
        "/fake/hwmon/hwmon0/fan1_input": "2450\n",
        "/fake/hwmon/hwmon0/fan2_input": "2300\n",
        "/fake/hwmon/hwmon1/name": "nvme\n",
    };
    const writes = [];
    const failWrites = {};
    const io = {
        read(path) {
            return Object.prototype.hasOwnProperty.call(files, path) ? files[path] : null;
        },
        exists(path) {
            if (Object.prototype.hasOwnProperty.call(files, path)) return true;
            const prefix = path.endsWith("/") ? path : path + "/";
            return Object.keys(files).some(key => key.startsWith(prefix));
        },
        list(path) {
            const prefix = path.endsWith("/") ? path : path + "/";
            const names = new Set();
            for (const key of Object.keys(files)) {
                if (!key.startsWith(prefix)) continue;
                const rest = key.slice(prefix.length);
                const name = rest.split("/")[0];
                if (name) names.add(name);
            }
            return Array.from(names);
        },
        write(path, text) {
            writes.push({ path: path, text: text });
            if (failWrites[path]) return { ok: false, error: failWrites[path] };
            files[path] = String(text) + "\n";
            // Mirror the driver: Eco/Quiet reset fan control to Auto.
            if (path.endsWith("/platform_profile") &&
                (text === "low-power" || text === "quiet")) {
                files["/fake/acer/nitro_sense/fan_speed"] = "0,0\n";
            }
            return { ok: true };
        },
    };
    return { files: files, writes: writes, failWrites: failWrites, io: io };
}

function makeAcerProvider(fake) {
    return new C.AcerProvider(fake.io, {
        platformProfile: "/fake/platform_profile",
        platformProfileChoices: "/fake/platform_profile_choices",
        acOnline: "/fake/ac/online",
        batteryCapacity: "/fake/bat/capacity",
        batteryStatus: "/fake/bat/status",
        powerSupplyPath: null,
        acerBases: ["/fake/acer"],
        hwmonPath: "/fake/hwmon",
    });
}

const fake = makeFakeAcer();
const acer = makeAcerProvider(fake);
let acerState = acer.readState();
check(acerState.available, "fake Acer controls are available");
checkEqual(acerState.profile, "balanced", "initial profile read");
checkEqual(acerState.profileChoices.length, 5, "five profile choices read");
checkEqual(acerState.onAc, true, "AC online read");
checkEqual(acerState.batteryPct, 100, "battery percentage read");
checkEqual(acerState.batteryStatus, "Full", "battery status read");
checkEqual(acerState.fanMode, "auto", "initial fan mode read");
checkEqual(acerState.fanSpeed.cpu, 0, "initial CPU duty");
checkEqual(acerState.fanSpeed.gpu, 0, "initial GPU duty");
checkEqual(acerState.fanRpm[0], 2450, "CPU fan RPM read from hwmon");
checkEqual(acerState.fanRpm[1], 2300, "GPU fan RPM read from hwmon");
checkEqual(acerState.batteryLimiter, false, "initial battery limiter state");
checkEqual(acerState.backlightTimeout, false, "initial backlight timeout state");

// Profiles.
let writeCount = fake.writes.length;
let result = acer.setProfile("balanced-performance");
check(result.ok, "set Performance profile succeeds");
checkEqual(fake.writes[fake.writes.length - 1].text, "balanced-performance", "profile write value");
checkEqual(acer.readState().profile, "balanced-performance", "profile read back after write");

writeCount = fake.writes.length;
result = acer.setProfile("turbo");
check(!result.ok, "unknown profile is rejected");
checkEqual(fake.writes.length, writeCount, "rejected profile performs no write");

fake.files["/fake/ac/online"] = "0\n";
writeCount = fake.writes.length;
result = acer.setProfile("performance");
check(!result.ok, "Turbo is rejected on battery");
check(/Plug in AC/.test(result.error), "battery rejection explains AC requirement");
checkEqual(fake.writes.length, writeCount, "battery-blocked profile performs no write");

result = acer.setProfile("low-power");
check(result.ok, "Eco allowed on battery");
checkEqual(acer.readState().fanMode, "auto", "Eco resets fans to auto in fake driver");
result = acer.setProfile("balanced");
check(result.ok, "Balanced allowed on battery");
fake.files["/fake/ac/online"] = "1\n";

// Fan control.
result = acer.setFanMode("max");
check(result.ok, "Max fan mode succeeds");
checkEqual(fake.writes[fake.writes.length - 1].text, "100,100", "Max fan write value");
checkEqual(acer.readState().fanMode, "max", "Max fan read back");

result = acer.setFanMode("custom", 45, 60);
check(result.ok, "Custom fan mode succeeds");
checkEqual(fake.writes[fake.writes.length - 1].text, "45,60", "Custom fan write value");
acerState = acer.readState();
checkEqual(acerState.fanMode, "custom", "Custom fan mode read back");
checkEqual(acerState.fanSpeed.cpu, 45, "Custom CPU duty read back");
checkEqual(acerState.fanSpeed.gpu, 60, "Custom GPU duty read back");

writeCount = fake.writes.length;
check(!acer.setFanMode("custom", 0, 50).ok, "zero custom duty rejected");
check(!acer.setFanMode("custom", 101, 50).ok, "over-100 custom duty rejected");
check(!acer.setFanMode("custom", 20.5, 50).ok, "fractional custom duty rejected");
check(!acer.setFanMode("turbo").ok, "unknown fan mode rejected");
checkEqual(fake.writes.length, writeCount, "invalid fan requests perform no writes");

result = acer.setFanMode("auto");
check(result.ok, "Auto fan mode succeeds");
checkEqual(fake.writes[fake.writes.length - 1].text, "0,0", "Auto fan write value");

// Battery limiter and backlight timeout.
result = acer.setBatteryLimiter(true);
check(result.ok, "enabling battery limiter succeeds");
checkEqual(fake.writes[fake.writes.length - 1].text, "1", "battery limiter write value");
checkEqual(acer.readState().batteryLimiter, true, "battery limiter read back");

result = acer.setBacklightTimeout(true);
check(result.ok, "enabling backlight timeout succeeds");
checkEqual(fake.writes[fake.writes.length - 1].text, "1", "backlight timeout write value");
checkEqual(acer.readState().backlightTimeout, true, "backlight timeout read back");

delete fake.files["/fake/acer/nitro_sense/backlight_timeout"];
result = acer.setBacklightTimeout(false);
check(!result.ok, "missing backlight control reports failure");
check(/unavailable/.test(result.error), "missing control explains unavailability");

// Write errors are propagated without changing the hardware state.
fake.failWrites["/fake/platform_profile"] = "Operation not supported by firmware";
result = acer.setProfile("quiet");
check(!result.ok, "driver write failure is reported");
check(/not supported/i.test(result.error), "driver error text is preserved");
checkEqual(acer.readState().profile, "balanced", "failed write leaves profile unchanged");
delete fake.failWrites["/fake/platform_profile"];

// Missing controls produce an unavailable state instead of throwing.
const emptyAcer = new C.AcerProvider(makeFakeAcer().io, {
    platformProfile: "/missing/profile",
    platformProfileChoices: "/missing/choices",
    acOnline: "/missing/ac",
    powerSupplyPath: null,
    acerBases: ["/missing/acer"],
    hwmonPath: "/missing/hwmon",
});
const emptyState = emptyAcer.readState();
checkEqual(emptyState.available, false, "missing controls report unavailable");
checkEqual(emptyState.profile, null, "missing profile is null");
checkEqual(emptyState.fanRpm[0], null, "missing fan RPM is null");

// ---------------------------------------------------------------------------
section("Discovery caching");
// ---------------------------------------------------------------------------
const sensorFiles = {
    "/sensors/hwmon/hwmon0/name": "coretemp\n",
    "/sensors/hwmon/hwmon0/temp1_input": "45000\n",
    "/sensors/hwmon/hwmon0/temp1_label": "Package id 0\n",
    "/sensors/thermal/thermal_zone0/type": "TCPU\n",
    "/sensors/thermal/thermal_zone0/temp": "30000\n",
};
let sensorLists = 0;
let sensorReads = 0;
const sensorIo = {
    list(path) {
        sensorLists++;
        const prefix = path + "/";
        const names = new Set();
        for (const key of Object.keys(sensorFiles)) {
            if (!key.startsWith(prefix)) continue;
            const name = key.slice(prefix.length).split("/")[0];
            if (name) names.add(name);
        }
        return Array.from(names);
    },
    read(path) {
        sensorReads++;
        return Object.prototype.hasOwnProperty.call(sensorFiles, path) ? sensorFiles[path] : null;
    },
};
const sensorSampler = new C.SensorSampler(sensorIo, {
    hwmonPath: "/sensors/hwmon",
    thermalPath: "/sensors/thermal",
    rescanIntervalMs: 10000,
});
const sensorFirst = sensorSampler.sample(1000);
const listsAfterFirst = sensorLists;
const readsAfterFirst = sensorReads;
checkEqual(sensorFirst.length, 2, "cached sensor sampler finds hwmon and thermal zone");
sensorFiles["/sensors/hwmon/hwmon0/temp1_input"] = "46000\n";
const sensorSecond = sensorSampler.sample(2000);
checkEqual(sensorLists, listsAfterFirst, "sensor layout is not re-listed on cached samples");
check(sensorReads - readsAfterFirst <= 2, "cached sample only reads temperature inputs");
checkEqual(sensorSecond.find(item => item.key === "hwmon:hwmon0:1").tempC, 46,
           "cached sensor sampler reads updated temperature");
sensorFiles["/sensors/hwmon/hwmon0/temp2_input"] = "40000\n";
const sensorRescan = sensorSampler.sample(12000);
check(sensorLists > listsAfterFirst, "sensor layout refreshes after rescan interval");
checkEqual(sensorRescan.length, 3, "rescan picks up a new sensor");
const readsBeforeCpuOnly = sensorReads;
const cpuOnlySensors = sensorSampler.sampleCpu(13000);
checkEqual(cpuOnlySensors.length, 1, "CPU-only sample reads package sensor only");
checkEqual(cpuOnlySensors[0].tempC, 46, "CPU-only sample returns package temperature");
checkEqual(sensorReads - readsBeforeCpuOnly, 1, "CPU-only sample performs one temperature read");

const fanFake = makeFakeAcer();
let hwmonLists = 0;
const fanIo = Object.assign({}, fanFake.io, {
    list(path) {
        if (path === "/fake/hwmon") hwmonLists++;
        return fanFake.io.list(path);
    },
});
const fanProvider = new C.AcerProvider(fanIo, {
    platformProfile: "/fake/platform_profile",
    platformProfileChoices: "/fake/platform_profile_choices",
    acOnline: "/fake/ac/online",
    batteryCapacity: "/fake/bat/capacity",
    batteryStatus: "/fake/bat/status",
    powerSupplyPath: null,
    acerBases: ["/fake/acer"],
    hwmonPath: "/fake/hwmon",
});
const fanFirst = fanProvider.readState();
const fanSecond = fanProvider.readState();
checkEqual(hwmonLists, 1, "fan hwmon directory is discovered once");
checkEqual(fanFirst.fanRpm[0], 2450, "cached fan RPM first read");
checkEqual(fanSecond.fanRpm[1], 2300, "cached fan RPM second read");
const lightAcer = fanProvider.readState(false);
check(lightAcer.available, "light Acer state reports availability");
checkEqual(lightAcer.profile, "balanced", "light Acer state still reads profile");
checkEqual(lightAcer.fanRpm[0], null, "light Acer state skips fan RPM reads");
checkEqual(lightAcer.batteryLimiter, null, "light Acer state skips control reads");

const fanOnlyAcer = fanProvider.readState(false, true);
check(fanOnlyAcer.available, "fan-only Acer state reports availability");
checkEqual(fanOnlyAcer.profile, "balanced", "fan-only Acer state still reads profile");
checkEqual(fanOnlyAcer.fanRpm[0], 2450, "fan-only Acer state reads CPU fan RPM");
checkEqual(fanOnlyAcer.fanRpm[1], 2300, "fan-only Acer state reads GPU fan RPM");
checkEqual(fanOnlyAcer.fanSpeed, null, "fan-only Acer state skips fan duty control reads");
checkEqual(fanOnlyAcer.fanMode, null, "fan-only Acer state has no fan mode");
checkEqual(fanOnlyAcer.batteryLimiter, null, "fan-only Acer state skips battery limiter reads");
checkEqual(fanOnlyAcer.backlightTimeout, null, "fan-only Acer state skips backlight reads");
checkEqual(fanOnlyAcer.batteryPct, null, "fan-only Acer state skips battery capacity reads");

// ---------------------------------------------------------------------------
section("Real system integration");
// ---------------------------------------------------------------------------
const collector = new C.TelemetryCollector();
const snap = collector.snapshot();
check(snap.cpuModel && snap.cpuModel.length > 0, "real CPU model");
check(snap.cpu.threads.length > 0, "real per-thread CPU sample");
check(snap.memory.totalMiB > 0, "real total memory");
check(snap.memory.pct >= 0 && snap.memory.pct <= 100, "real memory percent in range");
check(snap.memory.usedMiB + snap.memory.availableMiB <= snap.memory.totalMiB + 1,
      "real memory used + available <= total");
check(snap.sensors.length > 0, "real sensors detected");
check(snap.acer !== null && typeof snap.acer.available === "boolean", "snapshot includes Acer state");
check(Array.isArray(snap.acer.fanRpm) && snap.acer.fanRpm.length === 2, "Acer state includes two fan RPM slots");
check(snap.power !== null && "cpuPackageW" in snap.power && "platformW" in snap.power,
      "snapshot includes power sampler state");

const groups = {};
for (const sensor of snap.sensors) {
    groups[sensor.group] = (groups[sensor.group] || 0) + 1;
    check(sensor.tempC >= -20 && sensor.tempC <= 150, "sensor temp in valid range: " + sensor.label);
    check(typeof sensor.label === "string" && sensor.label.length > 0, "sensor has display label");
}

print("  CPU: " + snap.cpuModel + ", " + snap.cpu.threads.length + " threads, freq " +
      (snap.freqGhz !== null ? snap.freqGhz.toFixed(2) + " GHz" : "n/a"));
print("  RAM: " + C.formatGB(snap.memory.usedMiB) + " / " + C.formatGB(snap.memory.totalMiB) +
      " GB (" + C.formatPercent(snap.memory.pct, 1) + "), swap " +
      C.formatGB(snap.memory.swapUsedMiB) + " / " + C.formatGB(snap.memory.swapTotalMiB) + " GB");
print("  Sensors: " + snap.sensors.length + " (" +
      Object.keys(groups).map(g => g + "=" + groups[g]).join(", ") + ")");
print("  CPU package temp: " + C.formatTemperature(C.pickCpuTemp(snap.sensors), "celsius"));
for (const sensor of snap.sensors) {
    print("    " + sensor.group.padEnd(14) + sensor.label.padEnd(22) +
          C.formatTemperature(sensor.tempC, "celsius"));
}

print("\n" + passed + " passed, " + failed + " failed");
System.exit(failed ? 1 : 0);
