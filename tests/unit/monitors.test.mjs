import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeSelf, fakeWin, leaf, split } from '../helpers.mjs';
import {
  groupKey,
  parseGroupKey,
  isFallbackConnector,
  persistableConnector,
  encodeMonitorEntry,
  decodeMonitorEntry,
  Monitors,
} from '../../extensions/modules/monitors.js';

test('groupKey: the primary monitor uses the bare workspace index', () => {
  assert.equal(groupKey(1, ''), '1');
  assert.equal(groupKey(3, null), '3');
  assert.equal(groupKey('2'), '2');
});

test('groupKey: other monitors append the connector', () => {
  assert.equal(groupKey(1, 'DP-1'), '1@DP-1');
  assert.equal(groupKey(0, 'HDMI-2'), '0@HDMI-2');
});

test('groupKey: rejects a non-numeric index', () => {
  assert.equal(groupKey('x', 'DP-1'), '');
});

test('parseGroupKey: round-trips both group shapes', () => {
  assert.deepEqual(parseGroupKey('1'), { index: 1, connector: '' });
  assert.deepEqual(parseGroupKey('1@DP-1'), { index: 1, connector: 'DP-1' });
  assert.deepEqual(parseGroupKey('12@eDP-1'), { index: 12, connector: 'eDP-1' });
});

test('parseGroupKey: rejects malformed keys', () => {
  for (const key of ['', 'x', '1@', '01', '-1', '1.5', null, undefined])
    assert.equal(parseGroupKey(key), null, `accepted ${String(key)}`);
});

test('isFallbackConnector: only "#N" stand-ins are transient', () => {
  assert.equal(isFallbackConnector('#0'), true);
  assert.equal(isFallbackConnector('#12'), true);
  assert.equal(isFallbackConnector('DP-1'), false);
  assert.equal(isFallbackConnector(''), false);
});

test('persistableConnector: refuses stand-ins and separator collisions', () => {
  assert.equal(persistableConnector('DP-1'), 'DP-1');
  assert.equal(persistableConnector(' HDMI-2 '), 'HDMI-2');
  assert.equal(persistableConnector('#0'), '');
  assert.equal(persistableConnector('DP:1'), '');
  assert.equal(persistableConnector(''), '');
  assert.equal(persistableConnector(null), '');
});

test('encode/decode: round-trips entries whose value contains colons', () => {
  const dwindle = encodeMonitorEntry('DP-1', '3:h0.8480(l,l)');
  assert.equal(dwindle, 'DP-1:3:h0.8480(l,l)');
  assert.deepEqual(decodeMonitorEntry(dwindle), { connector: 'DP-1', value: '3:h0.8480(l,l)' });

  const stack = encodeMonitorEntry('HDMI-1', '1:0:1.0,1:0.8');
  assert.equal(stack, 'HDMI-1:1:0:1.0,1:0.8');
  assert.deepEqual(decodeMonitorEntry(stack), { connector: 'HDMI-1', value: '1:0:1.0,1:0.8' });
});

test('encode: never writes a fallback connector or an empty value', () => {
  assert.equal(encodeMonitorEntry('#0', '1:dwindle'), '');
  assert.equal(encodeMonitorEntry('DP-1', ''), '');
});

test('decode: rejects malformed entries', () => {
  for (const entry of ['', 'no-colon', ':value', 'DP-1:', '#0:1:dwindle', null])
    assert.equal(decodeMonitorEntry(entry), null, `accepted ${String(entry)}`);
});

function withMonitors(primary, fn) {
  const list = ['eDP-1', 'DP-1', 'HDMI-1'].map(c => ({
    connector: c,
    get_connector() { return this.connector; },
  }));
  const mgr = {
    get_logical_monitors: () => list.map((m, i) => ({
      get_number: () => i,
      get_monitors: () => [m],
    })),
  };
  const oldBackend = globalThis.global.backend;
  const oldPrimary = globalThis.global.display.get_primary_monitor;
  const oldCount = globalThis.global.display.get_n_monitors;
  globalThis.global.backend = { get_monitor_manager: () => mgr };
  globalThis.global.display.get_primary_monitor = () => primary;
  globalThis.global.display.get_n_monitors = () => list.length;
  try {
    fn(list);
  } finally {
    globalThis.global.backend = oldBackend;
    globalThis.global.display.get_primary_monitor = oldPrimary;
    globalThis.global.display.get_n_monitors = oldCount;
  }
}

test('Monitors: monitors-changing arms settling before mutter moves windows', () => {
  const self = makeSelf();
  const handlers = {};
  const mgr = {
    connectObject(name, cb) { handlers[name] = cb; },
    disconnectObject() {},
  };
  const oldBackend = globalThis.global.backend;
  const oldConnect = globalThis.global.display.connectObject;
  const oldDisconnect = globalThis.global.display.disconnectObject;
  globalThis.global.backend = { ...(oldBackend ?? {}), get_monitor_manager: () => mgr };
  globalThis.global.display.connectObject = () => {};
  globalThis.global.display.disconnectObject = () => {};
  try {
    self.monitors.connectSignals();
    assert.equal(typeof handlers['monitors-changing'], 'function');
    assert.equal(typeof handlers['monitors-changed-internal'], 'function');
    let settled = 0;
    self.monitors.scheduleMonitorsSettled = () => { settled++; };
    self._monitorConnCache = ['stale'];
    self._monitorsSettling = false;
    handlers['monitors-changing']();
    assert.equal(self._monitorConnCache, null);
    assert.equal(self._monitorsSettling, true);
    assert.equal(settled, 1);
    handlers['monitors-changed-internal']();
    assert.equal(settled, 2);
  } finally {
    globalThis.global.backend = oldBackend;
    if (oldConnect === undefined) delete globalThis.global.display.connectObject;
    else globalThis.global.display.connectObject = oldConnect;
    if (oldDisconnect === undefined) delete globalThis.global.display.disconnectObject;
    else globalThis.global.display.disconnectObject = oldDisconnect;
  }
});

test('Monitors: maps monitors to connectors and back', () => {
  withMonitors(0, () => {
    const m = new Monitors({ _monitorConnCache: null });
    assert.equal(m.connectorForMonitor(0), 'eDP-1');
    assert.equal(m.connectorForMonitor(1), 'DP-1');
    assert.equal(m.connectorForMonitor(-1), '');
    assert.equal(m.connectorForMonitor(9), '');
    assert.equal(m.primaryConnector(), 'eDP-1');
    assert.equal(m.monitorForConnector('DP-1'), 1);
    assert.equal(m.monitorForConnector('VGA-1'), -1);
    assert.equal(m.monitorForConnector('#0'), 0);
    assert.equal(m.monitorForConnector('#9'), -1);
  });
});

