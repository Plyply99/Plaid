// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { normalizeAccel, normalizeTypedAccel } from './modules/helpers.js';
import { collectOtherBindings, findConflicts, describeConflict, clearConflictBinding } from './modules/keybind-conflicts.js';

// Conflicts for one shortcut row — the same scan the extension runs, so the
// warning badge and the shell dialog always agree. The "everything else" list
// walks ~130 schemas, so it is built once per prefs session and reused per row
// (invalidated when the GNOME custom shortcuts change).
let otherBindingsCache = null;
function shortcutConflicts(settings, key) {
    const combos = new Map();
    for (const combo of settings.get_strv(key)) {
        if (combo)
            combos.set(normalizeAccel(combo), { orig: combo, owners: [key] });
    }
    if (combos.size === 0) return [];
    if (!otherBindingsCache)
        otherBindingsCache = collectOtherBindings(Gio, settings.schema_id);
    return findConflicts(otherBindingsCache, combos);
}

// Conflicts for a candidate combo the user typed but has not saved yet.
function conflictsForCombo(settings, key, combo) {
    if (!combo) return [];
    if (!otherBindingsCache)
        otherBindingsCache = collectOtherBindings(Gio, settings.schema_id);
    const combos = new Map([[normalizeAccel(combo), { orig: combo, owners: [key] }]]);
    return findConflicts(otherBindingsCache, combos);
}

// Mirrors gnome-control-center's normalize_keyval_and_mask(): match how GNOME
// Shell resolves shortcuts (explicit Shift, num-row digits, ISO_Left_Tab,
// Alt+SysRq) and ignore CapsLock.
function normalizeKeyvalAndMask(keycode, mask, group) {
    const display = Gdk.Display.get_default();
    const explicit = Gtk.accelerator_get_default_mod_mask() | Gdk.ModifierType.SHIFT_MASK;
    const used = mask & explicit;
    let keyval = keycode;
    if (display) {
        const [, base] = display.translate_key(keycode, mask & ~explicit, group);
        const [, shifted] = display.translate_key(
            keycode, Gdk.ModifierType.SHIFT_MASK | (mask & ~explicit), group);
        keyval = base;
        if (shifted >= Gdk.KEY_0 && shifted <= Gdk.KEY_9)
            keyval = shifted;
    }
    if (keyval === Gdk.KEY_ISO_Left_Tab)
        keyval = Gdk.KEY_Tab;
    if (keyval === Gdk.KEY_Sys_Req && (used & Gdk.ModifierType.ALT_MASK) !== 0)
        keyval = Gdk.KEY_Print;
    return { keyval, mask: used & ~Gdk.ModifierType.LOCK_MASK };
}

// Which this.<prop> array holds the rendered rows for each strv-backed list.
const STRV_LIST_ROWS_PROP = {
    'float-windows': '_floatClassRows',
    'float-titles': '_floatTitleRows',
    'min-window-sizes': '_minSizeRows',
};

