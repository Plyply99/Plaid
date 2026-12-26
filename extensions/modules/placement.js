// Window placement, animation, landing verification, and the new-window
// spawn choreography. Methods live on this subsystem class.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

// --- Master-Stack Helpers ---

export class Placement {
    constructor(core) {
        this.core = core;
    }

    getAnimationTime() {
        // Do NOT gate on St.Settings.enable_animations — it can read false
        // even when the gsettings default is true (observed on llvmpipe
        // VMs), silently disabling every placement animation and the spawn
        // hide choreography. slow_down_factor is the accessibility lever.
        const stSettings = St.Settings.get();
        return 0.1 * Math.max(0.1, stSettings.slow_down_factor);
    }

    cancelAnimation() {
        if (this.core._animTickId) {
            this.core.signals.removeSource(this.core._animTickId);
            this.core._animTickId = 0;
        }
        if (this.core._newWindowSet) {
            for (const win of this.core._newWindowSet) {
                // A window can be disposed mid-animation; cleanup must continue.
                {
                    const a = win.get_compositor_private();
                    if (a) {
                        a.visible = true;
                        a.set_opacity(255);
                        a.remove_all_transitions();
                    }
                }
            }
        }
        // New X11 windows can be held hidden while the settle poll fixes their
        // restored geometry. Disabling mid-hold must not leave them invisible.
        if (this.core._windowWorkspaces) {
            for (const win of this.core._windowWorkspaces.keys()) {
                if (!win._plaidHoldReveal) continue;
                win._plaidHoldReveal = false;
                {
                    const a = win.get_compositor_private();
                    if (a) {
                        a.visible = true;
                        a.set_opacity(255);
                        a.remove_all_transitions();
                    }
                    const effect = this.core._windowMasks && this.core._windowMasks.get(win);
                    if (effect && effect.setOpacityUniform)
                        effect.setOpacityUniform(1);
                }
            }
        }
        this.core._animating = false;
        this.core._animTargets = null;
        this.core._animStates = null;
        if (this.core._queuedAnimWorkspaces && this.core._queuedAnimWorkspaces.size > 0) {
            const pending = [...this.core._queuedAnimWorkspaces];
            this.core._queuedAnimWorkspaces.clear();
            this.core.debugLog(`anim: cancelled, draining ${pending.length} queued retiles`);
            for (const ws of pending) this.core.signals.scheduleRetile(ws);
        }
    }

    revealHeldNewWindow(win, fadeDuration = 80) {
        // X11 clients can re-apply their remembered frame right after mapping
        // (Emacs restores a 2320x1467 frame). The new window is held invisible
        // until the settle poll has corrected that, so the oversized frame is
        // never shown; this reveals it at the real slot.
        if (!this.core._settings || !win || !win._plaidHoldReveal) return;
        win._plaidHoldReveal = false;
        {
            if (win._plaidInvisibleTimer) {
                this.core.signals.removeSource(win._plaidInvisibleTimer);
                win._plaidInvisibleTimer = 0;
            }
            if (this.core._pendingWarp) this.core._pendingWarp.delete(win);
            const actor = win.get_compositor_private();
            if (actor) {
                actor.visible = true;
                actor.remove_all_transitions();
                actor.set_opacity(0);
                actor.ease({
                    opacity: 255,
                    duration: fadeDuration,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    onComplete: () => {
                        { if (actor.opacity < 255) actor.set_opacity(255); }
                    },
                });
            }
            const effect = this.core._windowMasks && this.core._windowMasks.get(win);
            if (effect && effect.setOpacityUniform)
                effect.setOpacityUniform(1);
        }
        this.core.signals.scheduleBorders();
        this.core.debugLog(`place: held reveal at slot for ${win.get_wm_class_instance() || '?'}`);
    }