test('Monitors: the connector cache survives renames until invalidated', () => {
  withMonitors(0, (list) => {
    const m = new Monitors({ _monitorConnCache: null });
    assert.equal(m.connectorForMonitor(1), 'DP-1');
    list[1].connector = 'DP-9';
    assert.equal(m.connectorForMonitor(1), 'DP-1', 'cached until monitors change');
    m.invalidate();
    assert.equal(m.connectorForMonitor(1), 'DP-9');
  });
});

test('Monitors: the primary keeps the bare index, others append the connector', () => {
  withMonitors(0, () => {
    const m = new Monitors({ _monitorConnCache: null });
    assert.equal(m.groupKeyFor(2, 0), 2);
    assert.equal(m.groupKeyFor(2, 1), '2@DP-1');
    assert.equal(m.groupKeyFor(2, 2), '2@HDMI-1');
  });
});

test('Monitors: a keyed primary rekeys which monitor owns the bare index', () => {
  withMonitors(0, () => {
    const m = new Monitors({ _monitorConnCache: null, _keyedPrimary: 'DP-1' });
    assert.equal(m.groupKeyFor(2, 1), 2);
    assert.equal(m.groupKeyFor(2, 0), '2@eDP-1');
  });
});

test('Monitors: every display tiles, in either workspace mode', () => {
  withMonitors(0, () => {
    const all = new Monitors({ _monitorConnCache: null, _mutterSettings: { get_boolean: () => false } });
    assert.deepEqual(all.tiledMonitors(), [0, 1, 2]);
    const primaryOnly = new Monitors({ _monitorConnCache: null, _mutterSettings: { get_boolean: () => true } });
    assert.deepEqual(primaryOnly.tiledMonitors(), [0, 1, 2]);
  });
});

test('Monitors: non-primary displays use workspace-independent groups', () => {
  withMonitors(0, () => {
    const m = new Monitors({
      _monitorConnCache: null,
      _fixedGroupObjs: new Map(),
      _groupObjs: new Map(),
      _mutterSettings: { get_boolean: () => true },
      geometry: { wsIndex: () => 2 },
    });
    assert.equal(m.fixedModeFor(0), false, 'primary stays per workspace');
    assert.equal(m.fixedModeFor(1), true);
    assert.equal(m.groupKeyFor(2, 1), 'm@DP-1');
    const ws = {};
    const group = m.groupObj(ws, 1);
    assert.equal(group.fixed, true);
    assert.equal(group.key, 'm@DP-1');
    assert.equal(m.groupObj(ws, 1), group, 'one group per connector');

    m.core._mutterSettings = { get_boolean: () => false };
    assert.equal(m.fixedModeFor(1), false);
    assert.equal(m.groupKeyFor(2, 1), '2@DP-1');
  });
});

test('Monitors: a fixed group collects its monitor windows across workspaces', () => {
  withMonitors(0, () => {
    const ws1 = {};
    const ws2 = {};
    const a = fakeWin({ id: 1, monitor: 1 });
    const b = fakeWin({ id: 2, monitor: 1 });
    const c = fakeWin({ id: 3, monitor: 0 });
    const core = {
      _monitorConnCache: null,
      _windowMonitors: new Map(),
      _mutterSettings: { get_boolean: () => true },
      windows: {
        getWindowsForWorkspace: (w) => w === ws1 ? [a, c] : [b],
      },
    };
    const oldWm = globalThis.global.workspace_manager;
    globalThis.global.workspace_manager = {
      get_n_workspaces: () => 2,
      get_workspace_by_index: (i) => (i === 0 ? ws1 : ws2),
    };
    try {
      const m = new Monitors(core);
      m.setWindowMonitor(a, 1);
      m.setWindowMonitor(b, 1);
      m.setWindowMonitor(c, 0);
      assert.deepEqual(m.getWindowsForGroup(ws1, 1).map(w => w.get_id()), [1, 2]);
      assert.deepEqual(m.getWindowsForGroup(ws1, 0).map(w => w.get_id()), [3]);
    } finally {
      globalThis.global.workspace_manager = oldWm;
    }
  });
});

test('Monitors: window monitor defaults to the window and can be overridden', () => {
  withMonitors(0, () => {
    const m = new Monitors({ _monitorConnCache: null, _windowMonitors: new Map() });
    const win = { get_monitor: () => 1 };
    assert.equal(m.windowMonitor(win), 'DP-1');
    m.setWindowMonitor(win, 2);
    assert.equal(m.windowMonitor(win), 'HDMI-1');
    const noMonitor = { get_monitor: () => -1 };
    m.setWindowMonitor(noMonitor, -1);
    assert.equal(m.windowMonitor(noMonitor), 'eDP-1', 'invalid index falls back to primary');
  });
});

test('Monitors: groups filter the workspace windows by monitor', () => {
  withMonitors(0, () => {
    const a = { get_monitor: () => 0 };
    const b = { get_monitor: () => 1 };
    const core = {
      _monitorConnCache: null,
      _windowMonitors: new Map(),
      windows: { getWindowsForWorkspace: () => [a, b] },
    };
    const m = new Monitors(core);
    m.setWindowMonitor(a, 0);
    m.setWindowMonitor(b, 1);
    assert.deepEqual(m.getWindowsForGroup({}, 0), [a]);
    assert.deepEqual(m.getWindowsForGroup({}, 1), [b]);
    assert.deepEqual(m.getWindowsForGroup({}, 2), []);
  });
});

test('Monitors: group objects are cached per (workspace, connector)', () => {
  withMonitors(0, () => {
    const core = {
      _monitorConnCache: null,
      _groupObjs: new Map(),
      geometry: { wsIndex: () => 4 },
    };
    const m = new Monitors(core);
    const ws = {};
    const g1 = m.groupObj(ws, 1);
    assert.equal(g1.key, '4@DP-1');
    assert.equal(g1.connector, 'DP-1');
    assert.equal(m.groupObj(ws, 1), g1, 'same group object');
    assert.notEqual(m.groupObj(ws, 2), g1, 'different monitor, different group');
  });
});

test('Monitors: unresolved connectors keep the primary bare and secondaries distinct', () => {
  const oldBackend = globalThis.global.backend;
  const oldPrimary = globalThis.global.display.get_primary_monitor;
  globalThis.global.backend = undefined;
  globalThis.global.display.get_primary_monitor = () => 0;
  try {
    const m = new Monitors({
      _monitorConnCache: null,
      _groupObjs: new Map(),
      geometry: { wsIndex: () => 2 },
    });
    assert.equal(m.isKeyedPrimary(0), true);
    assert.equal(m.isKeyedPrimary(1), false);
    assert.equal(m.groupKeyFor(2, 0), 2);
    assert.equal(m.groupKeyFor(2, 1), '2@#1');
    const ws = {};
    assert.equal(m.groupObj(ws, 0), ws, 'primary group is the workspace object');
    assert.notEqual(m.groupObj(ws, 1), ws, 'secondary group is its own object');
  } finally {
    globalThis.global.backend = oldBackend;
    globalThis.global.display.get_primary_monitor = oldPrimary;
  }
});

