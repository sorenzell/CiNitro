// desklet.js — CiNitro, a native Cinnamon desktop desklet.
//
// Data collection lives in collector.js. This file only builds the Clutter/St
// interface, draws the Cairo sparklines and meters, and handles settings.

const ByteArray = imports.byteArray;
const Cairo = imports.cairo;
const Clutter = imports.gi.Clutter;
const Desklet = imports.ui.desklet;
const Gettext = imports.gettext;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Main = imports.ui.main;
const Pango = imports.gi.Pango;
const Settings = imports.ui.settings;
const St = imports.gi.St;
const Tooltips = imports.ui.tooltips;
const Util = imports.misc.util;

const UUID = "cinitro@sorenzell";
const PROJECT_URL = "https://github.com/sorenzell/CiNitro";
const MAX_HISTORY = 90;
const FAN_MIN = 20;
const FAN_MAX = 100;
const FAN_STEP = 5;
const POWER_SETTLE_MS = 800;

let Collector = null;

Gettext.bindtextdomain(UUID, GLib.get_home_dir() + "/.local/share/locale");
function _(str) {
    return Gettext.dgettext(UUID, str);
}

const RGB = {
    cpu: [88, 166, 255],
    gpu: [163, 113, 247],
    vram: [240, 136, 62],
    ram: [63, 185, 80],
    red: [248, 81, 73],
    fan: [57, 197, 207],
    care: [63, 185, 80],
};

const COLOR_TEXT = "#e6edf3";
const COLOR_SECONDARY = "#c9d1d9";
const COLOR_MUTED = "#8b949e";
const COLOR_WARNING = "#f0883e";
const COLOR_DANGER = "#f85149";
const COLOR_INFO = "#79c0ff";

// ---------------------------------------------------------------------------
// Small layout helpers
// ---------------------------------------------------------------------------
function makeLabel(text, styleClass) {
    return new St.Label({ text: text || "", style_class: styleClass || "" });
}

// St.BoxLayout spacing is a CSS property in Cinnamon 6, not a constructor
// property, so spacing values map to .utw-sp-N classes in stylesheet.css.
function boxStyle(spacing, styleClass) {
    const classes = [];
    if (styleClass) classes.push(styleClass);
    if (spacing) classes.push("utw-sp-" + spacing);
    return classes.join(" ");
}

function hbox(spacing, styleClass) {
    return new St.BoxLayout({
        vertical: false,
        style_class: boxStyle(spacing, styleClass),
    });
}

function vbox(spacing, styleClass) {
    return new St.BoxLayout({
        vertical: true,
        style_class: boxStyle(spacing, styleClass),
    });
}

// Add a child that fills the horizontal axis of its box.
function addFull(box, child) {
    child.x_expand = true;
    child.x_align = Clutter.ActorAlign.FILL;
    box.add_actor(child);
    return child;
}

// Add a child to a horizontal row, optionally expanding it across free space.
function addInRow(row, child, expand) {
    if (expand) {
        child.x_expand = true;
        child.x_align = Clutter.ActorAlign.FILL;
    }
    child.y_align = Clutter.ActorAlign.CENTER;
    row.add_actor(child);
    return child;
}

function makeSpacer() {
    return new St.Widget({ x_expand: true, y_expand: false });
}

function clearContainer(container) {
    const children = container.get_children();
    for (let i = 0; i < children.length; i++) children[i].destroy();
}

function truncateText(text, maxChars) {
    const value = String(text === null || text === undefined ? "" : text);
    if (value.length <= maxChars) return value;
    return value.slice(0, Math.max(1, maxChars - 1)) + "…";
}

// ---------------------------------------------------------------------------
// Cairo drawing primitives
// ---------------------------------------------------------------------------
function clearSurface(cr) {
    cr.save();
    cr.setOperator(Cairo.Operator.CLEAR);
    cr.paint();
    cr.restore();
}