    deferNewWindowPlacement(s, duration, done) {
        const fadeDuration = Math.min(duration, 80);
        const fadeIn = (holdForSettle = false) => {
            if (!this.core._settings) return;
            {
                const f = s.win.get_frame_rect();
                this.core.debugLog(`place: fading frame=(${Math.round(f.x)},${Math.round(f.y)},${Math.round(f.width)},${Math.round(f.height)}) ` +
                    `target=(${Math.round(s.targetX)},${Math.round(s.targetY)},${Math.round(s.targetW)},${Math.round(s.targetH)})`);
            }
            let isX11 = false;
            { isX11 = this.core.bsp.isX11Client(s.win); }
            const hold = holdForSettle && isX11;
            {
                const actor = s.win.get_compositor_private();
                if (actor && !hold) {
                    actor.visible = true;
                    // actor opacity is still 0 from the spawn hide — the
                    // ease below animates 0→255.
                }
            }
            // The window has landed — cancel the 2.5s backstop reveal so it
            // can't force-reveal a window that later moves to an inactive
            // workspace.
            if (s.win._plaidInvisibleTimer) {
                this.core.signals.removeSource(s.win._plaidInvisibleTimer);
                s.win._plaidInvisibleTimer = 0;
            }
            // Revealing = leaving the pending-warp state NOW: the offscreen
            // mask multiplies the whole output (content AND border) by its
            // opacity uniform, so a window still in _pendingWarp paints
            // invisible even though the actor is visible. The frozen-frame
            // / give-up paths reach fadeIn WITHOUT the verified-landing
            // success branch (the only other place _pendingWarp is cleared),
            // so clear it here — the same block the backstop reveal uses.
            if (this.core._pendingWarp) this.core._pendingWarp.delete(s.win);
            {
                const effect = this.core._windowMasks && this.core._windowMasks.get(s.win);
                if (effect && effect.setOpacityUniform)
                    effect.setOpacityUniform(1);
            }
            // Settle window: some clients (Firefox's session restore) re-apply
            // their remembered geometry AFTER the placement. The size-changed
            // hook catches it when the event reaches us, but the event path
            // proved unreliable for this case (the journal showed only the
            // backstop ever correcting), so a fine-grained poll is the
            // dependable monitor: every 400ms for the 6s window, re-check
            // the slot with the tight tolerance + direct re-place. The
            // restore lands ~1-2s in → corrected within ~400ms of it (a
            // quick flicker, no multi-second wait). Cost: ~15 trivial ticks
            // per newly opened window, settle-window-only. The poll is NOT
            // stopped on the first in-slot tick — a restore landing between
            // ticks would be missed.
            const heldSlotOk = () => {
                const ws = s.win.get_workspace();
                if (!ws) return false;
                const mon = s.win.get_monitor();
                const layout = this.core.windows.getWorkspaceLayout(ws, mon);
                if (layout === 'floating') return true;
                const gap = this.core._settings.get_int('inside-gap');
                const workArea = ws.get_work_area_for_monitor(mon);
                if (!workArea || !workArea.width) return false;
                const slot = this.core.grab.windowSlotRect(s.win, ws, layout, workArea, gap, mon);
                if (!slot) return false;
                const f = s.win.get_frame_rect();
                return Math.abs(f.x - slot.x) <= 4 && Math.abs(f.y - slot.y) <= 4 &&
                    Math.abs(f.width - slot.w) <= 4 && Math.abs(f.height - slot.h) <= 4;
            };
            const revealHeld = () => {
                if (!this.core._settings || !s.win || !s.win._plaidHoldReveal) return;
                this.revealHeldNewWindow(s.win, fadeDuration);
            };
            s.win._plaidSettleUntil = Date.now() + 6000;
            if (s.win._plaidSettlePollId) {
                this.core.signals.removeSource(s.win._plaidSettlePollId);
                s.win._plaidSettlePollId = 0;
            }
            s.win._plaidSettlePollId = this.core.signals.addTimeout(400, () => {
                const w = s.win;
                if (!this.core._settings || !w || !w.get_compositor_private() ||
                    !this.core._windowWorkspaces || !this.core._windowWorkspaces.has(w)) {
                    if (w) w._plaidSettlePollId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                if (!w._plaidSettleUntil || Date.now() > w._plaidSettleUntil) {
                    w._plaidSettlePollId = 0;
                    if (!this.core.placement.finalizeSettleMin(w))
                        this.core.placement.settleEnded(w, heldSlotOk());
                    return GLib.SOURCE_REMOVE;
                }
                { this.noteSettleFrame(w); }
                { this.core.grab.maybeReassertSlot(w, 4, 'direct'); }
                if (w._plaidHoldReveal && heldSlotOk()) revealHeld();
                return GLib.SOURCE_CONTINUE;
            });
            this.core.signals.scheduleBorders();
            let faded = false;
            const finishFade = () => {
                if (!this.core._settings) return;
                if (!faded) {
                    faded = true;
                    // The ease can be cancelled by another move/retile. Make
                    // the fallback restore the final state instead of only
                    // signalling completion, or the window stays see-through.
                    if (!(this.core._pendingWarp && this.core._pendingWarp.has(s.win))) {
                        const a = s.win.get_compositor_private();
                        if (a) {
                            a.visible = true;
                            a.set_opacity(255);
                        }
                        const effect = this.core._windowMasks && this.core._windowMasks.get(s.win);
                        if (effect && effect.setOpacityUniform)
                            effect.setOpacityUniform(1);
                    }
                    done();
                }
            };
            if (hold) {
                s.win._plaidHoldReveal = true;
                this.core.debugLog(`place: holding reveal until settle (${s.win.get_wm_class_instance() || '?'})`);
                // Hard backstop: if the client keeps fighting the slot (or the
                // poll cannot read a settled frame), never leave it invisible.
                this.core.signals.addTimeout(1200, () => {
                    if (!this.core._settings) return GLib.SOURCE_REMOVE;
                    this.revealHeldNewWindow(s.win, fadeDuration);
                    return GLib.SOURCE_REMOVE;
                });
                // The window stays hidden, but the animation pipeline must not
                // stay blocked while the settle poll corrects the client.
                done();
                return;
            }
            {
                const actor = s.win.get_compositor_private();
                if (actor) {
                    actor.ease({ opacity: 255, duration: fadeDuration, mode: Clutter.AnimationMode.EASE_OUT_CUBIC, onComplete: finishFade });
                    this.core.signals.addTimeout(fadeDuration + 100, finishFade);
                    return;
                }
            }
            finishFade();
        };
        let tries = 0;
        let lastFrameKey = null;
        let sameFrameCount = 0;
        const attempt = () => {
            if (!this.core._settings) return;
            {
                if (!s.win || !s.win.get_compositor_private()) {
                    done();
                    return;
                }
                s.win.move_resize_frame(true, s.targetX, s.targetY, s.targetW, s.targetH);
            }
            let frameKey = null;
            {
                const f = s.win.get_frame_rect();
                frameKey = `${f.x},${f.y},${f.width},${f.height}`;
                this.core.debugLog(`place: moved frame=(${Math.round(f.x)},${Math.round(f.y)},${Math.round(f.width)},${Math.round(f.height)}) ` +
                    `target=(${Math.round(s.targetX)},${Math.round(s.targetY)},${Math.round(s.targetW)},${Math.round(s.targetH)})`);
            }
            if (this.verifyAnimationLanding(s, 'new', true)) {
                this.core.debugLog(`place: attempt ${tries} verified — fading at target`);
                fadeIn(true);
            } else if (this.core._landingGivenUp && this.core._landingGivenUp.has(s.win)) {
                this.core.debugLog('place: given-up set — fading');
                fadeIn();
            } else {
                // Bounded: the pure landing verify never populates the
                // given-up set, so an endless retry here would wedge the whole
                // animation pipeline (_animating stays true, later retiles
                // queue forever, new windows sit hidden until the reveal
                // timer pops them at the center). Give up after ~1.5s and
                // finish at the target regardless.
                tries++;
                this.core.debugLog(`place: attempt ${tries} mismatch`);
                // Provably-ignored move: the frame is byte-identical across
                // consecutive attempts while the verify keeps failing —
                // mutter/Qt are not honoring geometry ops at all (the
                // map-time settling race; the goverlay trace
                // burned all 16 retries on a frozen frame, keeping the
                // window invisible ~1.7s for nothing). Stop retrying and
                // take the give-up path NOW: reveal at the spawn geometry,
                // then the settle poll + the 2s re-retile land it the
                // moment mutter wakes up. Windows whose frame MOVES between
                // attempts keep the full budget and stay hidden — normal
                // placement polish is unchanged.
                if (frameKey !== null && frameKey === lastFrameKey) {
                    sameFrameCount++;
                } else {
                    sameFrameCount = 0;
                }
                lastFrameKey = frameKey;
                const frozen = sameFrameCount >= 2;
                if (tries > 15 || frozen) {
                    this.core.debugLog(frozen
                        ? `anim: new-window placement frozen after ${tries} identical frames — finishing at spawn`
                        : 'anim: new-window placement gave up after retries — finishing at target');
                    {
                        if (s.win && s.win.get_compositor_private())
                            s.win.move_resize_frame(true, s.targetX, s.targetY, s.targetW, s.targetH);
                    }
                    fadeIn();
                    // Self-healing settle re-request: a fresh window's
                    // move_resize_frame can be ignored/clamped by mutter
                    // while it is still settling (map-time race, or the
                    // shadow buffer wider than the screen), so all attempts
                    // fail. By ~2s the window has settled and a normal
                    // retile lands (the "second app fixes it" effect,
                    // automated). One shot; the reveal above already
                    // happened, so the window never sits hidden.
                    const settleWin = s.win;
                    this.core.signals.addTimeout(2000, () => {
                        if (!this.core._settings) return GLib.SOURCE_REMOVE;
                        if (!settleWin || !settleWin.get_compositor_private()) return GLib.SOURCE_REMOVE;
                        if (!this.core._windowWorkspaces || !this.core._windowWorkspaces.has(settleWin))
                            return GLib.SOURCE_REMOVE;
                        const ws = settleWin.get_workspace();
                        if (ws) this.core.layouts.retileWorkspace(ws);
                        return GLib.SOURCE_REMOVE;
                    });
                    return;
                }
                this.core.signals.addTimeout(100, attempt);
            }
        };
        this.core.signals.addTimeout(80, attempt);
    }

    checkWorkspaceLandings(ws) {
        if (!this.core._settings || this.core._shuttingDown || !this.core._settings.get_boolean('enabled')) return;
        if (this.core._grabOp) return;
        const gap = this.core._settings.get_int('inside-gap');
        const activeWs = global.workspace_manager.get_active_workspace();
        for (const mon of this.core.monitors.tiledMonitors()) {
            if (this.core.monitors.fixedModeFor(mon) && ws !== activeWs) continue;
            this.checkGroupLandings(ws, mon, gap);
        }
    }

    checkGroupLandings(ws, mon, gap) {
        const layout = this.core.windows.getWorkspaceLayout(ws, mon);
        if (layout === 'floating') return;
        const groupWins = this.core.monitors.getWindowsForGroup(ws, mon)
            .filter(w => !this.core.windows.isFloating(w));
        if (groupWins.length === 0) return;
        const workArea = ws.get_work_area_for_monitor(mon);
        if (!workArea || workArea.width === 0) return;
        let off = 0;
        for (const win of groupWins) {
            if (win.minimized || win.is_fullscreen()) continue;
            if (this.core._landingGivenUp && this.core._landingGivenUp.has(win)) continue;
            const slot = this.core.grab.windowSlotRect(win, ws, layout, workArea, gap, mon);
            if (!slot) continue;
            const f = win.get_frame_rect();
            if (Math.abs(f.x - slot.x) > 16 || Math.abs(f.y - slot.y) > 16 ||
                Math.abs(f.width - slot.w) > 16 || Math.abs(f.height - slot.h) > 16)
                off++;
        }
        if (off > 0) {
            this.core.debugLog(`landing check: ws re-tiled (${off}/${groupWins.length} windows off-slot)`);
            this.core.signals.scheduleRetile(ws);
        }
    }

    adjustPinnedTree(win, ws) {
        // Convergence guard: when min-size constraints can't fit the
        // partition, re-splitting just flips the layout back and forth
        // (steam 1364x810 + friends 306x540 + several windows). Bound the
        // adjustments per workspace so the layout settles on a stable
        // partition instead of oscillating forever.
        const idx = this.core.geometry.wsIndex(ws);
        const now = Date.now();
        let rec = this.core._pinnedAdjustCounts.get(idx);
        if (!rec || now - rec.since > 2000) {
            rec = { count: 0, since: now };
            this.core._pinnedAdjustCounts.set(idx, rec);
        }
        rec.count++;
        if (rec.count > 4) {
            this.core.debugLog(`pinned adjust: ws=${idx} gave up after ${rec.count} adjustments`);
            return;
        }
        try {
            if (!win || !ws) return;
            const mon = win.get_monitor();
            const layout = this.core.windows.getWorkspaceLayout(ws, mon);
            if (layout === 'floating') return;
            const gap = this.core._settings.get_int('inside-gap');
            const workArea = ws.get_work_area_for_monitor(mon);
            if (!workArea || workArea.width === 0) return;
            const area = this.core.geometry.outsideArea(workArea);
            if (!area) return;
            const areaW = area.w;
            const areaH = area.h;
            const f = win.get_frame_rect();
            const min = this.core.bsp.getWindowMinSize(win);
            const minSrc = min.w > 0 || min.h > 0 ? `min=${min.w}x${min.h}` : 'min=none';
            let changed = false;
            if (layout === 'dwindle') {
                const tree = this.core.bsp.bspGetTree(this.core.monitors.groupObj(ws, mon));
                if (!tree) return;
                changed = this.core.bsp.adjustForConstraints(tree, null, true, area.x, area.y, areaW, areaH, gap, 0);
            } else if (layout === 'master-stack' || layout === 'centered-master-stack') {
                const conn = this.core.monitors.connectorOrFallback(mon);
                const tiled = this.core.windows.getWindowsForWorkspace(ws)
                    .filter(w => !this.core.windows.isFloating(w) &&
                        this.core.monitors.windowMonitor(w) === conn);
                if (tiled.length < 2) return;
                if (win === tiled[0]) {
                    const basis = layout === 'centered-master-stack' ? areaW - gap * 2 : areaW - gap;
                    if (basis > 0) {
                        const ratio = this.core.layouts.getMasterRatio(ws, mon);
                        const nr = Math.min(0.95, Math.max(ratio, f.width / basis));
                        if (nr !== ratio) {
                            this.core._masterRatios.set(
                                this.core.monitors.groupKeyFor(this.core.geometry.wsIndex(ws), mon), nr);
                            changed = true;
                        }
                    }
                } else {
                    const idx = tiled.indexOf(win) - 1;
                    const stackRatios = this.core.layouts.getStackRatios(ws, mon);
                    const numStack = tiled.length - 1;
                    const totalStackH = areaH - gap * (numStack - 1);
                    if (totalStackH > 0 && idx >= 0) {
                        let total = 0;
                        const weights = [];
                        for (let i = 0; i < numStack; i++) {
                            const w = stackRatios.has(i) ? stackRatios.get(i) : 1.0;
                            weights.push(w);
                            total += w;
                        }
                        const curH = total > 0 ? Math.floor(totalStackH * weights[idx] / total) : 0;
                        if (curH > 0 && f.height > curH + 1) {
                            stackRatios.set(idx, weights[idx] * (f.height / curH));
                            changed = true;
                        }
                    }
                }
            } else {
                return;
            }
            // Report and persist ONLY on a real ratio change: the old
            // unconditional log claimed "bent" even when every clamp was a
            // no-op (it misled the triage).
            if (!changed) return;
            this.core.debugLog(`constraint: pinned frame ${Math.round(f.width)}x${Math.round(f.height)} bent the split ratio (${minSrc})`);
            this.core.persistence.scheduleSaveLayouts();
        } catch (e) {
            // The whole bend used to be swallowed silently — any exception
            // (e.g. a finalized window's get_frame_rect) killed the min-size
            // bend with zero trace while the window sat off-slot.
            this.core.debugLog(`pinned adjust failed: ${e.message}`);
        }
    }

    verifyAnimationLanding(s, kind, pure = false) {
        if (this.core._grabOp) return false;
        const win = s.win;
        if (!win || !win.get_compositor_private()) {
            if (!pure)
                this.core.debugLog(`anim: landing skipped (window gone) ${kind} id=${win ? win.get_id() : '?'}`);
            return false;
        }
        if (this.core._landingGivenUp && this.core._landingGivenUp.has(win)) return false;
        // A fullscreen or Mutter-sized window is not refusing its slot: the
        // compositor owns the frame. Do not retry or float it, and clear the
        // retry state a rapid toggle sequence may have accumulated.
        if (win.is_fullscreen() || this.mutterSized(win)) {
            this.clearLandingRetries(win);
            return true;
        }
        const f = win.get_frame_rect();
        // The deferred new-window placement must land PRECISELY (pure
        // mode): the 16px tolerance silently accepted off-landings like
        // mutter's shadow-clamped frame (8px x-offset) and never
        // re-requested, leaving the window at wrong screen gaps. The
        // animated tick path keeps 16px — sliding frames.
        const tol = kind === 'new' && pure ? 4 : 16;
        if (Math.abs(f.x - s.targetX) > tol || Math.abs(f.y - s.targetY) > tol ||
            Math.abs(f.width - s.targetW) > tol || Math.abs(f.height - s.targetH) > tol) {
            if (!pure) {
                // A client on a hidden workspace can be slow to resize. Its old
                // frame is not a minimum-size refusal; leave judgement until
                // the workspace is shown (checkWorkspaceLandings).
                if (this.offScreen(win)) {
                    if (this.core._mismatchFrames)
                        this.core._mismatchFrames.delete(win);
                    this.core.debugLog(`anim: landing left for the switch (${kind}) id=${win.get_id()} ` +
                        `frame=(${f.x},${f.y},${f.width},${f.height}) target=(${s.targetX},${s.targetY},${s.targetW},${s.targetH})`);
                    return false;
                }
                this.core.debugLog(`anim: landing mismatch (${kind}) ${win.get_wm_class_instance() || '?'} id=${win.get_id()} minimized=${win.minimized} ` +
                    `frame=(${f.x},${f.y},${f.width},${f.height}) target=(${s.targetX},${s.targetY},${s.targetW},${s.targetH})`);
                if (this.core._settings && this.core._settings.get_boolean('debug')) {
                    const mws = win.get_workspace();
                    if (mws) {
                        const tree = this.core.bsp.bspGetTree(mws);
                        // Never JSON.stringify the live tree: leaves hold
                        // window objects with cyclic workspace/back
                        // references, and one cycle aborted the rest of this
                        // landing check. The saved shape carries the same
                        // structure and ratios without touching live objects.
                        if (tree) {
                            const min = this.core.bsp.getWindowMinSize(win);
                            this.core.debugLog(`diag: tree=${this.core.bsp.dwindleShapeToString(tree)} ` +
                                `min=${min.w}x${min.h}`);
                        }
                    }
                }
                const prev = this.core._mismatchFrames.get(win);
                this.core._mismatchFrames.set(win, { x: f.x, y: f.y, w: f.width, h: f.height });
                const stable = !!(prev &&
                    Math.abs(f.x - prev.x) <= 1 && Math.abs(f.y - prev.y) <= 1 &&
                    Math.abs(f.width - prev.w) <= 1 && Math.abs(f.height - prev.h) <= 1);
                const refusesShrink = f.width > s.targetW + 16 || f.height > s.targetH + 16;
                // A settling client can re-apply its remembered geometry
                // after placement (XWayland Emacs: 1936x1185). That is not a
                // minimum-size refusal — learning it as one bent the dwindle
                // ratio to the client's own frame and persisted the result.
                // Wait out the settle window; stable clients still bend and
                // float through the normal retry path afterwards.
                const settling = !!(win._plaidSettleUntil && win._plaidSettleUntil > Date.now());
                if (settling && stable && refusesShrink &&
                    this.applySettleFloor(win, { w: s.targetW, h: s.targetH }, f))
                    return true;
                if (!settling && stable && refusesShrink && !this.mutterSized(win)) {
                    // The client has stopped changing at a size larger than
                    // its slot: it is honouring a real minimum. Record it and
                    // bend the split, then accept this frame instead of
                    // floating. One retile lets the adjusted tree fit it.
                    this.recordObservedMin(win, f, { w: s.targetW, h: s.targetH });
                    this.adjustPinnedTree(win, win.get_workspace());
                    this.core.debugLog(`anim: landing accepted stable size refusal for ${win.get_wm_class_instance() || '?'} id=${win.get_id()} ` +
                        `frame=(${f.x},${f.y},${f.width},${f.height}) target=(${s.targetX},${s.targetY},${s.targetW},${s.targetH})`);
                    this.landingAccepted(win);
                    const ws = win.get_workspace();
                    if (ws) {
                        this.core.signals.addTimeout(100, () => {
                            if (!this.core._settings) return GLib.SOURCE_REMOVE;
                            this.core.layouts.retileWorkspace(ws);
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                    return true;
                }
                // A client that is stable inside its slot but smaller (or a
                // few pixels in) has honoured its own size hints; retrying or
                // floating only re-divides the layout around a hole. Accept
                // it as landed after the slot has been observed twice.
                const contained = f.x >= s.targetX - 1 && f.y >= s.targetY - 1 &&
                    f.x + f.width <= s.targetX + s.targetW + tol &&
                    f.y + f.height <= s.targetY + s.targetH + tol;
                if (!pure && !settling && stable && !refusesShrink && contained) {
                    this.core.debugLog(`anim: landing accepted stable deviation for ${win.get_wm_class_instance() || '?'} id=${win.get_id()} ` +
                        `frame=(${f.x},${f.y},${f.width},${f.height}) target=(${s.targetX},${s.targetY},${s.targetW},${s.targetH})`);
                    this.landingAccepted(win);
                    return true;
                }
                this.retryLanding(win);
            }
            return false;
        } else {
            this.landingAccepted(win);
            return true;
        }
    }

    clearLandingRetries(win) {
        if (!win) return;
        if (this.core._landingRetries) this.core._landingRetries.delete(win);
        if (this.core._landingGivenUp) this.core._landingGivenUp.delete(win);
        if (this.core._mismatchFrames) this.core._mismatchFrames.delete(win);
    }

    landingAccepted(win) {
        this.clearLandingRetries(win);
        if (this.core._pendingWarp && this.core._pendingWarp.has(win)) {
            this.core._pendingWarp.delete(win);
            this.core.windows.moveCursorToWindow(win);
            // The window has landed — cancel the 2.5s backstop reveal
            // (it must not force-reveal a window that later moves to
            // an inactive workspace) and re-attach flair that the
            // pending-warp state skipped.
            //
            // The settle poll is deliberately NOT cancelled here:
            // this function also runs on the 'tiled' verify path of
            // every animated retile, where killing an armed settle
            // poll would silently skip the client-resize correction
            // for give-up windows. The poll self-expires at 6s.
            if (win._plaidInvisibleTimer) {
                this.core.signals.removeSource(win._plaidInvisibleTimer);
                win._plaidInvisibleTimer = 0;
            }
            this.core.signals.scheduleBorders();
            this.core.borders.updateBorders();
        }
    }

    // On a workspace that is not shown.
    offScreen(win) {
        const ws = win.get_workspace();
        return !!ws && ws !== global.workspace_manager.get_active_workspace() &&
            !win.is_on_all_workspaces();
    }

    // A maximized or side-tiled frame is Mutter's size, not the client's:
    // learning or bending to it would keep the window from fitting a slot
    // again (Super+Left/Right and edge drops set the flags).
    mutterSized(win) {
        return !!(win && win.get_maximize_flags && win.get_maximize_flags() !== 0);
    }

    recordObservedMin(win, frame, target) {
        // The window is stable at a size larger than its slot: it refused to
        // shrink. Remember that floor so the next partition allocates a slot it
        // will actually take (apps such as ghostty report no min width, so
        // get_min_size() can't tell us).
        if (!this.core._observedMinSizes || !win) return;
        if (this.mutterSized(win)) return;
        // An explicit override is the authority; never learn a floor that
        // would silently beat it (and linger after the override is removed).
        if (this.core.bsp.hasMinSizeOverride(win)) return;
        this.setObservedMin(win,
            frame.width > target.w + 16 ? frame.width : 0,
            frame.height > target.h + 16 ? frame.height : 0);
    }

    setObservedMin(win, w, h) {
        if (!this.core._observedMinSizes || !win) return;
        if (this.core.bsp.hasMinSizeOverride(win)) return;
        const cur = this.core._observedMinSizes.get(win) || { w: 0, h: 0 };
        w = Math.max(cur.w, Math.round(w || 0));
        h = Math.max(cur.h, Math.round(h || 0));
        // Cap at half the work area: a single window can never need more than
        // that as a minimum, and it stops one bogus sample (a resize mutter
        // ignored) from starving the window for the rest of the session.
        {
            const ws = win.get_workspace();
            const wa = ws && ws.get_work_area_for_monitor(global.display.get_primary_monitor());
            if (wa) {
                w = Math.min(w, Math.ceil(wa.width / 2));
                h = Math.min(h, Math.ceil(wa.height / 2));
            }
        }
        if (w === cur.w && h === cur.h) return;
        this.core._observedMinSizes.set(win, { w, h });
        this.core.debugLog(`min-learned: ${w}x${h} for ${win.get_wm_class_instance() || '?'}`);
    }

    applySettleFloor(win, target, f) {
        // Install the frame as a temporary minimum for the rest of the settle
        // window and retile so the neighbour makes room. Only the axes that
        // exceed the slot become floors. The floor is never learned here: a
        // transient remembered frame (XWayland Emacs) must not persist;
        // finalizeSettleMin() promotes or reverts it when settle ends.
        if (this.mutterSized(win)) return false;
        const tw = f.width > target.w + 16 ? Math.round(f.width) : 0;
        const th = f.height > target.h + 16 ? Math.round(f.height) : 0;
        if (!tw && !th) return false;
        const cur = win._plaidSettleMin;
        if (cur && cur.w === tw && cur.h === th) return true;
        if (!win._plaidSettleSnap)
            win._plaidSettleSnap = this.settleSnapshotLayout(win);
        win._plaidSettleMin = { w: tw, h: th };
        this.core.debugLog(`anim: settle floor ${tw}x${th} for ${win.get_wm_class_instance() || '?'} id=${win.get_id()} ` +
            `frame=(${Math.round(f.x)},${Math.round(f.y)},${Math.round(f.width)},${Math.round(f.height)}) ` +
            `target=${Math.round(target.w)}x${Math.round(target.h)}`);
        this.landingAccepted(win);
        const ws = win.get_workspace();
        if (ws) {
            this.core.signals.addTimeout(100, () => {
                if (!this.core._settings) return GLib.SOURCE_REMOVE;
                this.core.layouts.retileWorkspace(ws);
                return GLib.SOURCE_REMOVE;
            });
        }
        return true;
    }

    noteSettleFrame(win) {
        // Settle poll hook: detect a client that has stopped at a size larger
        // than its slot. Two consecutive 400ms ticks with the same frame is a
        // real refusal; a frame that keeps moving is still restoring and is
        // left to the settle-end retile.
        if (!this.core._settings || !win || this.core._grabOp) return false;
        if (this.mutterSized(win)) return false;
        if (!win._plaidSettleUntil || win._plaidSettleUntil <= Date.now()) return false;
        if (this.core._animWindows && this.core._animWindows.has(win)) return false;
        if (win._plaidSettleMin) return true;
        const ws = win.get_workspace();
        if (!ws) return false;
        const mon = win.get_monitor();
        if (!this.core.monitors.monitorTiled(mon)) return false;
        const layout = this.core.windows.getWorkspaceLayout(ws, mon);
        if (layout === 'floating') return false;
        const gap = this.core._settings.get_int('inside-gap');
        const workArea = ws.get_work_area_for_monitor(mon);
        if (!workArea || !workArea.width) return false;
        const slot = this.core.grab.windowSlotRect(win, ws, layout, workArea, gap, mon);
        if (!slot) return false;
        const f = win.get_frame_rect();
        if (f.width <= slot.w + 16 && f.height <= slot.h + 16) {
            win._plaidSettleFrameRef = null;
            return false;
        }
        const ref = win._plaidSettleFrameRef;
        if (!ref || Math.abs(ref.w - f.width) > 2 || Math.abs(ref.h - f.height) > 2) {
            win._plaidSettleFrameRef = { w: f.width, h: f.height };
            return false;
        }
        return this.applySettleFloor(win, { w: slot.w, h: slot.h }, f);
    }

    settleSnapshotLayout(win) {
        // A temporary settle floor bends the live split (the partition only
        // honours minimums by moving ratios). Snapshot the pre-bend layout so
        // finalizeSettleMin() can put it back if the client shrinks once it
        // has finished restoring.
        const ws = win.get_workspace();
        if (!ws) return null;
        const mon = win.get_monitor();
        const layout = this.core.windows.getWorkspaceLayout(ws, mon);
        if (layout === 'dwindle') {
            const tree = this.core.bsp.bspGetTree(this.core.monitors.groupObj(ws, mon));
            if (!tree) return null;
            const parsed = this.core.bsp.dwindleShapeFromString(
                this.core.bsp.dwindleShapeToString(tree));
            return parsed ? { layout, mon, dwindle: parsed } : null;
        }
        if (layout === 'master-stack' || layout === 'centered-master-stack') {
            const stack = this.core.layouts.getStackRatios(ws, mon);
            return {
                layout,
                mon,
                master: this.core.layouts.getMasterRatio(ws, mon),
                stack: new Map(stack),
            };
        }
        return null;
    }

    restoreSettleLayout(win, snap) {
        if (!snap) return;
        const ws = win.get_workspace();
        if (!ws) return;
        if (this.core.windows.getWorkspaceLayout(ws, snap.mon) !== snap.layout) return;
        if (snap.dwindle) {
            const group = this.core.monitors.groupObj(ws, snap.mon);
            const tree = this.core.bsp.bspGetTree(group);
            if (tree && this.core.bsp.reconcileTreeRatios(snap.dwindle, tree))
                this.core.debugLog(`settle: restored split ratios for ${win.get_wm_class_instance() || '?'}`);
        } else if (snap.stack) {
            this.core._masterRatios.set(
                this.core.monitors.groupKeyFor(this.core.geometry.wsIndex(ws), snap.mon), snap.master);
            const stack = this.core.layouts.getStackRatios(ws, snap.mon);
            stack.clear();
            for (const [k, v] of snap.stack) stack.set(k, v);
        }
        this.core.persistence.scheduleSaveLayouts();
    }

    finalizeSettleMin(win) {
        // Called when the settle window closes (poll or the deferred retry).
        // A temporary floor exists only to keep the neighbour out of the way
        // while the client restores. Promote it to a learned floor ONLY when
        // the client cannot tell us its own minimum: a reported hint is
        // authoritative after settle, and learning a restored frame over it
        // would pin the window at its remembered size (the Emacs walk).
        // Otherwise clear the floor and restore the layout it displaced.
        if (!win) return false;
        const temp = win._plaidSettleMin;
        const snap = win._plaidSettleSnap;
        win._plaidSettleMin = null;
        win._plaidSettleSnap = null;
        if (win._plaidSettleRetryId) {
            this.core.signals.removeSource(win._plaidSettleRetryId);
            win._plaidSettleRetryId = 0;
        }
        win._plaidSettleFrameRef = null;
        if (!temp) return false;
        if (!win.get_compositor_private()) return true;
        const ws = win.get_workspace();
        if (!ws || this.core.windows.isFloating(win)) {
            this.restoreSettleLayout(win, snap);
            return true;
        }
        const f = win.get_frame_rect();
        const kept = (temp.w === 0 || f.width >= temp.w - 8) &&
            (temp.h === 0 || f.height >= temp.h - 8);
        const hint = this.core.bsp.unpackSizeHint(win.get_min_size());
        const hw = hint[0] ? hint[1] : 0;
        const hh = hint[0] ? hint[2] : 0;
        const learnW = kept && temp.w > 0 && !(hw > 0) ? temp.w : 0;
        const learnH = kept && temp.h > 0 && !(hh > 0) ? temp.h : 0;
        {
            if (kept) {
                this.core.debugLog(`settle: kept floor ${temp.w}x${temp.h} for ${win.get_wm_class_instance() || '?'} id=${win.get_id()} ` +
                    `hint=${hw}x${hh} learned=${learnW}x${learnH}`);
            } else {
                this.core.debugLog(`settle: dropped temporary floor ${temp.w}x${temp.h} for ${win.get_wm_class_instance() || '?'} id=${win.get_id()} ` +
                    `frame=${Math.round(f.width)}x${Math.round(f.height)}`);
            }
        }
        if (learnW || learnH) this.setObservedMin(win, learnW, learnH);
        if (!kept) this.restoreSettleLayout(win, snap);
        this.core.layouts.retileWorkspace(ws);
        return true;
    }

    // Settle closed with no temporary floor: the hints count from here, so a
    // window that is off its slot gets one retile to take them into account.
    settleEnded(win, inSlot) {
        if (inSlot || !this.core._settings || !win) return;
        const ws = win.get_workspace();
        if (ws) this.core.layouts.retileWorkspace(ws);
    }

    releaseMinLimitedWindow(win) {
        if (!this.core._minLimitedWindows || !win) return;
        this.core._minLimitedWindows.delete(win);
        this.core._landingGivenUp.delete(win);
        this.core._landingRetries.delete(win);
        this.core._mismatchFrames.delete(win);
    }

    releaseMinLimitedWindows() {
        // Let windows auto-floated for the size minimum or a give-up landing
        // rejoin: their learned minimums now let the partition allocate a
        // fitting slot.
        if (!this.core._minLimitedWindows) return;
        const wins = new Set([
            ...this.core._minLimitedWindows,
            ...(this.core._landingGivenUp ?? []),
        ]);
        if (wins.size === 0) return;
        for (const win of wins)
            this.releaseMinLimitedWindow(win);
        this.core.debugLog(`min-limited: released ${wins.size} window(s)`);
    }

    retryLanding(win) {
        if (!this.core._landingRetries || !this.core._landingGivenUp || !this.core._settings || !win) return;
        if (!win.get_compositor_private()) {
            this.core.debugLog(`anim: landing retry skipped (window gone) id=${win.get_id()}`);
            return;
        }
        if (win.is_fullscreen() || this.mutterSized(win)) {
            this.clearLandingRetries(win);
            return;
        }
        // A freshly placed client can still be restoring its own geometry.
        // Retrying and floating it during that window ejects windows that
        // would have settled at a valid size. Defer the retry until the
        // settle window ends, then run one fresh retile.
        const settleUntil = win._plaidSettleUntil || 0;
        if (settleUntil > Date.now()) {
            if (!win._plaidSettleRetryId) {
                const delay = Math.max(50, settleUntil - Date.now() + 50);
                win._plaidSettleRetryId = this.core.signals.addTimeout(delay, () => {
                    win._plaidSettleRetryId = 0;
                    if (!this.core._settings || !this.core._windowWorkspaces?.has(win))
                        return GLib.SOURCE_REMOVE;
                    // finalizeSettleMin() retiles itself when it had a
                    // temporary floor to promote or drop.
                    if (!this.finalizeSettleMin(win)) {
                        const ws = win.get_workspace();
                        if (ws) this.core.layouts.retileWorkspace(ws);
                    }
                    return GLib.SOURCE_REMOVE;
                });
            }
            this.core.debugLog(`anim: landing deferred until settle end for id=${win.get_id()}`);
            return;
        }
        const n = (this.core._landingRetries.get(win) || 0) + 1;
        if (n > 3 || this.core.windows.isFixedSizeWindow(win)) {
            this.core._landingRetries.delete(win);
            this.core._landingGivenUp.add(win);
            if (this.core._mismatchFrames) this.core._mismatchFrames.delete(win);
            // Auto-float (tracked apart from the user's float toggle) so the
            // tiler stops fighting its minimum; released on the next layout
            // change (or float toggle) so it can rejoin once a slot fits.
            this.core._minLimitedWindows.add(win);
            // The window is floating now — clear the pending-warp state so a
            // masked window is never left invisible: _landingGivenUp makes
            // every future _verifyAnimationLanding return false, so the
            // success branch that clears _pendingWarp can never run again,
            // and the mask uniform stays at 0 (the whole output multiplied
            // by it — no content, no border) until a title/wm-class notify
            // or close. Mirror the backstop-reveal block.
            if (this.core._pendingWarp) this.core._pendingWarp.delete(win);
            this.core.windows.revealWindow(win);
            this.core.signals.scheduleBorders();
            const ws = win.get_workspace();
            const list = ws
                ? ws.list_windows().map(w =>
                    `${w.get_id()}:${w.get_wm_class_instance() || '?'}:min=${w.minimized}:` +
                    `${Math.round(w.get_frame_rect().width)}x${Math.round(w.get_frame_rect().height)}`).join(' | ')
                : 'no ws';
            this.core.debugLog(`anim: landing failed after retries for ${win.get_wm_class_instance() || '?'} id=${win.get_id()} minimized=${win.minimized} — floated (tiled set: ${list})`);
            if (ws) this.core.layouts.retileWorkspace(ws);
            return;
        }
        this.core._landingRetries.set(win, n);
        this.core.signals.addTimeout(200, () => {
            if (!this.core._settings) return GLib.SOURCE_REMOVE;
            if (this.core._landingGivenUp && this.core._landingGivenUp.has(win)) return GLib.SOURCE_REMOVE;
            // Window-liveness: _removeWindow prunes the given-up set on
            // close, so that guard no longer covers a window closed within
            // this 200ms window — touching a finalized window here
            // throws inside the source callback.
            if (!win.get_compositor_private()) return GLib.SOURCE_REMOVE;
            const ws = win.get_workspace();
            if (ws) {
                this.core.debugLog(`anim: landing retry ${n} for ${win.get_wm_class_instance() || '?'} id=${win.get_id()} minimized=${win.minimized}`);
                this.core.layouts.retileWorkspace(ws);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    animRetile(workspace, tiledWindows) {
        if (!this.core._settings || this.core._shuttingDown) {
            this.core._animating = false;
            return;
        }
        if (this.core._animating) {
            // Stall watchdog: the in-flight animation's completion signal
            // can be missed (interrupted transitions, destroyed windows).
            // If it has not completed within a generous budget, force-finish
            // so queued retiles keep running instead of wedging forever.
            if (this.core._animStartedAt && Date.now() - this.core._animStartedAt > 800) {
                // Teardown the in-flight animation BEFORE starting a new
                // one: the watchdog previously just cleared _animating and
                // drained the queue, leaving the 16ms tick alive — the new
                // animation then overwrote _animTickId without removing the
                // old source, so BOTH ticks ran concurrently on the same
                // _animStates (double dec(), spurious landing verifies,
                // one leaked GLib source per occurrence; live at
                // slow-down-factor 8 where 800ms animations sit exactly on
                // the watchdog budget).
                if (this.core._animTickId) {
                    this.core.signals.removeSource(this.core._animTickId);
                    this.core._animTickId = 0;
                }
                this.core._animStates = null;
                this.core._animTargets = null;
                this.core._animWindows = null;
                this.core._animating = false;
                const pending = [...this.core._queuedAnimWorkspaces];
                this.core._queuedAnimWorkspaces.clear();
                this.core.debugLog(`anim: watchdog drained stalled queue (${pending.length})`);
                for (const ws of pending) this.core.signals.scheduleRetile(ws);
            } else {
                this.core._queuedAnimWorkspaces.add(workspace);
                this.core.debugLog(`anim: retile queued while animating (queue=${this.core._queuedAnimWorkspaces.size})`);
                return;
            }
        }
        this.core._animStartedAt = Date.now();

        this.core._animTargets = new Map();

        const layoutGroups = this.core.monitors.tiledMonitors();
        const activeWs = global.workspace_manager.get_active_workspace();
        const allGroupWins = new Set();
        for (const mon of layoutGroups) {
            if (this.core.monitors.fixedModeFor(mon) && workspace !== activeWs)
                continue;
            const groupWins = this.core.monitors.getWindowsForGroup(workspace, mon)
                .filter(w => !this.core.windows.isFloating(w));
            if (groupWins.length === 0) continue;
            if (!this.core.geometry.isValidWorkArea(workspace.get_work_area_for_monitor(mon)))
                continue;
            for (const w of groupWins) allGroupWins.add(w);
            const layout = this.core.windows.getWorkspaceLayout(workspace, mon);
            if (layout === 'floating') {
                // GNOME owns floating placement; the fade-in choreography just
                // anchors at the window's current (GNOME-placed) position.
                for (const win of groupWins) {
                    if (!this.core._newWindowSet.has(win)) continue;
                    const f = win.get_frame_rect();
                    if (f.width > 0 && f.height > 0)
                        this.core._animTargets.set(win, { x: f.x, y: f.y, w: f.width, h: f.height });
                }
            } else if (layout === 'dwindle') {
                this.core.layouts.retileDwindle(workspace, groupWins, mon);
            } else if (layout === 'centered-master-stack') {
                this.core.layouts.retileCenteredMasterStack(workspace, groupWins, null, mon);
            } else {
                this.core.layouts.retileMasterStack(workspace, groupWins, null, mon);
            }
        }

        if (this.core._animTargets.size === 0) {
            this.core.debugLog('anim: no targets (bail)');
            this.core._animTargets = null;
            this.core._animWindows = null;
            for (const win of allGroupWins) this.core._newWindowSet.delete(win);
            this.core.signals.scheduleBorders();
            return;
        }

        this.core._animating = true;
        const animTime = this.getAnimationTime();
        const duration = animTime * 1000;

        const states = [];
        for (const [win, target] of this.core._animTargets) {
            if (!win || win.is_fullscreen() || !win.get_workspace()) continue;
            const frame = win.get_frame_rect();
            const actor = win.get_compositor_private();
            const isNew = this.core._newWindowSet.has(win);
            this.core.debugLog(`anim: start ws=${this.core.geometry.wsIndex(workspace)} win=${win.get_wm_class_instance() || '?'} new=${isNew} ` +
                `target=(${Math.round(target.x)},${Math.round(target.y)},${Math.round(target.w)},${Math.round(target.h)})`);
            states.push({ win, actor, isNew, startX: frame.x, startY: frame.y, startW: frame.width, startH: frame.height, targetX: target.x, targetY: target.y, targetW: target.w, targetH: target.h });
        }
        this.core._animTargets = null;
        this.core._animWindows = new Set(states.map(s => s.win));

        let remaining = states.length;
        if (remaining === 0) { this.core._animating = false; this.core._animWindows = null; return; }

        const dec = () => {
            if (!this.core._newWindowSet) return;
            remaining--;
            if (remaining <= 0) {
                this.core._animating = false;
                this.core._animWindows = null;
                this.core.debugLog(`anim: done ws=${this.core.geometry.wsIndex(workspace)} queued=${this.core._queuedAnimWorkspaces.size}`);
                for (const w of allGroupWins) this.core._newWindowSet.delete(w);
                this.core._animStates = null;
                this.core.persistence.scheduleSaveLayouts();
                this.core.signals.scheduleBorders();
                if (this.core._queuedAnimWorkspaces.size > 0) {
                    const pending = [...this.core._queuedAnimWorkspaces];
                    this.core._queuedAnimWorkspaces.clear();
                    for (const ws of pending) this.core.signals.scheduleRetile(ws);
                }
            }
        };

        const newStates = states.filter(s => s.isNew);
        const existingStates = states.filter(s => !s.isNew);

        // New windows: init opacity and animate later
        for (const s of newStates) {
            if (s.actor) {
                s.actor.remove_all_transitions();
                s.actor.set_opacity(0);
                // No show() here — a new window hidden via actor.visible=false
                // must stay invisible until the placement reveals it at its
                // slot.
            }
        }

        if (existingStates.length > 0) {
            this.core._animStates = existingStates;
            this.core._animStartTime = Date.now();
            this.core._animTickId = this.core.signals.addTimeout(16, () => {
                if (!this.core._settings) { this.core._animTickId = 0; return GLib.SOURCE_REMOVE; }
                if (!this.core._animStates) { this.core._animTickId = 0; this.core._animating = false; return GLib.SOURCE_REMOVE; }
                const elapsed = Date.now() - this.core._animStartTime;
                const t = Math.min(elapsed / duration, 1);
                const e = 1 - Math.pow(1 - t, 3);
                for (const s of this.core._animStates) {
                    if (!s.win.get_compositor_private()) continue;
                    const x = s.startX + (s.targetX - s.startX) * e;
                    const y = s.startY + (s.targetY - s.startY) * e;
                    const w = s.startW + (s.targetW - s.startW) * e;
                    const h = s.startH + (s.targetH - s.startH) * e;
                    { s.win.move_resize_frame(true, Math.round(x), Math.round(y), Math.round(w), Math.round(h)); }
                }
                if (t >= 1) {
                    this.core._animTickId = 0;
                    this.core._animStates = null;
                    for (const s of existingStates) {
                        if (!s.win.get_compositor_private()) { dec(); continue; }
                        { s.win.move_resize_frame(true, s.targetX, s.targetY, s.targetW, s.targetH); }
                        this.verifyAnimationLanding(s, 'tiled');
                        dec();
                    }
                    // Now fade in new windows (placement + fade handled deferred)
                    for (const s of newStates) {
                        if (s.actor) {
                            this.deferNewWindowPlacement(s, duration, dec);
                        } else {
                            dec();
                        }
                    }
                    return GLib.SOURCE_REMOVE;
                }
                return GLib.SOURCE_CONTINUE;
            });
        } else {
            // Only new windows — fade them in after the deferred placement
            for (const s of newStates) {
                if (s.actor) {
                    this.deferNewWindowPlacement(s, duration, dec);
                } else {
                    dec();
                }
            }
        }
    }

    animFloat(win, x, y, w, h) {
        const animTime = this.getAnimationTime();
        if (animTime <= 0) {
            this.core.windows.moveWindow(win, x, y, w, h);
            return;
        }
        const actor = win.get_compositor_private();
        if (!actor) {
            this.core.windows.moveWindow(win, x, y, w, h);
            return;
        }
        const frame = win.get_frame_rect();
        { win.move_resize_frame(true, x, y, w, h); }
        actor.remove_all_transitions();
        actor.set_translation(0, 0, 0);
        actor.set_scale(1, 1);
        const scaleX = frame.width > 0 ? frame.width / w : 1;
        const scaleY = frame.height > 0 ? frame.height / h : 1;
        actor.set_pivot_point(0, 0);
        actor.set_translation(frame.x - x, frame.y - y, 0);
        actor.set_scale(scaleX, scaleY);
        actor.show();
        const props = { duration: animTime * 1000, mode: Clutter.AnimationMode.EASE_OUT_CUBIC };
        props.translation_x = 0;
        props.translation_y = 0;
        if (Math.abs(scaleX - 1) > 0.01 || Math.abs(scaleY - 1) > 0.01) {
            props.scale_x = 1;
            props.scale_y = 1;
        }
        // Mark Plaid's own resize animation so the blur suppression does not
        // mistake this deliberate scale for an external fly-in (which would
        // flash the blur off while growing a window).
        win._plaidFloatAnim = true;
        props.onStopped = () => { win._plaidFloatAnim = false; };
        actor.ease(props);
    }

    destroy() {
        this.cancelAnimation();
        this.core._animating = false;
        if (this.core._windowWorkspaces) {
            for (const win of this.core._windowWorkspaces.keys()) {
                if (win._plaidSettlePollId) {
                    this.core.signals.removeSource(win._plaidSettlePollId);
                    win._plaidSettlePollId = 0;
                }
            }
        }
    }
}