test('Monitors: entering a monitor moves the window between group trees', () => {
  withMonitors(0, () => {
    const self = makeSelf({ 'inside-gap': 8 });
    self.geometry.wsIndex = () => 2;
    const ws = {
      get_work_area_for_monitor: (m) => ({ x: m * 1000, y: 0, width: 1000, height: 800 }),
    };
    const win = fakeWin({ id: 1, monitor: 1 });
    win.get_workspace = () => ws;
    self._windowWorkspaces.set(win, ws);
    self.windows.getWorkspaceLayout = () => 'dwindle';
    self.grab.safeMove = () => {};
    const oldPointer = globalThis.global.get_pointer;
    globalThis.global.get_pointer = () => [0, 0];
    let retiles = 0;
    self.layouts.retileWorkspace = () => retiles++;
    self.signals.addTimeout = (_delay, cb) => { cb(); return 1; };

    const primary = self.monitors.groupObj(ws, 0);
    const secondary = self.monitors.groupObj(ws, 1);
    self._bspTrees.set(primary, { type: 'leaf', window: win });
    self.monitors.setWindowMonitor(win, 0);

    self.monitors.onWindowEnteredMonitor(win, 1);

    assert.equal(self.monitors.windowMonitor(win), 'DP-1');
    assert.equal(self.bsp.bspCollectWindows(self._bspTrees.get(primary)).length, 0);
    assert.deepEqual(self.bsp.bspCollectWindows(self._bspTrees.get(secondary)), [win]);
    assert.equal(retiles, 1);
    globalThis.global.get_pointer = oldPointer;
  });
});

test('Monitors: entering a monitor while settling does not regroup', () => {
  withMonitors(0, () => {
    const self = makeSelf({}, { _monitorsSettling: true });
    const ws = {};
    const win = fakeWin({ id: 1, monitor: 0 });
    win.get_workspace = () => ws;
    self._windowWorkspaces.set(win, ws);
    self._windowMonitors.set(win, 'eDP-1');
    let regrouped = 0;
    let retiles = 0;
    self.monitors.regroupWindow = () => regrouped++;
    self.layouts.retileWorkspace = () => retiles++;
    self.signals.addTimeout = (_delay, cb) => { cb(); return 1; };

    self.monitors.onWindowEnteredMonitor(win, 1);
    assert.equal(regrouped, 0);
    assert.equal(retiles, 0);
    assert.equal(self.monitors.windowMonitor(win), 'eDP-1');

    self._monitorsSettling = false;
    win.get_monitor = () => 1;
    self.monitors.onWindowEnteredMonitor(win, 1);
    assert.equal(regrouped, 1);
    assert.equal(retiles, 1);
  });
});

test('Monitors: window-entered-monitor does not track unmanaged windows', () => {
  withMonitors(0, () => {
    const self = makeSelf({}, {
      _backgroundAppWin: null,
      _monitorsSettling: false,
      _monitorConnPartial: false,
    });
    self._windowMonitors = new Map();
    const bg = fakeWin();
    const skip = fakeWin({ skipTaskbar: true });
    const normal = fakeWin();
    self._backgroundAppWin = bg;

    self.monitors.onWindowEnteredMonitor(bg, 1);
    self.monitors.onWindowEnteredMonitor(skip, 1);
    self.monitors.onWindowEnteredMonitor(normal, 1);

    assert.equal(self._windowMonitors.has(bg), false, 'BGAPP is not tracked');
    assert.equal(self._windowMonitors.has(skip), false, 'skip-taskbar popup is not tracked');
    assert.equal(self._windowMonitors.has(normal), true, 'a normal window is still tracked');
  });
});

test('bsp: inserting a window prunes a closed window from the tree first', () => {
  withMonitors(0, () => {
    const self = makeSelf({ 'inside-gap': 8 });
    self.geometry.wsIndex = () => 2;
    const ws = { get_work_area_for_monitor: () => ({ x: 0, y: 0, width: 2000, height: 1000 }) };
    const ghost = fakeWin({ id: 1, monitor: 0 });
    const live = fakeWin({ id: 2, monitor: 0 });
    const incoming = fakeWin({ id: 3, monitor: 0 });
    self.windows.getWindowsForWorkspace = () => [live, incoming];
    self.windows.isFloating = () => false;
    self._bspTrees.set(ws, split('v', 0.5, leaf(ghost), leaf(live)));
    const oldPointer = globalThis.global.get_pointer;
    globalThis.global.get_pointer = () => [0, 0];
    try {
      self.bsp.bspInsertForWorkspace(ws, incoming, 0);
    } finally {
      globalThis.global.get_pointer = oldPointer;
    }
    const tree = self._bspTrees.get(ws);
    const ids = self.bsp.bspCollectWindows(tree).map(w => w.get_id()).sort((a, b) => a - b);
    assert.deepEqual(ids, [2, 3], 'ghost leaf is gone');
    assert.equal(tree.direction, 'h', 'a single full-screen leaf splits side by side');
  });
});

test('windows: closing a window clears its leaf from every group tree', () => {
  withMonitors(0, () => {
    const self = makeSelf({});
    self.geometry.wsIndex = () => 2;
    const ws = {};
    const win = fakeWin({ id: 1, monitor: 0 });
    const primary = self.monitors.groupObj(ws, 0);
    const secondary = self.monitors.groupObj(ws, 1);
    self._bspTrees.set(primary, split('h', 0.5, leaf(win), leaf(fakeWin({ id: 3 }))));
    self._bspTrees.set(secondary, split('h', 0.5, leaf(win), leaf(fakeWin({ id: 4, monitor: 1 }))));

    self.windows.forgetWindowTree(ws, win);

    assert.equal(self.bsp.bspCollectWindows(self._bspTrees.get(primary)).includes(win), false);
    assert.equal(self.bsp.bspCollectWindows(self._bspTrees.get(secondary)).includes(win), false);
  });
});

test('Monitors: rekeyMap swaps the bare index with the new primary connector', () => {
  const m = new Monitors({});
  const map = new Map([
    [2, 'dwindle'],
    ['2@eDP-1', 'stale-bare-copy'],
    ['2@DP-1', 'master-stack'],
    ['2@HDMI-1', 'floating'],
  ]);

  m.rekeyMap(map, 'eDP-1', 'DP-1');

  assert.equal(map.get(2), 'master-stack');
  assert.equal(map.get('2@eDP-1'), 'dwindle', 'live bare state wins over a stale copy');
  assert.equal(map.get('2@HDMI-1'), 'floating');
  assert.equal(map.has('2@DP-1'), false);
});