function roundedRectPath(cr, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    cr.newSubPath();
    cr.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

class Sparkline {
    constructor(area, rgb, maxSamples) {
        this.area = area;
        this.rgb = rgb;
        this.maxSamples = maxSamples;
        this.values = [];
        this._repaintId = this.area.connect("repaint", this._repaint.bind(this));
    }

    disconnect() {
        if (this._repaintId) {
            try {
                this.area.disconnect(this._repaintId);
            } catch (e) {
                // Actor or handler already gone.
            }
            this._repaintId = 0;
        }
    }

    push(value) {
        if (value === null || value === undefined || !isFinite(value)) return;
        this.values.push(Math.max(0, Math.min(100, value)));
        if (this.values.length > this.maxSamples) this.values.shift();
        this.area.queue_repaint();
    }

    queueRepaint() {
        this.area.queue_repaint();
    }

    _repaint(area) {
        const [width, height] = area.get_surface_size();
        if (width <= 0 || height <= 0) return;

        const cr = area.get_context();
        clearSurface(cr);

        // Subtle 50% guide.
        cr.setSourceRGBA(0.94, 0.96, 0.98, 0.055);
        cr.setLineWidth(1);
        const midY = Math.round(height / 2) + 0.5;
        cr.moveTo(0, midY);
        cr.lineTo(width, midY);
        cr.stroke();

        const values = this.values;
        if (!values.length) {
            cr.$dispose();
            return;
        }

        const padX = 2.5;
        const padTop = 3.5;
        const padBottom = 3;
        const usableWidth = Math.max(1, width - padX * 2);
        const usableHeight = Math.max(1, height - padTop - padBottom);
        const step = usableWidth / Math.max(1, this.maxSamples - 1);
        const count = values.length;
        const xAt = i => width - padX - (count - 1 - i) * step;
        const yAt = v => padTop + (1 - v / 100) * usableHeight;
        const r = this.rgb[0] / 255;
        const g = this.rgb[1] / 255;
        const b = this.rgb[2] / 255;

        if (count > 1) {
            // Filled area under the curve.
            cr.newPath();
            cr.moveTo(xAt(0), height);
            for (let i = 0; i < count; i++) cr.lineTo(xAt(i), yAt(values[i]));
            cr.lineTo(xAt(count - 1), height);
            cr.closePath();
            const gradient = new Cairo.LinearGradient(0, padTop, 0, height);
            gradient.addColorStopRGBA(0, r, g, b, 0.26);
            gradient.addColorStopRGBA(1, r, g, b, 0.02);
            cr.setSource(gradient);
            cr.fill();

            // Line on top.
            cr.newPath();
            cr.moveTo(xAt(0), yAt(values[0]));
            for (let i = 1; i < count; i++) cr.lineTo(xAt(i), yAt(values[i]));
            cr.setLineWidth(1.8);
            cr.setLineJoin(Cairo.LineJoin.ROUND);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setSourceRGBA(r, g, b, 0.95);
            cr.stroke();
        }

        // Current value marker.
        const lastX = xAt(count - 1);
        const lastY = yAt(values[count - 1]);
        cr.arc(lastX, lastY, 4.5, 0, Math.PI * 2);
        cr.setSourceRGBA(r, g, b, 0.20);
        cr.fill();
        cr.arc(lastX, lastY, 2.2, 0, Math.PI * 2);
        cr.setSourceRGBA(r, g, b, 1);
        cr.fill();

        cr.$dispose();
    }
}

class Meter {
    constructor(area, rgb, colorSelector) {
        this.area = area;
        this.rgb = rgb;
        this.colorSelector = colorSelector || null;
        this.pct = null;
        this._repaintId = this.area.connect("repaint", this._repaint.bind(this));
    }

    disconnect() {
        if (this._repaintId) {
            try {
                this.area.disconnect(this._repaintId);
            } catch (e) {
                // Actor or handler already gone.
            }
            this._repaintId = 0;
        }
    }

    setValue(pct) {
        const next = (pct === null || pct === undefined || !isFinite(pct))
            ? null
            : Math.max(0, Math.min(100, pct));
        if (next === this.pct) return;
        this.pct = next;
        this.area.queue_repaint();
    }

    queueRepaint() {
        this.area.queue_repaint();
    }

    _repaint(area) {
        const [width, height] = area.get_surface_size();
        if (width <= 0 || height <= 0) return;

        const cr = area.get_context();
        clearSurface(cr);

        const radius = height / 2;
        roundedRectPath(cr, 0, 0, width, height, radius);
        cr.setSourceRGBA(0.94, 0.96, 0.98, 0.085);
        cr.fill();

        if (this.pct !== null && this.pct > 0) {
            const fillWidth = Math.min(width, Math.max(height, width * this.pct / 100));
            const rgb = this.colorSelector ? this.colorSelector(this.pct) : this.rgb;
            roundedRectPath(cr, 0, 0, fillWidth, height, radius);
            cr.setSourceRGBA(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, 0.95);
            cr.fill();
        }

        cr.$dispose();
    }
}

// Open circular load gauge for the minimal layout. The arc sweeps clockwise
// from the lower-left around the top to the lower-right, leaving the same gap
// at the bottom as the layout sketch. The numeric label is drawn as an St
// overlay so it keeps using the desklet's font styling.
class RingGauge {
    constructor(area, rgb) {
        this.area = area;
        this.rgb = rgb;
        this.pct = null;
        this._repaintId = this.area.connect("repaint", this._repaint.bind(this));
    }

    disconnect() {
        if (this._repaintId) {
            try {
                this.area.disconnect(this._repaintId);
            } catch (e) {
                // Actor or handler already gone.
            }
            this._repaintId = 0;
        }
    }

    setValue(pct) {
        const next = (pct === null || pct === undefined || !isFinite(pct))
            ? null
            : Math.max(0, Math.min(100, pct));
        if (next === this.pct) return;
        this.pct = next;
        this.area.queue_repaint();
    }

    queueRepaint() {
        this.area.queue_repaint();
    }

    _repaint(area) {
        const [width, height] = area.get_surface_size();
        if (width <= 0 || height <= 0) return;

        const cr = area.get_context();
        clearSurface(cr);

        const size = Math.min(width, height);
        const lineWidth = Math.max(5, Math.round(size * 0.052));
        const radius = Math.max(1, size / 2 - lineWidth / 2 - 1);
        const cx = width / 2;
        const cy = height / 2;
        const start = Math.PI * 0.75;
        const sweep = Math.PI * 1.5;

        cr.setLineWidth(lineWidth);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setSourceRGBA(0.94, 0.96, 0.98, 0.10);
        cr.arc(cx, cy, radius, start, start + sweep);
        cr.stroke();

        if (this.pct !== null && this.pct > 0) {
            const fraction = this.pct / 100;
            cr.setSourceRGBA(this.rgb[0] / 255, this.rgb[1] / 255,
                             this.rgb[2] / 255, 0.95);
            cr.arc(cx, cy, radius, start, start + sweep * fraction);
            cr.stroke();
        }

        cr.$dispose();
    }
}

// Interactive fan-duty slider drawn with Cairo. Values are clamped to
// [FAN_MIN, FAN_MAX] and snapped to FAN_STEP. Dragging previews the value and
// commits once on release; the scroll wheel steps and commits immediately.
class FanSlider {
    constructor(area, rgb, onPreview, onCommit) {
        this.area = area;
        this.rgb = rgb;
        this.onPreview = onPreview;
        this.onCommit = onCommit;
        this.value = FAN_MIN;
        this.active = false;
        this._dragging = false;
        this._releaseId = 0;
        this._motionId = 0;
        this._device = null;

        this._repaintId = this.area.connect("repaint", this._repaint.bind(this));
        this._pressId = this.area.connect("button-press-event", this._onPress.bind(this));
        this._scrollId = this.area.connect("scroll-event", this._onScroll.bind(this));
    }

    disconnect() {
        if (this._releaseId) {
            try {
                this.area.disconnect(this._releaseId);
            } catch (e) {}
            this._releaseId = 0;
        }
        if (this._motionId) {
            try {
                this.area.disconnect(this._motionId);
            } catch (e) {}
            this._motionId = 0;
        }
        if (this._device) {
            try {
                this._device.ungrab();
            } catch (e) {}
            this._device = null;
        }
        this._dragging = false;
        for (const key of ["_repaintId", "_pressId", "_scrollId"]) {
            if (this[key]) {
                try {
                    this.area.disconnect(this[key]);
                } catch (e) {}
                this[key] = 0;
            }
        }
    }

    _snap(value) {
        const snapped = Math.round(value / FAN_STEP) * FAN_STEP;
        return Math.max(FAN_MIN, Math.min(FAN_MAX, snapped));
    }

    setValue(pct) {
        const next = this._snap(Number(pct));
        if (!isFinite(next) || next === this.value) return;
        this.value = next;
        this.area.queue_repaint();
    }

    setActive(active) {
        const next = !!active;
        if (next === this.active) return;
        this.active = next;
        this.area.queue_repaint();
    }

    isDragging() {
        return this._dragging;
    }

    _valueFromX(absX) {
        const position = this.area.get_transformed_position();
        const width = this.area.width;
        const margin = 8;
        const span = Math.max(1, width - margin * 2);
        const fraction = Math.max(0, Math.min(1, (absX - position[0] - margin) / span));
        return this._snap(FAN_MIN + fraction * (FAN_MAX - FAN_MIN));
    }

    _setFromValue(value, preview) {
        if (value !== this.value) {
            this.value = value;
            this.area.queue_repaint();
        }
        if (preview && this.onPreview) this.onPreview(this.value);
    }

    _onPress(actor, event) {
        if (event.get_button() !== 1) return false;
        this._dragging = true;
        this._device = event.get_device();
        try {
            this._device.grab(actor);
        } catch (e) {
            // Without a grab, dragging still works while the pointer stays in
            // the slider area; releasing outside simply cancels via ungrab.
        }
        this._releaseId = actor.connect("button-release-event", this._onRelease.bind(this));
        this._motionId = actor.connect("motion-event", this._onMotion.bind(this));

        const coords = event.get_coords();
        this._setFromValue(this._valueFromX(coords[0]), true);
        this.area.queue_repaint();
        return true;
    }

    _onMotion(actor, event) {
        if (!this._dragging) return false;
        const coords = event.get_coords();
        this._setFromValue(this._valueFromX(coords[0]), true);
        return true;
    }

    _onRelease(actor, event) {
        if (!this._dragging) return false;
        if (this._releaseId) {
            actor.disconnect(this._releaseId);
            this._releaseId = 0;
        }
        if (this._motionId) {
            actor.disconnect(this._motionId);
            this._motionId = 0;
        }
        try {
            if (this._device) this._device.ungrab();
        } catch (e) {}
        this._device = null;
        this._dragging = false;
        this.area.queue_repaint();
        if (this.onCommit) this.onCommit(this.value);
        return true;
    }

    _onScroll(actor, event) {
        const direction = event.get_scroll_direction();
        let delta = 0;
        if (direction === Clutter.ScrollDirection.UP) delta = FAN_STEP;
        else if (direction === Clutter.ScrollDirection.DOWN) delta = -FAN_STEP;
        else return false;

        const next = this._snap(this.value + delta);
        if (next === this.value) return true;
        this._setFromValue(next, true);
        if (this.onCommit) this.onCommit(next);
        return true;
    }

    _repaint(area) {
        const [width, height] = area.get_surface_size();
        if (width <= 0 || height <= 0) return;

        const cr = area.get_context();
        clearSurface(cr);

        const margin = 8;
        const trackHeight = 5;
        const radius = trackHeight / 2;
        const cy = Math.round(height / 2);
        const x0 = margin;
        const x1 = Math.max(margin + 1, width - margin);
        const fraction = (this.value - FAN_MIN) / (FAN_MAX - FAN_MIN);
        const handleX = x0 + (x1 - x0) * fraction;
        const emphasized = this.active || this._dragging;
        const rgb = emphasized ? this.rgb : [100, 116, 139];

        // Track.
        roundedRectPath(cr, x0, cy - trackHeight / 2, x1 - x0, trackHeight, radius);
        cr.setSourceRGBA(0.94, 0.96, 0.98, 0.10);
        cr.fill();

        // Filled portion up to the handle.
        const fillWidth = Math.max(0, handleX - x0);
        if (fillWidth > 0.5) {
            roundedRectPath(cr, x0, cy - trackHeight / 2,
                Math.max(trackHeight, fillWidth), trackHeight, radius);
            cr.setSourceRGBA(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255,
                emphasized ? 0.95 : 0.62);
            cr.fill();
        }

        // Handle: dark halo + colored knob + small light center.
        cr.arc(handleX, cy, 6.2, 0, Math.PI * 2);
        cr.setSourceRGBA(0.05, 0.07, 0.10, 0.95);
        cr.fill();
        cr.arc(handleX, cy, 5.2, 0, Math.PI * 2);
        cr.setSourceRGBA(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255,
            emphasized ? 1.0 : 0.72);
        cr.fill();
        cr.arc(handleX, cy, 2.0, 0, Math.PI * 2);
        cr.setSourceRGBA(1, 1, 1, 0.88);
        cr.fill();

        cr.$dispose();
    }
}

// ---------------------------------------------------------------------------
// Desklet
// ---------------------------------------------------------------------------
class CiNitroDesklet extends Desklet.Desklet {
    constructor(metadata, desklet_id) {
        super(metadata, desklet_id);

        this._destroyed = false;
        this._timerId = null;
        this._statusTimerId = null;
        this._lastTickAt = 0;
        this._watchdogIds = [];
        this._repaintIdlePending = false;
        this._lastSnapshot = null;
        this._lastGpu = null;
        this._lastPower = null;
        this._lastErrorAt = 0;
        this._lastGpuPollAt = 0;
        this._gpuSuspended = false;
        this._gpuUnavailableUntil = 0;
        this._gpuIdleStreak = 0;
        this._gpuIdleBackoffUntil = 0;
        this._threadCells = [];
        this._threadSig = null;
        this._sensorCells = [];
        this._sensorSig = null;
        this._gpuSpecsHasText = false;

        this._acerState = null;
        this._acerAvailable = null;
        this._activeTab = "controls";
        this._fanDutyCpu = 40;
        this._fanDutyGpu = 40;

        this._ringCells = {};
        this._ringRows = null;
        this._ringSig = null;
        this._compactWidth = 0;
        this._compactWidthDirty = false;
        this._headerRow = null;
        this._titleButton = null;
        this._titleLabel = null;
        this._titleTooltip = null;
        this._anchorTimerId = 0;
        this._clampTimerId = 0;
        this._pendingResize = null;
        this._baseX = null;
        this._baseY = null;
        this._autoOffsetX = 0;
        this._autoOffsetY = 0;
        this._initialClampDone = false;
        this._initialPositioned = false;
        this._savedPositions = {};
        this._positionedStateKey = null;
        this._pendingSaveAfterSettle = false;
        this._pendingReturnStateKey = null;
        this._userMovedWhileExpanded = false;
        this._lastExpandedState = false;
        this._dragEndId = 0;
        this._minimalData = {
            cpu: { pct: null, text: "—", color: COLOR_MUTED },
            ram: { pct: null, text: "— GB", color: COLOR_MUTED },
            gpu: { pct: null, text: "—", color: COLOR_MUTED },
            vram: { pct: null, text: "— GB", color: COLOR_MUTED },
        };
        this._dropdowns = null;
        this._dropdownBackdrop = null;
        this._openDropdown = null;
        this._dropdownModalActive = false;
        this._outsideClickId = 0;
        this._focusWindowChangedId = 0;
        this._layoutItems = null;
        this._ringLayoutItems = null;
        this._detailsButton = null;
        this._detailsLabel = null;
        this._detailsTooltip = null;
        this._optionsTooltip = null;
        this._modeBadgeButton = null;
        this._modeBadgeTooltip = null;

        this._powerWasOnAc = null;
        this._powerPendingOnAc = null;
        this._powerPendingSince = 0;
        this._lastMonoAt = 0;
        this._sleepWatchActive = false;
        this._sleepSubscriptionId = 0;
        this._systemBus = null;

        this._bindSettings();
        this._collector = new Collector.TelemetryCollector();
        this._loadSavedPositions();
        try {
            this._gpuSuspended = this._collector.gpuRuntimeState() === "suspended";
        } catch (e) {
            this._gpuSuspended = false;
        }
        try {
            if (this._draggable) {
                this._dragEndId = this._draggable.connect("drag-end", () => this._onUserDragEnd());
            }
        } catch (e) {
            this._dragEndId = 0;
        }

        this._buildUi();
        this.setHeader(_("CiNitro"));
        this.setContent(this._root);

        this._applyRootStyle();
        this._applyLayout();
        this._applyExpanded();
        this._lastTickAt = Date.now();
        this._lastMonoAt = GLib.get_monotonic_time() / 1000;
        this._scheduleNext(350);
        this._startWatchdog();
        this._watchSystemSleep();
    }

    // ----- settings --------------------------------------------------------
    _bindSettings() {
        this.settings = new Settings.DeskletSettings(this, UUID, this.desklet_id);
        this.settings.bind("expanded", "expanded", this._onExpandedChanged);
        this.settings.bind("refresh_interval", "refreshInterval", this._onIntervalChanged);
        this.settings.bind("temp_unit", "tempUnit", this._onUnitChanged);
        this.settings.bind("show_sensors", "showSensors", this._onShowSensorsChanged);
        this.settings.bind("layout", "layoutMode", this._onLayoutChanged);
        this.settings.bind("ring_layout", "ringLayoutMode", this._onRingLayoutChanged);
        this.settings.bind("width", "widgetWidth", this._onWidthChanged);
        this.settings.bind("opacity", "widgetOpacity", this._onOpacityChanged);
        this.settings.bind("fan_cpu_duty", "fanCpuDuty");
        this.settings.bind("fan_gpu_duty", "fanGpuDuty");
        this.settings.bind("auto_switch_profiles", "autoSwitchProfiles", this._onAutoSwitchChanged);
        this.settings.bind("last_ac_profile", "lastAcProfile");
        this.settings.bind("last_battery_profile", "lastBatteryProfile");
    }

    _onAutoSwitchChanged() {
        // Re-evaluate the settled power state from scratch when toggled.
        this._powerWasOnAc = null;
        this._powerPendingOnAc = null;
        this._powerPendingSince = 0;
    }

    _currentWidth() {
        let width = Number(this.widgetWidth);
        if (!isFinite(width)) width = 380;
        return Math.round(Math.max(320, Math.min(560, width)));
    }

    _currentOpacity() {
        let opacity = Number(this.widgetOpacity);
        if (!isFinite(opacity)) opacity = 88;
        return Math.round(Math.max(40, Math.min(100, opacity)));
    }

    _gridColumns() {
        // Two columns stay readable down to the 320px minimum and keep the
        // expanded panel from growing taller than a 1080p work area.
        return 2;
    }

    _gridCellWidth(cols) {
        const count = cols || 2;
        const gap = 14;
        return Math.max(80, Math.floor((this._currentWidth() - gap * (count - 1)) / count));
    }

    _refreshDelayMs() {
        let interval = Number(this.refreshInterval);
        if (!isFinite(interval) || interval <= 0) interval = 1;
        return Math.max(250, Math.round(interval * 1000));
    }

    _gpuPollDelayMs() {
        const base = this._refreshDelayMs();
        if (this.expanded) return base;
        if (this.layoutMode === "minimal") return Math.max(4000, base * 4);
        return Math.max(2000, base * 2);
    }

    _showDetailsPage() {
        if (!this.expanded) return false;
        return this._acerAvailable !== true || this._activeTab === "details";
    }

    _showControlsPage() {
        return !!(this.expanded && this._acerAvailable === true &&
                  this._activeTab === "controls");
    }

    _setText(label, text) {
        if (!label) return;
        if (label._cnText === text) return;
        label._cnText = text;
        label.set_text(text);
    }

    _setStyle(label, style) {
        if (!label) return;
        const value = style || null;
        if (label._cnStyle === value) return;
        label._cnStyle = value;
        label.style = value;
    }

    _snapshotOptions() {
        return {
            fullSensors: this._showDetailsPage(),
            includeFreq: this.layoutMode === "detailed",
            includeControls: this._showControlsPage(),
            includeFan: this._showDetailsPage(),
        };
    }

    _refreshVisibleFromCache() {
        if (this._lastSnapshot) {
            try {
                this._applySnapshot(this._collector.snapshot(this._snapshotOptions()), false);
            } catch (e) {
                this._applySnapshot(this._lastSnapshot, false);
            }
        }
        if (this._lastGpu) this._applyGpu(this._lastGpu.gpus, this._lastGpu.error, false);
    }

    _gpuAsleepState() {
        return !!this._gpuSuspended;
    }

    _isCompactRings() {
        return this.layoutMode === "minimal" && !this.expanded;
    }

    _useCompactHeader() {
        return this._isCompactRings();
    }

    _ringGap() {
        return this._currentWidth() < 360 ? 6 : 8;
    }

    _baseRingSize() {
        const width = this._currentWidth();
        const gap = this._ringGap();
        const cellWidth = Math.max(64, Math.floor((width - gap * 3) / 4));
        return Math.min(128, Math.max(64, cellWidth - 4));
    }

    _effectiveRingLayout() {
        // Expanded details always show the four rings in one row.
        if (this.layoutMode !== "minimal" || this.expanded || this._gpuAsleepState())
            return "row";
        return this.ringLayoutMode === "square" ? "square" : "row";
    }

    _setRingLayout(layout) {
        if (layout !== "row" && layout !== "square") return;
        if (this.ringLayoutMode === layout) return;
        this.settings.setValue("ring_layout", layout);
        this._onRingLayoutChanged();
    }

    _updateRingLayoutChecks() {
        if (!this._ringLayoutItems) return;
        const active = this.ringLayoutMode === "square" ? "square" : "row";
        for (const mode of ["row", "square"]) {
            const item = this._ringLayoutItems[mode];
            if (item && item.check) item.check.set_text(mode === active ? "✓" : "");
        }
    }

    _configureCompactHeader(compact) {
        if (compact) this._root.add_style_class_name("utw-rings-compact");
        else this._root.remove_style_class_name("utw-rings-compact");
        if (this._markLabel) this._markLabel.visible = !compact;
        if (this._titleButton) this._titleButton.visible = !compact;
    }

    _openProjectPage() {
        try {
            Util.spawn(["xdg-open", PROJECT_URL]);
        } catch (e) {
            this._logError("could not open project page", e);
        }
    }

    _inStage() {
        try {
            return !!(this._root && typeof this._root.get_stage === "function" &&
                      this._root.get_stage() !== null);
        } catch (e) {
            return false;
        }
    }

    _layoutContentWidth() {
        if (!this._isCompactRings()) return this._currentWidth();
        this._configureCompactHeader(true);
        const asleep = this._gpuAsleepState();
        const layout = this._effectiveRingLayout();
        const cellsPerRow = (asleep || layout === "square") ? 2 : 4;
        const gap = this._ringGap();
        const rowWidth = this._baseRingSize() * cellsPerRow + gap * (cellsPerRow - 1);
        let headerWidth = 0;
        // Asking St for preferred widths before the widget is on the stage
        // triggers St-CRITICAL warnings and returns unstyled sizes, which can
        // clip the header on startup. The fallback below is exact for the
        // ring row; the width is resynced once the actor is mapped and the
        // thermal badge is visible.
        if (this._inStage() && this._headerRow) {
            const pref = this._headerRow.get_preferred_width(-1);
            headerWidth = Math.max(pref[1] || 0, pref[0] || 0);
        }
        return Math.round(Math.max(160, rowWidth, headerWidth));
    }

    _positionsFilePath() {
        return GLib.build_filenamev([GLib.get_user_config_dir(), "cinitro", "positions.json"]);
    }

    _loadSavedPositions() {
        try {
            const [ok, contents] = GLib.file_get_contents(this._positionsFilePath());
            if (!ok || !contents) return;
            const data = JSON.parse(ByteArray.toString(contents));
            if (!data || typeof data !== "object") return;
            for (const key of ["detailed", "minimal-row", "minimal-square", "minimal-sleep"]) {
                const pos = data[key];
                if (Array.isArray(pos) && pos.length === 2 &&
                    isFinite(Number(pos[0])) && isFinite(Number(pos[1]))) {
                    this._savedPositions[key] = {
                        x: Math.round(Number(pos[0])),
                        y: Math.round(Number(pos[1])),
                    };
                }
            }
        } catch (e) {
            // Missing or malformed positions file: start fresh.
        }
    }

    _writeSavedPositions() {
        try {
            const path = this._positionsFilePath();
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 493);
            const data = {};
            for (const key of Object.keys(this._savedPositions)) {
                const pos = this._savedPositions[key];
                data[key] = [Math.round(pos.x), Math.round(pos.y)];
            }
            GLib.file_set_contents(path, JSON.stringify(data, null, 2) + "\n");
        } catch (e) {
            this._logError("saving positions failed", e);
        }
    }

    _savePositionForState(key, x, y) {
        if (!key) return;
        const px = Math.round(x);
        const py = Math.round(y);
        const old = this._savedPositions[key];
        if (old && old.x === px && old.y === py) return;
        this._savedPositions[key] = { x: px, y: py };
        this._writeSavedPositions();
    }

    _collapsedStateKey() {
        if (this.layoutMode === "detailed") return "detailed";
        if (this._gpuAsleepState()) return "minimal-sleep";
        return this.ringLayoutMode === "square" ? "minimal-square" : "minimal-row";
    }

    _positionInWorkArea(x, y, w, h) {
        const area = this._workAreaForRect({ x: x, y: y, width: w, height: h });
        if (!area) return { x: Math.round(x), y: Math.round(y) };
        return {
            x: Math.round(Math.max(area.x, Math.min(x, area.x + area.width - w))),
            y: Math.round(Math.max(area.y, Math.min(y, area.y + area.height - h))),
        };
    }

    _placeAtPosition(x, y) {
        if (!this.actor) return false;
        const [w, h] = this.actor.get_transformed_size();
        if (!(w > 1 && h > 1)) return false;
        const pos = this._positionInWorkArea(x, y, w, h);
        this.actor.set_position(pos.x, pos.y);
        this._baseX = pos.x;
        this._baseY = pos.y;
        this._autoOffsetX = 0;
        this._autoOffsetY = 0;
        return pos;
    }

    _rememberCurrentPosition() {
        if (!this.actor || this.expanded) return;
        const x = this.actor.x;
        const y = this.actor.y;
        const [w, h] = this.actor.get_transformed_size();
        if (!(w > 1 && h > 1)) return;
        const pos = this._positionInWorkArea(x, y, w, h);
        if (pos.x !== Math.round(x) || pos.y !== Math.round(y))
            this.actor.set_position(pos.x, pos.y);
        const key = this._collapsedStateKey();
        this._positionedStateKey = key;
        this._baseX = pos.x;
        this._baseY = pos.y;
        this._autoOffsetX = 0;
        this._autoOffsetY = 0;
        this._savePositionForState(key, pos.x, pos.y);
    }

    _onUserDragEnd() {
        if (this._destroyed || !this.actor || !this.actor.mapped) return;
        const x = this.actor.x;
        const y = this.actor.y;
        const [w, h] = this.actor.get_transformed_size();
        if (!(w > 1 && h > 1)) return;
        const pos = this._positionInWorkArea(x, y, w, h);
        if (pos.x !== Math.round(x) || pos.y !== Math.round(y))
            this.actor.set_position(pos.x, pos.y);
        this._baseX = pos.x;
        this._baseY = pos.y;
        this._autoOffsetX = 0;
        this._autoOffsetY = 0;
        if (!this.expanded) {
            const key = this._collapsedStateKey();
            this._positionedStateKey = key;
            this._savePositionForState(key, pos.x, pos.y);
            this._pendingSaveAfterSettle = false;
            this._pendingReturnStateKey = null;
            this._userMovedWhileExpanded = false;
        } else {
            this._pendingSaveAfterSettle = true;
            this._pendingReturnStateKey = null;
            this._userMovedWhileExpanded = true;
        }
    }

    _initialPositionSetup() {
        this._initialPositioned = true;
        this._clampToWorkArea();
        if (this.expanded) {
            this._positionedStateKey = null;
            return;
        }
        const key = this._collapsedStateKey();
        const saved = this._savedPositions[key];
        if (saved) {
            const pos = this._placeAtPosition(saved.x, saved.y);
            this._positionedStateKey = key;
            if (pos && (pos.x !== saved.x || pos.y !== saved.y))
                this._savePositionForState(key, pos.x, pos.y);
            this._pendingSaveAfterSettle = false;
        } else {
            this._rememberCurrentPosition();
        }
    }

    _workAreaForRect(rect) {
        const monitors = Main.layoutManager.monitors || [];
        let best = null;
        let bestOverlap = -1;
        for (const monitor of monitors) {
            const iw = Math.max(0, Math.min(rect.x + rect.width, monitor.x + monitor.width) -
                Math.max(rect.x, monitor.x));
            const ih = Math.max(0, Math.min(rect.y + rect.height, monitor.y + monitor.height) -
                Math.max(rect.y, monitor.y));
            const overlap = iw * ih;
            if (overlap > bestOverlap) {
                bestOverlap = overlap;
                best = monitor;
            }
        }
        if (!best) best = Main.layoutManager.primaryMonitor;
        if (!best) return null;
        const index = best.index !== undefined ? best.index : monitors.indexOf(best);
        try {
            const ws = global.workspace_manager.get_active_workspace();
            if (ws && typeof ws.get_work_area_for_monitor === "function") {
                const area = ws.get_work_area_for_monitor(index);
                if (area && area.width > 0 && area.height > 0) {
                    return { x: area.x, y: area.y, width: area.width, height: area.height };
                }
            }
        } catch (e) {
            // Fall back to full monitor geometry.
        }
        return { x: best.x, y: best.y, width: best.width, height: best.height };
    }

    _syncBasePosition(x, y) {
        if (this._baseX === null || this._baseY === null) {
            this._baseX = x;
            this._baseY = y;
            this._autoOffsetX = 0;
            this._autoOffsetY = 0;
            return;
        }
        const expectedX = this._baseX + this._autoOffsetX;
        const expectedY = this._baseY + this._autoOffsetY;
        if (Math.abs(x - expectedX) > 1 || Math.abs(y - expectedY) > 1) {
            this._baseX = x;
            this._baseY = y;
            this._autoOffsetX = 0;
            this._autoOffsetY = 0;
            if (this._initialClampDone) {
                if (!this.expanded) {
                    const key = this._collapsedStateKey();
                    this._positionedStateKey = key;
                    this._savePositionForState(key, x, y);
                    this._pendingSaveAfterSettle = false;
                } else {
                    this._pendingSaveAfterSettle = true;
                }
            }
        }
    }

    _prepareGeometryChange() {
        if (!this._root || !this.actor || !this.actor.mapped) return;
        if (!this._initialPositioned) return;
        if (!this._pendingResize) {
            const [w, h] = this.actor.get_transformed_size();
            if (!(w > 1 && h > 1)) return;
            const x = this.actor.x;
        const y = this.actor.y;
            const area = this._workAreaForRect({ x: x, y: y, width: w, height: h });
            if (!area) return;
            this._syncBasePosition(x, y);
            const leftGap = x - area.x;
            const rightGap = area.x + area.width - (x + w);
            const topGap = y - area.y;
            const bottomGap = area.y + area.height - (y + h);
            this._pendingResize = {
                rect: { x: x, y: y, width: w, height: h },
                area: area,
                anchorH: rightGap < leftGap ? "right" : "left",
                anchorV: bottomGap < topGap ? "bottom" : "top",
            };
        }
        this._schedulePendingAnchor();
    }

    _schedulePendingAnchor() {
        if (this._anchorTimerId) return;
        this._anchorTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            this._anchorTimerId = 0;
            if (!this._destroyed) {
                try {
                    this._applyPendingAnchor();
                } catch (e) {
                    this._logError("position update failed", e);
                }
            }
            return false;
        });
    }

    _applyPendingAnchor() {
        const pending = this._pendingResize;
        this._pendingResize = null;
        if (!pending || !this.actor) return;
        const x = this.actor.x;
        const y = this.actor.y;
        const [w, h] = this.actor.get_transformed_size();
        const old = pending.rect;
        const key = this._collapsedStateKey();
        const pendingReturn = !this.expanded && this._pendingReturnStateKey === key;
        if (pendingReturn) this._pendingReturnStateKey = null;
        const stateChanged = !this.expanded && key !== this._positionedStateKey;

        if (pendingReturn || stateChanged) {
            const saved = this._savedPositions[key];
            if (saved) {
                const pos = this._positionInWorkArea(saved.x, saved.y, w, h);
                if (Math.abs(pos.x - x) >= 0.5 || Math.abs(pos.y - y) >= 0.5)
                    this.actor.set_position(pos.x, pos.y);
                this._baseX = pos.x;
                this._baseY = pos.y;
                this._autoOffsetX = 0;
                this._autoOffsetY = 0;
                this._positionedStateKey = key;
                this._pendingSaveAfterSettle = false;
                if (pos.x !== saved.x || pos.y !== saved.y)
                    this._savePositionForState(key, pos.x, pos.y);
                this._scheduleLayoutClamp();
                return;
            }
        }

        let newX = pending.anchorH === "right" ? old.x + old.width - w : old.x;
        let newY = pending.anchorV === "bottom" ? old.y + old.height - h : old.y;
        const area = pending.area;
        newX = Math.round(Math.max(area.x, Math.min(newX, area.x + area.width - w)));
        newY = Math.round(Math.max(area.y, Math.min(newY, area.y + area.height - h)));
        if (Math.abs(newX - x) >= 0.5 || Math.abs(newY - y) >= 0.5) {
            if (this._baseX === null || this._baseY === null) {
                this._baseX = x;
                this._baseY = y;
            }
            const dx = newX - x;
            const dy = newY - y;
            this.actor.set_position(newX, newY);
            this._autoOffsetX += dx;
            this._autoOffsetY += dy;
        }
        if (stateChanged) {
            const ax = this.actor.x;
            const ay = this.actor.y;
            this._baseX = Math.round(ax);
            this._baseY = Math.round(ay);
            this._autoOffsetX = 0;
            this._autoOffsetY = 0;
            this._positionedStateKey = key;
            this._pendingSaveAfterSettle = true;
        }
        this._scheduleLayoutClamp();
    }

    _scheduleLayoutClamp() {
        if (!this.actor || !this.actor.mapped) return;
        if (this._clampTimerId) {
            this._removeSource(this._clampTimerId);
            this._clampTimerId = 0;
        }
        this._clampTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
            this._clampTimerId = 0;
            if (!this._destroyed) {
                try {
                    this._clampToWorkArea(true);
                    if (this._pendingSaveAfterSettle && !this.expanded) {
                        this._rememberCurrentPosition();
                        this._pendingSaveAfterSettle = false;
                        this._userMovedWhileExpanded = false;
                        this._pendingReturnStateKey = null;
                    }
                } catch (e) {
                    this._logError("layout clamp failed", e);
                }
            }
            return false;
        });
    }

    _clampToWorkArea(trackOffset) {
        if (!this.actor || !this.actor.mapped) return;
        const [w, h] = this.actor.get_transformed_size();
        if (!(w > 1 && h > 1)) return;
        const x = this.actor.x;
        const y = this.actor.y;
        const area = this._workAreaForRect({ x: x, y: y, width: w, height: h });
        if (!area) return;
        const newX = Math.round(Math.max(area.x, Math.min(x, area.x + area.width - w)));
        const newY = Math.round(Math.max(area.y, Math.min(y, area.y + area.height - h)));
        if (newX !== Math.round(x) || newY !== Math.round(y)) {
            if (trackOffset) {
                if (this._baseX === null || this._baseY === null) {
                    this._baseX = x;
                    this._baseY = y;
                }
                this._autoOffsetX += newX - x;
                this._autoOffsetY += newY - y;
            }
            this.actor.set_position(newX, newY);
        }
    }

    _applyRootStyle(geometryMayChange) {
        if (geometryMayChange) this._prepareGeometryChange();
        const compactHeader = this._useCompactHeader();
        this._configureCompactHeader(compactHeader);
        const width = this._layoutContentWidth();
        this._compactWidth = width;
        const alpha = (this._currentOpacity() / 100).toFixed(2);
        this._root.style = "width: " + width + "px; background-color: rgba(13, 17, 23, " + alpha + ");";
    }

    _syncCompactWidth(skipAnchor) {
        if (this._destroyed || !this._root || !this._isCompactRings()) return false;
        if (!this._inStage()) return false;
        const wanted = this._layoutContentWidth();
        this._compactWidthDirty = false;
        if (wanted === this._compactWidth) return false;
        this._applyRingLayout(!!skipAnchor);
        return true;
    }

    _onExpandedChanged() {
        if (this.expanded) {
            this._activeTab = this._acerAvailable === true ? "controls" : "details";
            this._applyPageVisibility();
        }
        this._applyExpanded();
    }

    _onIntervalChanged() {
        this._scheduleNext(this._refreshDelayMs());
    }

    _onUnitChanged() {
        if (this._lastSnapshot) this._applySnapshot(this._lastSnapshot, false);
        if (this._lastGpu) this._applyGpu(this._lastGpu.gpus, this._lastGpu.error, false);
    }

    _onShowSensorsChanged() {
        this._applyExpanded();
    }

    _onLayoutChanged() {
        this._applyLayout();
    }

    _onRingLayoutChanged() {
        if (!this._minimalBody) return;
        this._applyRingLayout();
        this._refreshVisibleFromCache();
        this._queueRepaintIdle();
    }

    _onWidthChanged() {
        this._applyRootStyle(true);
        if (this._minimalBody) this._buildMinimalRings();
        if (this._lastSnapshot) this._applySnapshot(this._lastSnapshot, false);
        if (this._lastGpu) this._applyGpu(this._lastGpu.gpus, this._lastGpu.error, false);
        this._queueRepaintIdle();
    }

    _onOpacityChanged() {
        this._applyRootStyle(false);
    }

    _setLayout(layout) {
        if (layout !== "detailed" && layout !== "minimal") return;
        if (this.layoutMode === layout) return;
        this.settings.setValue("layout", layout);
        this._applyLayout();
    }

    _applyLayout() {
        if (!this._detailedBody || !this._minimalBody) return;
        this._prepareGeometryChange();
        const minimal = this.layoutMode === "minimal";
        this._detailedBody.visible = !minimal;
        this._minimalBody.visible = minimal;

        if (this._layoutItems) {
            const activeMode = minimal ? "minimal" : "detailed";
            for (const mode of ["detailed", "minimal"]) {
                const item = this._layoutItems[mode];
                if (item && item.check) item.check.set_text(mode === activeMode ? "✓" : "");
            }
        }

        this._applyRingLayout();
        this._refreshVisibleFromCache();
        if (minimal) {
            this._applyAllRings();
            this._queueRepaintIdle();
        }
    }

    _applyRingLayout(skipAnchor) {
        if (!this._root || !this._minimalBody) return;
        this._applyRootStyle(!skipAnchor);
        this._updateRingLayoutChecks();
        const sig = this._layoutContentWidth() + ":" +
            (this._isCompactRings() ? "c" : "n") + ":" +
            (this._gpuAsleepState() ? "s" : "a") + ":" +
            this._effectiveRingLayout() + ":" + this._baseRingSize();
        if (sig !== this._ringSig) this._buildMinimalRings();
        this._lastGpuPollAt = 0;
        this._gpuIdleStreak = 0;
        this._gpuIdleBackoffUntil = 0;
        this._root.queue_relayout();
        this.actor.queue_relayout();
    }

    _toggleExpanded() {
        const next = !this.expanded;
        if (next) {
            this._activeTab = this._acerAvailable === true ? "controls" : "details";
            this._applyPageVisibility();
            this._queueRepaintIdle();
        }
        this.settings.setValue("expanded", next);
        this._applyExpanded();
    }

    _applyExpanded() {
        this._prepareGeometryChange();
        const expanded = !!this.expanded;
        const wasExpanded = this._lastExpandedState;
        this._lastExpandedState = expanded;
        if (wasExpanded && !expanded && !this._userMovedWhileExpanded)
            this._pendingReturnStateKey = this._collapsedStateKey();
        this._expandedBox.visible = expanded;
        this._gpuSpecs.visible = expanded && this._gpuSpecsHasText;
        this._ramExtra.visible = expanded;
        this._sensorsSection.visible = !!this.showSensors;
        this._setText(this._detailsLabel, expanded ? "LESS ▴" : "DETAILS ▾");
        this._applyPageVisibility();
        this._applyRingLayout();
        this._refreshVisibleFromCache();
        this._queueRepaintIdle();
    }

    _applyPageVisibility() {
        const hasAcer = this._acerAvailable === true;
        this._tabBar.visible = hasAcer;
        if (hasAcer) {
            const showControls = this._activeTab === "controls";
            this._controlsPage.visible = showControls;
            this._detailsPage.visible = !showControls;
            this._styleTab(this._tabControls, showControls);
            this._styleTab(this._tabDetails, !showControls);
        } else {
            this._controlsPage.visible = false;
            this._detailsPage.visible = true;
        }
    }

    _styleTab(ref, active) {
        if (!ref) return;
        if (active) {
            this._setStyle(ref.button,
                "background-color: rgba(88, 166, 255, 0.15); border-color: rgba(88, 166, 255, 0.42);");
            this._setStyle(ref.label, "color: #e6edf3;");
        } else {
            this._setStyle(ref.button, null);
            this._setStyle(ref.label, null);
        }
    }

    _setActiveTab(tab) {
        if (tab !== "controls" && tab !== "details") return;
        if (this._activeTab === tab) return;
        this._prepareGeometryChange();
        this._activeTab = tab;
        this._applyPageVisibility();
        this._refreshVisibleFromCache();
        this._queueRepaintIdle();
        this._root.queue_relayout();
        this.actor.queue_relayout();
    }

    // ----- UI construction -------------------------------------------------
    _divider() {
        const divider = new St.Widget({ style_class: "utw-divider", x_expand: true });
        divider.set_height(1);
        return divider;
    }

    _buildUi() {
        this._root = new St.BoxLayout({ vertical: true, style_class: "utw-root" });

        this._buildHeader();

        this._detailedBody = vbox(0, "utw-detailed-body");
        addFull(this._detailedBody, this._buildCpuCard());
        addFull(this._detailedBody, this._divider());
        addFull(this._detailedBody, this._buildGpuCard());
        addFull(this._detailedBody, this._divider());
        addFull(this._detailedBody, this._buildRamCard());
        addFull(this._root, this._detailedBody);

        this._minimalBody = vbox(0, "utw-ring-grid");
        addFull(this._root, this._minimalBody);
        this._buildMinimalRings();

        addFull(this._root, this._buildExpanded());
    }

    _makeMenuButton(text) {
        const label = makeLabel(text + " ▾", "utw-toggle-label");
        const button = new St.Button({
            style_class: "utw-toggle utw-header-menu",
            reactive: true,
            can_focus: true,
            track_hover: true,
        });
        if (typeof button.set_alignment === "function")
            button.set_alignment(St.Align.MIDDLE, St.Align.MIDDLE);
        button.add_actor(label);
        return { button: button, label: label };
    }

    _makeDropdownSeparator() {
        const sep = new St.Widget({ style_class: "utw-drop-sep", x_expand: true });
        sep.set_height(1);
        return sep;
    }

    _makeDropdownItem(text, onActivate, checkable) {
        const row = hbox(4, "utw-drop-item-row");
        row.x_expand = true;
        row.x_align = Clutter.ActorAlign.FILL;

        let check = null;
        if (checkable) {
            check = makeLabel("", "utw-drop-check");
            addInRow(row, check, false);
        }
        const label = makeLabel(text, "utw-drop-item-label");
        addInRow(row, label, true);

        const button = new St.Button({
            style_class: "utw-drop-item",
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
        });
        if (typeof button.set_alignment === "function")
            button.set_alignment(St.Align.START, St.Align.MIDDLE);
        button.add_actor(row);
        button.connect("clicked", () => {
            this._closeDropdowns();
            onActivate();
        });
        return { button: button, label: label, check: check };
    }

    _buildMenus() {
        // Dropdowns are plain St actors rather than ui.popupMenu menus: a
        // PopupMenu grabs the stage and conflicts with the desklet's own
        // context-menu manager, which can leave Cinnamon stuck in a modal grab.
        this._dropdownBackdrop = new St.Widget({
            style_class: "utw-dropdown-backdrop",
            reactive: true,
            visible: false,
        });
        Main.uiGroup.add_actor(this._dropdownBackdrop);
        this._dropdownBackdrop.connect("button-press-event", () => {
            this._closeDropdowns();
            return Clutter.EVENT_STOP;
        });

        const optionsMenu = vbox(0, "utw-dropdown");
        optionsMenu.reactive = true;
        const detailed = this._makeDropdownItem(
            _("Detailed cards"), () => this._setLayout("detailed"), true);
        const minimal = this._makeDropdownItem(
            _("Minimal rings"), () => this._setLayout("minimal"), true);
        const ringRow = this._makeDropdownItem(
            _("Ring layout: Row"), () => this._setRingLayout("row"), true);
        const ringSquare = this._makeDropdownItem(
            _("Ring layout: Square"), () => this._setRingLayout("square"), true);
        const configure = this._makeDropdownItem(
            _("Configure…"), () => this.configureDesklet(), false);
        optionsMenu.add_actor(detailed.button);
        optionsMenu.add_actor(minimal.button);
        optionsMenu.add_actor(this._makeDropdownSeparator());
        optionsMenu.add_actor(ringRow.button);
        optionsMenu.add_actor(ringSquare.button);
        optionsMenu.add_actor(this._makeDropdownSeparator());
        optionsMenu.add_actor(configure.button);

        this._dropdowns = {
            options: { button: this._optionsButton, menu: optionsMenu },
        };
        this._layoutItems = { detailed: detailed, minimal: minimal };
        this._ringLayoutItems = { row: ringRow, square: ringSquare };

        for (const name of Object.keys(this._dropdowns)) {
            const dropdown = this._dropdowns[name];
            Main.uiGroup.add_actor(dropdown.menu);
            dropdown.menu.hide();
        }

        this._optionsButton.connect("clicked", () => this._toggleDropdown("options"));

        // The backdrop makes the whole menu clickable even where it extends
        // past the desklet and closes the menu on clicks on the desktop or
        // other windows, without installing a modal grab.
        this._outsideClickId = global.stage.connect("captured-event", (actor, event) => {
            if (this._destroyed || !this._openDropdown) return Clutter.EVENT_PROPAGATE;
            if (event.type() === Clutter.EventType.KEY_PRESS &&
                event.get_key_symbol() === Clutter.KEY_Escape) {
                this._closeDropdowns();
                return Clutter.EVENT_STOP;
            }
            if (event.type() !== Clutter.EventType.BUTTON_PRESS) return Clutter.EVENT_PROPAGATE;
            const source = event.get_source();
            if (!this._isInsideDropdown(source)) {
                const viaBackdrop = source === this._dropdownBackdrop;
                this._closeDropdowns();
                if (viaBackdrop) return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._focusWindowChangedId = global.display.connect("notify::focus-window", () => {
            if (!this._destroyed) this._closeDropdowns();
        });
    }

    _isInsideDropdown(source) {
        if (!source || !this._dropdowns) return false;
        for (const name of Object.keys(this._dropdowns)) {
            const dropdown = this._dropdowns[name];
            for (const ancestor of [dropdown.menu, dropdown.button]) {
                let node = source;
                while (node) {
                    if (node === ancestor) return true;
                    node = node.get_parent();
                }
            }
        }
        return false;
    }

    _positionDropdown(name) {
        const dropdown = this._dropdowns[name];
        if (!dropdown) return;
        const menu = dropdown.menu;
        const button = dropdown.button;
        const [bx, by] = button.get_transformed_position();
        const [bw, bh] = button.get_transformed_size();
        const preferredW = menu.get_preferred_width(-1);
        const preferredH = menu.get_preferred_height(-1);
        const menuW = preferredW[1] || preferredW[0] || 150;
        const menuH = preferredH[1] || preferredH[0] || 100;
        const monitor = Main.layoutManager.findMonitorForActor(this.actor) || {
            x: 0, y: 0, width: global.screen_width, height: global.screen_height,
        };
        let x = bx + bw - menuW;
        let y = by + bh + 4;
        x = Math.max(monitor.x + 4, Math.min(x, monitor.x + monitor.width - menuW - 4));
        y = Math.max(monitor.y + 4, Math.min(y, monitor.y + monitor.height - menuH - 4));
        menu.set_position(Math.round(x), Math.round(y));
    }

    _fitDropdownBackdrop() {
        const backdrop = this._dropdownBackdrop;
        if (!backdrop) return;
        let minX = 0;
        let minY = 0;
        let maxX = global.screen_width;
        let maxY = global.screen_height;
        const monitors = Main.layoutManager.monitors || [];
        if (monitors.length) {
            minX = monitors[0].x;
            minY = monitors[0].y;
            maxX = monitors[0].x + monitors[0].width;
            maxY = monitors[0].y + monitors[0].height;
            for (const monitor of monitors) {
                minX = Math.min(minX, monitor.x);
                minY = Math.min(minY, monitor.y);
                maxX = Math.max(maxX, monitor.x + monitor.width);
                maxY = Math.max(maxY, monitor.y + monitor.height);
            }
        }
        backdrop.set_position(Math.round(minX), Math.round(minY));
        backdrop.set_size(Math.max(1, Math.round(maxX - minX)), Math.max(1, Math.round(maxY - minY)));
    }

    _grabDropdownInput() {
        if (this._dropdownModalActive) return true;
        if (typeof Main.pushModal !== "function") {
            this._dropdownModalActive = true;
            return true;
        }
        try {
            this._dropdownModalActive = !!Main.pushModal(this._root);
        } catch (e) {
            this._dropdownModalActive = false;
        }
        return this._dropdownModalActive;
    }

    _releaseDropdownInput() {
        if (!this._dropdownModalActive) return;
        this._dropdownModalActive = false;
        if (typeof Main.popModal !== "function") return;
        try {
            Main.popModal(this._root);
        } catch (e) {
            // Already released (for example by actor destruction).
        }
    }

    _toggleDropdown(name) {
        if (!this._dropdowns || !this._dropdowns[name]) return;
        const wasOpen = this._openDropdown === name;
        this._closeDropdowns();
        if (wasOpen) return;
        if (!this._grabDropdownInput()) return;
        const dropdown = this._dropdowns[name];
        if (this._dropdownBackdrop) {
            this._fitDropdownBackdrop();
            this._dropdownBackdrop.show();
            if (typeof Main.uiGroup.set_child_above_sibling === "function")
                Main.uiGroup.set_child_above_sibling(this._dropdownBackdrop, null);
        }
        dropdown.menu.show();
        if (typeof Main.uiGroup.set_child_above_sibling === "function")
            Main.uiGroup.set_child_above_sibling(dropdown.menu, null);
        this._positionDropdown(name);
        this._openDropdown = name;
    }

    _closeDropdowns() {
        if (this._dropdownBackdrop) this._dropdownBackdrop.hide();
        if (this._dropdowns) {
            for (const name of Object.keys(this._dropdowns))
                this._dropdowns[name].menu.hide();
        }
        this._openDropdown = null;
        this._releaseDropdownInput();
    }

    _buildHeader() {
        const headerRow = hbox(5, "utw-header-row");
        this._headerRow = headerRow;
        this._markLabel = makeLabel("◆", "utw-mark");
        addInRow(headerRow, this._markLabel, false);
        this._titleButton = new St.Button({
            style_class: "utw-title-button",
            reactive: true,
            can_focus: true,
            track_hover: true,
        });
        if (typeof this._titleButton.set_alignment === "function")
            this._titleButton.set_alignment(St.Align.MIDDLE, St.Align.MIDDLE);
        this._titleLabel = makeLabel("CINITRO", "utw-title");
        this._titleButton.add_actor(this._titleLabel);
        addInRow(headerRow, this._titleButton, false);
        this._titleButton.connect("clicked", () => this._openProjectPage());
        this._titleTooltip = new Tooltips.Tooltip(
            this._titleButton,
            _("Open CiNitro on GitHub")
        );
        this._modeBadgeButton = new St.Button({
            style_class: "utw-mode-badge-button",
            reactive: true,
            can_focus: true,
            track_hover: true,
            visible: false,
        });
        if (typeof this._modeBadgeButton.set_alignment === "function")
            this._modeBadgeButton.set_alignment(St.Align.MIDDLE, St.Align.MIDDLE);
        this._modeBadge = makeLabel("", "utw-mode-badge");
        this._modeBadgeButton.add_actor(this._modeBadge);
        addInRow(headerRow, this._modeBadgeButton, false);
        this._modeBadgeButton.connect("clicked", () => this._cycleThermalMode());
        this._modeBadgeTooltip = new Tooltips.Tooltip(
            this._modeBadgeButton,
            _("Click to cycle thermal mode")
        );
        addInRow(headerRow, makeSpacer(), true);

        const options = this._makeMenuButton(_("OPTIONS"));
        this._optionsButton = options.button;
        this._optionsLabel = options.label;
        addInRow(headerRow, options.button, false);
        this._optionsTooltip = new Tooltips.Tooltip(
            options.button,
            _("Layout and desklet options")
        );

        this._detailsLabel = makeLabel(this.expanded ? "LESS ▴" : "DETAILS ▾",
            "utw-toggle-label");
        this._detailsButton = new St.Button({
            style_class: "utw-toggle utw-header-menu",
            reactive: true,
            can_focus: true,
            track_hover: true,
        });
        if (typeof this._detailsButton.set_alignment === "function")
            this._detailsButton.set_alignment(St.Align.MIDDLE, St.Align.MIDDLE);
        this._detailsButton.add_actor(this._detailsLabel);
        this._detailsButton.connect("clicked", () => this._toggleExpanded());
        this._detailsTooltip = new Tooltips.Tooltip(
            this._detailsButton,
            _("Show or hide controls and telemetry")
        );
        addInRow(headerRow, this._detailsButton, false);

        addFull(this._root, headerRow);
        this._buildMenus();
    }

    _createRingActors() {
        // Ring actors are created once and only moved/sized afterwards. GPU
        // sleep/wake transitions used to destroy and rebuild them every time,
        // which produced a large number of signal-connected garbage actors.
        const specs = [
            { key: "cpu", title: "CPU", rgb: RGB.cpu },
            { key: "gpu", title: "GPU", rgb: RGB.gpu },
            { key: "ram", title: "RAM", rgb: RGB.ram },
            { key: "vram", title: "VRAM", rgb: RGB.vram },
        ];
        this._ringCells = {};
        this._ringRows = [
            hbox(this._ringGap(), "utw-ring-row"),
            hbox(this._ringGap(), "utw-ring-row"),
        ];
        for (const spec of specs) {
            const cell = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                style_class: "utw-ring-cell",
            });
            const ring = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                style_class: "utw-ring",
            });
            ring.x_align = Clutter.ActorAlign.CENTER;
            ring.y_align = Clutter.ActorAlign.CENTER;

            const area = new St.DrawingArea();
            const gauge = new RingGauge(area, spec.rgb);
            ring.add_actor(area);

            const labels = vbox(0, "utw-ring-labels");
            labels.x_align = Clutter.ActorAlign.CENTER;
            labels.y_align = Clutter.ActorAlign.CENTER;

            const title = makeLabel(spec.title, "utw-ring-title");
            labels.add_actor(title);
            const value = makeLabel("—", "utw-ring-value");
            labels.add_actor(value);
            ring.add_actor(labels);
            cell.add_actor(ring);

            this._ringCells[spec.key] = {
                key: spec.key,
                rgb: spec.rgb,
                cell: cell,
                ring: ring,
                area: area,
                gauge: gauge,
                titleLabel: title,
                title: spec.title,
                value: value,
                valueSize: 14,
            };
        }
        for (const row of this._ringRows) addFull(this._minimalBody, row);
    }

    _buildMinimalRings() {
        if (!this._minimalBody) return;
        if (!this._ringRows || !Object.keys(this._ringCells).length)
            this._createRingActors();
        this._layoutMinimalRings();
    }

    _layoutMinimalRings() {
        if (!this._ringRows || !Object.keys(this._ringCells).length) return;
        const asleep = this._gpuAsleepState();
        const compact = this._isCompactRings();
        const layout = this._effectiveRingLayout();
        const width = this._layoutContentWidth();
        const gap = this._ringGap();
        const ringSize = this._baseRingSize();
        this._ringSig = width + ":" + (compact ? "c" : "n") + ":" +
            (asleep ? "s" : "a") + ":" + layout + ":" + ringSize;

        if (layout === "square")
            this._minimalBody.add_style_class_name("utw-ring-grid-square");
        else
            this._minimalBody.remove_style_class_name("utw-ring-grid-square");

        let rowKeys;
        if (layout === "square")
            rowKeys = [["cpu", "ram"], ["gpu", "vram"]];
        else if (asleep)
            rowKeys = [["cpu", "ram"]];
        else
            rowKeys = [["cpu", "gpu", "ram", "vram"]];

        const keys = Object.keys(this._ringCells);
        for (const key of keys) {
            const cell = this._ringCells[key].cell;
            const parent = cell.get_parent();
            if (parent) parent.remove_actor(cell);
        }
        const cellsPerRow = rowKeys[0].length;
        const cellWidth = Math.max(60, Math.floor((width - gap * (cellsPerRow - 1)) / cellsPerRow));
        const titleSize = Math.max(8, Math.min(14, Math.round(ringSize * 0.115)));
        const valueSize = Math.max(11, Math.min(20, Math.round(ringSize * 0.16)));

        for (let i = 0; i < this._ringRows.length; i++) {
            const row = this._ringRows[i];
            const rowSpec = rowKeys[i];
            row.visible = !!rowSpec;
            if (!rowSpec) continue;
            row.style_class = boxStyle(gap, "utw-ring-row");
            for (const key of rowSpec) row.add_actor(this._ringCells[key].cell);
        }

        for (const key of keys) {
            const cell = this._ringCells[key];
            cell.cell.set_width(cellWidth);
            cell.cell.set_height(ringSize);
            cell.ring.set_size(ringSize, ringSize);
            cell.area.set_size(ringSize, ringSize);
            this._setStyle(cell.titleLabel, "color: rgb(" + cell.rgb.join(",") +
                "); font-size: " + titleSize + "px;");
            cell.valueSize = valueSize;
        }
        this._applyAllRings();
    }

    _applyRing(key) {
        const cell = this._ringCells[key];
        const data = this._minimalData[key];
        if (!cell || !data) return;
        cell.gauge.setValue(data.pct);
        this._setText(cell.value, data.text);
        this._setStyle(cell.value, "color: " + data.color +
            "; font-size: " + cell.valueSize + "px;");
    }

    _applyAllRings() {
        for (const key of Object.keys(this._ringCells)) this._applyRing(key);
    }

    _buildSparkArea(height) {
        const area = new St.DrawingArea();
        area.set_height(height);
        return area;
    }

    _buildCpuCard() {
        const card = vbox(5, "utw-card");
        const top = hbox(7);

        // The expanding title group keeps the model label from being sized
        // from its initial placeholder before the first sample arrives.
        const titleGroup = hbox(6);
        addInRow(titleGroup, makeLabel("CPU", "utw-res utw-res-cpu"), false);
        this._cpuModel = makeLabel(this._collector.cpuModel || "CPU", "utw-res-sub");
        addInRow(titleGroup, this._cpuModel, true);
        addInRow(top, titleGroup, true);

        this._cpuLoad = makeLabel("—%", "utw-big");
        addInRow(top, this._cpuLoad, false);
        this._cpuTemp = makeLabel("—", "utw-temp");
        addInRow(top, this._cpuTemp, false);
        addFull(card, top);

        const sparkArea = this._buildSparkArea(32);
        addFull(card, sparkArea);
        this._cpuSpark = new Sparkline(sparkArea, RGB.cpu, MAX_HISTORY);

        this._cpuFoot = makeLabel("— GHz · — threads", "utw-foot");
        addFull(card, this._cpuFoot);
        return card;
    }

    _buildGpuCard() {
        const card = vbox(5, "utw-card");
        const top = hbox(7);

        const titleGroup = hbox(6);
        addInRow(titleGroup, makeLabel("GPU", "utw-res utw-res-gpu"), false);
        this._gpuName = makeLabel(_("detecting…"), "utw-res-sub");
        addInRow(titleGroup, this._gpuName, true);
        addInRow(top, titleGroup, true);

        this._gpuLoad = makeLabel("—%", "utw-big");
        addInRow(top, this._gpuLoad, false);
        this._gpuTemp = makeLabel("—", "utw-temp");
        addInRow(top, this._gpuTemp, false);
        addFull(card, top);

        const sparkArea = this._buildSparkArea(32);
        addFull(card, sparkArea);
        this._gpuSpark = new Sparkline(sparkArea, RGB.gpu, MAX_HISTORY);

        const vramRow = hbox(8);
        addInRow(vramRow, makeLabel("VRAM", "utw-mini-tag"), false);
        const meterArea = new St.DrawingArea();
        meterArea.set_height(5);
        const vramMeter = new Meter(meterArea, RGB.vram,
            pct => (pct >= 92 ? RGB.red : RGB.vram));
        this._vramMeter = vramMeter;
        addInRow(vramRow, meterArea, true);
        this._gpuVram = makeLabel("— / — GB", "utw-vram-label");
        addInRow(vramRow, this._gpuVram, false);
        addFull(card, vramRow);

        this._gpuSpecs = makeLabel("", "utw-specs");
        this._gpuSpecs.visible = false;
        addFull(card, this._gpuSpecs);
        return card;
    }

    _buildRamCard() {
        const card = vbox(5, "utw-card");
        const top = hbox(7);

        const titleGroup = hbox(6);
        addInRow(titleGroup, makeLabel("RAM", "utw-res utw-res-ram"), false);
        this._ramSub = makeLabel("— / — GB", "utw-res-sub");
        addInRow(titleGroup, this._ramSub, true);
        addInRow(top, titleGroup, true);

        this._ramLoad = makeLabel("—%", "utw-big utw-ram-value");
        addInRow(top, this._ramLoad, false);
        addFull(card, top);

        const sparkArea = this._buildSparkArea(32);
        addFull(card, sparkArea);
        this._ramSpark = new Sparkline(sparkArea, RGB.ram, MAX_HISTORY);

        this._ramExtra = makeLabel("", "utw-specs");
        this._ramExtra.visible = false;
        addFull(card, this._ramExtra);
        return card;
    }

    _makeChoiceButton(text, extraClass) {
        const label = makeLabel(text, "utw-choice-label");
        const button = new St.Button({
            style_class: "utw-choice" + (extraClass ? " " + extraClass : ""),
            reactive: true,
            can_focus: true,
            track_hover: true,
        });
        if (typeof button.set_alignment === "function")
            button.set_alignment(St.Align.MIDDLE, St.Align.MIDDLE);
        button.add_actor(label);
        return { button: button, label: label };
    }

    _makeTabButton(text, tab) {
        const ref = this._makeChoiceButton(text, "utw-tab");
        ref.button.connect("clicked", () => this._setActiveTab(tab));
        return ref;
    }

    _makeFanSliderRow(labelText, which) {
        const row = hbox(6);
        addInRow(row, makeLabel(labelText, "utw-fan-label"), false);

        const area = new St.DrawingArea({ reactive: true, track_hover: true });
        area.set_height(22);
        const slider = new FanSlider(
            area,
            RGB.fan,
            pct => this._onFanSliderPreview(which, pct),
            pct => this._onFanSliderCommit(which, pct)
        );
        addInRow(row, area, true);

        const duty = makeLabel("40%", "utw-duty-val utw-fan-duty");
        addInRow(row, duty, false);

        const rpm = makeLabel("— RPM", "utw-fan-rpm");
        addInRow(row, rpm, false);
        return { row: row, slider: slider, duty: duty, rpm: rpm };
    }

    _buildControlsPage() {
        const page = vbox(0, "utw-controls-page");

        // --- thermal modes ------------------------------------------------
        this._modeBlock = vbox(0, "utw-mode-block");
        const modeHeader = hbox(0);
        addInRow(modeHeader, makeLabel("THERMAL MODE", "utw-section-title"), false);
        addInRow(modeHeader, makeSpacer(), true);
        this._modeMeta = makeLabel("", "utw-section-meta");
        addInRow(modeHeader, this._modeMeta, false);
        addFull(this._modeBlock, modeHeader);

        const modesBox = vbox(6, "utw-grid");
        this._profileButtons = {};
        const modeRows = [
            ["low-power", "quiet"],
            ["balanced", "balanced-performance", "performance"],
        ];
        for (const modeIds of modeRows) {
            const modeRow = hbox(6);
            for (const id of modeIds) {
                const info = Collector.acerProfileInfo(id);
                const ref = this._makeChoiceButton(info.label.toUpperCase(), "utw-mode-btn");
                ref.info = info;
                ref.button.connect("clicked", () => this._onProfileClicked(id));
                addInRow(modeRow, ref.button, true);
                this._profileButtons[id] = ref;
            }
            addFull(modesBox, modeRow);
        }
        addFull(this._modeBlock, modesBox);
        addFull(page, this._modeBlock);

        // --- fan control --------------------------------------------------
        this._fanBlock = vbox(0, "utw-fan-block");
        addFull(this._fanBlock, this._divider());
        const fanHeader = hbox(0);
        addInRow(fanHeader, makeLabel("FAN CONTROL", "utw-section-title"), false);
        addInRow(fanHeader, makeSpacer(), true);
        this._fanRpmLabel = makeLabel("", "utw-section-meta utw-wide-meta");
        addInRow(fanHeader, this._fanRpmLabel, false);
        addFull(this._fanBlock, fanHeader);

        this._fanControlsBox = vbox(6, "utw-grid");
        const fanRow = hbox(6);
        this._fanButtons = {};
        for (const mode of ["auto", "max", "custom"]) {
            const ref = this._makeChoiceButton(mode.toUpperCase(), "utw-fan-btn");
            ref.button.connect("clicked", () => this._onFanModeClicked(mode));
            addInRow(fanRow, ref.button, true);
            this._fanButtons[mode] = ref;
        }
        addFull(this._fanControlsBox, fanRow);

        addFull(this._fanBlock, this._fanControlsBox);

        this._fanRowsBox = vbox(6, "utw-fan-rows");
        this._fanCpuRow = this._makeFanSliderRow(_("CPU fan"), "cpu");
        this._fanGpuRow = this._makeFanSliderRow(_("GPU fan"), "gpu");
        addFull(this._fanRowsBox, this._fanCpuRow.row);
        addFull(this._fanRowsBox, this._fanGpuRow.row);
        this._fanRowsBox.visible = false;
        addFull(this._fanBlock, this._fanRowsBox);
        addFull(page, this._fanBlock);

        // --- battery care -------------------------------------------------
        this._batteryBlock = vbox(0, "utw-battery-block");
        addFull(this._batteryBlock, this._divider());
        const batteryHeader = hbox(0);
        addInRow(batteryHeader, makeLabel("BATTERY CARE", "utw-section-title"), false);
        addInRow(batteryHeader, makeSpacer(), true);
        this._batteryMeta = makeLabel("", "utw-section-meta");
        addInRow(batteryHeader, this._batteryMeta, false);
        addFull(this._batteryBlock, batteryHeader);

        const switches = vbox(6, "utw-grid");
        this._limiterRow = hbox(8);
        addInRow(this._limiterRow, makeLabel(_("Limit charge to 80%"), "utw-control-label"), true);
        this._limiterButton = this._makeChoiceButton("OFF", "utw-switch-btn");
        this._limiterButton.button.connect("clicked", () => this._onLimiterClicked());
        addInRow(this._limiterRow, this._limiterButton.button, false);
        addFull(switches, this._limiterRow);

        this._backlightRow = hbox(8);
        addInRow(this._backlightRow, makeLabel(_("Backlight timeout (30 s)"), "utw-control-label"), true);
        this._backlightButton = this._makeChoiceButton("OFF", "utw-switch-btn");
        this._backlightButton.button.connect("clicked", () => this._onBacklightClicked());
        addInRow(this._backlightRow, this._backlightButton.button, false);
        addFull(switches, this._backlightRow);
        addFull(this._batteryBlock, switches);
        addFull(page, this._batteryBlock);

        this._statusLabel = makeLabel("", "utw-status");
        this._statusLabel.visible = false;
        addFull(page, this._statusLabel);

        this._modeBlock.visible = false;
        this._fanBlock.visible = false;
        this._batteryBlock.visible = false;
        return page;
    }

    _makeFanTelemetryCell(text) {
        const cell = hbox(5, "utw-power-cell");
        const dot = makeLabel("●", "utw-dot");
        dot.style = "color: #39c5cf;";
        addInRow(cell, dot, false);
        addInRow(cell, makeLabel(text, "utw-sensor-name"), true);
        const value = makeLabel("— RPM", "utw-power-val utw-fan-telemetry-val");
        addInRow(cell, value, false);
        return { cell: cell, value: value };
    }

    _buildPowerGrid() {
        clearContainer(this._powerGrid);
        this._powerCells = {};
        const cellWidth = this._gridCellWidth(2);
        this._powerSig = this._currentWidth();

        const specs = [
            { key: "cpu", label: _("CPU package"), dotColor: "#58a6ff" },
            { key: "gpu", label: "GPU", dotColor: "#a371f7" },
            { key: "platform", label: _("Platform"), dotColor: "#d29922" },
        ];

        for (const spec of specs) {
            const cell = hbox(5, "utw-power-cell");
            cell.set_width(cellWidth);

            const dot = makeLabel("●", "utw-dot");
            dot.style = "color: " + spec.dotColor + ";";
            addInRow(cell, dot, false);

            const name = makeLabel(spec.label, "utw-sensor-name");
            addInRow(cell, name, true);

            const value = makeLabel("— W", "utw-power-val");
            addInRow(cell, value, false);

            this._powerCells[spec.key] = { cell: cell, name: name, value: value };
        }

        const row1 = hbox(14, "utw-grid-row");
        addInRow(row1, this._powerCells.cpu.cell, false);
        addInRow(row1, this._powerCells.gpu.cell, false);
        addFull(this._powerGrid, row1);

        const row2 = hbox(14, "utw-grid-row");
        addInRow(row2, this._powerCells.platform.cell, false);
        const filler = new St.Widget({});
        filler.set_width(cellWidth);
        addInRow(row2, filler, false);
        addFull(this._powerGrid, row2);
        this._powerRow2 = row2;
    }

    _buildDetailsPage() {
        const page = vbox(0, "utw-details-page");

        this._powerBlock = vbox(0, "utw-power-block");
        const powerHeader = hbox(0);
        addInRow(powerHeader, makeLabel("POWER CONSUMPTION", "utw-section-title"), false);
        addFull(this._powerBlock, powerHeader);

        this._powerGrid = vbox(5, "utw-grid");
        addFull(this._powerBlock, this._powerGrid);
        this._buildPowerGrid();

        this._powerBlock.visible = false;
        addFull(page, this._powerBlock);

        this._fanTelemetryDivider = this._divider();
        this._fanTelemetryDivider.visible = false;
        addFull(page, this._fanTelemetryDivider);

        this._fanTelemetryBlock = vbox(0, "utw-fan-telemetry-block");
        const fanTelemetryHeader = hbox(0);
        addInRow(fanTelemetryHeader, makeLabel("FAN SPEEDS", "utw-section-title"), false);
        addFull(this._fanTelemetryBlock, fanTelemetryHeader);
        const fanTelemetryGrid = vbox(5, "utw-grid");
        const fanTelemetryRow = hbox(14, "utw-grid-row");
        this._fanTelemetryCells = {
            cpu: this._makeFanTelemetryCell(_("CPU fan")),
            gpu: this._makeFanTelemetryCell(_("GPU fan")),
        };
        addInRow(fanTelemetryRow, this._fanTelemetryCells.cpu.cell, true);
        addInRow(fanTelemetryRow, this._fanTelemetryCells.gpu.cell, true);
        addFull(fanTelemetryGrid, fanTelemetryRow);
        addFull(this._fanTelemetryBlock, fanTelemetryGrid);
        this._fanTelemetryBlock.visible = false;
        addFull(page, this._fanTelemetryBlock);

        this._threadsDivider = this._divider();
        this._threadsDivider.visible = false;
        addFull(page, this._threadsDivider);

        const threadsHeader = hbox(0);
        addInRow(threadsHeader, makeLabel("CPU THREADS", "utw-section-title"), false);
        addInRow(threadsHeader, makeSpacer(), true);
        this._threadsMeta = makeLabel("", "utw-section-meta");
        addInRow(threadsHeader, this._threadsMeta, false);
        addFull(page, threadsHeader);

        this._threadsGrid = vbox(5, "utw-grid");
        addFull(page, this._threadsGrid);

        this._sensorsSection = vbox(0, "utw-sensor-section");
        addFull(this._sensorsSection, this._divider());

        const sensorsHeader = hbox(0);
        addInRow(sensorsHeader, makeLabel("TEMPERATURE SENSORS", "utw-section-title"), false);
        addInRow(sensorsHeader, makeSpacer(), true);
        this._sensorsMeta = makeLabel("", "utw-section-meta");
        addInRow(sensorsHeader, this._sensorsMeta, false);
        addFull(this._sensorsSection, sensorsHeader);

        this._sensorsGrid = vbox(5, "utw-grid");
        addFull(this._sensorsSection, this._sensorsGrid);

        this._emptySensors = makeLabel(_("Sampling sensors…"), "utw-empty");
        addFull(this._sensorsSection, this._emptySensors);
        addFull(page, this._sensorsSection);
        return page;
    }

    _renderPowerSection() {
        if (!this._powerCells) return;
        if (this._powerSig !== this._currentWidth()) this._buildPowerGrid();

        const power = this._lastPower || {};
        const gpu = (this._lastGpu && this._lastGpu.gpus && this._lastGpu.gpus.length)
            ? this._lastGpu.gpus[0]
            : null;
        const values = {
            cpu: power.cpuPackageW !== undefined ? power.cpuPackageW : null,
            gpu: gpu && gpu.powerW !== undefined ? gpu.powerW : null,
            platform: power.platformW !== undefined ? power.platformW : null,
        };
        // psys should include the CPU package. Some laptop firmware exposes an
        // unreliable psys counter that reads below package power; hide that.
        if (values.platform !== null && values.cpu !== null &&
            values.platform < values.cpu * 0.95) {
            values.platform = null;
        }

        let visibleCount = 0;
        for (const key of Object.keys(values)) {
            const value = values[key];
            const hasValue = value !== null && value !== undefined && isFinite(value);
            const cell = this._powerCells[key];
            cell.cell.visible = hasValue;
            if (hasValue) {
                this._setText(cell.value, Collector.formatWatts(value));
                visibleCount++;
            }
        }

        if (this._powerRow2)
            this._powerRow2.visible = this._powerCells.platform.cell.visible;

        const any = visibleCount > 0;
        const fanVisible = !!(this._fanTelemetryBlock && this._fanTelemetryBlock.visible);
        this._powerBlock.visible = any;
        if (this._fanTelemetryDivider)
            this._fanTelemetryDivider.visible = any && fanVisible;
        this._threadsDivider.visible = any || fanVisible;
    }

    _buildExpanded() {
        const box = vbox(0, "utw-expanded");
        addFull(box, this._divider());

        this._tabBar = hbox(6, "utw-tab-bar");
        this._tabControls = this._makeTabButton("CONTROLS", "controls");
        this._tabDetails = this._makeTabButton("TELEMETRY", "details");
        addInRow(this._tabBar, this._tabControls.button, true);
        addInRow(this._tabBar, this._tabDetails.button, true);
        this._tabBar.visible = false;
        addFull(box, this._tabBar);

        this._controlsPage = this._buildControlsPage();
        this._controlsPage.visible = false;
        addFull(box, this._controlsPage);

        this._detailsPage = this._buildDetailsPage();
        addFull(box, this._detailsPage);

        this._expandedBox = box;
        return box;
    }

    // ----- data updates ----------------------------------------------------
    _sourceExists(id) {
        if (!id) return false;
        try {
            return GLib.MainContext.default().find_source_by_id(id) !== null;
        } catch (e) {
            return false;
        }
    }

    _removeSource(id) {
        if (!id) return;
        try {
            if (this._sourceExists(id)) GLib.source_remove(id);
        } catch (e) {
            // Source already gone.
        }
    }

    _clearMainTimer() {
        const id = this._timerId;
        this._timerId = null;
        this._removeSource(id);
    }

    _scheduleNext(delayMs) {
        if (this._destroyed) return;
        this._clearMainTimer();
        const delay = Math.max(50, Math.round(delayMs));
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._timerId = null;
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            try {
                this._tick();
            } catch (e) {
                this._logError("refresh failed", e);
            }
            if (!this._destroyed && this._timerId === null)
                this._scheduleNext(this._refreshDelayMs());
            return GLib.SOURCE_REMOVE;
        });
    }

    _startWatchdog() {
        if (this._destroyed) return;
        // Two staggered watchdogs: if a GJS/GC hiccup ever drops the main
        // timeout source, the widget recovers by itself instead of freezing
        // until it is removed and added again.
        for (const period of [2300, 5900]) {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, period, () => {
                if (this._destroyed) return GLib.SOURCE_REMOVE;
                try {
                    this._watchdogCheck();
                } catch (e) {
                    this._logError("watchdog failed", e);
                }
                return GLib.SOURCE_CONTINUE;
            });
            if (id) this._watchdogIds.push(id);
        }
    }

    _watchdogCheck() {
        if (this._destroyed) return;
        const now = Date.now();
        const threshold = Math.max(5000, this._refreshDelayMs() * 3 + 2000);
        const timerMissing = this._timerId === null || !this._sourceExists(this._timerId);
        const stale = this._lastTickAt > 0 && now - this._lastTickAt >= threshold;
        if (!timerMissing && !stale) return;
        if (timerMissing) this._timerId = null;
        this._logError("refresh timer stalled; restarting", "watchdog");
        this._scheduleNext(0);
    }

    _watchSystemSleep() {
        try {
            this._systemBus = Gio.bus_get_sync(Gio.BusType.SYSTEM, null);
            this._sleepSubscriptionId = this._systemBus.signal_subscribe(
                "org.freedesktop.login1",
                "org.freedesktop.login1.Manager",
                "PrepareForSleep",
                "/org/freedesktop/login1",
                null,
                Gio.DBusSignalFlags.NONE,
                (connection, sender, path, iface, signal, params) => {
                    if (this._destroyed) return;
                    try {
                        const starting = params.get_child_value(0).get_boolean();
                        if (!starting) this._onSystemResumed();
                    } catch (e) {
                        // Ignore malformed signals.
                    }
                }
            );
            this._sleepWatchActive = this._sleepSubscriptionId > 0;
        } catch (e) {
            this._sleepWatchActive = false;
            this._sleepSubscriptionId = 0;
            this._systemBus = null;
        }
    }

    _onSystemResumed() {
        if (this._destroyed) return;
        // Some firmware resets the Acer thermal profile (usually to Balanced)
        // across suspend/resume. Treat the next stable power sample like
        // startup so the remembered mode is restored and synced again.
        this._powerWasOnAc = null;
    }

    _tick() {
        if (this._destroyed) return;
        const wallNow = Date.now();
        const monoNow = GLib.get_monotonic_time() / 1000;
        if (!this._sleepWatchActive && this._lastMonoAt > 0) {
            const wallGap = wallNow - this._lastTickAt;
            const monoGap = monoNow - this._lastMonoAt;
            if (wallGap - monoGap > 2000) this._onSystemResumed();
        }
        this._lastTickAt = wallNow;
        this._lastMonoAt = monoNow;
        let firstMapped = false;
        if (!this._initialClampDone && this.actor && this.actor.mapped) {
            const [w, h] = this.actor.get_transformed_size();
            if (w > 1 && h > 1) {
                this._initialClampDone = true;
                firstMapped = true;
            }
        }
        try {
            const snapshot = this._collector.snapshot(this._snapshotOptions());
            this._applySnapshot(snapshot, true);
        } catch (e) {
            this._logError("sampling failed", e);
        }
        if (firstMapped) {
            try {
                if (this._isCompactRings() && this._compactWidthDirty)
                    this._syncCompactWidth(!this._initialPositioned);
                this._initialPositionSetup();
            } catch (e) {
                this._logError("initial position setup failed", e);
            }
        }

        const now = Date.now();
        let gpuState = "unknown";
        try {
            gpuState = this._collector.gpuRuntimeState();
        } catch (e) {
            gpuState = "unknown";
        }

        if (gpuState === "suspended") {
            // Do not spawn nvidia-smi while the dGPU is runtime-suspended:
            // polling would wake it and keep it from sleeping again.
            this._lastGpuPollAt = now;
            this._gpuIdleStreak = 0;
            this._gpuIdleBackoffUntil = 0;
            if (!this._gpuSuspended || !this._lastGpu || this._lastGpu.error !== "suspended") {
                const changed = !this._gpuSuspended;
                this._gpuSuspended = true;
                try {
                    this._applyGpu([], "suspended", false);
                    if (changed) this._applyRingLayout();
                } catch (e) {
                    this._logError("GPU sleep update failed", e);
                }
            }
        } else {
            if (this._gpuSuspended) {
                this._gpuSuspended = false;
                this._lastGpuPollAt = 0;
                try {
                    this._applyRingLayout();
                } catch (e) {
                    this._logError("GPU wake layout update failed", e);
                }
            }
            if (now >= this._gpuUnavailableUntil &&
                now >= this._gpuIdleBackoffUntil &&
                now - this._lastGpuPollAt >= this._gpuPollDelayMs()) {
                try {
                    const started = this._collector.pollGpu((gpus, error) => {
                        if (this._destroyed) return;
                        this._lastGpuPollAt = Date.now();
                        if (error === "unavailable" || error === "no-gpu")
                            this._gpuUnavailableUntil = Date.now() + 30000;
                        if (gpus && gpus.length) {
                            const gpu = gpus[0];
                            const idle = (gpu.load === null || gpu.load <= 1) &&
                                (gpu.memUtil === null || gpu.memUtil <= 1);
                            this._gpuIdleStreak = idle ? this._gpuIdleStreak + 1 : 0;
                            if (this._gpuIdleStreak >= 2)
                                this._gpuIdleBackoffUntil = Date.now() + 20000;
                        } else {
                            this._gpuIdleStreak = 0;
                        }
                        try {
                            this._applyGpu(gpus, error, true);
                        } catch (e) {
                            this._logError("GPU update failed", e);
                        }
                    });
                    if (started) this._lastGpuPollAt = now;
                } catch (e) {
                    this._logError("GPU polling failed", e);
                }
            }
        }

        this._scheduleNext(this._refreshDelayMs());
    }

    _logError(message, error) {
        const now = Date.now();
        if (now - this._lastErrorAt < 30000) return;
        this._lastErrorAt = now;
        const detail = error && error.stack ? error.stack : String(error);
        global.logError("[cinitro] " + message + ": " + detail);
    }

    _applySnapshot(snapshot, recordHistory) {
        this._lastSnapshot = snapshot;
        this._lastPower = snapshot.power || null;

        const cpu = snapshot.cpu || { overall: null, threads: [] };
        const threads = cpu.threads || [];
        const sensors = snapshot.sensors || [];
        const memory = snapshot.memory || {};
        const unit = this.tempUnit;
        const detailed = this.layoutMode === "detailed";
        const detailsVisible = this._showDetailsPage();
        const minimal = this.layoutMode === "minimal";

        // --- CPU -----------------------------------------------------------
        const cpuTemp = Collector.pickCpuTemp(sensors);
        const cpuTempColor = Collector.temperatureColor(cpuTemp);
        const cpuTempText = Collector.formatTemperature(cpuTemp, unit);
        this._minimalData.cpu = {
            pct: cpu.overall,
            text: cpuTempText,
            color: cpuTempColor,
        };
        if (minimal) this._applyRing("cpu");

        if (detailed) {
            this._setText(this._cpuModel, truncateText(snapshot.cpuModel || "CPU", 20));
            this._setText(this._cpuLoad, Collector.formatPercent(cpu.overall, 0));
            if (recordHistory && cpu.overall !== null && cpu.overall !== undefined)
                this._cpuSpark.push(cpu.overall);

            this._setText(this._cpuTemp, cpuTempText);
            this._setStyle(this._cpuTemp, "color: " + cpuTempColor + ";");

            const freqText = (snapshot.freqGhz !== null && snapshot.freqGhz !== undefined)
                ? snapshot.freqGhz.toFixed(2) + " GHz"
                : "— GHz";
            const threadCount = threads.length;
            const threadText = threadCount > 0
                ? threadCount + (threadCount === 1 ? " thread" : " threads")
                : "— threads";
            this._setText(this._cpuFoot, freqText + " · " + threadText);
        }

        // CPU threads (Telemetry tab only).
        if (detailsVisible) {
            const cols = this._gridColumns();
            const threadSig = cols + ":" + this._currentWidth() + ":" + threads.map(t => t.index).join(",");
            if (threadSig !== this._threadSig) {
                this._threadSig = threadSig;
                this._buildThreadGrid(threads, cols);
            }
            this._updateThreadCells(threads);
        }

        // --- RAM / swap ----------------------------------------------------
        const memTotal = memory.totalMiB;
        const memUsed = memory.usedMiB;
        let ramUsedText = "— GB";
        if (memTotal !== null && memTotal !== undefined && memTotal > 0 &&
            memUsed !== null && memUsed !== undefined) {
            ramUsedText = Collector.formatGB(memUsed) + " GB";
            if (detailed) {
                this._setText(this._ramSub, Collector.formatGB(memUsed) + " / " +
                              Collector.formatGB(memTotal) + " GB");
            }
        } else if (detailed) {
            this._setText(this._ramSub, "— / — GB");
        }

        this._minimalData.ram = {
            pct: memory.pct,
            text: ramUsedText,
            color: this._memoryTextColor(memory.pct),
        };
        if (minimal) this._applyRing("ram");

        if (detailed) {
            this._setText(this._ramLoad, Collector.formatPercent(memory.pct, 1));
            // Keep normal RAM values off-white; warm colours only at high usage.
            let ramColor = COLOR_TEXT;
            if (memory.pct !== null && memory.pct !== undefined) {
                if (memory.pct >= 92) ramColor = COLOR_DANGER;
                else if (memory.pct >= 80) ramColor = COLOR_WARNING;
            }
            this._setStyle(this._ramLoad, "color: " + ramColor + ";");

            if (recordHistory && memory.pct !== null && memory.pct !== undefined)
                this._ramSpark.push(memory.pct);

            if (this.expanded) {
                const extraParts = [];
                if (memory.availableMiB !== null && memory.availableMiB !== undefined)
                    extraParts.push(_("Available") + " " + Collector.formatGB(memory.availableMiB) + " GB");
                if (memory.swapTotalMiB !== null && memory.swapTotalMiB !== undefined) {
                    if (memory.swapTotalMiB > 0) {
                        extraParts.push("Swap " + Collector.formatGB(memory.swapUsedMiB || 0) +
                            " / " + Collector.formatGB(memory.swapTotalMiB) + " GB");
                    } else {
                        extraParts.push("Swap " + _("not configured"));
                    }
                }
                this._setText(this._ramExtra, extraParts.join("  ·  "));
            }
        }

        // --- temperature sensors -------------------------------------------
        if (detailsVisible) {
            const sensorSig = this._gridColumns() + ":" + this._currentWidth() + ":" + sensors.map(s => s.key).join("|");
            if (sensorSig !== this._sensorSig) {
                this._sensorSig = sensorSig;
                this._buildSensorGrid(sensors, this._gridColumns());
            }
            this._updateSensorCells(sensors);

            const sensorCount = sensors.length;
            this._setText(this._sensorsMeta, sensorCount > 0
                ? sensorCount + (sensorCount === 1 ? " sensor" : " sensors")
                : "");
            if (sensorCount === 0) {
                this._setText(this._emptySensors, _("No temperature sensors found."));
                this._emptySensors.visible = true;
            } else {
                this._emptySensors.visible = false;
            }
        }

        if (detailsVisible) this._renderPowerSection();
        this._applyAcerState(snapshot.acer || null);
    }

    // ----- Acer / Linuwu-Sense controls ------------------------------------
    _clampFanDuty(value) {
        if (!isFinite(value)) return FAN_MIN;
        return Math.round(Math.max(FAN_MIN, Math.min(FAN_MAX, value)));
    }

    _storedFanDuty(which) {
        const raw = Number(which === "cpu" ? this.fanCpuDuty : this.fanGpuDuty);
        if (!isFinite(raw)) return 40;
        return this._clampFanDuty(raw);
    }

    _setChoiceState(ref, active, enabled, rgb, activeCss) {
        if (!ref) return;
        const r = rgb[0];
        const g = rgb[1];
        const b = rgb[2];
        if (active) {
            this._setStyle(ref.button, "background-color: rgba(" + r + ", " + g + ", " + b +
                ", 0.20); border: 1px solid rgba(" + r + ", " + g + ", " + b + ", 0.65);");
            this._setStyle(ref.label, "color: " + (activeCss || COLOR_TEXT) + ";");
        } else if (!enabled) {
            this._setStyle(ref.button, "background-color: rgba(240, 246, 252, 0.02); border: 1px solid rgba(240, 246, 252, 0.05);");
            this._setStyle(ref.label, "color: #5b6573;");
        } else {
            this._setStyle(ref.button, "");
            this._setStyle(ref.label, "");
        }
    }

    _applyAcerState(state) {
        const available = !!(state && state.available);
        this._acerState = state || null;
        const wasAvailable = this._acerAvailable;
        this._acerAvailable = available;

        // Header thermal-mode badge.
        const info = state && state.profile ? Collector.acerProfileInfo(state.profile) : null;
        const showBadge = !!(available && info);
        const badgeText = showBadge ? info.label.toUpperCase() : "";
        const badgeWasVisible = this._modeBadgeButton.visible;
        const badgeWasText = this._modeBadge._cnText || "";
        if (showBadge) {
            const r = info.rgb[0];
            const g = info.rgb[1];
            const b = info.rgb[2];
            this._setText(this._modeBadge, badgeText);
            this._setStyle(this._modeBadge, "color: " + info.css +
                "; background-color: rgba(" + r + ", " + g + ", " + b +
                ", 0.14); border: 1px solid rgba(" + r + ", " + g + ", " + b + ", 0.38);");
            this._modeBadgeButton.visible = true;
        } else {
            this._modeBadgeButton.visible = false;
        }
        const badgeChanged = showBadge !== badgeWasVisible ||
            (showBadge && badgeText !== badgeWasText);

        const controlsVisible = this._showControlsPage();

        // Thermal modes.
        const choices = (state && state.profileChoices) || [];
        const knownChoices = choices.filter(id => Collector.acerProfileInfo(id) !== null);
        const showModes = available && knownChoices.length > 0;
        if (controlsVisible) {
            this._modeBlock.visible = showModes;
            if (showModes) {
                for (const id of Object.keys(this._profileButtons)) {
                    const ref = this._profileButtons[id];
                    const supported = knownChoices.indexOf(id) !== -1;
                    const allowed = supported && Collector.acerProfileAllowed(id, state.onAc);
                    ref.button.visible = supported;
                    this._setChoiceState(ref, state.profile === id, allowed, ref.info.rgb, ref.info.css);
                }
                this._setText(this._modeMeta, info ? info.label.toUpperCase() : "—");
                this._setStyle(this._modeMeta, "color: " + (info ? info.css : COLOR_MUTED) + ";");
            }
        }

        // Fan control and RPM readout.
        const fanSpeed = state ? state.fanSpeed : null;
        const fanMode = state ? state.fanMode : null;
        const rpm = (state && state.fanRpm) || [null, null];
        const hasRpm = rpm[0] !== null || rpm[1] !== null;
        const hasFan = available && (fanSpeed !== null || hasRpm);
        if (this._fanTelemetryBlock) {
            const showTelemetryFans = !!(available && hasRpm);
            this._fanTelemetryBlock.visible = showTelemetryFans;
            if (showTelemetryFans) {
                const cpuRpmText = (rpm[0] !== null ? String(rpm[0]) : "—") + " RPM";
                const gpuRpmText = (rpm[1] !== null ? String(rpm[1]) : "—") + " RPM";
                this._setText(this._fanTelemetryCells.cpu.value, cpuRpmText);
                this._setText(this._fanTelemetryCells.gpu.value, gpuRpmText);
            }
            if (this._fanTelemetryDivider) {
                this._fanTelemetryDivider.visible = showTelemetryFans &&
                    !!(this._powerBlock && this._powerBlock.visible);
            }
            if (this._threadsDivider) {
                this._threadsDivider.visible = showTelemetryFans ||
                    !!(this._powerBlock && this._powerBlock.visible);
            }
        }
        if (controlsVisible) {
            this._fanBlock.visible = hasFan;
            if (hasFan) {
                const hasControl = fanSpeed !== null;
                const custom = fanMode === "custom" && hasControl;
                this._fanControlsBox.visible = hasControl;
                this._fanRpmLabel.visible = !custom;
                this._fanRowsBox.visible = custom;

                const cpuRpm = (rpm[0] !== null ? String(rpm[0]) : "—") + " RPM";
                const gpuRpm = (rpm[1] !== null ? String(rpm[1]) : "—") + " RPM";
                this._setText(this._fanRpmLabel, "CPU " + cpuRpm + " · GPU " + gpuRpm);
                this._setText(this._fanCpuRow.rpm, cpuRpm);
                this._setText(this._fanGpuRow.rpm, gpuRpm);

                for (const mode of ["auto", "max", "custom"]) {
                    this._setChoiceState(
                        this._fanButtons[mode],
                        fanMode === mode,
                        hasControl,
                        RGB.fan,
                        "#39c5cf"
                    );
                }

                if (hasControl) {
                    const cpuDuty = custom ? fanSpeed.cpu : this._storedFanDuty("cpu");
                    const gpuDuty = custom ? fanSpeed.gpu : this._storedFanDuty("gpu");

                    if (!this._fanCpuRow.slider.isDragging()) {
                        this._fanDutyCpu = cpuDuty;
                        this._fanCpuRow.slider.setValue(cpuDuty);
                        this._fanCpuRow.slider.setActive(custom);
                        this._setText(this._fanCpuRow.duty, cpuDuty + "%");
                        this._setStyle(this._fanCpuRow.duty,
                            "color: " + (custom ? COLOR_TEXT : COLOR_MUTED) + ";");
                    }
                    if (!this._fanGpuRow.slider.isDragging()) {
                        this._fanDutyGpu = gpuDuty;
                        this._fanGpuRow.slider.setValue(gpuDuty);
                        this._fanGpuRow.slider.setActive(custom);
                        this._setText(this._fanGpuRow.duty, gpuDuty + "%");
                        this._setStyle(this._fanGpuRow.duty,
                            "color: " + (custom ? COLOR_TEXT : COLOR_MUTED) + ";");
                    }
                }
            }
        }

        // Battery care.
        const limiter = state ? state.batteryLimiter : null;
        const backlight = state ? state.backlightTimeout : null;
        const hasBatteryPct = !!(state && state.batteryPct !== null && state.batteryPct !== undefined);
        const hasBattery = available && (limiter !== null || backlight !== null || hasBatteryPct);
        if (controlsVisible) {
            this._batteryBlock.visible = hasBattery;
            if (hasBattery) {
                this._limiterRow.visible = limiter !== null;
                this._backlightRow.visible = backlight !== null;

                const parts = [];
                if (hasBatteryPct) parts.push(state.batteryPct + "%");
                if (state.onAc === true) parts.push("AC");
                else if (state.onAc === false) parts.push(_("BATTERY"));
                this._setText(this._batteryMeta, parts.join(" · ") || "—");

                if (limiter !== null) {
                    this._setText(this._limiterButton.label, limiter ? "ON" : "OFF");
                    this._setChoiceState(this._limiterButton, limiter, true, RGB.care, "#3fb950");
                }
                if (backlight !== null) {
                    this._setText(this._backlightButton.label, backlight ? "ON" : "OFF");
                    this._setChoiceState(this._backlightButton, backlight, true, RGB.care, "#3fb950");
                }
            }
        }

        if (wasAvailable !== available) {
            this._prepareGeometryChange();
            this._applyPageVisibility();
            this._root.queue_relayout();
            this.actor.queue_relayout();
        }

        if (badgeChanged) {
            this._compactWidthDirty = true;
            if (this._isCompactRings() && this._inStage())
                this._syncCompactWidth(!this._initialPositioned);
        }

        this._processStablePower(state);
    }

    _processStablePower(state) {
        if (!state) return;
        const onAc = state.onAc === true ? true : (state.onAc === false ? false : null);
        if (onAc === null) {
            this._powerPendingOnAc = null;
            this._powerPendingSince = 0;
            return;
        }

        const now = Date.now();
        if (this._powerPendingOnAc !== onAc) {
            this._powerPendingOnAc = onAc;
            this._powerPendingSince = now;
            return;
        }
        if (now - this._powerPendingSince < POWER_SETTLE_MS) return;
        if (this._powerWasOnAc === onAc) return;

        if (!this.autoSwitchProfiles) {
            this._powerWasOnAc = onAc;
            return;
        }
        if (state.profile === null) return;

        const wasOnAc = this._powerWasOnAc;
        const decision = Collector.acerPowerTransition({
            wasOnAc: wasOnAc,
            onAc: onAc,
            currentProfile: state.profile,
            choices: state.profileChoices || [],
            lastAcProfile: this.lastAcProfile,
            lastBatteryProfile: this.lastBatteryProfile,
        });
        this._powerWasOnAc = onAc;

        if (decision.rememberAc && decision.rememberAc !== this.lastAcProfile)
            this.settings.setValue("last_ac_profile", decision.rememberAc);
        if (decision.rememberBattery && decision.rememberBattery !== this.lastBatteryProfile)
            this.settings.setValue("last_battery_profile", decision.rememberBattery);

        const changed = decision.target !== state.profile;
        if (!decision.target || (!changed && !decision.forceWrite)) return;

        const oldLabel = Collector.acerProfileLabel(state.profile);
        const newLabel = Collector.acerProfileLabel(decision.target);
        const result = this._collector.acer.setProfile(decision.target);
        if (!result.ok) {
            this._flashStatus(_("Could not switch thermal mode:") + " " + result.error, "error");
            this._refreshAcerState();
            return;
        }
        this._refreshAcerState();
        if (!changed) return;

        if (decision.reason === "ac-plugged") {
            this._flashStatus(_("AC connected — restored") + " " + newLabel + ".", "info");
        } else if (decision.reason === "ac-unplugged") {
            this._flashStatus(_("AC unplugged — switched") + " " + oldLabel + " → " + newLabel +
                " (" + oldLabel + " " + _("requires AC") + ").", "info");
        } else if (decision.reason === "battery-initial" &&
                   !Collector.acerProfileAllowed(state.profile, false)) {
            this._flashStatus(_("On battery — switched") + " " + oldLabel + " → " + newLabel +
                " (" + oldLabel + " " + _("requires AC") + ").", "info");
        }
    }

    _refreshAcerState() {
        let state = null;
        try {
            state = this._collector.acer.readState();
        } catch (e) {
            this._logError("Acer refresh failed", e);
        }
        this._applyAcerState(state);
        if (this._lastSnapshot) this._lastSnapshot.acer = state;
    }

    _cycleThermalMode() {
        const state = this._acerState;
        if (!state || !state.available) return;
        const choices = state.profileChoices || [];
        const profileIds = Collector.acerProfileIds();
        const allowed = profileIds.filter(id =>
            choices.indexOf(id) !== -1 && Collector.acerProfileAllowed(id, state.onAc));
        if (!allowed.length) return;
        let next = null;
        const currentIndex = profileIds.indexOf(state.profile);
        if (currentIndex >= 0) {
            for (let step = 1; step <= profileIds.length; step++) {
                const candidate = profileIds[(currentIndex + step) % profileIds.length];
                if (allowed.indexOf(candidate) !== -1) {
                    next = candidate;
                    break;
                }
            }
        }
        if (!next) next = allowed[0];
        if (next && next !== state.profile) this._onProfileClicked(next);
    }

    _onProfileClicked(profileId) {
        const state = this._acerState;
        if (!state || !state.available) return;
        const info = Collector.acerProfileInfo(profileId);
        if (!info) return;
        if (state.profileChoices.indexOf(profileId) === -1) return;
        if (state.profile === profileId) return;
        if (!Collector.acerProfileAllowed(profileId, state.onAc)) {
            this._flashStatus(_("Plug in AC power to use") + " " + info.label + ".", "warn");
            return;
        }

        const result = this._collector.acer.setProfile(profileId);
        if (!result.ok) {
            this._flashStatus(_("Could not set mode:") + " " + result.error, "error");
        } else {
            if (state.onAc === true) {
                this.settings.setValue("last_ac_profile", profileId);
            } else if (state.onAc === false &&
                       Collector.acerProfileAllowed(profileId, false)) {
                this.settings.setValue("last_battery_profile", profileId);
            }
            this._clearStatus();
        }
        this._refreshAcerState();
    }

    _onFanModeClicked(mode) {
        const state = this._acerState;
        if (!state || state.fanSpeed === null) return;
        if (state.fanMode === mode) return;

        let result;
        if (mode === "custom") {
            result = this._collector.acer.setFanMode(
                "custom", this._storedFanDuty("cpu"), this._storedFanDuty("gpu"));
        } else {
            result = this._collector.acer.setFanMode(mode);
        }
        if (!result.ok) {
            this._flashStatus(_("Could not change fan mode:") + " " + result.error, "error");
        } else {
            this._clearStatus();
        }
        this._refreshAcerState();
    }

    _onFanSliderPreview(which, pct) {
        const value = this._clampFanDuty(pct);
        const row = which === "cpu" ? this._fanCpuRow : this._fanGpuRow;
        if (which === "cpu") this._fanDutyCpu = value;
        else this._fanDutyGpu = value;
        row.duty.set_text(value + "%");
        row.duty.style = "color: " + COLOR_TEXT + ";";
    }

    _onFanSliderCommit(which, pct) {
        const state = this._acerState;
        if (!state || state.fanSpeed === null) return;

        const custom = state.fanMode === "custom";
        let cpu = custom ? state.fanSpeed.cpu : this._storedFanDuty("cpu");
        let gpu = custom ? state.fanSpeed.gpu : this._storedFanDuty("gpu");
        if (which === "cpu") cpu = this._clampFanDuty(pct);
        else gpu = this._clampFanDuty(pct);
        if (custom && cpu === state.fanSpeed.cpu && gpu === state.fanSpeed.gpu)
            return;

        const result = this._collector.acer.setFanMode("custom", cpu, gpu);
        if (!result.ok) {
            this._flashStatus(_("Could not set fan speed:") + " " + result.error, "error");
        } else {
            this.settings.setValue("fan_cpu_duty", cpu);
            this.settings.setValue("fan_gpu_duty", gpu);
            this._clearStatus();
        }
        this._refreshAcerState();
    }

    _onLimiterClicked() {
        const state = this._acerState;
        if (!state || state.batteryLimiter === null) return;
        const result = this._collector.acer.setBatteryLimiter(!state.batteryLimiter);
        if (!result.ok) {
            this._flashStatus(_("Could not change charge limit:") + " " + result.error, "error");
        } else {
            this._clearStatus();
        }
        this._refreshAcerState();
    }

    _onBacklightClicked() {
        const state = this._acerState;
        if (!state || state.backlightTimeout === null) return;
        const result = this._collector.acer.setBacklightTimeout(!state.backlightTimeout);
        if (!result.ok) {
            this._flashStatus(_("Could not change backlight timeout:") + " " + result.error, "error");
        } else {
            this._clearStatus();
        }
        this._refreshAcerState();
    }

    _clearStatus() {
        if (this._statusTimerId !== null) {
            this._removeSource(this._statusTimerId);
            this._statusTimerId = null;
        }
        if (this._statusLabel) {
            this._statusLabel.visible = false;
            this._statusLabel.set_text("");
        }
    }

    _flashStatus(message, kind) {
        if (this._statusTimerId !== null) {
            this._removeSource(this._statusTimerId);
            this._statusTimerId = null;
        }
        this._statusLabel.set_text(message);
        let color = COLOR_INFO;
        if (kind === "error") color = COLOR_DANGER;
        else if (kind === "warn") color = COLOR_WARNING;
        this._setStyle(this._statusLabel, "color: " + color + ";");
        this._statusLabel.visible = true;
        this._statusTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 4500, () => {
            this._statusTimerId = null;
            if (!this._destroyed) {
                this._statusLabel.visible = false;
                this._statusLabel.set_text("");
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _applyGpu(gpus, error, recordHistory) {
        const list = gpus || [];
        this._lastGpu = { gpus: list, error: error || null };
        const gpu = list.length ? list[0] : null;
        const unit = this.tempUnit;
        const detailed = this.layoutMode === "detailed";
        const minimal = this.layoutMode === "minimal";
        const detailsVisible = this._showDetailsPage();

        if (gpu) {
            const shownName = truncateText(gpu.shortName || gpu.name || "GPU", 22);
            const gpuTempColor = Collector.temperatureColor(gpu.tempC);
            const gpuTempText = Collector.formatTemperature(gpu.tempC, unit);

            let vramUsedText = "— GB";
            let vramText = "— / — GB";
            if (gpu.memUsedMiB !== null && gpu.memUsedMiB !== undefined &&
                gpu.memTotalMiB !== null && gpu.memTotalMiB !== undefined) {
                vramUsedText = Collector.formatGB(gpu.memUsedMiB) + " GB";
                let vramPct = "—%";
                if (gpu.memPct !== null && gpu.memPct !== undefined) {
                    const decimals = gpu.memPct > 0 && gpu.memPct < 10 ? 1 : 0;
                    vramPct = Collector.formatPercent(gpu.memPct, decimals);
                }
                vramText = Collector.formatGB(gpu.memUsedMiB) + " / " +
                    Collector.formatGB(gpu.memTotalMiB) + " GB · " + vramPct;
            }

            this._minimalData.gpu = {
                pct: gpu.load,
                text: gpuTempText,
                color: gpuTempColor,
            };
            this._minimalData.vram = {
                pct: gpu.memPct,
                text: vramUsedText,
                color: this._memoryTextColor(gpu.memPct),
            };
            if (minimal) {
                this._applyRing("gpu");
                this._applyRing("vram");
            }

            if (detailed) {
                this._setText(this._gpuName, shownName);
                this._setText(this._gpuLoad, Collector.formatPercent(gpu.load, 0));
                this._setText(this._gpuTemp, gpuTempText);
                this._setStyle(this._gpuTemp, "color: " + gpuTempColor + ";");
                this._setText(this._gpuVram, vramText);
                this._setStyle(this._gpuVram, "color: " + this._memoryTextColor(gpu.memPct) + ";");
                this._vramMeter.setValue(gpu.memPct);

                if (recordHistory && gpu.load !== null && gpu.load !== undefined)
                    this._gpuSpark.push(gpu.load);
            }

            if (detailed && this.expanded) {
                // Expanded-only hardware details.
                const parts = [];
                if ((gpu.clockGfx !== null && gpu.clockGfx !== undefined) ||
                    (gpu.clockMem !== null && gpu.clockMem !== undefined)) {
                    const coreClock = (gpu.clockGfx !== null && gpu.clockGfx !== undefined)
                        ? Math.round(gpu.clockGfx) + ""
                        : "—";
                    const memClock = (gpu.clockMem !== null && gpu.clockMem !== undefined)
                        ? Math.round(gpu.clockMem) + ""
                        : "—";
                    parts.push("Core " + coreClock + " / Mem " + memClock + " MHz");
                }
                if (gpu.powerW !== null && gpu.powerW !== undefined) {
                    let power = "Power " + gpu.powerW.toFixed(1);
                    if (gpu.powerLimitW !== null && gpu.powerLimitW !== undefined)
                        power += " / " + Math.round(gpu.powerLimitW) + " W";
                    else
                        power += " W";
                    parts.push(power);
                }
                this._gpuSpecs.set_text(parts.join("  ·  "));
                this._gpuSpecsHasText = parts.length > 0;
            }
        } else {
            const missing = error === "no-gpu" ? _("not detected")
                : (error === "suspended" ? _("asleep") : _("unavailable"));
            if (detailed) {
                this._setText(this._gpuName, missing);
                this._setText(this._gpuLoad, "—%");
                this._setText(this._gpuTemp, "—");
                this._setStyle(this._gpuTemp, "color: " + COLOR_MUTED + ";");
                this._setText(this._gpuVram, "— / — GB");
                this._setStyle(this._gpuVram, "color: " + COLOR_MUTED + ";");
                this._vramMeter.setValue(null);
                if (this.expanded) {
                    this._gpuSpecs.set_text("");
                    this._gpuSpecsHasText = false;
                }
            }
            this._minimalData.gpu = { pct: null, text: "—", color: COLOR_MUTED };
            this._minimalData.vram = { pct: null, text: "— GB", color: COLOR_MUTED };
            if (minimal) {
                this._applyRing("gpu");
                this._applyRing("vram");
            }
        }

        this._gpuSpecs.visible = detailed && !!this.expanded && this._gpuSpecsHasText;
        if (detailsVisible) this._renderPowerSection();
    }

    _memoryTextColor(pct) {
        if (pct === null || pct === undefined || !isFinite(pct)) return COLOR_MUTED;
        if (pct >= 92) return COLOR_DANGER;
        if (pct >= 80) return COLOR_WARNING;
        return COLOR_SECONDARY;
    }

    // ----- expanded grids --------------------------------------------------
    _buildThreadGrid(threads, cols) {
        for (const cell of this._threadCells || [])
            if (cell && cell.meter) cell.meter.disconnect();
        clearContainer(this._threadsGrid);
        this._threadCells = [];
        const rows = Math.ceil(threads.length / cols);
        const cellWidth = this._gridCellWidth(cols);

        for (let r = 0; r < rows; r++) {
            const row = hbox(14, "utw-grid-row");
            for (let c = 0; c < cols; c++) {
                const idx = r * cols + c;
                if (idx >= threads.length) {
                    const filler = new St.Widget({});
                    filler.set_width(cellWidth);
                    addInRow(row, filler, false);
                    continue;
                }

                const thread = threads[idx];
                const cell = hbox(6, "utw-thread-cell");
                cell.set_width(cellWidth);
                addInRow(cell, makeLabel("#" + thread.index, "utw-thread-id"), false);

                const meterArea = new St.DrawingArea();
                meterArea.set_height(5);
                const meter = new Meter(meterArea, RGB.cpu);
                addInRow(cell, meterArea, true);

                const value = makeLabel("—%", "utw-thread-val");
                addInRow(cell, value, false);

                addInRow(row, cell, false);
                this._threadCells.push({ meter: meter, value: value });
            }
            addFull(this._threadsGrid, row);
        }

        this._threadsMeta.set_text(threads.length ? threads.length + " logical" : "");
    }

    _updateThreadCells(threads) {
        for (let i = 0; i < this._threadCells.length && i < threads.length; i++) {
            const cell = this._threadCells[i];
            const load = threads[i].load;
            this._setText(cell.value, Collector.formatPercent(load, 0));
            cell.meter.setValue(load);
        }
    }

    _buildSensorGrid(sensors, cols) {
        clearContainer(this._sensorsGrid);
        this._sensorCells = [];
        const rows = Math.ceil(sensors.length / cols);
        const cellWidth = this._gridCellWidth(cols);

        for (let r = 0; r < rows; r++) {
            const row = hbox(14, "utw-grid-row");
            for (let c = 0; c < cols; c++) {
                const idx = r * cols + c;
                if (idx >= sensors.length) {
                    const filler = new St.Widget({});
                    filler.set_width(cellWidth);
                    addInRow(row, filler, false);
                    continue;
                }

                const sensor = sensors[idx];
                const cell = hbox(5, "utw-sensor-cell");
                cell.set_width(cellWidth);

                const dot = makeLabel("●", "utw-dot");
                addInRow(cell, dot, false);

                const name = makeLabel(sensor.label || sensor.name || "", "utw-sensor-name");
                const text = name.get_clutter_text();
                text.ellipsize = Pango.EllipsizeMode.END;
                addInRow(cell, name, true);

                const value = makeLabel("—", "utw-sensor-val");
                addInRow(cell, value, false);

                addInRow(row, cell, false);
                this._sensorCells.push({ dot: dot, name: name, value: value });
            }
            addFull(this._sensorsGrid, row);
        }
    }

    _updateSensorCells(sensors) {
        const unit = this.tempUnit;
        for (let i = 0; i < this._sensorCells.length && i < sensors.length; i++) {
            const cell = this._sensorCells[i];
            const sensor = sensors[i];
            this._setText(cell.name, sensor.label || sensor.name || "");
            this._setText(cell.value, Collector.formatTemperature(sensor.tempC, unit));
            const color = Collector.temperatureColor(sensor.tempC);
            this._setStyle(cell.value, "color: " + color + ";");
            this._setStyle(cell.dot, "color: " + color + ";");
        }
    }

    _queueAllRepaints() {
        if (this.layoutMode === "detailed") {
            this._cpuSpark.queueRepaint();
            this._gpuSpark.queueRepaint();
            this._ramSpark.queueRepaint();
            this._vramMeter.queueRepaint();
        } else {
            for (const key of Object.keys(this._ringCells))
                this._ringCells[key].gauge.queueRepaint();
        }
        if (this._showDetailsPage()) {
            for (let i = 0; i < this._threadCells.length; i++)
                this._threadCells[i].meter.queueRepaint();
        }
    }

    _queueRepaintIdle() {
        if (this._destroyed || this._repaintIdlePending) return;
        this._repaintIdlePending = true;
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._repaintIdlePending = false;
            if (!this._destroyed) this._queueAllRepaints();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ----- desklet lifecycle ----------------------------------------------
    on_desklet_removed(deleteConfig) {
        this._destroyed = true;
        this._clearMainTimer();
        if (this._statusTimerId !== null) {
            this._removeSource(this._statusTimerId);
            this._statusTimerId = null;
        }
        if (this._anchorTimerId) {
            this._removeSource(this._anchorTimerId);
            this._anchorTimerId = 0;
        }
        if (this._clampTimerId) {
            this._removeSource(this._clampTimerId);
            this._clampTimerId = 0;
        }
        for (const id of this._watchdogIds) this._removeSource(id);
        this._watchdogIds = [];
        if (this._sleepSubscriptionId && this._systemBus) {
            try {
                this._systemBus.signal_unsubscribe(this._sleepSubscriptionId);
            } catch (e) {}
        }
        this._sleepSubscriptionId = 0;
        this._sleepWatchActive = false;
        this._systemBus = null;
        this._pendingResize = null;
        if (this._dragEndId && this._draggable) {
            try {
                this._draggable.disconnect(this._dragEndId);
            } catch (e) {
                // Ignore rows already torn down with the actor.
            }
            this._dragEndId = 0;
        }
        if (this._outsideClickId) {
            try {
                global.stage.disconnect(this._outsideClickId);
            } catch (e) {}
            this._outsideClickId = 0;
        }
        if (this._focusWindowChangedId) {
            try {
                global.display.disconnect(this._focusWindowChangedId);
            } catch (e) {}
            this._focusWindowChangedId = 0;
        }
        for (const tooltip of [this._optionsTooltip, this._detailsTooltip, this._modeBadgeTooltip,
                               this._titleTooltip]) {
            if (tooltip) {
                try {
                    tooltip.destroy();
                } catch (e) {}
            }
        }
        this._optionsTooltip = null;
        this._detailsTooltip = null;
        this._modeBadgeTooltip = null;
        this._titleTooltip = null;

        for (const spark of [this._cpuSpark, this._gpuSpark, this._ramSpark])
            if (spark) spark.disconnect();
        if (this._vramMeter) this._vramMeter.disconnect();
        for (const key of Object.keys(this._ringCells || {})) {
            const cell = this._ringCells[key];
            if (cell && cell.gauge) cell.gauge.disconnect();
        }
        for (const cell of this._threadCells || [])
            if (cell && cell.meter) cell.meter.disconnect();
        for (const slider of [
            this._fanCpuRow && this._fanCpuRow.slider,
            this._fanGpuRow && this._fanGpuRow.slider,
        ]) {
            if (slider) slider.disconnect();
        }
        try {
            if (this._collector && typeof this._collector.destroy === "function")
                this._collector.destroy();
        } catch (e) {}

        this._closeDropdowns();
        if (this._dropdowns) {
            for (const name of Object.keys(this._dropdowns)) {
                const menu = this._dropdowns[name].menu;
                if (menu && !menu.is_finalized()) menu.destroy();
            }
        }
        if (this._dropdownBackdrop && !this._dropdownBackdrop.is_finalized())
            this._dropdownBackdrop.destroy();
        this._dropdownBackdrop = null;
        this._dropdowns = null;
        try {
            if (this.settings && typeof this.settings.finalize === "function")
                this.settings.finalize();
        } catch (e) {}
    }
}

function main(metadata, desklet_id) {
    if (imports.searchPath.indexOf(metadata.path) !== 0)
        imports.searchPath.unshift(metadata.path);
    Collector = imports.collector;
    return new CiNitroDesklet(metadata, desklet_id);
}
