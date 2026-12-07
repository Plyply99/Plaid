// Shared test fixtures: fake GSettings, fake Meta windows, BSP tree builders,
// and a `makeSelf` that builds a real PlaidCore with its subsystem classes.
// The returned Proxy keeps the old method names used by the unit tests.

import { PlaidCore } from '../extensions/modules/core.js';
import { LEGACY_METHODS } from './legacy-methods.mjs';

export { normalizeAccel, maskSdfRect } from '../extensions/modules/helpers.js';

export function oneMonitor(extra = {}) {
  return {
    get_primary_monitor: () => 0,
    get_n_monitors: () => 1,
    get_current_monitor: () => 0,
    get_monitor_geometry: () => ({ x: 0, y: 0, width: 2560, height: 1440 }),
    get_monitor_index_for_rect: () => 0,
    get_n_monitors: () => 1,
    get_monitor_scale: () => 1,
    list_all_windows: () => [],
    focus_window: null,
    ...extra,
  };
}

if (!globalThis.global) globalThis.global = {};
if (!globalThis.global.display) globalThis.global.display = oneMonitor();

export function frameClock() {
  const g = globalThis.global;
  const old = { stage: g.stage, backend: g.backend };
  const handlers = [];
  const emitter = () => ({
    connectObject(...a) {
      const obj = a.pop();
      for (let i = 0; i + 1 < a.length; i += 2) handlers.push([this, obj, a[i], a[i + 1]]);
    },
    disconnectObject(obj) {
      for (let i = handlers.length - 1; i >= 0; i--)
        if (handlers[i][0] === this && handlers[i][1] === obj) handlers.splice(i, 1);
    },
  });
  const stage = Object.assign(emitter(), { updates: 0, schedule_update() { this.updates++; } });
  const tracker = emitter();
  g.stage = stage;
  g.backend = { ...(g.backend ?? {}), get_cursor_tracker: () => tracker };
  const emit = (e, sig, ...args) => { for (const [o, , s, fn] of [...handlers]) if (o === e && s === sig) fn(e, ...args); };
  return {
    stage, tracker, handlers,
    frame: (view) => emit(stage, 'before-update', view),
    move: () => emit(tracker, 'position-invalidated'),
    restore: () => { g.stage = old.stage; g.backend = old.backend; },
  };
}

export function fakeSettings(values = {}) {
  return {
    get_int: (k) => (k in values ? values[k] : 0),
    get_double: (k) => (k in values ? values[k] : 0.5),
    get_boolean: (k) => (k in values ? values[k] : false),
    set_boolean: (k, v) => { values[k] = !!v; },
    set_int: (k, v) => { values[k] = v; },
    set_double: (k, v) => { values[k] = v; },
    set_string: (k, v) => { values[k] = v; },
    get_string: (k) => (k in values ? values[k] : ''),
    get_strv: (k) => (k in values ? [...values[k]] : []),
    set_strv: (k, v) => { values[k] = [...v]; },
    get_default_value: (k) => (k in values ? { deep_unpack: () => values[k] } : null),
    get_user_value: (k) => (k in values ? { deep_unpack: () => values[k] } : null),
    settings_schema: { list_keys: () => Object.keys(values) },
  };
}