test('Monitors: a primary change moves trees and ratios to the new keying', () => {
  withMonitors(0, () => {
    const self = makeSelf({});
    self.geometry.wsIndex = () => 2;
    self._keyedPrimary = 'eDP-1';
    const ws = {};
    const bare = split('h', 0.5, leaf(fakeWin({ id: 1 })), leaf(fakeWin({ id: 2 })));
    const newPrimaryGroup = self.monitors.groupObjFor(ws, 'DP-1');
    const dpTree = split('v', 0.4, leaf(fakeWin({ id: 3 })), leaf(fakeWin({ id: 4 })));
    self._bspTrees.set(ws, bare);
    self._bspTrees.set(newPrimaryGroup, dpTree);
    self._workspaceLayouts.set(2, 'dwindle');
    self._workspaceLayouts.set('2@DP-1', 'master-stack');
    self.layouts.retileAll = () => {};
    self.persistence.scheduleSaveLayouts = () => {};

    self.monitors.syncKeyedPrimary('DP-1');

    assert.equal(self._keyedPrimary, 'DP-1');
    assert.equal(self._bspTrees.get(ws), dpTree);
    const oldGroup = self.monitors.groupObjFor(ws, 'eDP-1');
    assert.equal(self._bspTrees.get(oldGroup), bare);
    assert.equal(self._workspaceLayouts.get(2), 'master-stack');
    assert.equal(self._workspaceLayouts.get('2@eDP-1'), 'dwindle');
    assert.equal(self._workspaceLayouts.has('2@DP-1'), false);
  });
});

test('Monitors: monitor changes are coalesced before touching trees', () => {
  withMonitorList([
    { get_connector: () => 'HDMI-1' },
    { get_connector: () => 'DP-1' },
  ], 0, () => {
    const self = makeSelf({});
    self._keyedPrimary = 'HDMI-1';
    let scheduled = 0;
    self.monitors.scheduleMonitorsSettled = () => scheduled++;
    let regroups = 0;
    self.monitors.regroupWindow = () => regroups++;

    self.monitors.onMonitorsChanged();

    assert.equal(scheduled, 1, 'one settled pass is armed');
    assert.equal(regroups, 0, 'nothing is regrouped yet');
    assert.equal(self._monitorsSettling, true);
  });
});

test('Monitors: monitors-changed rekeys when the runtime primary changes', () => {
  withMonitors(1, () => {
    const self = makeSelf({});
    self._keyedPrimary = 'eDP-1';
    self.geometry.wsIndex = () => 2;
    let retiles = 0;
    self.layouts.retileAll = () => retiles++;
    self.persistence.scheduleSaveLayouts = () => {};

    self.monitors.processMonitorsChanged();

    assert.equal(self._keyedPrimary, 'DP-1');
    assert.equal(retiles, 1);
  });
});

test('Monitors: fallback connectors are renamed once resolved', () => {
  withMonitors(0, () => {
    const core = { _windowMonitors: new Map(), _monitorConnCache: null };
    const m = new Monitors(core);
    const win = {};
    core._windowMonitors.set(win, '#1');
    m.syncFallbackConnectors(m.connectors());
    assert.equal(core._windowMonitors.get(win), 'DP-1');
  });
});

test('Monitors: monitorAt finds the monitor under a point', () => {
  withMonitors(0, () => {
    const oldGeometry = globalThis.global.display.get_monitor_geometry;
    const areas = [
      { x: 0, y: 0, width: 1000, height: 800 },
      { x: 1000, y: 0, width: 1000, height: 800 },
      { x: 2000, y: 0, width: 1000, height: 800 },
    ];
    globalThis.global.display.get_monitor_geometry = (i) => areas[i];
    try {
      const m = new Monitors({ _monitorConnCache: null });
      assert.equal(m.monitorAt(50, 50), 0);
      assert.equal(m.monitorAt(1500, 100), 1);
      assert.equal(m.monitorAt(2500, 700), 2);
      assert.equal(m.monitorAt(-5, 50), -1);
      assert.equal(m.monitorAt(500, 900), -1);
    } finally {
      globalThis.global.display.get_monitor_geometry = oldGeometry;
    }
  });
});

test('layouts: keyboard master resize writes the focused monitor group', () => {
  withMonitors(0, () => {
    const self = makeSelf({});
    self.geometry.wsIndex = () => 2;
    const ws = { get_work_area_for_monitor: () => ({ x: 0, y: 0, width: 1000, height: 800 }) };
    const a = fakeWin({ id: 1, monitor: 1 });
    const b = fakeWin({ id: 2, monitor: 1 });
    self.windows.getWindowsForWorkspace = () => [a, b];
    self.windows.isFloating = () => false;
    self.monitors.setWindowMonitor(a, 1);
    self.monitors.setWindowMonitor(b, 1);

    self.layouts.resizeMasterStack(a, ws, 'width', 100, 1);

    assert.equal(self._masterRatios.has('2@DP-1'), true);
    assert.equal(self._masterRatios.has(2), false, 'the primary key is untouched');
  });
});

test('layouts: master and stack ratios are kept per monitor group', () => {
  withMonitors(0, () => {
    const self = makeSelf({});
    self.geometry.wsIndex = () => 2;
    const ws = {};
    assert.equal(self.layouts.getMasterRatio(ws, 0), 0.5);
    assert.equal(self.layouts.getMasterRatio(ws, 1), 0.5);
    self._masterRatios.set(2, 0.7);
    self._masterRatios.set('2@DP-1', 0.3);
    assert.equal(self.layouts.getMasterRatio(ws, 0), 0.7);
    assert.equal(self.layouts.getMasterRatio(ws, 1), 0.3);

    const primaryStack = self.layouts.getStackRatios(ws, 0);
    const secondaryStack = self.layouts.getStackRatios(ws, 1);
    primaryStack.set(0, 2);
    assert.equal(secondaryStack.has(0), false, 'one map per group');
  });
});

