import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeSelf, fakeWin } from '../helpers.mjs';

function fakeWorkspace(windows = []) {
  return {
    _wins: windows.slice(),
    activated: false,
    list_windows() { return this._wins.slice(); },
    activate() { this.activated = true; },
  };
}

function withGlobalWorkspaceManager(wm, fn) {
  const old = globalThis.global;
  globalThis.global = { workspace_manager: wm };
  try {
    return fn();
  } finally {
    globalThis.global = old;
  }
}

test('_evacuateParkingWorkspace: moves every user window and leaves decoys behind', () => {
  const parking = fakeWorkspace();
  const real = fakeWorkspace();
  const users = [fakeWin(), fakeWin(), fakeWin()];
  for (const user of users) {
    user.get_workspace = () => parking;
    user.change_workspace = (ws) => {
      parking._wins = parking._wins.filter(w => w !== user);
      ws._wins.push(user);
    };
    parking._wins.push(user);
  }
  const sticky = fakeWin({ sticky: true });
  const bg = fakeWin();
  const otherBg = fakeWin();
  parking._wins.push(sticky, bg, otherBg);

  const wm = {
    get_n_workspaces: () => 2,
    get_workspace_by_index: (i) => (i === 0 ? parking : real),
    get_active_workspace: () => parking,
    append_new_workspace: () => real,
  };
  const self = makeSelf({}, {
    _backgroundAppParkingWs: parking,
    _backgroundAppWin: bg,
    _matchesBackgroundApp: (w) => w === otherBg,
    _currentTime: () => 0,
    _wsIndex: (ws) => (ws === parking ? 0 : 1),
    _scheduleWorkspacePillUpdate() {},
    _debugLog() {},
  });

  withGlobalWorkspaceManager(wm, () => self._evacuateParkingWorkspace());

  assert.deepEqual(real._wins, users, 'all user windows moved');
  assert.deepEqual(parking._wins, [sticky, bg, otherBg], 'sticky and bg-app decoys stay');
  assert.equal(real.activated, true);
});

test('_evacuateParkingWorkspace: no user windows + real active is a no-op', () => {
  const parking = fakeWorkspace();
  const real = fakeWorkspace();
  let activated = false;
  real.activate = () => { activated = true; };
  const wm = {
    get_n_workspaces: () => 2,
    get_workspace_by_index: (i) => (i === 0 ? parking : real),
    get_active_workspace: () => real,
    append_new_workspace: () => real,
  };
  const self = makeSelf({}, {
    _backgroundAppParkingWs: parking,
    _backgroundAppWin: null,
    _matchesBackgroundApp: () => false,
    _currentTime: () => 0,
    _wsIndex: () => 1,
    _scheduleWorkspacePillUpdate() {},
    _debugLog() {},
  });

  withGlobalWorkspaceManager(wm, () => self._evacuateParkingWorkspace());

  assert.equal(activated, false);
});

test('_evacuateParkingWorkspace: a reentrant workspace change does not recurse', () => {
  const parking = fakeWorkspace();
  const real = fakeWorkspace();
  const user = fakeWin();
  let userWs = parking;
  let moves = 0;
  user.get_workspace = () => userWs;
  user.change_workspace = (ws) => {
    moves++;
    userWs = ws;
    parking._wins = parking._wins.filter(w => w !== user);
    real._wins.push(user);
    // A workspace change emits active-workspace-changed synchronously; the
    // handler can re-enter evacuation before this call returns.
    self.bgApp.evacuateParkingWorkspace();
  };
  parking._wins.push(user);

  const wm = {
    get_n_workspaces: () => 2,
    get_workspace_by_index: (i) => (i === 0 ? parking : real),
    get_active_workspace: () => parking,
    append_new_workspace: () => real,
  };
  const self = makeSelf({}, {
    _backgroundAppParkingWs: parking,
    _backgroundAppWin: null,
    _matchesBackgroundApp: () => false,
    _currentTime: () => 0,
    _wsIndex: (ws) => (ws === parking ? 0 : 1),
    _scheduleWorkspacePillUpdate() {},
    _debugLog() {},
  });

  withGlobalWorkspaceManager(wm, () => self._evacuateParkingWorkspace());

  assert.equal(moves, 1, 'the window must be moved exactly once');
  assert.equal(real.activated, true);
  assert.equal(parking._wins.length, 0);
});