function resetCoreState(core, settings) {
  core._settings = fakeSettings(settings);
  core._floatingClasses = new Set(settings['float-windows'] ?? []);
  core._floatingTitles = new Set(settings['float-titles'] ?? []);
  core._floatingTitlePatterns = [];
  core._floatProcessCache = new Map();
  core._minSizeOverrides = new Map();
  core._windowBorders = new Map();
  core._scratchpadRings = new Map();
  core._windowMasks = new Map();
  core._maskQuarantined = new Set();
  core._windowBlurs = new Map();
  core._sourceIds = new Set();
  core._workspaceOrders = new Map();
  core._windowWorkspaces = new Map();
  core._windowWSIndices = new Map();
  core._slotReassertTimes = new Map();
  core._workspaceLayouts = new Map();
  core._lastRetileTimes = new Map();
  core._masterRatios = new Map();
  core._stackRatios = new Map();
  core._bspTrees = new Map();
  core._dwindleLeafSigs = new Map();
  core._lastFocusedPerWorkspace = new Map();
  core._savedRects = new Map();
  core._workspaceLayoutsSaveId = 0;
  core._saveDirtySince = 0;
  core._stackSettleId = 0;
  core._pickFocusId = null;
  core._conflictScanId = 0;
  core._keybindChangeIds = [];
  core._backgroundAppCloneWatchId = 0;
  core._backgroundAppSpawnRetries = 0;
  core._signals = [];
  core._pendingRetileIds = new Map();
  core._pendingBorderId = 0;
  core._queuedAnimWorkspaces = new Set();
  core._animStartedAt = 0;
  core._landingRetries = new Map();
  core._mismatchFrames = new Map();
  core._landingGivenUp = new Set();
  core._observedMinSizes = new Map();
  core._minLimitedWindows = new Set();
  core._pendingWarp = new Set();
  core._lastMonitorsGeom = null;
  core._pinnedAdjustCounts = new Map();
  core._stackDiagnostics = new Set();
  core._toggleFloatWindows = new Set();
  core._keyboardFocusChange = false;
  core._grabOp = null;
  core._grabWindow = null;
  core._grabStartX = 0;
  core._grabStartY = 0;
  core._grabWidthSign = 0;
  core._grabHeightSign = 0;
  core._grabResizeNodeW = null;
  core._grabResizeNodeH = null;
  core._grabInitialRatioW = 0;
  core._grabInitialRatioH = 0;
  core._grabInitialMasterRatio = 0;
  core._grabInitialStackRatios = null;
  core._liveResizeId = 0;
  core._grabSizeChangedId = 0;
  core._grabPositionChangedId = 0;
  core._layoutPopup = null;
  core._layoutPopupHideId = 0;
  core._warningPopup = null;
  core._warningPopupId = 0;
  core._pendingWarning = null;
  core._pendingWarningOverviewId = 0;
  core._origWorkspaceSwitcherDisplay = null;
  core._dropdownWin = null;
  core._dropdownUnmanagedId = 0;
  core._dropdownPending = false;
  core._dropdownPendingId = 0;
  core._dropdownWaiters = new Map();
  core._dropdownGeometryIds = null;
  core._markerPidCache = null;
  core._dropdownSettingsChangedId = 0;
  core._dropdownHeightChangedId = 0;
  core._backgroundAppWin = null;
  core._backgroundAppWaiter = null;
  core._backgroundAppReleaseId = 0;
  core._backgroundAppPending = false;
  core._backgroundAppSpawnRetries = 0;
  core._markerSweepPending = false;
  core._bgAppRecheckPending = false;
  core._bgAppRecheckId = 0;
  core._markerSweepGen = 0;
  core._backgroundAppPendingId = 0;
  core._backgroundAppUnmanagedId = 0;
  core._backgroundAppSettingsChangedId = 0;
  core._backgroundAppEnabledChangedId = 0;
  core._backgroundAppRestartId = 0;
  core._pointerFocusId = 0;
  core._pointerFocusLastX = -1;
  core._pointerFocusLastY = -1;
  core._pointerFocusHover = null;
  core._pointerFocusCandSig = '';
  core._chromiumProcessCache = new Map();
  core._backgroundAppProc = null;
  core._backgroundAppFirstFrameId = 0;
  core._backgroundAppClone = null;
  core._backgroundAppGroupAddedId = 0;
  core._backgroundAppCloneWatchId = 0;
  core._backgroundAppParkIds = null;
  core._backgroundAppParkWatchTimeoutId = 0;
  core._backgroundAppParkCoalesceId = 0;
  core._backgroundAppParkCount = 0;
  core._backgroundAppParkingWs = null;
  core._backgroundAppHiding = null;
  core._backgroundAppParkingFixId = 0;
  core._backgroundAppParkingLastRelocate = 0;
  core._dynamicWsWarned = false;
  core._lastRealFocusedWindow = null;
  core._floatMaxRects = new Map();
  core._gappedMaxSet = new Set();
  core._borderAnimId = 0;
  core._scratchpadWindows = new Map();
  core._scratchpadVisible = false;
  core._dropPreview = null;
  core._dropOverlay = null;
  core._shuttingDown = false;
  core._animating = false;
  core._animTargets = null;
  core._animStates = null;
  core._animWindows = null;
  core._animStartTime = 0;
  core._animTickId = 0;
  core._newWindowSet = new Set();
  core._floatHooks = new Map();
  core._windowMonitors = new Map();
  core._groupObjs = new Map();
  core._fixedGroupObjs = new Map();
  core._monitorConnCache = null;
  core._monitorConnPartial = false;
  core._monitorsSettling = false;
  core._monitorSettleId = 0;
  core._monitorSettleRetries = 0;
  core._keyedPrimary = '';
  core._resumeMonitorsMoved = false;
  core._regroupId = 0;
  core._grabbedWindow = null;
  core._grabFromMon = -1;
  core._grabDropped = false;
  core._mutterSettings = null;
  core._signals = [];
  core._windowSignals = new Map();
  core._shellSettings = null;
  core._shellSettingsChangedId = 0;
  core._jpSettings = null;
  core._jpSettingsChangedId = 0;
  core._pointerFocusEnabledId = 0;
}