test('layouts: dwindle keeps one tree per monitor and uses that monitor area', () => {
  withMonitors(0, () => {
    const self = makeSelf({ 'inside-gap': 8 });
    self.geometry.wsIndex = () => 2;
    const areas = {
      0: { x: 0, y: 0, width: 1000, height: 800 },
      1: { x: 1000, y: 0, width: 1000, height: 800 },
    };
    const ws = { get_work_area_for_monitor: (m) => areas[m] };
    const a1 = fakeWin({ id: 1, monitor: 0 });
    const a2 = fakeWin({ id: 2, monitor: 0 });
    const b1 = fakeWin({ id: 3, monitor: 1 });
    const b2 = fakeWin({ id: 4, monitor: 1 });
    const moves = [];
    self.windows.moveWindow = (win, x, y, w, h) => moves.push({ win, x, y, w, h });
    self.grab.safeMove = (win, x, y, w, h) => moves.push({ win, x, y, w, h });

    self.layouts.retileDwindle(ws, [a1, a2], 0);
    self.layouts.retileDwindle(ws, [b1, b2], 1);

    const primaryGroup = self.monitors.groupObj(ws, 0);
    const secondaryGroup = self.monitors.groupObj(ws, 1);
    assert.equal(primaryGroup, ws);
    assert.notEqual(secondaryGroup, ws);
    assert.deepEqual(self.bsp.bspCollectWindows(self._bspTrees.get(primaryGroup)), [a1, a2]);
    assert.deepEqual(self.bsp.bspCollectWindows(self._bspTrees.get(secondaryGroup)), [b1, b2]);
    for (const m of moves) {
      if (m.win === b1 || m.win === b2)
        assert.ok(m.x >= 1000, `secondary window placed at x=${m.x}`);
      else
        assert.ok(m.x < 1000, `primary window placed at x=${m.x}`);
    }
  });
});

function withMonitorList(list, primary, fn) {
  const mgr = {
    get_logical_monitors: () => list.map((m, i) => ({
      get_number: () => i,
      get_monitors: () => [m],
    })),
  };
  const old = {
    backend: globalThis.global.backend,
    primary: globalThis.global.display.get_primary_monitor,
    count: globalThis.global.display.get_n_monitors,
  };
  globalThis.global.backend = { get_monitor_manager: () => mgr };
  globalThis.global.display.get_primary_monitor = () => primary;
  globalThis.global.display.get_n_monitors = () => list.length;
  try {
    fn(list);
  } finally {
    globalThis.global.backend = old.backend;
    globalThis.global.display.get_primary_monitor = old.primary;
    globalThis.global.display.get_n_monitors = old.count;
  }
}

test('Monitors: a partial connector map keeps the primary bare and defers regroup', () => {
  withMonitorList([
    { get_connector: () => 'HDMI-1' },
    { get_connector: () => '' },
  ], 0, () => {
    const self = makeSelf({});
    self._keyedPrimary = 'HDMI-1';
    assert.equal(self.monitors.isKeyedPrimary(0), true);
    assert.equal(self.monitors.groupKeyFor(2, 0), 2);
    assert.equal(self.monitors.connectors().length >= 2, false, 'partial map');

    const win = fakeWin({ id: 1, monitor: 1 });
    self._windowMonitors.set(win, 'HDMI-1');
    let regroups = 0;
    self.monitors.regroupWindow = () => regroups++;
    let scheduled = 0;
    self.monitors.scheduleMonitorsSettled = () => scheduled++;

    self.monitors.onMonitorsChanged();

    assert.equal(self._monitorConnPartial, true);
    assert.equal(regroups, 0, 'no regrouping while connectors are unresolved');
    assert.equal(scheduled, 1, 'a settled pass is scheduled');
  });
});

test('Monitors: the settled pass regroups windows and retiles', () => {
  withMonitorList([
    { get_connector: () => 'HDMI-1' },
    { get_connector: () => 'DP-1' },
  ], 0, () => {
    const self = makeSelf({});
    self._keyedPrimary = 'HDMI-1';
    const win = fakeWin({ id: 1, monitor: 1, actor: {} });
    win.get_workspace = () => ({});
    self._windowMonitors.set(win, 'HDMI-1');
    self._windowWorkspaces.set(win, win.get_workspace());
    let regroups = 0;
    self.monitors.regroupWindow = () => regroups++;
    let retiles = 0;
    self.layouts.retileAll = () => retiles++;

    self.monitors.processMonitorsChanged();

    assert.equal(self._monitorConnPartial, false);
    assert.equal(regroups, 1);
    assert.equal(retiles, 1);
  });
});


test('Monitors: evacuation targets are distinct unused workspaces for any layout', () => {
  // Index 0 is always the reserved front parking, so every case models the
  // real steady state. Only the user workspaces (1..n-1) vary.
  const cases = [
    { name: 'all user occupied', n: 4, occupied: [1, 2, 3], expect: [4, 5] },
    { name: 'empty middle', n: 5, occupied: [1, 2, 4], expect: [3, 5] },
    { name: 'empty after active', n: 5, occupied: [1, 3, 4], expect: [2, 5] },
    { name: 'empty before last', n: 6, occupied: [1, 2, 3, 5], expect: [4, 6] },
    { name: 'active user empty', n: 4, occupied: [2, 3], expect: [1, 4] },
    { name: 'active user empty in the middle', n: 5, active: 2, occupied: [1, 3, 4], expect: [2, 5] },
    { name: 'active empty after another empty', n: 5, occupied: [2, 4], expect: [3, 1] },
  ];
  const old = globalThis.global.workspace_manager;
  const oldTime = globalThis.global.get_current_time;
  globalThis.global.get_current_time = () => 1;
  try {
    for (const c of cases) {
      const list = [];
      for (let i = 0; i < c.n; i++) {
        list.push({
          list_windows: () => (c.occupied.includes(i) ? [{}] : []),
        });
      }
      const wm = {
        get_n_workspaces: () => list.length,
        get_workspace_by_index: (i) => list[i] ?? null,
        get_active_workspace: () => list[c.active ?? 1],
        append_new_workspace: () => {
          const ws = { list_windows: () => [] };
          list.push(ws);
          return ws;
        },
      };
      globalThis.global.workspace_manager = wm;
      const self = makeSelf({}, { _backgroundAppParkingWs: list[0] });
      const used = new Set();
      const a = self.monitors._pickEvacuationWorkspace(`${c.name}|1`, used);
      const b = self.monitors._pickEvacuationWorkspace(`${c.name}|2`, used);
      assert.notEqual(a, b, `${c.name}: targets are distinct`);
      assert.equal(list.indexOf(a), c.expect[0], `${c.name}: first target`);
      assert.equal(list.indexOf(b), c.expect[1], `${c.name}: second target`);
    }
  } finally {
    globalThis.global.workspace_manager = old;
    globalThis.global.get_current_time = oldTime;
  }
});

