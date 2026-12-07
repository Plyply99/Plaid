import { test } from 'node:test';
import assert from 'node:assert/strict';
import Meta from 'gi://Meta';
import { makeSelf, fakeWin } from '../helpers.mjs';

function menuWorld() {
    const self = makeSelf({ 'pointer-focus': true });
    const ws = {};
    const old = {
        focus: global.display.focus_window,
        list: global.display.list_all_windows,
        wm: global.workspace_manager,
        time: global.get_current_time,
    };
    let menus = [];
    let activeWs = ws;
    global.display.list_all_windows = () => menus;
    global.workspace_manager = { get_active_workspace: () => activeWs };
    global.get_current_time = () => 0;
    const menu = (parent, opts = {}) => {
        const w = fakeWin({
            type: Meta.WindowType.DROPDOWN_MENU,
            pid: 7,
            actor: {},
            workspace: ws,
            ...opts,
        });
        if (parent) w.get_transient_for = () => parent;
        return w;
    };
    return {
        self, ws, menu,
        setMenus: m => { menus = m; },
        setFocus: w => { global.display.focus_window = w; },
        setActiveWs: w => { activeWs = w; },
        restore() {
            global.display.focus_window = old.focus;
            global.display.list_all_windows = old.list;
            global.workspace_manager = old.wm;
            global.get_current_time = old.time;
        },
    };
}

test('menu focus: clientMenuOpen counts only shown menus owned by the focused window', () => {
    const w = menuWorld();
    const focus = fakeWin({ pid: 7, title: 'F' });
    const other = fakeWin({ pid: 8, title: 'O' });
    const open = (list, f = focus) => {
        w.setFocus(f);
        w.setMenus(list);
        return w.self.windows.clientMenuOpen();
    };
    try {
        assert.equal(open([]), false, 'no menus');
        assert.equal(open([w.menu(focus)]), true, 'DROPDOWN_MENU');
        assert.equal(open([w.menu(focus, { type: Meta.WindowType.POPUP_MENU })]), true, 'POPUP_MENU');
        assert.equal(open([w.menu(focus, { type: Meta.WindowType.COMBO })]), true, 'COMBO');
        assert.equal(open([w.menu(focus, { type: Meta.WindowType.TOOLTIP })]), false, 'TOOLTIP takes no grab');
        assert.equal(open([w.menu(focus, { type: Meta.WindowType.MENU })]), false, 'MENU is a torn-off toplevel');
        assert.equal(open([w.menu(focus, { type: Meta.WindowType.NORMAL })]), false, 'NORMAL');
        assert.equal(open([w.menu(focus, { actor: null })]), false, 'no actor: not shown');
        assert.equal(open([w.menu(focus, { minimized: true })]), false, 'minimized');
        assert.equal(open([w.menu(w.menu(focus))]), true, 'a nested menu');
        assert.equal(open([w.menu(other)]), false, 'another window\'s menu');
        assert.equal(open([w.menu(focus, { workspace: 'other' })]), false, 'on another workspace');
        assert.equal(open([w.menu(null, { pid: 7, overrideRedirect: true })]), true, 'X11 override-redirect menu of the focused process');
        assert.equal(open([w.menu(null, { pid: 8, overrideRedirect: true })]), false, 'override-redirect, another process');
        assert.equal(open([w.menu(null, { pid: 7 })]), false, 'a managed parentless menu-type window is not one');
        const selfMenu = w.menu(other, { pid: 9 });
        assert.equal(open([selfMenu], selfMenu), true, 'the focused window is itself a menu');
        w.setFocus(null);
        w.setMenus([w.menu(focus)]);
        assert.equal(w.self.windows.clientMenuOpen(), false, 'nothing focused');
        w.setActiveWs(null);
        w.setFocus(focus);
        w.setMenus([w.menu(focus)]);
        assert.equal(w.self.windows.clientMenuOpen(), false, 'no active workspace (shutdown)');
    } finally {
        w.restore();
    }
});

test('menu focus: hover waits while the focused window has a menu open', () => {
    const w = menuWorld();
    const pf = w.self.pointerFocus;
    const focused = [];
    const win = (title) => {
        const x = fakeWin({ title, pid: 7 });
        x.focus = () => { focused.push(title); global.display.focus_window = x; };
        return x;
    };
    let under = null;
    pf.resolveWindowByScan = () => under;
    pf.canPointerFocusWindow = () => true;
    const a = win('A');
    const b = win('B');
    try {
        under = a;
        pf.applyPointerFocus(10, 10);
        assert.deepEqual(focused, ['A']);

        w.setMenus([w.menu(a)]);
        under = b;
        pf.applyPointerFocus(20, 20);
        assert.deepEqual(focused, ['A'], 'hover did not focus B');
        assert.equal(w.self._pointerFocusHover, a, 'the hover target is not recorded');
        assert.equal(w.self._pointerFocusLastX, -1, 'the next tick re-checks');
        assert.equal(w.self._pointerFocusLastY, -1);

        w.setMenus([]);
        pf.applyPointerFocus(20, 20);
        assert.deepEqual(focused, ['A', 'B'], 'menu closed: the pointer window focuses');
    } finally {
        w.restore();
    }
});

test('menu focus: Background App focus restore waits while a menu is open', () => {
    const w = menuWorld();
    const bg = fakeWin({ actor: {} });
    const prev = fakeWin({ actor: {} });
    prev.get_workspace = () => w.ws;
    let activated = 0;
    prev.activate = () => activated++;
    const menuOwner = fakeWin({ pid: 7 });
    w.self._backgroundAppWin = bg;
    w.self._lastRealFocusedWindow = prev;
    w.self.signals.addIdle = (cb) => { cb(); return 1; };
    try {
        w.setFocus(menuOwner);
        w.setMenus([w.menu(menuOwner)]);
        w.self.bgApp.restoreFocusFromBackgroundApp();
        assert.equal(activated, 0, 'skipped while the menu is open');

        w.setMenus([]);
        w.self.bgApp.restoreFocusFromBackgroundApp();
        assert.equal(activated, 1, 'restored after the menu closes');
    } finally {
        w.restore();
    }
});