function applyOverride(core, key, value) {
  core[key] = value;
  const target = LEGACY_METHODS[key];
  if (!target) return;
  const [prop, name] = target;
  if (prop === 'core') {
    core[name] = value;
    return;
  }
  if (core[prop])
    core[prop][name] = value;
}

// Real PlaidCore + subsystem instances; the Proxy keeps the old `_method`
// call sites used by the existing unit tests.
export function makeSelf(settings = {}, overrides = {}) {
  const core = new PlaidCore({
    getSettings: () => fakeSettings(settings),
    metadata: {},
  });
  resetCoreState(core, settings);
  for (const [key, value] of Object.entries(overrides))
    applyOverride(core, key, value);

  return new Proxy(core, {
    get(target, prop, receiver) {
      if (prop in target)
        return Reflect.get(target, prop, receiver);
      const targetInfo = LEGACY_METHODS[prop];
      if (targetInfo) {
        const [owner, name] = targetInfo;
        const obj = owner === 'core' ? target : target[owner];
        if (obj && typeof obj[name] === 'function')
          return obj[name].bind(obj);
      }
      return undefined;
    },
    set(target, prop, value) {
      applyOverride(target, prop, value);
      return true;
    },
  });
}

let _winId = 0;

export function fakeWin(opts = {}) {
  const frame = opts.frame ?? { x: 0, y: 0, width: 100, height: 100 };
  const buffer = opts.buffer ?? frame;
  return {
    _testId: opts.id ?? ++_winId,
    get_id: () => opts.id ?? 0,
    get_frame_rect: () => ({ ...frame }),
    get_buffer_rect: () => ({ ...buffer }),
    get_wm_class_instance: () => opts.instance ?? null,
    get_wm_class: () => opts.wmClass ?? null,
    get_gtk_application_id: () => opts.appId ?? null,
    get_title: () => opts.title ?? '',
    get_min_size: () => opts.minHint ?? (opts.minSize ? [...opts.minSize] : [0, 0]),    get_max_size: () => opts.maxHint ?? (opts.maxSize ? [...opts.maxSize] : [0, 0]),
    // Fake client->frame mapping; tests pass frameDW/frameDH to simulate a
    // titlebar or shadow delta.
    client_rect_to_frame_rect: (r) => ({
      x: r.x,
      y: r.y,
      width: r.width + (opts.frameDW ?? 0),
      height: r.height + (opts.frameDH ?? 0),
    }),
    get_client_type: () => opts.clientType ?? 0,
    get_window_type: () => opts.type ?? 0,
    get_transient_for: () => opts.transientFor ?? null,
    get_monitor: () => opts.monitor ?? 0,
    get_pid: () => opts.pid ?? 0,
    get_compositor_private: () => opts.actor ?? null,
    _signals: {},
    connectObject(name, callback) {
      this._signals[name] = callback;
      return {};
    },
    disconnectObject() {},
    is_skip_taskbar: () => opts.skipTaskbar ?? false,
    is_fullscreen: () => opts.fullscreen ?? false,
    is_maximized: () => opts.maximized ?? false,
    get_maximize_flags: () => opts.maximizeFlags ?? (opts.maximized ? 1 : 0),
    minimized: opts.minimized ?? false,
    minimize() { this.minimized = true; },
    unminimize() { this.minimized = false; },
    activate() {},
    delete() {},
    make_above() {},
    unmake_above() {},
    stick() {},
    unstick() {},
    is_on_all_workspaces: () => opts.sticky ?? false,
    is_override_redirect: () => opts.overrideRedirect ?? false,
    located_on_workspace: (ws) => opts.workspace === ws,
  };
}

export const leaf = (win) => ({ type: 'leaf', window: win });
export const empty = () => ({ type: 'empty' });
export const split = (direction, ratio, first, second) =>
  ({ type: 'split', direction, ratio, first, second });