test('Monitors: disjoint source workspaces evacuate to separate unused workspaces and restore', () => {
  const makeWs = (windows = []) => ({ windows, list_windows() { return this.windows; } });
  const ws1 = makeWs([{}]);
  const ws2 = makeWs([{}]);
  const ws3 = makeWs([{}]);
  const ws4 = makeWs([]);
  const list = [ws1, ws2, ws3, ws4];
  const removed = [];
  const wm = {
    get_n_workspaces: () => list.length,
    get_workspace_by_index: (i) => list[i] ?? null,
    get_active_workspace: () => ws1,
    append_new_workspace: () => {
      const ws = makeWs([]);
      list.push(ws);
      return ws;
    },
    remove_workspace: (ws) => {
      removed.push(ws);
      const i = list.indexOf(ws);
      if (i >= 0) list.splice(i, 1);
    },
  };
  const old = globalThis.global.workspace_manager;
  const oldTime = globalThis.global.get_current_time;
  globalThis.global.workspace_manager = wm;
  globalThis.global.get_current_time = () => 1;
  try {
    const self = makeSelf();
    self.monitors.connectors = () => ['eDP-1', 'HDMI-1'];
    self.monitors.regroupWindow = () => {};
    self.layouts.retileWorkspace = () => {};
    self.layouts.retileAll = () => {};
    self.borders.updateBorders = () => {};
    const popups = [];
    self.workspaces.showPopup = (...args) => popups.push(args);
    self.signals.addTimeout = (_delay, cb) => { cb(); return 1; };
    self.windows.getWorkspaceLayout = () => 'floating';

    const w1 = fakeWin({ id: 1, monitor: 0 });
    const w2 = fakeWin({ id: 2, monitor: 0 });
    for (const [win, source] of [[w1, ws2], [w2, ws3]]) {
      win.get_compositor_private = () => ({});
      win._plaidHomeWs = source;
      win._currentWs = ws1;
      win.get_workspace = () => win._currentWs;
      win.change_workspace = (target) => {
        const cur = win._currentWs;
        if (cur && cur.windows) {
          const i = cur.windows.indexOf(win);
          if (i >= 0) cur.windows.splice(i, 1);
        }
        target.windows.push(win);
        win._currentWs = target;
      };
      self._windowWorkspaces.set(win, source);
      self._windowMonitors.set(win, 'DP-1');
      win._currentWs.windows.push(win);
    }

    self.monitors.processMonitorsChanged();

    assert.equal(w1.get_workspace(), ws4);
    assert.equal(w2.get_workspace().list_windows().length, 1);
    assert.notEqual(w1.get_workspace(), w2.get_workspace());
    assert.equal(self.monitors._createdEvacTargets.has(w2.get_workspace()), true);
    assert.equal(ws2.list_windows().length, 1, 'source WS2 unchanged');
    assert.equal(ws3.list_windows().length, 1, 'source WS3 unchanged');
    assert.equal(ws1.list_windows().length, 1, 'active WS1 unchanged');
    assert.equal(popups.length, 1);
    assert.equal(popups[0][0], 'DP-1 disconnected');
    assert.match(popups[0][1], /2 windows moved to Workspaces 4–5/);

    const temps = [w1.get_workspace(), w2.get_workspace()];
    self.monitors.connectors = () => ['eDP-1', 'DP-1', 'HDMI-1'];
    w1.get_monitor = () => 1;
    w2.get_monitor = () => 1;
    self.monitors.processMonitorsChanged();

    assert.equal(w1.get_workspace(), ws2);
    assert.equal(w2.get_workspace(), ws3);
    assert.ok(removed.includes(temps[1]), 'created WS5 removed');
    assert.ok(!removed.includes(temps[0]), 'pre-existing empty WS4 kept');
    assert.equal(self.monitors._evacuated.size, 0);
    self.monitors.processMonitorsChanged();
    assert.equal(popups.length, 2, 'no duplicate popup on a later settle pass');
    assert.equal(popups[1][0], 'DP-1 connected');
    assert.match(popups[1][1], /2 windows returned to their workspaces/);
  } finally {
    globalThis.global.workspace_manager = old;
    globalThis.global.get_current_time = oldTime;
  }
});


test('Monitors: evacuation preserves source layout, ratios and window order', () => {
  const makeWs = (windows = []) => ({ windows, list_windows() { return this.windows; } });
  const ws1 = makeWs([]);
  const ws2 = makeWs([]);
  const ws3 = makeWs([]);
  const list = [ws1, ws2, ws3];
  const wm = {
    get_n_workspaces: () => list.length,
    get_workspace_by_index: (i) => list[i] ?? null,
    get_active_workspace: () => ws1,
    append_new_workspace: () => {
      const ws = makeWs([]);
      list.push(ws);
      return ws;
    },
    remove_workspace: (ws) => {
      const i = list.indexOf(ws);
      if (i >= 0) list.splice(i, 1);
    },
  };
  const old = globalThis.global.workspace_manager;
  const oldTime = globalThis.global.get_current_time;
  globalThis.global.workspace_manager = wm;
  globalThis.global.get_current_time = () => 1;
  try {
    const self = makeSelf({ layout: 'dwindle' });
    self._keyedPrimary = 'eDP-1';
    self.monitors.connectors = () => ['eDP-1', 'HDMI-1'];
    self.monitors.regroupWindow = () => {};
    self.layouts.retileWorkspace = () => {};
    self.layouts.retileAll = () => {};
    self.borders.updateBorders = () => {};
    self.workspaces.showPopup = () => {};
    self.signals.addTimeout = (_delay, cb) => { cb(); return 1; };
    const sourceKey = groupKey(self.geometry.wsIndex(ws2), 'DP-1');
    self.monitors.groupObjFor(ws2, 'DP-1');
    self._workspaceLayouts.set(sourceKey, 'master-stack');
    self._masterRatios.set(sourceKey, 0.72);
    self._stackRatios.set(sourceKey, new Map([[0, 1.4], [1, 0.6]]));
    const mkWin = (id) => {
      const w = fakeWin({ id, monitor: 0 });
      w.get_compositor_private = () => ({});
      w._plaidHomeWs = ws2;
      w._currentWs = ws2;
      w.get_workspace = () => w._currentWs;
      w.change_workspace = (target) => { w._currentWs = target; };
      self._windowWorkspaces.set(w, ws2);
      self._windowMonitors.set(w, 'DP-1');
      ws2.windows.push(w);
      return w;
    };
    const w1 = mkWin(1);
    const w2 = mkWin(2);
    self.windows.getWorkspaceOrder(ws2).push(w2, w1);
    const targetIdx = self.geometry.wsIndex(ws3);

    self.monitors.processMonitorsChanged();

    assert.equal(w1.get_workspace(), ws3);
    assert.equal(w2.get_workspace(), ws3);
    assert.equal(self.windows.getWorkspaceLayout(ws3, 0), 'master-stack');
    assert.equal(self.layouts.getMasterRatio(ws3, 0), 0.72);
    assert.deepEqual([...self.layouts.getStackRatios(ws3, 0)], [[0, 1.4], [1, 0.6]]);
    assert.deepEqual(self.windows.getWorkspaceOrder(ws3), [w2, w1]);
    assert.equal(self.monitors.evacuationOriginalState(ws3).layout, 'dwindle');

    self.persistence.savePersistedLayouts();
    const savedLayouts = self._settings.get_strv('workspace-layouts');
    assert.ok(savedLayouts.includes(`${targetIdx}:dwindle`), JSON.stringify(savedLayouts));
    assert.ok(!savedLayouts.includes(`${targetIdx}:master-stack`), 'temporary layout not persisted');
    assert.ok(!self._settings.get_strv('workspace-master-ratios')
        .some(e => e.startsWith(`${targetIdx}:`)), 'temporary ratio not persisted');
    assert.ok(!self._settings.get_strv('workspace-stack-ratios')
        .some(e => e.startsWith(`${targetIdx}:`)), 'temporary stack ratios not persisted');

    self.monitors.connectors = () => ['eDP-1', 'DP-1', 'HDMI-1'];
    w1.get_monitor = () => 1;
    w2.get_monitor = () => 1;
    self.monitors.processMonitorsChanged();

    assert.equal(w1.get_workspace(), ws2);
    assert.equal(w2.get_workspace(), ws2);
    assert.equal(self._workspaceLayouts.has(targetIdx), false);
    assert.equal(self._masterRatios.has(targetIdx), false);
    assert.equal(self._stackRatios.has(targetIdx), false);
    assert.equal(self._workspaceOrders.has(ws3), false);
    assert.equal(self._workspaceLayouts.get(sourceKey), 'master-stack');
    assert.equal(self._masterRatios.get(sourceKey), 0.72);
    assert.equal(self.monitors._evacuated.size, 0);
    assert.equal(self.monitors._evacGroupState.size, 0);
  } finally {
    globalThis.global.workspace_manager = old;
    globalThis.global.get_current_time = oldTime;
  }
});