export default class TilingWMPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        this._watchKeybindingSchemas();
        window.connect('close-request', () => {
            if (this._activeShortcutCleanup) this._activeShortcutCleanup();
            return false;
        });

        const display = Gdk.Display.get_default();
        if (display) {
            let screenW = 0, screenH = 0;
            for (const monitor of display.get_monitors()) {
                const geo = monitor.get_geometry();
                screenW = Math.max(screenW, geo.width);
                screenH = Math.max(screenH, geo.height);
            }
            if (screenW > 0 && screenH > 0) {
                const minW = Math.max(560, Math.floor(screenW / 5));
                const minH = Math.max(480, Math.floor(screenH / 2));
                window.set_size_request(minW, minH);
                window.set_default_size(minW, minH);
            }
        }

        this._buildGeneralPage(window, settings);
        this._buildFlairPage(window, settings);
        this._buildKeybindingsPage(window, settings);
        this._buildFloatPage(window, settings);
    }

    _buildGeneralPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'preferences-system-symbolic',
        });
        window.add(page);

        const group = new Adw.PreferencesGroup({
            title: _('General Settings'),
        });
        page.add(group);

        this._addSwitchRow(group, settings, 'enabled', _('Enable Tiling'),
            _('Turn tiling on or off'));
        this._addSwitchRow(group, settings, 'follow-focus', _('Cursor Follows Focus'),
            _('Warp cursor to focused window on keybind navigation and new windows'));
        this._addSwitchRow(group, settings, 'pointer-focus', _('Focus on Hover'),
            _('Focus the window under the mouse (works across monitors)'));
        this._addSwitchRow(group, settings, 'mouse-resize', _('Mouse Resize and Swap'),
            _('Drag window edges to resize splits, drag title bar to swap windows'));
        this._addSwitchRow(group, settings, 'workspace-popup', _('Show Popups'),
            _('Show popups when switching workspaces and when tiling is toggled on or off'));
        this._addSwitchRow(group, settings, 'release-check-enabled', _('Auto Update'),
            _('Install updates automatically — they load on your next login.'));
        this._addSwitchRow(group, settings, 'debug', _('Debug Logging'),
            _('Verbose diagnostics to the system journal — only enable when troubleshooting.'));

        this._addSpinRow(group, settings, 'inside-gap', _('Inside Gaps'),
            _('Spacing between windows in pixels'), 0, 50, 1, 5);

        const singleEdgeRow = new Adw.ActionRow({
            title: _('Outside Gaps'),
            subtitle: _('Spacing between windows and each screen edge'),
        });
        const edgeGrid = new Gtk.Grid({
            column_spacing: 8,
            row_spacing: 4,
            halign: Gtk.Align.FILL,
            hexpand: true,
        });
        const edgeLabels = [
            ['outside-gap-top', _('Top')],
            ['outside-gap-bottom', _('Bottom')],
            ['outside-gap-left', _('Left')],
            ['outside-gap-right', _('Right')],
        ];
        edgeLabels.forEach(([key, label], idx) => {
            const row = Math.floor(idx / 2);
            const col = (idx % 2) * 2;
            const labelWidget = new Gtk.Label({
                label,
                css_classes: ['dim-label'],
                xalign: 1,
            });
            labelWidget.width_request = 56;
            const spin = new Gtk.SpinButton({
                adjustment: new Gtk.Adjustment({
                    lower: 0,
                    upper: 200,
                    step_increment: 1,
                    page_increment: 10,
                    value: settings.get_int(key),
                }),
                width_request: 70,
                valign: Gtk.Align.CENTER,
            });
            edgeGrid.attach(labelWidget, col, row, 1, 1);
            edgeGrid.attach(spin, col + 1, row, 1, 1);
            settings.bind(key, spin, 'value', Gio.SettingsBindFlags.DEFAULT);
        });
        singleEdgeRow.add_suffix(edgeGrid);
        group.add(singleEdgeRow);

        const layoutNames = ['dwindle', 'master-stack', 'centered-master-stack', 'floating'];
        const layoutCaptions = {
            'dwindle': _('Dwindle'),
            'master-stack': _('Master-stack'),
            'centered-master-stack': _('Centered Master-stack'),
            'floating': _('Floating'),
        };
        const previewDrawings = new Map();
        const refreshLayoutPreviews = () => {
            for (const drawing of previewDrawings.values())
                drawing.queue_draw();
        };
        const selectLayout = (layout) => {
            settings.set_string('layout', layout);
            updateRatioVisibility();
            refreshLayoutPreviews();
        };

        const layoutRow = new Adw.PreferencesRow();
        const layoutBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 12,
            halign: Gtk.Align.CENTER,
            margin_top: 10,
            margin_bottom: 10,
        });
        layoutRow.set_child(layoutBox);
        group.add(layoutRow);

        for (const layout of layoutNames) {
            layoutBox.append(this._buildLayoutPreviewCard(
                settings, layout, layoutCaptions[layout],
                () => selectLayout(layout), previewDrawings));
        }

        const dwindleRatioRow = this._addSpinRow(group, settings, 'dwindle-ratio', _('Dwindle Split Ratio'),
            _('Ratio for dwindle splits. Default 0.5 (even split)'), 0.0, 1.0, 0.05, 0.1, 4);
        const masterRatioRow = this._addSpinRow(group, settings, 'master-ratio', _('Master Ratio'),
            _('Ratio of the screen allocated to the master window'), 0.15, 0.85, 0.05, 0.1, 4);

        const updateRatioVisibility = () => {
            const layout = settings.get_string('layout');
            dwindleRatioRow.set_visible(layout === 'dwindle');
            masterRatioRow.set_visible(layout === 'master-stack' || layout === 'centered-master-stack');
        };
        updateRatioVisibility();
        settings.connect('changed::layout', () => {
            updateRatioVisibility();
            refreshLayoutPreviews();
        });

        this._addSpinRow(group, settings, 'resize-amount', _('Resize Step'),
            _('Pixels to resize per keypress'), 10, 200, 5, 20);
    }

    _buildLayoutPreviewCard(settings, layout, caption, onSelect, previewDrawings) {
        const drawing = new Gtk.DrawingArea({
            width_request: 140,
            height_request: 80,
            content_width: 140,
            content_height: 80,
        });
        previewDrawings.set(layout, drawing);

        drawing.set_draw_func((area, cr, width, height) => {
            const pad = 5;
            const gap = 3;
            const x0 = pad;
            const y0 = pad;
            const W = width - pad * 2;
            const H = height - pad * 2;

            if (settings.get_string('layout') === layout) {
                let accent = { red: 0.2, green: 0.5, blue: 0.9, alpha: 1 };
                const ctx = area.get_style_context();
                const [ok, color] = ctx.lookup_color('accent_color');
                if (ok) accent = color;
                cr.setSourceRGBA(accent.red, accent.green, accent.blue, accent.alpha);
                cr.setLineWidth(2);
                cr.rectangle(1, 1, width - 2, height - 2);
                cr.stroke();
            }

            const rect = (x, y, w, h) => {
                cr.setSourceRGBA(0.5, 0.5, 0.5, 0.4);
                cr.rectangle(x, y, w, h);
                cr.fill();
            };

            if (layout === 'dwindle') {
                const r = 0.5;
                const aw = Math.floor(W * r);
                const ah = Math.floor(H * r);
                const lw1 = Math.floor(aw * r);
                rect(x0, y0, lw1, ah);
                rect(x0 + lw1 + gap, y0, aw - lw1 - gap, ah);
                rect(x0, y0 + ah + gap, aw, H - ah - gap);
                rect(x0 + aw + gap, y0, W - aw - gap, ah);
                rect(x0 + aw + gap, y0 + ah + gap, W - aw - gap, H - ah - gap);
            } else if (layout === 'master-stack') {
                const mw = Math.floor(W * 0.5);
                rect(x0, y0, mw, H);
                const sx = x0 + mw + gap;
                const sw = W - mw - gap;
                const sh = Math.floor((H - gap * 2) / 3);
                for (let i = 0; i < 3; i++)
                    rect(sx, y0 + i * (sh + gap), sw, sh);
            } else if (layout === 'centered-master-stack') {
                const mw = Math.floor(W * 0.4);
                const mx = x0 + Math.floor((W - mw) / 2);
                rect(mx, y0, mw, H);
                const lw = mx - x0 - gap;
                const rx = mx + mw + gap;
                const rw = W - (mx + mw - x0) - gap;
                const sh = Math.floor((H - gap) / 2);
                if (lw > 0) {
                    rect(x0, y0, lw, sh);
                    rect(x0, y0 + sh + gap, lw, H - sh - gap);
                }
                if (rw > 0) {
                    rect(rx, y0, rw, sh);
                    rect(rx, y0 + sh + gap, rw, H - sh - gap);
                }
            } else if (layout === 'floating') {
                const cw = Math.floor(W * 0.52);
                const ch = Math.floor(H * 0.52);
                const step = 9;
                rect(x0 + step * 2, y0 + step * 2, cw, ch);
                rect(x0 + step, y0 + step, cw, ch);
                rect(x0, y0, cw, ch);
            }
        });

        drawing.tooltip_text = caption;
        drawing.set_cursor_from_name('pointer');
        const gesture = new Gtk.GestureClick();
        gesture.connect('pressed', () => onSelect());
        drawing.add_controller(gesture);

        const card = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 4,
        });
        card.append(drawing);
        card.append(new Gtk.Label({
            label: caption,
            css_classes: ['dim-label'],
        }));
        return card;
    }

    _buildFlairPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: _('Flair'),
            icon_name: 'applications-graphics-symbolic',
        });
        window.add(page);

        const compatGroup = new Adw.PreferencesGroup({
            title: _('Compatibility'),
        });
        page.add(compatGroup);

        const compatRow = new Adw.ActionRow({
            title: _('Disable other window-effect extensions'),
            subtitle: _('Plaid handles borders, rounded corners, and blur itself. Other window-effect extensions may conflict — e.g., Rounded Window Corners Reborn, Blur My Shell, Burn-My-Windows.'),
            icon_name: 'dialog-warning-symbolic',
        });
        compatGroup.add(compatRow);

        const mainGroup = new Adw.PreferencesGroup({
            title: _('Window Borders'),
        });
        page.add(mainGroup);

        this._addSwitchRow(mainGroup, settings, 'borders-enabled', _('Show Borders'),
            _('Draw borders around windows (rounded corners still apply if enabled)'));

        const activeGroup = new Adw.PreferencesGroup({
            title: _('Active Window Border'),
        });
        page.add(activeGroup);

        this._addSpinRow(activeGroup, settings, 'active-border-width', _('Border Thickness'),
            _('Width of the active window border in pixels'), 0, 20, 1, 2);

        const activeColorRow = this._buildColorRow(
            settings, 'active-border-color', _('Border Color')
        );
        activeGroup.add(activeColorRow);

        const activeColor2Row = this._buildColorRow(
            settings, 'active-border-color-2', _('Border Color 2')
        );
        activeGroup.add(activeColor2Row);

        const inactiveGroup = new Adw.PreferencesGroup({
            title: _('Inactive Window Border'),
        });
        page.add(inactiveGroup);

        this._addSpinRow(inactiveGroup, settings, 'inactive-border-width', _('Border Thickness'),
            _('Width of inactive window borders in pixels'), 0, 20, 1, 2);

        const inactiveColorRow = this._buildColorRow(
            settings, 'inactive-border-color', _('Border Color')
        );
        inactiveGroup.add(inactiveColorRow);

        const inactiveColor2Row = this._buildColorRow(
            settings, 'inactive-border-color-2', _('Border Color 2')
        );
        inactiveGroup.add(inactiveColor2Row);

        const styleGroup = new Adw.PreferencesGroup({
            title: _('Border Style'),
        });
        page.add(styleGroup);

        this._addSpinRow(styleGroup, settings, 'border-radius', _('Corner Radius'),
            _('Radius of border corners in pixels'), 0, 50, 1, 5);

        this._addSwitchRow(styleGroup, settings, 'rounded-corners', _('Rounded Corners'),
            _('Mask window content corners to match the border radius'));
        this._addSwitchRow(styleGroup, settings, 'gradient-borders', _('Gradient Borders'),
            _('Use a gradient between the two border colors'));

        const directionModel = new Gtk.StringList({
            strings: ['vertical', 'horizontal', 'diagonal'],
        });
        const directionRow = new Adw.ComboRow({
            title: _('Gradient Direction'),
            subtitle: _('Direction of the border gradient'),
            model: directionModel,
        });
        styleGroup.add(directionRow);
        const directionIdx = ['vertical', 'horizontal', 'diagonal'].indexOf(settings.get_string('gradient-direction'));
        if (directionIdx >= 0)
            directionRow.set_selected(directionIdx);
        directionRow.connect('notify::selected', () => {
            const idx = directionRow.get_selected();
            const dirs = ['vertical', 'horizontal', 'diagonal'];
            if (idx >= 0 && idx < dirs.length)
                settings.set_string('gradient-direction', dirs[idx]);
        });

        const animSpeedRow = this._addSpinRow(styleGroup, settings, 'border-animation-speed', _('Animation Speed'),
            _('Speed of the gradient border rotation (0 = off, 10 = fastest)'), 0, 10, 1, 2);

        const updateGradientVisibility = () => {
            const gradient = settings.get_boolean('gradient-borders');
            activeColor2Row.set_sensitive(gradient);
            inactiveColor2Row.set_sensitive(gradient);
            directionRow.set_visible(gradient);
            animSpeedRow.set_visible(gradient);
        };
        updateGradientVisibility();
        settings.connect('changed::gradient-borders', () => updateGradientVisibility());

        const blurGroup = new Adw.PreferencesGroup({
            title: _('Window Blur'),
        });
        page.add(blurGroup);

        this._addSwitchRow(blurGroup, settings, 'window-blur', _('Blur Windows'),
            _('Blur the content behind windows using the shell\'s native blur'));

        const blurRadiusRow = this._addSpinRow(blurGroup, settings, 'window-blur-radius', _('Blur Radius'),
            _('Strength of the blur in pixels'), 0, 100, 1, 5);
        const blurBrightnessRow = this._addSpinRow(blurGroup, settings, 'window-blur-brightness', _('Blur Brightness'),
            _('Brightness of the blurred layer'), 0.1, 1.0, 0.05, 0.1, 2);
        const blurOpacityRow = this._addSpinRow(blurGroup, settings, 'window-blur-opacity', _('Window Opacity'),
            _('Opacity of window content over the blurred layer (lower values soften the whole window, including text)'), 30, 100, 1, 10);

        const updateBlurVisibility = () => {
            const blur = settings.get_boolean('window-blur');
            blurRadiusRow.set_visible(blur);
            blurBrightnessRow.set_visible(blur);
            blurOpacityRow.set_visible(blur);
        };
        updateBlurVisibility();
        settings.connect('changed::window-blur', () => updateBlurVisibility());

        const ddtGroup = new Adw.PreferencesGroup({
            title: _('Drop-Down Terminal'),
        });
        page.add(ddtGroup);

        const ddtCommandRow = new Adw.EntryRow({
            title: _('Terminal Command'),
        });
        ddtCommandRow.set_text(settings.get_string('dropdown-terminal-command'));
        ddtGroup.add(ddtCommandRow);
        settings.bind('dropdown-terminal-command', ddtCommandRow, 'text', Gio.SettingsBindFlags.DEFAULT);

        this._addSpinRow(ddtGroup, settings, 'dropdown-terminal-height', _('Terminal Height'),
            _('Height of the drop-down terminal as a percentage of the screen'), 20, 80, 1, 5);

        const bgAppGroup = new Adw.PreferencesGroup({
            title: _('Background App'),
        });
        page.add(bgAppGroup);

        const bgAppEnabledRow = this._addSwitchRow(bgAppGroup, settings, 'background-app-enabled', _('Enabled'));

        const bgAppRow = new Adw.ActionRow({
            title: _('Command'),
            subtitle: _('Pinned behind all windows as a live desktop background. Looks best with frameless windows.'),
        });
        const bgAppEntry = new Gtk.Entry({
            text: settings.get_string('background-app'),
            hexpand: true,
            width_request: 320,
            valign: Gtk.Align.CENTER,
        });
        bgAppRow.add_suffix(bgAppEntry);
        bgAppGroup.add(bgAppRow);
        settings.bind('background-app', bgAppEntry, 'text', Gio.SettingsBindFlags.GET);

        const commitBgAppCommand = () => {
            const text = bgAppEntry.get_text().trim();
            if (settings.get_string('background-app') !== text)
                settings.set_string('background-app', text);
        };
        bgAppEntry.connect('activate', () => commitBgAppCommand());
        bgAppEntry.connect('notify::has-focus', () => {
            if (!bgAppEntry.has_focus) commitBgAppCommand();
        });
        bgAppEnabledRow.connect('notify::active', () => commitBgAppCommand());

        const historyButton = new Gtk.MenuButton({
            valign: Gtk.Align.CENTER,
            icon_name: 'document-open-recent-symbolic',
            tooltip_text: _('Recent commands'),
        });
        const rebuildHistory = () => {
            const history = [...settings.get_strv('background-app-history')];
            const current = settings.get_string('background-app').trim();
            const items = history.filter((c) => c && c !== current);
            if (current) items.unshift(current);

            const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 4 });
            box.set_margin_top(8);
            box.set_margin_bottom(8);
            box.set_margin_start(8);
            box.set_margin_end(8);

            if (items.length === 0) {
                const emptyLabel = new Gtk.Label({
                    label: _('No recent commands'),
                    margin_top: 4,
                    margin_bottom: 4,
                    margin_start: 12,
                    margin_end: 12,
                    opacity: 0.6,
                });
                box.append(emptyLabel);
            } else {
                for (const cmd of items) {
                    const btn = new Gtk.Button({
                        label: cmd,
                        hexpand: true,
                        halign: Gtk.Align.FILL,
                        css_classes: ['flat'],
                        tooltip_text: cmd,
                    });
                    btn.connect('clicked', () => {
                        bgAppEntry.set_text(cmd);
                        commitBgAppCommand();
                        historyButton.popover.popdown();
                    });
                    box.append(btn);
                }
            }

            if (historyButton.popover) {
                historyButton.popover.set_child(box);
            } else {
                historyButton.popover = new Gtk.Popover({
                    child: box,
                    position: Gtk.PositionType.BOTTOM,
                });
                historyButton.set_popover(historyButton.popover);
            }
            historyButton.sensitive = items.length > 0;
        };
        rebuildHistory();
        historyButton.connect('notify::active', () => {
            if (historyButton.active) rebuildHistory();
        });
        bgAppRow.add_suffix(historyButton);
    }

    _buildColorRow(settings, key, title) {
        const fallbacks = {
            'active-border-color': '#bd93f9',
            'active-border-color-2': '#50fa7b',
            'inactive-border-color': '#1e1f29',
            'inactive-border-color-2': '#282a36',
        };
        const fallback = fallbacks[key] || '#bd93f9';
        const currentColor = (settings.get_strv(key) || [])[0] || fallback;
        const row = new Adw.ActionRow({
            title: title,
            activatable: true,
        });

        const colorDot = new Gtk.DrawingArea({
            width_request: 32,
            height_request: 32,
            content_width: 32,
            content_height: 32,
        });
        colorDot.set_draw_func((_area, cr) => {
            const color = new Gdk.RGBA();
            color.parse((settings.get_strv(key) || [])[0] || fallback);
            cr.setSourceRGB(color.red, color.green, color.blue);
            cr.arc(16, 16, 14, 0, Math.PI * 2);
            cr.fill();
            cr.setSourceRGBA(0, 0, 0, 0.25);
            cr.setLineWidth(1);
            cr.arc(16, 16, 14, 0, Math.PI * 2);
            cr.stroke();
        });
        const label = new Gtk.Label({
            label: currentColor,
            css_classes: ['dim-label'],
            xalign: 0,
        });
        label.width_request = 70;
        const suffixBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
            valign: Gtk.Align.CENTER,
        });
        suffixBox.append(colorDot);
        suffixBox.append(label);
        row.add_suffix(suffixBox);

        row.connect('activated', () => {
            const dialog = new Gtk.ColorDialog({
                title: _('Choose Border Color'),
                modal: true,
                with_alpha: false,
            });

            const initial = new Gdk.RGBA();
            initial.parse((settings.get_strv(key) || [])[0] || fallback);

            dialog.choose_rgba(row.get_root(), initial, null, (_source, result) => {
                let rgba;
                try {
                    rgba = dialog.choose_rgba_finish(result);
                } catch (_e) {
                    return; // GTK throws DialogError.DISMISSED when cancelled
                }
                const hex = `#${Math.round(rgba.red * 255).toString(16).padStart(2, '0')}` +
                    `${Math.round(rgba.green * 255).toString(16).padStart(2, '0')}` +
                    `${Math.round(rgba.blue * 255).toString(16).padStart(2, '0')}`;
                settings.set_strv(key, [hex]);
                label.label = hex;
                colorDot.queue_draw();
            });
        });

        return row;
    }

    _buildKeybindingsPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: _('Keybindings'),
            icon_name: 'input-keyboard-symbolic',
        });
        window.add(page);

        const focusGroup = new Adw.PreferencesGroup({
            title: _('Window Focus'),
            description: _('Move focus between tiled windows'),
        });
        page.add(focusGroup);

        this._addShortcutRow(focusGroup, settings, 'move-focus-left', _('Focus Left'));
        this._addShortcutRow(focusGroup, settings, 'move-focus-right', _('Focus Right'));
        this._addShortcutRow(focusGroup, settings, 'move-focus-up', _('Focus Up'));
        this._addShortcutRow(focusGroup, settings, 'move-focus-down', _('Focus Down'));

        const swapGroup = new Adw.PreferencesGroup({
            title: _('Window Swapping'),
            description: _('Swap positions between tiled windows'),
        });
        page.add(swapGroup);

        this._addShortcutRow(swapGroup, settings, 'swap-left', _('Swap Left'));
        this._addShortcutRow(swapGroup, settings, 'swap-right', _('Swap Right'));
        this._addShortcutRow(swapGroup, settings, 'swap-up', _('Swap Up'));
        this._addShortcutRow(swapGroup, settings, 'swap-down', _('Swap Down'));

        const resizeGroup = new Adw.PreferencesGroup({
            title: _('Window Resizing'),
            description: _('Resize the focused window'),
        });
        page.add(resizeGroup);

        this._addShortcutRow(resizeGroup, settings, 'resize-shrink-width', _('Shrink Width'));
        this._addShortcutRow(resizeGroup, settings, 'resize-grow-width', _('Grow Width'));
        this._addShortcutRow(resizeGroup, settings, 'resize-shrink-height', _('Shrink Height'));
        this._addShortcutRow(resizeGroup, settings, 'resize-grow-height', _('Grow Height'));

        const miscGroup = new Adw.PreferencesGroup({
            title: _('Miscellaneous'),
        });
        page.add(miscGroup);

        this._addShortcutRow(miscGroup, settings, 'toggle-float', _('Toggle Float'));
        this._addShortcutRow(miscGroup, settings, 'toggle-tiling', _('Toggle Plaid'));
        this._addShortcutRow(miscGroup, settings, 'cycle-layout', _('Cycle Layout'));
        this._addShortcutRow(miscGroup, settings, 'center-window', _('Center Window'));
        this._addShortcutRow(miscGroup, settings, 'pick-float-window', _('Toggle Window Float Rule'));
        this._addShortcutRow(miscGroup, settings, 'scratchpad-toggle', _('Toggle Scratchpad'));
        this._addShortcutRow(miscGroup, settings, 'scratchpad-add', _('Toggle Window in Scratchpad'));
        this._addShortcutRow(miscGroup, settings, 'dropdown-terminal', _('Toggle Drop-Down Terminal'));
    }

    _addSwitchRow(group, settings, key, title, subtitle = null) {
        const row = new Adw.SwitchRow({ title });
        if (subtitle)
            row.subtitle = subtitle;
        group.add(row);
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _addSpinRow(group, settings, key, title, subtitle, min, max, step, page, digits = 0) {
        // Double keys are the ones with a fractional bound/step — deterministic
        // for every current call site and keeps the signatures tiny.
        const isDouble = !Number.isInteger(min) || !Number.isInteger(max) || !Number.isInteger(step);
        const row = new Adw.SpinRow({
            title,
            subtitle,
            digits,
            adjustment: new Gtk.Adjustment({
                lower: min,
                upper: max,
                step_increment: step,
                page_increment: page,
                value: isDouble ? settings.get_double(key) : settings.get_int(key),
            }),
        });
        group.add(row);
        settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _refreshShortcutWarnings() {
        otherBindingsCache = null;
        for (const fn of this._shortcutRefreshers || []) fn();
        if (this._activeShortcutWarningRefresh) this._activeShortcutWarningRefresh();
    }

    _watchKeybindingSchemas() {
        if (this._keybindWatchSettings) return;
        this._keybindWatchSettings = [];
        for (const schemaId of [
            'org.gnome.desktop.wm.keybindings',
            'org.gnome.mutter.keybindings',
            'org.gnome.mutter.wayland.keybindings',
            'org.gnome.shell.keybindings',
        ]) {
            try {
                const s = new Gio.Settings({ schema_id: schemaId });
                s.connect('changed', () => this._refreshShortcutWarnings());
                this._keybindWatchSettings.push(s);
            } catch (e) {
                // The schema may be absent on this system.
            }
        }
    }

    _addShortcutRow(group, settings, key, title) {
        const row = new Adw.ActionRow({
            title: title,
            activatable: true,
        });

        // Conflict badge — mirrors PaperWM's per-row "Conflicts" warning: it
        // names the GNOME shortcut (or schema) that already owns this combo.
        const warn = new Gtk.Image({
            icon_name: 'dialog-warning-symbolic',
            visible: false,
        });
        const refreshWarn = () => {
            const conflicts = shortcutConflicts(settings, key);
            warn.visible = conflicts.length > 0;
            warn.tooltip_text = conflicts.length
                ? _('Conflicts with %s').replace('%s', () => conflicts.map(describeConflict).join(', '))
                : null;
        };
        refreshWarn();
        settings.connect(`changed::${key}`, refreshWarn);
        // Adding/editing a GNOME custom shortcut while this window is open must
        // refresh the badges too — its list lives in a different schema.
        if (!this._shortcutRefreshers) this._shortcutRefreshers = [];
        this._shortcutRefreshers.push(refreshWarn);
        if (!this._customShortcutsSettings) {
            // The custom-shortcuts schema is optional; keep prefs usable if absent.
            try {
                const mk = new Gio.Settings({ schema_id: 'org.gnome.settings-daemon.plugins.media-keys' });
                this._customShortcutsSettings = mk;
                mk.connect('changed::custom-keybindings', () => {
                    this._refreshShortcutWarnings();
                });
            } catch (e) {
                // The media-keys schema may be absent on this system.
            }
        }
        row.add_suffix(warn);

        const current = settings.get_strv(key);
        const label = new Adw.ShortcutLabel({
            accelerator: current.length > 0 ? normalizeTypedAccel(current[0]) : '',
            disabled_text: _('Disabled'),
            halign: Gtk.Align.CENTER,
        });
        label.set_tooltip_text(current.length > 0 ? current[0] : null);
        row.add_suffix(label);

        row.connect('activated', () => {
            this._captureShortcut(row, settings, key, label, refreshWarn);
        });

        group.add(row);
    }

    _captureShortcut(row, settings, key, label, onChange) {
        const root = row.get_root();

        const dialog = new Adw.Dialog();
        dialog.set_title(_('Set Shortcut'));
        dialog.set_content_width(460);
        dialog.set_follows_content_size(true);

        const header = new Adw.HeaderBar();
        const cancelButton = new Gtk.Button({
            label: _('Cancel'),
            use_underline: true,
        });
        const doneButton = new Gtk.Button({
            label: _('Done'),
            use_underline: true,
            css_classes: ['suggested-action'],
            sensitive: false,
        });
        header.pack_start(cancelButton);
        header.pack_end(doneButton);

        const content = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            margin_top: 24,
            margin_bottom: 24,
            margin_start: 24,
            margin_end: 24,
            valign: Gtk.Align.CENTER,
            vexpand: true,
        });

        const titleText = row.get_title();
        content.append(new Gtk.Label({
            label: _('Enter new keyboard shortcut for <b>“%s”</b>')
                .replace('%s', () => GLib.markup_escape_text(titleText, -1)),
            use_markup: true,
            wrap: true,
            justify: Gtk.Justification.CENTER,
            max_width_chars: 34,
        }));

        const promptLabel = new Gtk.Label({
            label: _('Press a key combination…'),
            css_classes: ['title-3'],
            wrap: true,
            justify: Gtk.Justification.CENTER,
        });
        content.append(promptLabel);

        const hintLabel = new Gtk.Label({
            label: _('Backspace clears the shortcut · Escape cancels') + '\n' +
                _('If a shortcut is already used by GNOME, it won’t be captured here — use “Type a shortcut instead” to assign it.'),
            css_classes: ['dim-label'],
            wrap: true,
            justify: Gtk.Justification.CENTER,
        });
        content.append(hintLabel);

        const shortcutLabel = new Adw.ShortcutLabel({
            accelerator: '',
            disabled_text: _('Disabled'),
            halign: Gtk.Align.CENTER,
            visible: false,
        });
        content.append(shortcutLabel);

        const disabledLabel = new Gtk.Label({
            label: _('Shortcut Disabled'),
            css_classes: ['title-2'],
            visible: false,
        });
        content.append(disabledLabel);

        const warning = new Gtk.Label({
            wrap: true,
            justify: Gtk.Justification.CENTER,
            css_classes: ['error'],
            visible: false,
        });
        const disableButton = new Gtk.Button({
            label: _('Disable conflicting shortcut & use it'),
            visible: false,
            halign: Gtk.Align.CENTER,
        });
        content.append(warning);
        content.append(disableButton);

        const entry = new Gtk.Entry({
            placeholder_text: '<Super>Up',
            hexpand: true,
        });
        const entryRow = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
            visible: false,
        });
        entryRow.append(entry);
        content.append(entryRow);

        const fallbackButton = new Gtk.Button({
            label: _('Type a shortcut instead'),
            css_classes: ['flat'],
            halign: Gtk.Align.CENTER,
        });
        content.append(fallbackButton);

        const toolbar = new Adw.ToolbarView();
        toolbar.add_top_bar(header);
        toolbar.set_content(content);
        dialog.set_child(toolbar);

        let mode = 'capture';
        let capturing = true;
        let hasResult = false;
        let candidate = null;
        let candidateConflicts = [];
        let invalid = false;
        let closed = false;

        const renderWarnings = () => {
            warning.visible = false;
            disableButton.visible = false;
            if (invalid) {
                warning.label = _('Not a valid shortcut');
                warning.visible = true;
                return;
            }
            if (candidateConflicts.length) {
                const allGnome = candidateConflicts.every(c =>
                    String(c.schemaId || '').startsWith('org.gnome.'));
                warning.label = (allGnome
                    ? _('Conflicts with %s. Disable the GNOME shortcut and use it?')
                    : _('Conflicts with %s. Disable conflicting shortcut and use it?'))
                    .replace('%s', () => candidateConflicts.map(describeConflict).join(', '));
                disableButton.label = allGnome
                    ? _('Disable GNOME shortcut and use it')
                    : _('Disable conflicting shortcut and use it');
                warning.visible = true;
                disableButton.visible = true;
            }
        };

        const refreshConflicts = () => {
            candidateConflicts = (hasResult && candidate)
                ? conflictsForCombo(settings, key, candidate)
                : [];
            renderWarnings();
        };

        const showCaptured = (accel) => {
            candidate = accel;
            hasResult = true;
            invalid = false;
            doneButton.sensitive = true;
            promptLabel.visible = false;
            hintLabel.visible = false;
            shortcutLabel.set_accelerator(accel);
            shortcutLabel.visible = true;
            disabledLabel.visible = false;
            refreshConflicts();
        };

        const showCleared = () => {
            candidate = null;
            hasResult = true;
            invalid = false;
            doneButton.sensitive = true;
            promptLabel.visible = false;
            hintLabel.visible = false;
            shortcutLabel.visible = false;
            disabledLabel.visible = true;
            refreshConflicts();
        };

        const applyDone = () => {
            if (!hasResult) return;
            if (candidate) {
                settings.set_strv(key, [candidate]);
                label.set_accelerator(candidate);
                label.set_tooltip_text(candidate);
            } else {
                settings.set_strv(key, []);
                label.set_accelerator('');
                label.set_tooltip_text(null);
            }
            if (onChange) onChange();
            dialog.close();
        };

        const parseTyped = () => {
            const text = normalizeTypedAccel(entry.get_text().trim());
            if (!text) return { empty: true };
            const [ok, keyval, mask] = Gtk.accelerator_parse(text);
            if (!ok || !Gtk.accelerator_valid(keyval, mask))
                return { invalid: true };
            return { accel: Gtk.accelerator_name(keyval, mask) || null };
        };

        const applyTypedState = () => {
            const parsed = parseTyped();
            if (parsed.empty) {
                candidate = null;
                hasResult = false;
                invalid = false;
                doneButton.sensitive = false;
                refreshConflicts();
                return;
            }
            if (parsed.invalid) {
                candidate = null;
                hasResult = false;
                invalid = true;
                doneButton.sensitive = false;
                refreshConflicts();
                return;
            }
            candidate = parsed.accel;
            hasResult = true;
            invalid = false;
            doneButton.sensitive = true;
            refreshConflicts();
        };

        const switchToText = () => {
            if (mode === 'text') return;
            mode = 'text';
            capturing = false;
            promptLabel.visible = false;
            hintLabel.visible = false;
            shortcutLabel.visible = false;
            disabledLabel.visible = false;
            fallbackButton.visible = false;
            entryRow.visible = true;
            candidate = null;
            hasResult = false;
            invalid = false;
            candidateConflicts = [];
            doneButton.sensitive = false;
            renderWarnings();
            entry.grab_focus();
        };

        disableButton.connect('clicked', () => {
            if (!candidate || candidateConflicts.length === 0) return;
            for (const c of candidateConflicts)
                clearConflictBinding(Gio, c);
            applyDone();
        });
        cancelButton.connect('clicked', () => dialog.close());
        doneButton.connect('clicked', applyDone);
        fallbackButton.connect('clicked', switchToText);
        entry.connect('changed', () => {
            if (mode === 'text') applyTypedState();
        });
        entry.connect('activate', () => {
            if (mode === 'text' && hasResult) applyDone();
        });

        this._activeShortcutWarningRefresh = refreshConflicts;

        // Native-style capture: a GTK key controller in this dialog reads the
        // combo directly. Combos already grabbed by GNOME/Plaid are handled by
        // the text fallback and conflict flow instead of inhibiting shortcuts.
        const controller = new Gtk.EventControllerKey();
        controller.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);
        controller.connect('key-pressed', (ctrl, keyval, keycode, state) => {
            if (closed) return false;
            const mask = state & Gtk.accelerator_get_default_mod_mask();
            if (keyval === Gdk.KEY_Escape && mask === 0) {
                dialog.close();
                return true;
            }
            if (mode !== 'capture' || !capturing) return false;
            const event = ctrl.get_current_event();
            if (event && event.is_modifier()) return true;
            if (keyval === Gdk.KEY_BackSpace && mask === 0) {
                capturing = false;
                showCleared();
                return true;
            }
            const norm = normalizeKeyvalAndMask(keycode, state, ctrl.get_group());
            if (!Gtk.accelerator_valid(norm.keyval, norm.mask)) {
                invalid = true;
                warning.label = _('Not a valid shortcut');
                warning.visible = true;
                disableButton.visible = false;
                return true;
            }
            const accel = Gtk.accelerator_name(norm.keyval, norm.mask);
            if (!accel) {
                invalid = true;
                warning.label = _('Not a valid shortcut');
                warning.visible = true;
                disableButton.visible = false;
                return true;
            }
            capturing = false;
            showCaptured(accel);
            return true;
        });
        dialog.add_controller(controller);

        const cleanup = () => {
            if (!closed) dialog.close();
        };
        this._activeShortcutCleanup = cleanup;
        dialog.connect('closed', () => {
            closed = true;
            if (this._activeShortcutWarningRefresh === refreshConflicts)
                this._activeShortcutWarningRefresh = null;
            if (this._activeShortcutCleanup === cleanup)
                this._activeShortcutCleanup = null;
        });

        dialog.present(root);
    }

    _buildFloatPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: _('Windows'),
            icon_name: 'view-dual-symbolic',
        });
        window.add(page);

        const pickGroup = new Adw.PreferencesGroup({
            title: _('Quick Pick'),
            description: _('Click anywhere on this row, then click any window on the desktop'),
        });
        page.add(pickGroup);

        const pickRow = new Adw.ActionRow({
            title: _('Pick Window to Float'),
            subtitle: _('Click any window on the desktop to capture it'),
            activatable: true,
        });
        const pickButton = new Gtk.Button({
            icon_name: 'input-mouse-symbolic',
            css_classes: ['suggested-action', 'circular'],
            can_target: false,
        });
        pickRow.add_suffix(pickButton);
        pickGroup.add(pickRow);

        let pickWatchId = 0;
        const startPick = () => {
            settings.set_boolean('pick-mode', false);
            settings.set_string('pick-mode-class', '');
            settings.set_string('pick-mode-title', '');
            settings.set_boolean('pick-mode', true);
            window.minimize();

            if (pickWatchId) settings.disconnect(pickWatchId);
            pickWatchId = settings.connect('changed::pick-mode', () => {
                if (settings.get_boolean('pick-mode')) return;
                settings.disconnect(pickWatchId);
                pickWatchId = 0;

                const cls = settings.get_string('pick-mode-class');
                const title = settings.get_string('pick-mode-title');
                if (!cls && !title) {
                    window.present();
                    return;
                }

                this._showPickChoiceDialog(window, settings, cls, title,
                    (target, value) => {
                        const current = new Set(settings.get_strv(target));
                        current.add(value);
                        settings.set_strv(target, [...current]);
                        this._rebuildStrvList(settings,
                            target === 'float-windows' ? this._floatClassGroup : this._floatTitleGroup,
                            target);
                    },
                    () => window.present()
                );
            });
        };
        pickRow.connect('activated', startPick);
        // Abandoned pick mode must not leave the watcher armed: closing the
        // window mid-pick disconnects it and exits pick mode so a later
        // desktop click is never captured into a dead dialog.
        window.connect('close-request', () => {
            if (pickWatchId) {
                settings.disconnect(pickWatchId);
                pickWatchId = 0;
                settings.set_boolean('pick-mode', false);
            }
            return false;
        });

        const classGroup = new Adw.PreferencesGroup({
            title: _('Floating by Window Class'),
            description: _('WM_CLASS instance names of windows that should float (not be tiled)'),
        });
        page.add(classGroup);
        this._floatClassGroup = classGroup;

        this._floatClassRows = [];

        const addClassRow = new Adw.ActionRow({
            title: _('Add Window Class'),
            activatable: true,
        });
        const addClassButton = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            css_classes: ['suggested-action', 'circular'],
            can_target: false,
        });
        addClassRow.add_suffix(addClassButton);
        classGroup.add(addClassRow);

        addClassRow.connect('activated', () => {
            this._showAddFloatDialog(window, settings, classGroup, 'float-windows', _('WM_CLASS instance name (e.g. gimp)'));
        });

        this._rebuildStrvList(settings, classGroup, 'float-windows');

        const titleGroup = new Adw.PreferencesGroup({
            title: _('Floating by Window Title'),
            description: _('Exact window titles that should float (case-sensitive)'),
        });
        page.add(titleGroup);
        this._floatTitleGroup = titleGroup;

        this._floatTitleRows = [];

        const addTitleRow = new Adw.ActionRow({
            title: _('Add Window Title'),
            activatable: true,
        });
        const addTitleButton = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            css_classes: ['suggested-action', 'circular'],
            can_target: false,
        });
        addTitleRow.add_suffix(addTitleButton);
        titleGroup.add(addTitleRow);

        addTitleRow.connect('activated', () => {
            this._showAddFloatDialog(window, settings, titleGroup, 'float-titles', _('Exact window title (e.g. Picture-in-Picture)'));
        });

        this._rebuildStrvList(settings, titleGroup, 'float-titles');

        const minSizeGroup = new Adw.PreferencesGroup({
            title: _('Minimum Window Sizes'),
            description: _('Hard minimum sizes for window classes or exact titles that do not report them (e.g. Steam:1364x810)'),
        });
        page.add(minSizeGroup);
        this._minSizeRows = [];

        const addMinSizeRow = new Adw.ActionRow({
            title: _('Add Minimum Size'),
            activatable: true,
        });
        const addMinSizeButton = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            css_classes: ['suggested-action', 'circular'],
            can_target: false,
        });
        addMinSizeRow.add_suffix(addMinSizeButton);
        minSizeGroup.add(addMinSizeRow);

        addMinSizeRow.connect('activated', () => {
            this._showAddMinSizeDialog(window, settings, minSizeGroup);
        });

        this._rebuildStrvList(settings, minSizeGroup, 'min-window-sizes');
    }

    _showPickChoiceDialog(window, settings, cls, title, onAdd, onDone) {
        const dialog = new Adw.Window({
            modal: true,
            transient_for: window,
            title: _('Add Floating Window'),
            default_width: 420,
            default_height: 200,
        });

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            margin_top: 24,
            margin_bottom: 24,
            margin_start: 24,
            margin_end: 24,
        });

        const infoLabel = new Gtk.Label({
            label: _('Which identifier should be used?'),
            css_classes: ['heading'],
        });
        box.append(infoLabel);

        const btnBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 12,
            halign: Gtk.Align.CENTER,
            margin_top: 12,
        });

        if (cls) {
            const classBtn = new Gtk.Button({
                label: _('WM_CLASS: %s').format(cls),
                css_classes: ['suggested-action'],
                hexpand: true,
            });
            classBtn.connect('clicked', () => {
                onAdd('float-windows', cls.toLowerCase());
                dialog.close();
                onDone();
            });
            btnBox.append(classBtn);
        }

        if (title) {
            const titleBtn = new Gtk.Button({
                label: _('Title: %s').format(title),
                css_classes: ['suggested-action'],
                hexpand: true,
            });
            titleBtn.connect('clicked', () => {
                onAdd('float-titles', title);
                dialog.close();
                onDone();
            });
            btnBox.append(titleBtn);
        }

        box.append(btnBox);

        const cancelBtn = new Gtk.Button({
            label: _('Cancel'),
            halign: Gtk.Align.CENTER,
        });
        cancelBtn.connect('clicked', () => {
            dialog.close();
            onDone();
        });
        box.append(cancelBtn);

        dialog.set_content(box);
        dialog.present();
    }

    _rebuildStrvList(settings, group, settingsKey) {
        const rowsProperty = STRV_LIST_ROWS_PROP[settingsKey];
        for (const row of this[rowsProperty])
            group.remove(row);
        this[rowsProperty] = [];

        const items = settings.get_strv(settingsKey);
        for (const item of items) {
            const row = new Adw.ActionRow({
                title: item,
                activatable: false,
            });
            const removeBtn = new Gtk.Button({
                icon_name: 'list-remove-symbolic',
                css_classes: ['flat', 'circular'],
            });
            removeBtn.connect('clicked', () => {
                const current = new Set(settings.get_strv(settingsKey));
                current.delete(item);
                settings.set_strv(settingsKey, [...current]);
                this._rebuildStrvList(settings, group, settingsKey);
            });
            row.add_suffix(removeBtn);
            group.add(row);
            this[rowsProperty].push(row);
        }
    }

    _showAddMinSizeDialog(window, settings, group) {
        const dialog = new Adw.Window({
            modal: true,
            transient_for: window,
            title: _('Add Minimum Window Size'),
            default_width: 400,
            default_height: 180,
        });

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            margin_top: 24,
            margin_bottom: 24,
            margin_start: 24,
            margin_end: 24,
        });

        const classEntry = new Gtk.Entry({
            placeholder_text: _('WM_CLASS instance or exact window title (e.g. Steam)'),
            hexpand: true,
        });
        box.append(classEntry);

        const sizeEntry = new Gtk.Entry({
            placeholder_text: _('Width x Height (e.g. 1364x810)'),
            hexpand: true,
        });
        box.append(sizeEntry);

        const btnBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 12,
            halign: Gtk.Align.END,
        });

        const cancelBtn = new Gtk.Button({ label: _('Cancel') });
        cancelBtn.connect('clicked', () => dialog.close());
        btnBox.append(cancelBtn);

        const addBtn = new Gtk.Button({
            label: _('Add'),
            css_classes: ['suggested-action'],
        });
        addBtn.connect('clicked', () => {
            const cls = classEntry.get_text().trim().toLowerCase();
            const size = sizeEntry.get_text().trim();
            const m = /^(\d+)x(\d+)$/.exec(size);
            if (cls.length > 0 && m) {
                const entry = `${cls}:${m[1]}x${m[2]}`;
                const current = new Set(settings.get_strv('min-window-sizes'));
                current.add(entry);
                settings.set_strv('min-window-sizes', [...current]);
                this._rebuildStrvList(settings, group, 'min-window-sizes');
            }
            dialog.close();
        });
        btnBox.append(addBtn);

        sizeEntry.connect('activate', () => addBtn.emit('clicked'));

        box.append(btnBox);
        dialog.set_content(box);
        dialog.present();

        classEntry.grab_focus();
    }

    _showAddFloatDialog(window, settings, group, settingsKey, placeholder) {
        const dialog = new Adw.Window({
            modal: true,
            transient_for: window,
            title: _('Add Floating Window'),
            default_width: 400,
            default_height: 150,
        });

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            margin_top: 24,
            margin_bottom: 24,
            margin_start: 24,
            margin_end: 24,
        });

        const entry = new Gtk.Entry({
            placeholder_text: placeholder,
            hexpand: true,
        });
        box.append(entry);

        const btnBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 12,
            halign: Gtk.Align.END,
        });

        const cancelBtn = new Gtk.Button({ label: _('Cancel') });
        cancelBtn.connect('clicked', () => dialog.close());
        btnBox.append(cancelBtn);

        const addBtn = new Gtk.Button({
            label: _('Add'),
            css_classes: ['suggested-action'],
        });
        addBtn.connect('clicked', () => {
            const text = entry.get_text().trim();
            if (text.length > 0) {
                const current = new Set(settings.get_strv(settingsKey));
                current.add(text);
                settings.set_strv(settingsKey, [...current]);
                this._rebuildStrvList(settings, group, settingsKey);
            }
            dialog.close();
        });
        btnBox.append(addBtn);

        entry.connect('activate', () => addBtn.emit('clicked'));

        box.append(btnBox);
        dialog.set_content(box);
        dialog.present();

        entry.grab_focus();
    }
}