test('Monitors: evacuation clones a fixed group dwindle tree without mutating the source', () => {
  const makeWs = (windows = []) => ({ windows, list_windows() { return this.windows; } });
  const ws1 = makeWs([]);
  const ws2 = makeWs([]);
  const ws3 = makeWs([]);
  const list = [ws1, ws2, ws3];
  const wm = {
    get_n_workspaces: () => list.length,
    get_workspace_by_index: (i) => list[i] ?? null,
    get_active_workspace: () => ws1,
    append_new_workspace: () => {
      const ws = makeWs([]);
      list.push(ws);
      return ws;
    },
    remove_workspace: (ws) => {
      const i = list.indexOf(ws);
      if (i >= 0) list.splice(i, 1);
    },
  };
  const old = globalThis.global.workspace_manager;
  const oldTime = globalThis.global.get_current_time;
  globalThis.global.workspace_manager = wm;
  globalThis.global.get_current_time = () => 1;
  try {
    const self = makeSelf({ layout: 'dwindle' });
    self._keyedPrimary = 'eDP-1';
    self.monitors.connectors = () => ['eDP-1', 'HDMI-1'];
    self.monitors.regroupWindow = () => {};
    self.layouts.retileWorkspace = () => {};
    self.layouts.retileAll = () => {};
    self.borders.updateBorders = () => {};
    self.workspaces.showPopup = () => {};
    self.signals.addTimeout = (_delay, cb) => { cb(); return 1; };
    const sourceGroup = {
      plaidGroup: true, fixed: true, workspace: null, monitor: 1,
      connector: 'DP-1', key: 'm@DP-1',
    };
    self._fixedGroupObjs.set('DP-1', sourceGroup);
    self._workspaceLayouts.set('m@DP-1', 'dwindle');
    const mkWin = (id) => {
      const w = fakeWin({ id, monitor: 0 });
      w.get_compositor_private = () => ({});
      w._plaidHomeWs = ws2;
      w._currentWs = ws2;
      w.get_workspace = () => w._currentWs;
      w.change_workspace = (target) => { w._currentWs = target; };
      self._windowWorkspaces.set(w, ws2);
      self._windowMonitors.set(w, 'DP-1');
      ws2.windows.push(w);
      return w;
    };
    const w1 = mkWin(1);
    const w2 = mkWin(2);
    const sourceTree = split('h', 0.8, leaf(w1), leaf(w2));
    self._bspTrees.set(sourceGroup, sourceTree);

    self.monitors.processMonitorsChanged();

    assert.equal(w1.get_workspace(), ws3);
    assert.equal(w2.get_workspace(), ws3);
    const destGroup = self.monitors.groupObj(ws3, 0);
    const destTree = self._bspTrees.get(destGroup);
    assert.ok(destTree, 'destination tree seeded');
    assert.notEqual(destTree, sourceTree, 'tree cloned, not shared');
    assert.equal(self.bsp.dwindleShapeToString(destTree), 'h0.8000(l,l)');
    assert.deepEqual(self.bsp.bspCollectWindows(destTree), [w1, w2]);
    assert.equal(self.bsp.dwindleShapeToString(self._bspTrees.get(sourceGroup)), 'h0.8000(l,l)');
    assert.deepEqual(self.bsp.bspCollectWindows(self._bspTrees.get(sourceGroup)), [w1, w2]);

    self.monitors.connectors = () => ['eDP-1', 'DP-1', 'HDMI-1'];
    w1.get_monitor = () => 1;
    w2.get_monitor = () => 1;
    self.monitors.processMonitorsChanged();

    assert.equal(self._bspTrees.has(destGroup), false, 'temporary destination tree removed');
    assert.equal(self.bsp.dwindleShapeToString(self._bspTrees.get(sourceGroup)), 'h0.8000(l,l)');
  } finally {
    globalThis.global.workspace_manager = old;
    globalThis.global.get_current_time = oldTime;
  }
});

test('Monitors: unmanaged windows are not evacuated or counted', () => {
  const makeWs = (windows = []) => ({ windows, list_windows() { return this.windows; } });
  const parking = makeWs([]);
  const ws1 = makeWs([{}]);
  const ws2 = makeWs([{}]);
  const ws3 = makeWs([]);
  const list = [parking, ws1, ws2, ws3];
  const wm = {
    get_n_workspaces: () => list.length,
    get_workspace_by_index: (i) => list[i] ?? null,
    get_active_workspace: () => ws1,
    append_new_workspace: () => {
      const ws = makeWs([]);
      list.push(ws);
      return ws;
    },
    remove_workspace: () => {},
  };
  const old = globalThis.global.workspace_manager;
  const oldTime = globalThis.global.get_current_time;
  globalThis.global.workspace_manager = wm;
  globalThis.global.get_current_time = () => 1;
  try {
    const self = makeSelf({}, { _backgroundAppParkingWs: parking });
    self.monitors.connectors = () => ['eDP-1', 'HDMI-1'];
    self.monitors.regroupWindow = () => {};
    self.layouts.retileWorkspace = () => {};
    self.layouts.retileAll = () => {};
    self.borders.updateBorders = () => {};
    const popups = [];
    self.workspaces.showPopup = (...args) => popups.push(args);
    self.signals.addTimeout = (_delay, cb) => { cb(); return 1; };
    self.windows.getWorkspaceLayout = () => 'floating';

    const managed = fakeWin({ id: 21, monitor: 0 });
    managed.get_compositor_private = () => ({});
    managed._plaidHomeWs = ws2;
    managed._currentWs = ws1;
    managed.get_workspace = () => managed._currentWs;
    managed.change_workspace = (target) => {
      const cur = managed._currentWs;
      if (cur && cur.windows) {
        const i = cur.windows.indexOf(managed);
        if (i >= 0) cur.windows.splice(i, 1);
      }
      target.windows.push(managed);
      managed._currentWs = target;
    };
    self._windowWorkspaces.set(managed, ws2);
    self._windowMonitors.set(managed, 'DP-1');
    ws1.windows.push(managed);

    const bg = fakeWin({ id: 22, monitor: 0 });
    bg.get_compositor_private = () => ({});
    bg._currentWs = parking;
    bg.get_workspace = () => bg._currentWs;
    bg.change_workspace = (target) => { bg._currentWs = target; };

    const unmanaged = fakeWin({ id: 23, monitor: 0 });
    unmanaged.get_compositor_private = () => ({});
    unmanaged._currentWs = ws1;
    unmanaged.get_workspace = () => unmanaged._currentWs;
    unmanaged.change_workspace = (target) => { unmanaged._currentWs = target; };

    self._windowMonitors.set(bg, 'DP-1');
    self._windowMonitors.set(unmanaged, 'DP-1');
    self._backgroundAppWin = bg;

    self.monitors.processMonitorsChanged();

    assert.equal(managed.get_workspace(), ws3, 'managed window evacuated');
    assert.equal(bg.get_workspace(), parking, 'BGAPP stays parked');
    assert.equal(unmanaged.get_workspace(), ws1, 'unmanaged window stays put');
    assert.equal(popups.length, 1);
    assert.equal(popups[0][0], 'DP-1 disconnected');
    assert.match(popups[0][1], /1 window moved to Workspace 3/);
  } finally {
    globalThis.global.workspace_manager = old;
    globalThis.global.get_current_time = oldTime;
  }
});

test('Monitors: evacuation popup uses UI workspace numbers with BGAPP parking', () => {
  const old = globalThis.global.workspace_manager;
  const oldTime = globalThis.global.get_current_time;
  globalThis.global.get_current_time = () => 1;
  try {
    // The parking slot is always index 0. Run the same scenario for several
    // user workspace counts so the popup can't be hardcoded to one number.
    for (const N of [4, 5, 7, 10]) {
      const makeWs = (windows = []) => ({ windows, list_windows() { return this.windows; } });
      const parking = makeWs([]);
      // UI WS1..WS(N-1) are occupied; WSN is the empty target.
      const userWs = [];
      for (let i = 0; i < N; i++)
        userWs.push(makeWs(i < N - 1 ? [{}] : []));
      const list = [parking, ...userWs];
      const wm = {
        get_n_workspaces: () => list.length,
        get_workspace_by_index: (i) => list[i] ?? null,
        get_active_workspace: () => userWs[0],
        append_new_workspace: () => {
          const ws = makeWs([]);
          list.push(ws);
          return ws;
        },
        remove_workspace: () => {},
      };
      globalThis.global.workspace_manager = wm;

      const self = makeSelf({}, { _backgroundAppParkingWs: parking });
      self.monitors.connectors = () => ['eDP-1', 'HDMI-1'];
      self.monitors.regroupWindow = () => {};
      self.layouts.retileWorkspace = () => {};
      self.layouts.retileAll = () => {};
      self.borders.updateBorders = () => {};
      const popups = [];
      self.workspaces.showPopup = (...args) => popups.push(args);
      self.signals.addTimeout = (_delay, cb) => { cb(); return 1; };
      self.windows.getWorkspaceLayout = () => 'floating';

      const w1 = fakeWin({ id: 11, monitor: 0 });
      const w2 = fakeWin({ id: 12, monitor: 0 });
      for (const [win, source] of [[w1, userWs[1]], [w2, userWs[2]]]) {
        win.get_compositor_private = () => ({});
        win._plaidHomeWs = source;
        win._currentWs = userWs[0];
        win.get_workspace = () => win._currentWs;
        win.change_workspace = (target) => {
          const cur = win._currentWs;
          if (cur && cur.windows) {
            const i = cur.windows.indexOf(win);
            if (i >= 0) cur.windows.splice(i, 1);
          }
          target.windows.push(win);
          win._currentWs = target;
        };
        self._windowWorkspaces.set(win, source);
        self._windowMonitors.set(win, 'DP-1');
        win._currentWs.windows.push(win);
      }

      self.monitors.processMonitorsChanged();

      const target = userWs[N - 1];
      assert.equal(w1.get_workspace(), target, `N=${N}: first target is UI WS${N}`);
      assert.notEqual(w2.get_workspace(), target, `N=${N}: second target is distinct`);
      assert.equal(popups.length, 1, `N=${N}: one popup`);
      assert.equal(popups[0][0], 'DP-1 disconnected');
      assert.match(popups[0][1],
        new RegExp(`2 windows moved to Workspaces ${N}–${N + 1}`),
        `N=${N}: targets use UI numbers`);
      assert.ok(!new RegExp(`${N + 1}–${N + 2}`).test(popups[0][1]),
        `N=${N}: hidden parking slot is not counted`);
    }
  } finally {
    globalThis.global.workspace_manager = old;
    globalThis.global.get_current_time = oldTime;
  }
});

test('Monitors: formats evacuation target workspace lists', () => {
  const self = makeSelf();
  assert.equal(self.monitors._formatWorkspaces([]), 'an unused workspace');
  assert.equal(self.monitors._formatWorkspaces([4]), 'Workspace 4');
  assert.equal(self.monitors._formatWorkspaces([4, 5, 6]), 'Workspaces 4–6');
  assert.equal(self.monitors._formatWorkspaces([4, 6]), 'Workspaces 4, 6');
  assert.equal(self.monitors._formatWorkspaces([6, 4, 5, 4]), 'Workspaces 4–6');
});
