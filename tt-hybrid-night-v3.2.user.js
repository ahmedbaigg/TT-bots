// ==UserScript==
// @name         TankTrouble Hybrid Night v3 (Physics Planner + Bank Shots + Death Learning)
// @namespace    tt-hybrid-night-v3
// @version      3.2
// @description  New brain: self-calibrates TankTrouble physics, plans 1s ahead against bouncing bullets, aims bank shots, learns from every death. Close-range bursts+zigzag+force-close. Unstick: reverse (S) when pinned on walls.
// @match        *://*/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
  HOW THIS BOT THINKS (v3)
  ------------------------
  1. CALIBRATE  : measures your tank's real forward speed, reverse speed, turn rate and the
                  bullet speed from live game motion (no guessed numbers).
  2. PREDICT    : every bullet is simulated forward with wall bounces (own bullets included).
  3. THINK      : tries ~400 key-combo plans (W/A/S/D combinations, 3 stages deep) over the next
                  1.0 s with the calibrated physics (wall sliding included) and keeps the safest,
                  most useful one.  The green line on the overlay is the plan it picked.
  4. AIM        : scans every angle, bounces shots off walls, and only fires when the real bullet
                  path (with bounces) will hit the enemy and will NOT come back and hit you.
  5. LEARN      : on every death it works out WHY (own bullet / model error / ambush / trapped)
                  and changes its own settings + a situation->action policy table.  Saved in
                  localStorage so it keeps improving between games.

  Console API:  __ttBot3.getStats()  __ttBot3.setAggression(0.5..1.6)  __ttBot3.resetBrain()
                __ttBot3.setMyId("123")  __ttBot3.getIds()
  Click the top badge = bot on/off.  Click the second badge = learning on/off.
*/

(function () {
  "use strict";
  if (window.__ttHybridNightV3) return;
  window.__ttHybridNightV3 = true;

  const STORAGE_KEY = "tt_hybrid_night_v3_brain";

  // ---------------------------------------------------------------- config
  const CFG = {
    enabled: true,
    learning: true,
    showOverlay: true,
    forceMyId: "",
    ignoreIds: "",

    // geometry (world units, multiplied by wall-group scale at runtime)
    tankRadius: 21,
    bulletRadius: 6.5,
    wallThickness: 18,
    wallClear: 20,       // clearance used for path-finding
    collidePad: 17,      // tank-vs-wall collision pad used in simulation
    wallComfort: 36,     // soft "stay away from walls" distance
    dodgeRadius: 430,    // bullets farther than this are ignored

    // planner
    horizon: 1.0,
    planDt: 0.04,
    tickMs: 20,
    minHoldMs: 55,
    emergencyHoldMs: 25,
    switchBonus: 10,
    keepDist: 230,
    aggression: 1.15,

    // shooting
    fireKey: "Q",
    fireKeyCode: 81,
    fireCooldownMs: 130,
    maxMyBullets: 5,
    maxFlightSec: 1.7,
    aimScanDeg: 2.5,
    aimRecomputeMs: 90,

    // close-range combat (burst + zigzag + force-close). Dodging path is unchanged.
    closeDist: 190,        // "closer" — start 3-shot bursts + zigzag pressure
    superCloseDist: 110,   // "super closer" — 2-shot bursts + hard force-close
    burstGapMs: 95,        // gap between shots inside a burst (not a spam stream)
    burstCooldownMs: 420,  // wait after a full burst before starting another
    closeFireCooldownMs: 70,
    zigzagHoldMs: 140,     // how long to hold each WA/WD leg while zig-zagging

    // pathing / unstick
    pathRecomputeMs: 180,
    waypointReach: 24,
    stuckCheckMs: 140,     // check sooner so wall-pins don't linger
    stuckMinMove: 3,       // smaller movement still counts as "not stuck"
    unstickMs: 260,        // hold reverse/turn long enough to clear the wall
    unstickReverseMs: 180  // pure reverse (S) phase when nose is in a wall
  };

  // Physics: seeds only. They are overwritten by live measurements within a few seconds.
  const PHY = {
    fwd: 135, back: 101, turn: 3.25, bullet: 280,
    fMeas: false, bMeas: false, tMeas: false, sMeas: false
  };

  // Every real key combination a player can hold (turning keeps the same rate in TankTrouble).
  const ACTS = [
    { n: "idle", keys: [],          m: 0,  t: 0 },
    { n: "W",    keys: ["W"],       m: 1,  t: 0 },
    { n: "WA",   keys: ["W", "A"],  m: 1,  t: -1 },
    { n: "WD",   keys: ["W", "D"],  m: 1,  t: 1 },
    { n: "S",    keys: ["S"],       m: -1, t: 0 },
    { n: "SA",   keys: ["S", "A"],  m: -1, t: -1 },
    { n: "SD",   keys: ["S", "D"],  m: -1, t: 1 },
    { n: "A",    keys: ["A"],       m: 0,  t: -1 },
    { n: "D",    keys: ["D"],       m: 0,  t: 1 }
  ];
  const ACT = {};
  ACTS.forEach((a, i) => { a.i = i; ACT[a.n] = a; });

  // ---------------------------------------------------------------- brain (learning memory)
  const DEF = { safety: 8, caution: 1, exposure: 1, selfMargin: 8, lead: 0.85, bounces: 3 };
  const brain = {
    policy: {},
    safety: DEF.safety,
    caution: DEF.caution,
    exposure: DEF.exposure,
    selfMargin: DEF.selfMargin,
    lead: DEF.lead,
    bounces: DEF.bounces,
    deaths: 0,
    closeCalls: 0,
    causes: { self_kill: 0, model_error: 0, ambush: 0, trapped: 0 },
    lastSave: 0,
    lastRelax: 0
  };

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  function normAngle(a) {
    while (a > Math.PI) a -= 2 * Math.PI;
    while (a < -Math.PI) a += 2 * Math.PI;
    return a;
  }

  function loadBrain() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const p = JSON.parse(raw);
      if (!p || typeof p !== "object") return;
      if (p.policy && typeof p.policy === "object") {
        for (const k in p.policy) {
          const arr = p.policy[k];
          if (Array.isArray(arr) && arr.length === ACTS.length) {
            brain.policy[k] = arr.map(v => clamp(Number(v) || 0, -40, 40));
          }
        }
      }
      const num = (key, lo, hi) => {
        if (typeof p[key] === "number" && isFinite(p[key])) brain[key] = clamp(p[key], lo, hi);
      };
      num("safety", 4, 22);
      num("caution", 1, 2.4);
      num("exposure", 1, 2.5);
      num("selfMargin", 4, 24);
      num("lead", 0.3, 1.3);
      num("bounces", 1, 3);
      num("deaths", 0, 1e9);
      num("closeCalls", 0, 1e9);
      if (p.causes) for (const k in brain.causes) brain.causes[k] = Number(p.causes[k]) || 0;
    } catch (e) {}
  }

  function saveBrain(force) {
    if (!CFG.learning) return;
    const now = performance.now();
    if (!force && now - brain.lastSave < 4000) return;
    brain.lastSave = now;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        policy: brain.policy, safety: brain.safety, caution: brain.caution,
        exposure: brain.exposure, selfMargin: brain.selfMargin, lead: brain.lead,
        bounces: brain.bounces, deaths: brain.deaths, closeCalls: brain.closeCalls,
        causes: brain.causes
      }));
    } catch (e) {}
  }

  function polArr(key) {
    let a = brain.policy[key];
    if (!a) a = brain.policy[key] = new Array(ACTS.length).fill(0);
    return a;
  }
  function addPol(key, idx, delta) {
    if (!CFG.learning || !key) return;
    const a = polArr(key);
    a[idx] = clamp(a[idx] * 0.995 + delta, -40, 40);
  }

  loadBrain();

  // ---------------------------------------------------------------- UI badges
  const badge = document.createElement("div");
  badge.style.cssText =
    "position:fixed;top:10px;right:10px;z-index:999999;background:#090d16;color:#38bdf8;" +
    "font:12px monospace;padding:6px 10px;border:1px solid #1e293b;border-radius:6px;cursor:pointer;";
  badge.textContent = "Hybrid Night v3: ON";
  document.body.appendChild(badge);

  const badge2 = document.createElement("div");
  badge2.style.cssText =
    "position:fixed;top:42px;right:10px;z-index:999999;background:#090d16;color:#4ade80;" +
    "font:12px monospace;padding:4px 10px;border:1px solid #1e293b;border-radius:6px;cursor:pointer;";
  badge2.textContent = "Learning: ON";
  document.body.appendChild(badge2);

  badge2.addEventListener("click", () => {
    CFG.learning = !CFG.learning;
    badge2.textContent = "Learning: " + (CFG.learning ? "ON" : "OFF");
    badge2.style.color = CFG.learning ? "#4ade80" : "#f43f5e";
  });

  // ---------------------------------------------------------------- overlay (kept from v2.2, extended)
  let overlayCanvas = null;
  let overlayCtx = null;

  function ensureOverlay() {
    if (!CFG.showOverlay) {
      if (overlayCanvas && overlayCanvas.parentNode) overlayCanvas.parentNode.removeChild(overlayCanvas);
      overlayCanvas = null; overlayCtx = null;
      return null;
    }
    const gameCanvas = document.querySelector("canvas");
    if (!gameCanvas) return null;
    const rect = gameCanvas.getBoundingClientRect();
    if (!overlayCanvas) {
      overlayCanvas = document.createElement("canvas");
      overlayCanvas.style.cssText = "position:fixed;pointer-events:none;z-index:999998;";
      document.body.appendChild(overlayCanvas);
      overlayCtx = overlayCanvas.getContext("2d");
    }
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (overlayCanvas.width !== w || overlayCanvas.height !== h) {
      overlayCanvas.width = w;
      overlayCanvas.height = h;
    }
    overlayCanvas.style.left = rect.left + "px";
    overlayCanvas.style.top = rect.top + "px";
    overlayCanvas.style.width = w + "px";
    overlayCanvas.style.height = h + "px";
    return { ctx: overlayCtx, gameCanvas, rect };
  }

  function toCanvasPoint(pt, game, gameCanvas, rect) {
    if (!pt) return null;
    let sx = pt.x, sy = pt.y;
    const st = game && game.stage && game.stage.worldTransform;
    if (st) {
      sx = st.a * pt.x + st.c * pt.y + st.tx;
      sy = st.b * pt.x + st.d * pt.y + st.ty;
    }
    const baseW = (game && game.width) || gameCanvas.width || rect.width || 1;
    const baseH = (game && game.height) || gameCanvas.height || rect.height || 1;
    const scaleX = rect.width / baseW;
    const scaleY = rect.height / baseH;
    return { x: sx * scaleX, y: sy * scaleY, scaleAvg: (scaleX + scaleY) * 0.5 };
  }

  function drawLine(ctx, pts, game, gameCanvas, rect, color, width) {
    if (!pts || pts.length < 2) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < pts.length; i++) {
      const p = toCanvasPoint(pts[i], game, gameCanvas, rect);
      if (!p) continue;
      if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
  }

  function renderOverlay(game, v) {
    const ov = ensureOverlay();
    if (!ov || !v || !v.me) return;
    const { ctx, gameCanvas, rect } = ov;
    ctx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    const me = toCanvasPoint(v.me, game, gameCanvas, rect);
    if (!me) return;
    const sc = me.scaleAvg;

    ctx.save();
    // dodge radius
    ctx.strokeStyle = "rgba(56,189,248,0.45)";
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(me.x, me.y, Math.max(14, CFG.dodgeRadius * GSW * sc), 0, Math.PI * 2); ctx.stroke();
    // hit radius (what the bot treats as "dead")
    ctx.strokeStyle = "rgba(244,63,94,0.8)";
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(me.x, me.y, Math.max(8, v.hitR * sc), 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = "#38bdf8";
    ctx.beginPath(); ctx.arc(me.x, me.y, 4.5, 0, Math.PI * 2); ctx.fill();

    drawLine(ctx, [v.me].concat(v.path || []), game, gameCanvas, rect, "#818cf8", 2);          // maze path
    drawLine(ctx, v.plan, game, gameCanvas, rect, "rgba(74,222,128,0.95)", 3);                   // chosen plan
    drawLine(ctx, v.aimPts, game, gameCanvas, rect, v.canFire ? "rgba(244,63,94,0.95)" : "rgba(251,146,60,0.8)", 1.8); // shot trace

    if (v.wp) {
      const p = toCanvasPoint(v.wp, game, gameCanvas, rect);
      if (p) { ctx.fillStyle = "#facc15"; ctx.beginPath(); ctx.arc(p.x, p.y, 5, 0, Math.PI * 2); ctx.fill(); }
    }
    for (const e of v.enemies || []) {
      const p = toCanvasPoint(e, game, gameCanvas, rect);
      if (!p) continue;
      ctx.strokeStyle = "rgba(251,146,60,0.9)";
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(p.x, p.y, 12 * sc, 0, Math.PI * 2); ctx.stroke();
    }
    for (const b of v.bullets || []) {
      const p = toCanvasPoint(b, game, gameCanvas, rect);
      if (!p) continue;
      ctx.fillStyle = b.mine ? "rgba(74,222,128,0.9)" : "rgba(244,63,94,0.9)";
      ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(4.5, CFG.bulletRadius * sc), 0, Math.PI * 2); ctx.fill();
      if (b.pred) drawLine(ctx, b.pred, game, gameCanvas, rect, "rgba(244,63,94,0.35)", 1.2);
    }
    if (v.label) {
      ctx.fillStyle = "#38bdf8";
      ctx.font = "11px monospace";
      ctx.fillText(v.label, me.x + 12, me.y - 12);
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------- keyboard plumbing
  const MOVE_KEYS = new Set([87, 65, 83, 68, 69, 70, 37, 38, 39, 40]);
  const held = new Set();
  const keysDown = new Set();
  let lastKeyEvt = 0, manualPauseUntil = 0, lastSwitch = 0, heldSince = 0;
  let curAct = ACT.idle, actSince = 0;
  let lastFireAt = 0;

  // close-range burst + zigzag state (does not touch dodging)
  const burst = {
    active: false,
    left: 0,
    nextShotAt: 0,
    doneAt: 0,
    mode: null          // "close3" | "super2"
  };
  const zig = {
    side: 1,            // +1 = WD, -1 = WA
    until: 0
  };

  function dispatchKeyEvent(type, k, code) {
    const ev = new KeyboardEvent(type, {
      key: k.toLowerCase(), code: "Key" + k, keyCode: code, which: code,
      bubbles: true, cancelable: true
    });
    window.dispatchEvent(ev);
    document.dispatchEvent(ev);
    const canvas = document.querySelector("canvas");
    if (canvas) canvas.dispatchEvent(ev);
  }
  function sendKey(k, down) {
    const map = { W: 87, A: 65, S: 83, D: 68 };
    if (map[k]) dispatchKeyEvent(down ? "keydown" : "keyup", k, map[k]);
  }
  function fireQ() {
    dispatchKeyEvent("keydown", CFG.fireKey, CFG.fireKeyCode);
    setTimeout(() => { try { dispatchKeyEvent("keyup", CFG.fireKey, CFG.fireKeyCode); } catch (e) {} }, 20);
  }
  function applyKeys(keys, now) {
    if (now - lastSwitch < 15) return;
    let ch = false;
    for (const k of ["W", "A", "S", "D"]) {
      const want = keys.has(k), have = held.has(k);
      if (want !== have) {
        if (want) held.add(k); else held.delete(k);
        sendKey(k, want);
        ch = true;
      }
    }
    if (ch) { lastSwitch = now; heldSince = now; }
  }
  function releaseAll() {
    for (const k of [...held]) { held.delete(k); sendKey(k, false); }
    curAct = ACT.idle;
    actSince = 0;
  }

  badge.addEventListener("click", () => {
    CFG.enabled = !CFG.enabled;
    badge.style.color = CFG.enabled ? "#38bdf8" : "#f43f5e";
    if (!CFG.enabled) { releaseAll(); badge.textContent = "Hybrid Night v3: OFF"; }
    else badge.textContent = "Hybrid Night v3: ON";
  });

  window.addEventListener("keydown", (e) => {
    if (!e || !MOVE_KEYS.has(e.keyCode)) return;
    keysDown.add(e.keyCode);
    lastKeyEvt = performance.now();
    const mapCode = { 87: "W", 65: "A", 83: "S", 68: "D" }[e.keyCode];
    if (e.isTrusted && (!mapCode || !held.has(mapCode))) manualPauseUntil = performance.now() + 80;
  }, true);
  window.addEventListener("keyup", (e) => {
    if (e && keysDown.delete(e.keyCode)) lastKeyEvt = performance.now();
  }, true);
  window.addEventListener("blur", () => { keysDown.clear(); releaseAll(); });

  // ---------------------------------------------------------------- game object helpers (from v2.2)
  const idOf = (t) => {
    if (!t) return null;
    const v = (t.data && t.data.playerId != null) ? t.data.playerId : t.playerId;
    return v == null ? null : String(v);
  };
  const parseIds = (s) => new Set(String(s || "").split(/[\s,;]+/).filter(Boolean));
  const gscale = (obj) => {
    const wt = obj && obj.worldTransform;
    return wt ? (Math.hypot(Number(wt.a) || 0, Number(wt.b) || 0) || 1) : 1;
  };
  const stagePos = sp => ({ x: sp.worldTransform.tx, y: sp.worldTransform.ty });

  const findGame = () => {
    const PIXI = window.PIXI;
    if (!PIXI || !PIXI.instances) return null;
    const list = PIXI.instances
      .map(r => r && r.game)
      .filter(g => g && g.state && typeof g.state.getCurrentState === "function");
    list.sort((a, b) => (b.width * b.height) - (a.width * a.height));
    return list[0] || null;
  };

  function getWallBoxesClean(wg) {
    const boxes = [];
    if (!wg || !Array.isArray(wg.children)) return boxes;
    for (const sp of wg.children) {
      if (!sp || sp._isOverlay || sp.visible === false) continue;
      const wt = sp.worldTransform;
      if (!wt) continue;
      const fr = sp.texture && sp.texture.frame;
      let bw = fr ? Number(fr.width) || 0 : 0;
      let bh = fr ? Number(fr.height) || 0 : 0;
      if (!bw || !bh) {
        const sx = Math.abs(sp.scale ? Number(sp.scale.x) || 1 : 1) || 1;
        const sy = Math.abs(sp.scale ? Number(sp.scale.y) || 1 : 1) || 1;
        bw = Math.abs(Number(sp.width) || 0) / sx;
        bh = Math.abs(Number(sp.height) || 0) / sy;
      }
      if (!bw || !bh) continue;
      const ax = sp.anchor ? Number(sp.anchor.x) || 0 : 0;
      const ay = sp.anchor ? Number(sp.anchor.y) || 0 : 0;
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      for (const px of [-ax * bw, (1 - ax) * bw]) {
        for (const py of [-ay * bh, (1 - ay) * bh]) {
          const X = wt.a * px + wt.c * py + wt.tx;
          const Y = wt.b * px + wt.d * py + wt.ty;
          if (X < x1) x1 = X; if (X > x2) x2 = X;
          if (Y < y1) y1 = Y; if (Y > y2) y2 = Y;
        }
      }
      if (isFinite(x1) && isFinite(y1) && isFinite(x2) && isFinite(y2)) boxes.push({ x1, y1, x2, y2 });
    }
    return boxes;
  }

  function getMazeWallBoxes(S, gs) {
    const raw = getWallBoxesClean(S && S.mazeWallGroup);
    const T = CFG.wallThickness * gs;
    return raw.map(b => {
      const w = b.x2 - b.x1, h = b.y2 - b.y1, wide = w >= h;
      const thin = wide ? h : w;
      const et = T > 0 ? Math.max(0, (thin - T) / 2) : 0;
      const ex = wide ? 0 : et;
      const ey = wide ? et : 0;
      return { x1: b.x1 + ex, y1: b.y1 + ey, x2: b.x2 - ex, y2: b.y2 - ey };
    });
  }

  // ---------------------------------------------------------------- spatial grid for walls (fast lookups)
  let GSW = 1;
  const EMPTY = [];
  const GRID_PAD = 64;
  let G = { cell: 64, map: new Map(), boxes: [], minX: 0, maxX: 0, minY: 0, maxY: 0 };

  function gridKey(cx, cy) { return (cx + 4000) * 10000 + (cy + 4000); }

  function buildGrid(boxes) {
    const cell = 64;
    const map = new Map();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const b of boxes) {
      if (b.x1 < minX) minX = b.x1; if (b.x2 > maxX) maxX = b.x2;
      if (b.y1 < minY) minY = b.y1; if (b.y2 > maxY) maxY = b.y2;
      const cx1 = Math.floor((b.x1 - GRID_PAD) / cell), cx2 = Math.floor((b.x2 + GRID_PAD) / cell);
      const cy1 = Math.floor((b.y1 - GRID_PAD) / cell), cy2 = Math.floor((b.y2 + GRID_PAD) / cell);
      for (let cx = cx1; cx <= cx2; cx++) {
        for (let cy = cy1; cy <= cy2; cy++) {
          const k = gridKey(cx, cy);
          let l = map.get(k);
          if (!l) { l = []; map.set(k, l); }
          l.push(b);
        }
      }
    }
    if (!boxes.length) { minX = minY = 0; maxX = maxY = 0; }
    G = { cell, map, boxes, minX, maxX, minY, maxY };
  }

  function cellBoxes(x, y) {
    return G.map.get(gridKey(Math.floor(x / G.cell), Math.floor(y / G.cell))) || EMPTY;
  }
  function hitsWall(x, y, pad) {
    const l = cellBoxes(x, y);
    for (let i = 0; i < l.length; i++) {
      const b = l[i];
      if (x > b.x1 - pad && x < b.x2 + pad && y > b.y1 - pad && y < b.y2 + pad) return true;
    }
    return false;
  }
  function wallDist(x, y) {
    const l = cellBoxes(x, y);
    let best = GRID_PAD;
    for (let i = 0; i < l.length; i++) {
      const b = l[i];
      const dx = x < b.x1 ? b.x1 - x : (x > b.x2 ? x - b.x2 : 0);
      const dy = y < b.y1 ? b.y1 - y : (y > b.y2 ? y - b.y2 : 0);
      const d = (dx === 0 && dy === 0) ? 0 : Math.hypot(dx, dy);
      if (d < best) best = d;
    }
    return best;
  }
  function segClear(x1, y1, x2, y2, pad) {
    const dist = Math.hypot(x2 - x1, y2 - y1);
    const steps = Math.max(2, Math.ceil(dist / 12));
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      if (hitsWall(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, pad)) return false;
    }
    return true;
  }
  function segDist(px, py, x1, y1, x2, y2) {
    const vx = x2 - x1, vy = y2 - y1;
    const l2 = vx * vx + vy * vy;
    if (l2 <= 1e-6) return Math.hypot(px - x1, py - y1);
    let t = ((px - x1) * vx + (py - y1) * vy) / l2;
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    return Math.hypot(px - (x1 + t * vx), py - (y1 + t * vy));
  }

  // tank body vs walls (5 sample points, same idea as v2.2 but smaller pad so it can still turn near walls)
  function tankBlocked(x, y, r) {
    const R = CFG.tankRadius * GSW * 0.8;
    const pad = CFG.collidePad * GSW;
    const fx = Math.sin(r), fy = -Math.cos(r);
    const rx = Math.cos(r), ry = Math.sin(r);
    if (hitsWall(x, y, pad)) return true;
    const p2 = pad * 0.6;
    return (
      hitsWall(x + fx * R, y + fy * R, p2) ||
      hitsWall(x - fx * R, y - fy * R, p2) ||
      hitsWall(x + rx * R, y + ry * R, p2) ||
      hitsWall(x - rx * R, y - ry * R, p2)
    );
  }

  // one bullet step with wall bounce (sub-stepped so it never tunnels)
  function bounceStep(b, dt) {
    const sp = Math.hypot(b.vx, b.vy);
    const n = Math.max(1, Math.ceil(sp * dt / 5));
    const h = dt / n;
    let x = b.x, y = b.y, vx = b.vx, vy = b.vy;
    for (let i = 0; i < n; i++) {
      x += vx * h; y += vy * h;
      const l = cellBoxes(x, y);
      for (let k = 0; k < l.length; k++) {
        const bx = l[k];
        if (x > bx.x1 && x < bx.x2 && y > bx.y1 && y < bx.y2) {
          const dL = x - bx.x1, dR = bx.x2 - x, dT = y - bx.y1, dB = bx.y2 - y;
          const m = Math.min(dL, dR, dT, dB);
          if (m === dL || m === dR) { vx = -vx; x = m === dL ? bx.x1 - 1.5 : bx.x2 + 1.5; }
          else { vy = -vy; y = m === dT ? bx.y1 - 1.5 : bx.y2 + 1.5; }
          break;
        }
      }
    }
    return { x, y, vx, vy };
  }

  function buildTraj(bullets, H, dt) {
    const traj = [];
    let cur = bullets.map(b => ({ x: b.x, y: b.y, vx: b.vx, vy: b.vy }));
    traj.push(cur.map(b => ({ x: b.x, y: b.y })));
    for (let s = 1; s <= H; s++) {
      cur = cur.map(b => bounceStep(b, dt));
      traj.push(cur.map(b => ({ x: b.x, y: b.y })));
    }
    return traj;
  }

  // ---------------------------------------------------------------- physics calibration
  const CAL = { prev: null };
  const keySig = () => Array.from(held).sort().join("");

  function calibrate(now, c0, rot) {
    const p = CAL.prev;
    CAL.prev = { x: c0.x, y: c0.y, r: rot, t: now, sig: keySig() };
    if (!p) return;
    const dt = (now - p.t) / 1000;
    if (dt < 0.008 || dt > 0.12) return;
    if (p.sig !== keySig() || now - heldSince < 140) return;

    const W = held.has("W"), S = held.has("S"), A = held.has("A"), D = held.has("D");
    const dx = c0.x - p.x, dy = c0.y - p.y;
    const dist = Math.hypot(dx, dy);
    const along = dx * Math.sin(rot) + dy * -Math.cos(rot);
    const speed = dist / dt;
    const dr = normAngle(rot - p.r) / dt;

    if (W && !S && along > 0) {
      if (speed > 25 && (!PHY.fMeas || (speed > PHY.fwd * 0.6 && speed < PHY.fwd * 1.5))) {
        PHY.fwd = PHY.fMeas ? PHY.fwd * 0.93 + speed * 0.07 : speed;
        PHY.fMeas = true;
        if (!PHY.bMeas) PHY.back = PHY.fwd * 0.75;
      }
    } else if (S && !W && along < 0) {
      if (speed > 20 && (!PHY.bMeas || (speed > PHY.back * 0.6 && speed < PHY.back * 1.5))) {
        PHY.back = PHY.bMeas ? PHY.back * 0.93 + speed * 0.07 : speed;
        PHY.bMeas = true;
      }
    }
    if (A !== D && !(W && S)) {
      const rate = Math.abs(dr);
      const okSign = A ? dr < 0 : dr > 0;
      if (okSign && rate > 0.4 && (!PHY.tMeas || (rate > PHY.turn * 0.6 && rate < PHY.turn * 1.6))) {
        PHY.turn = PHY.tMeas ? PHY.turn * 0.93 + rate * 0.07 : rate;
        PHY.tMeas = true;
      }
    }
  }

  // ---------------------------------------------------------------- tank / bullet tracking
  const BT = new Map();      // bullet sprite -> record
  let lastFireInfo = null;   // for tagging my own bullets
  let ctxBucket = null, ctxA1 = 0;

  function detectEnemies(aliveTanks, myId, c0, now) {
    const list = [];
    for (const t of aliveTanks) {
      if (idOf(t) === myId) continue;
      const p = stagePos(t);
      let r = t.__tt3;
      if (!r) r = t.__tt3 = { x: p.x, y: p.y, t: now, vx: 0, vy: 0 };
      else {
        const dt = (now - r.t) / 1000;
        if (dt > 0.004 && dt < 0.3) {
          r.vx = r.vx * 0.7 + ((p.x - r.x) / dt) * 0.3;
          r.vy = r.vy * 0.7 + ((p.y - r.y) / dt) * 0.3;
          const sp = Math.hypot(r.vx, r.vy), cap = PHY.fwd * 1.3;
          if (sp > cap) { r.vx *= cap / sp; r.vy *= cap / sp; }
        }
        r.x = p.x; r.y = p.y; r.t = now;
      }
      list.push({ x: p.x, y: p.y, vx: r.vx, vy: r.vy, rot: t.rotation || 0, d: Math.hypot(p.x - c0.x, p.y - c0.y) });
    }
    list.sort((a, b) => a.d - b.d);
    return list;
  }

  function finalizeBullet(rec, alive, hitR) {
    // survived a close call -> reward the move that was running when it was closest
    if (alive && CFG.learning && rec.minD < hitR * 2.4 && rec.minD > hitR * 0.7 && rec.bkt) {
      addPol(rec.bkt, rec.a1, 1.0);
      brain.closeCalls++;
    }
    // my own bullet: tune lead from where it passed relative to the enemy
    if (rec.mine && CFG.learning && rec.minE < 110 * GSW && rec.evs > 28) {
      const ux = rec.evx / rec.evs, uy = rec.evy / rec.evs;
      const s = rec.ex * ux + rec.ey * uy;   // >0: enemy was ahead of the bullet -> need more lead
      brain.lead = clamp(brain.lead + 0.06 * clamp(s / 45, -1, 1), 0.3, 1.3);
    }
  }

  function detectBullets(S, c0, enemies, now, hitR) {
    const projs = (S.projectileGroup && S.projectileGroup.children) || [];
    const seen = new Set();
    const vis = [];
    const near = [];

    for (let i = 0; i < projs.length; i++) {
      const sp = projs[i];
      if (!sp || !sp.alive || (!sp.width && !sp.height)) continue;
      const p = stagePos(sp);
      const d = Math.hypot(p.x - c0.x, p.y - c0.y);
      let r = BT.get(sp);
      if (r && (now - r.t > 250 || Math.hypot(p.x - r.x, p.y - r.y) > 90)) { BT.delete(sp); r = null; }
      if (!r) {
        r = {
          x: p.x, y: p.y, t: now, dx: 0, dy: 0, has: false, firstD: d, minD: Infinity,
          bkt: null, a1: 0, mine: false, minE: Infinity, ex: 0, ey: 0, evx: 0, evy: 0, evs: 0
        };
        if (lastFireInfo && now - lastFireInfo.t < 260 &&
            Math.hypot(p.x - lastFireInfo.x, p.y - lastFireInfo.y) < 75 * GSW) {
          r.mine = true;
          lastFireInfo = null;
        }
        BT.set(sp, r);
      } else {
        const dx = p.x - r.x, dy = p.y - r.y, dist = Math.hypot(dx, dy), dt = (now - r.t) / 1000;
        if (dist > 0.4 && dt > 0.001) {
          r.dx = dx / dist; r.dy = dy / dist; r.has = true;
          const v = dist / dt;
          if (v > 40 && v < 1500) {
            if (!PHY.sMeas) { PHY.bullet = v; PHY.sMeas = true; }
            else if (v > PHY.bullet * 0.7 && v < PHY.bullet * 1.4) PHY.bullet = PHY.bullet * 0.94 + v * 0.06;
          }
        }
        r.x = p.x; r.y = p.y; r.t = now;
      }
      seen.add(sp);

      if (d < r.minD) { r.minD = d; r.bkt = ctxBucket; r.a1 = ctxA1; }
      if (r.mine && enemies.length) {
        for (const e of enemies) {
          const de = Math.hypot(e.x - p.x, e.y - p.y);
          if (de < r.minE) {
            r.minE = de; r.ex = e.x - p.x; r.ey = e.y - p.y;
            r.evx = e.vx; r.evy = e.vy; r.evs = Math.hypot(e.vx, e.vy);
          }
        }
      }

      vis.push({ x: p.x, y: p.y, mine: r.mine });
      if (r.has && d <= CFG.dodgeRadius * GSW) {
        near.push({
          x: p.x, y: p.y, vx: r.dx * PHY.bullet, vy: r.dy * PHY.bullet,
          mine: r.mine, d, firstD: r.firstD
        });
      }
    }

    // bullets that vanished
    for (const [sp, r] of BT) {
      if (!seen.has(sp) && now - r.t > 120) {
        finalizeBullet(r, true, hitR);
        BT.delete(sp);
      }
    }
    let mineAlive = 0;
    for (const r of BT.values()) if (r.mine) mineAlive++;
    return { vis, near, mineAlive };
  }

  // ---------------------------------------------------------------- id detection (kept from v2.2)
  const det = { prev: new Map(), score: new Map(), roster: "", id: null };
  const detectStep = (tanks, now, ignore) => {
    const roster = tanks.map(idOf).filter(Boolean).sort().join(",");
    if (roster !== det.roster) {
      det.roster = roster;
      det.prev.clear();
      det.score.clear();
      if (det.id && !tanks.some(t => idOf(t) === det.id && !ignore.has(det.id))) det.id = null;
    }
    const active = keysDown.size > 0;
    const idle = !active && (now - lastKeyEvt > 450);
    const L = keysDown.has(37) || keysDown.has(65);
    const R = keysDown.has(39) || keysDown.has(68);

    for (const t of tanks) {
      const id = idOf(t);
      if (!id) continue;
      const rot = t.rotation || 0;
      const p = det.prev.get(id);
      det.prev.set(id, { x: t.x, y: t.y, r: rot });
      if (!p) continue;
      let dr = rot - p.r;
      while (dr > Math.PI) dr -= 2 * Math.PI;
      while (dr < -Math.PI) dr += 2 * Math.PI;
      const rotating = Math.abs(dr) > 0.002;
      const moved = rotating || Math.hypot(t.x - p.x, t.y - p.y) > 0.25;
      let s = det.score.get(id) || 0;
      if (active) {
        s += moved ? 1.5 : -0.25;
        if (L !== R && rotating) s += ((dr < 0) === L) ? 2.0 : -1.5;
      } else if (idle) {
        s += moved ? -1.2 : 0.04;
      }
      det.score.set(id, Math.max(-100, Math.min(200, s)));
    }

    let best = null, second = -Infinity;
    for (const [id, s] of det.score) {
      if (ignore.has(id)) continue;
      if (!best || s > best.s) { if (best) second = Math.max(second, best.s); best = { id, s }; }
      else second = Math.max(second, s);
    }
    if (!det.id) {
      if (best && best.s > 8 && best.s - second > 5) det.id = best.id;
    } else {
      const curScore = det.score.get(det.id) ?? 0;
      if (ignore.has(det.id) || curScore < -40) det.id = null;
      else if (best && best.id !== det.id && best.s > 16 && best.s - curScore > 12) det.id = best.id;
    }
  };

  const resolveMyId = (S, ignore, tanks) => {
    if (CFG.forceMyId) return String(CFG.forceMyId);
    try {
      const gc = S && S.gameController;
      const ids = Array.from((gc.getLocalPlayerIds && gc.getLocalPlayerIds()) || gc.localPlayerIds || []);
      for (const v of ids) {
        if (v == null) continue;
        const s = String(v);
        if (!ignore.has(s) && tanks.some(t => idOf(t) === s)) { det.id = s; return s; }
      }
    } catch (e) {}
    if (det.id && tanks.some(t => idOf(t) === det.id)) return det.id;
    const nonIgnored = (tanks || []).filter(t => { const id = idOf(t); return id && !ignore.has(id); });
    return nonIgnored.length ? idOf(nonIgnored[0]) : null;
  };

  // ---------------------------------------------------------------- maze path (grid BFS + string pulling)
  let activePath = [], lockedWaypoint = null, lastPathAt = 0, lastGoalKey = "";

  function computePath(c0, enemyPos) {
    const minWall = CFG.wallClear * GSW;
    if (!enemyPos) return [];
    const direct = [{ x: enemyPos.x, y: enemyPos.y }];
    if (!G.boxes.length) return direct;
    if (Math.hypot(enemyPos.x - c0.x, enemyPos.y - c0.y) <= 36 ||
        segClear(c0.x, c0.y, enemyPos.x, enemyPos.y, minWall * 0.95)) return direct;

    const minX = Math.min(G.minX, c0.x, enemyPos.x) - 60;
    const maxX = Math.max(G.maxX, c0.x, enemyPos.x) + 60;
    const minY = Math.min(G.minY, c0.y, enemyPos.y) - 60;
    const maxY = Math.max(G.maxY, c0.y, enemyPos.y) + 60;
    const cell = Math.max(16, 26 * GSW);
    const cols = Math.min(90, Math.max(4, Math.ceil((maxX - minX) / cell)));
    const rows = Math.min(90, Math.max(4, Math.ceil((maxY - minY) / cell)));
    const cw = (maxX - minX) / cols, ch = (maxY - minY) / rows;

    const blocked = new Uint8Array(cols * rows);
    for (let r = 0; r < rows; r++) {
      const cy = minY + (r + 0.5) * ch;
      for (let c = 0; c < cols; c++) {
        if (hitsWall(minX + (c + 0.5) * cw, cy, minWall * 1.15)) blocked[r * cols + c] = 1;
      }
    }
    const toCell = (x, y) => ({
      c: Math.min(cols - 1, Math.max(0, Math.floor((x - minX) / cw))),
      r: Math.min(rows - 1, Math.max(0, Math.floor((y - minY) / ch)))
    });
    const nearestOpen = (cc) => {
      if (!blocked[cc.r * cols + cc.c]) return cc;
      for (let rad = 1; rad <= 5; rad++) {
        for (let dr = -rad; dr <= rad; dr++) for (let dc = -rad; dc <= rad; dc++) {
          const nc = cc.c + dc, nr = cc.r + dr;
          if (nc >= 0 && nc < cols && nr >= 0 && nr < rows && !blocked[nr * cols + nc]) return { c: nc, r: nr };
        }
      }
      return cc;
    };
    const s = nearestOpen(toCell(c0.x, c0.y)), g = nearestOpen(toCell(enemyPos.x, enemyPos.y));
    const sIdx = s.r * cols + s.c, gIdx = g.r * cols + g.c;
    if (sIdx === gIdx) return direct;

    const parent = new Int32Array(cols * rows).fill(-1);
    const visited = new Uint8Array(cols * rows);
    const queue = [sIdx];
    visited[sIdx] = 1;
    const dirs = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
    let head = 0, found = false;
    while (head < queue.length) {
      const cur = queue[head++];
      if (cur === gIdx) { found = true; break; }
      const cc = cur % cols, cr = (cur / cols) | 0;
      for (let d = 0; d < 8; d++) {
        const nc = cc + dirs[d][0], nr = cr + dirs[d][1];
        if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
        const ni = nr * cols + nc;
        if (visited[ni] || blocked[ni]) continue;
        if (dirs[d][0] !== 0 && dirs[d][1] !== 0 && (blocked[cr * cols + nc] || blocked[nr * cols + cc])) continue;
        visited[ni] = 1; parent[ni] = cur; queue.push(ni);
      }
    }
    if (!found) return direct;

    const cellPath = [];
    let cur = gIdx;
    while (cur !== -1 && cur !== sIdx) {
      cellPath.push({ x: minX + ((cur % cols) + 0.5) * cw, y: minY + (((cur / cols) | 0) + 0.5) * ch });
      cur = parent[cur];
    }
    cellPath.reverse();
    cellPath.push({ x: enemyPos.x, y: enemyPos.y });

    // string pulling: jump to the farthest cell still visible
    const out = [];
    let anchor = { x: c0.x, y: c0.y }, i = 0;
    while (i < cellPath.length) {
      let j = i;
      for (let k = cellPath.length - 1; k >= i; k--) {
        if (segClear(anchor.x, anchor.y, cellPath[k].x, cellPath[k].y, minWall * 0.95)) { j = k; break; }
      }
      out.push(cellPath[j]);
      anchor = cellPath[j];
      i = j + 1;
    }
    return out;
  }

  function updatePath(now, c0, enemyPos) {
    if (!enemyPos) { activePath = []; lockedWaypoint = null; return null; }
    const goalKey = Math.round(enemyPos.x / 20) + "," + Math.round(enemyPos.y / 20);
    if (!activePath.length || goalKey !== lastGoalKey || now - lastPathAt > CFG.pathRecomputeMs) {
      activePath = computePath(c0, enemyPos);
      lastPathAt = now; lastGoalKey = goalKey;
      lockedWaypoint = activePath[0] || { x: enemyPos.x, y: enemyPos.y };
    }
    if (lockedWaypoint) {
      const dWp = Math.hypot(lockedWaypoint.x - c0.x, lockedWaypoint.y - c0.y);
      if (dWp <= CFG.waypointReach * GSW && activePath.length > 1) {
        activePath.shift();
        lockedWaypoint = activePath[0];
      } else if (!segClear(c0.x, c0.y, lockedWaypoint.x, lockedWaypoint.y, CFG.wallClear * GSW * 0.9)) {
        activePath = computePath(c0, enemyPos);
        lastPathAt = now;
        lockedWaypoint = activePath[0] || { x: enemyPos.x, y: enemyPos.y };
      }
    }
    return lockedWaypoint || { x: enemyPos.x, y: enemyPos.y };
  }

  // ---------------------------------------------------------------- shooting: bank-shot solver
  // Returns whether a bullet fired at `ang` (with wall bounces) will hit `en`, and whether it comes back to hit me.
  function traceShot(sx, sy, ang, en, wantPts) {
    const step = 5, v = Math.max(60, PHY.bullet), dtS = step / v;
    let x = sx + Math.sin(ang) * 28 * GSW, y = sy - Math.cos(ang) * 28 * GSW;
    const res = { hit: false, self: false, bounces: 0, t: 0, pts: wantPts ? [{ x, y }] : null };
    if (hitsWall(x, y, 2 * GSW)) { res.self = true; return res; }
    let vx = Math.sin(ang), vy = -Math.cos(ang);
    const maxSteps = Math.ceil(v * CFG.maxFlightSec / step);
    const er = (CFG.tankRadius * 0.9 + CFG.bulletRadius) * GSW + 2 * GSW;
    const selfR = (CFG.tankRadius + CFG.bulletRadius + brain.selfMargin) * GSW;
    for (let i = 1; i <= maxSteps; i++) {
      x += vx * step; y += vy * step;
      const l = cellBoxes(x, y);
      for (let k = 0; k < l.length; k++) {
        const bx = l[k];
        if (x > bx.x1 && x < bx.x2 && y > bx.y1 && y < bx.y2) {
          const dL = x - bx.x1, dR = bx.x2 - x, dT = y - bx.y1, dB = bx.y2 - y;
          const m = Math.min(dL, dR, dT, dB);
          if (m === dL || m === dR) { vx = -vx; x = m === dL ? bx.x1 - 1.5 : bx.x2 + 1.5; }
          else { vy = -vy; y = m === dT ? bx.y1 - 1.5 : bx.y2 + 1.5; }
          res.bounces++;
          break;
        }
      }
      const t = i * dtS;
      if (res.pts) res.pts.push({ x, y });
      if (res.bounces > brain.bounces) return res;
      if (res.bounces > 0 && t < 0.3) { res.self = true; return res; }
      if (en) {
        const lt = Math.min(t, 1.1) * brain.lead;
        if (Math.hypot(x - (en.x + en.vx * lt), y - (en.y + en.vy * lt)) < er) {
          res.hit = true; res.t = t;
          return res;
        }
      }
      if (t > 0.22 && Math.hypot(x - sx, y - sy) < selfR) { res.self = true; return res; }
    }
    return res;
  }

  let AIM = { ang: null, kind: "none", at: 0 };
  function solveAim(c0, rot, enemy, now) {
    if (!enemy) { AIM = { ang: null, kind: "none", at: now }; return; }
    const lt = Math.min(enemy.d / Math.max(60, PHY.bullet), 1.1) * brain.lead;
    const lx = enemy.x + enemy.vx * lt, ly = enemy.y + enemy.vy * lt;
    const direct = Math.atan2(lx - c0.x, -(ly - c0.y));
    let best = null, bestCost = Infinity;
    const stepRad = CFG.aimScanDeg * Math.PI / 180;
    const n = Math.round(Math.PI * 2 / stepRad);
    const tryAng = (ang, tag) => {
      const t = traceShot(c0.x, c0.y, ang, enemy, false);
      if (!t.hit || t.self) return;
      const cost = t.bounces * 25 + Math.abs(normAngle(ang - rot)) * 35 + t.t * 15;
      if (cost < bestCost) { bestCost = cost; best = { ang, kind: t.bounces ? "bank" + t.bounces : "direct", at: now }; }
    };
    tryAng(direct);
    for (let i = 0; i < n; i++) tryAng(normAngle(i * stepRad));
    if (best) { AIM = best; return; }
    AIM = { ang: direct, kind: "track", at: now };   // nothing hits yet: just face the enemy
  }

  // ---------------------------------------------------------------- the planner ("think")
  function evalPlan(plan, c, wantPath) {
    const dt = CFG.planDt, H = c.H;
    let x = c.x, y = c.y, r = c.r;
    let k = 0, acc = 0, minClear = 1e9, firstHit = -1, prox = 0, wallPen = 0;
    const path = wantPath ? [{ x, y }] : null;
    const nB = c.nb, comfort = CFG.wallComfort * GSW, near45 = 45 * GSW;

    for (let s = 1; s <= H; s++) {
      const act = plan[k].a;
      r += act.t * PHY.turn * dt;
      const v = act.m > 0 ? PHY.fwd : (act.m < 0 ? -PHY.back : 0);
      let nx = x, ny = y;
      if (v !== 0) {
        nx = x + Math.sin(r) * v * dt;
        ny = y - Math.cos(r) * v * dt;
        if (!c.startBlocked && tankBlocked(nx, ny, r)) {   // slide along walls like the real game
          if (!tankBlocked(nx, y, r)) ny = y;
          else if (!tankBlocked(x, ny, r)) nx = x;
          else { nx = x; ny = y; }
        }
      }
      x = nx; y = ny;

      if (nB) {
        const P0 = c.traj[s - 1], P1 = c.traj[s];
        for (let j = 0; j < nB; j++) {
          const d = segDist(x, y, P0[j].x, P0[j].y, P1[j].x, P1[j].y);
          const clear = d - c.hitR;
          if (clear < minClear) minClear = clear;
          if (clear < 0) { if (firstHit < 0) firstHit = s; }
          else if (clear < near45) prox += (near45 - clear) * (1.3 - 0.6 * s / H);
        }
      }
      const wd = wallDist(x, y);
      if (wd < comfort) wallPen += comfort - wd;
      if (path) path.push({ x, y });

      acc++;
      if (k < plan.length - 1 && acc >= plan[k].n) { k++; acc = 0; }
    }

    let score;
    if (nB === 0) { minClear = 9999; score = 0; }
    else if (firstHit >= 0) score = -100000 + firstHit * 1000 + minClear * 10;
    else score = Math.min(minClear, 130 * GSW) * 2.0 - prox * 1.2;
    score -= wallPen * 1.1 * brain.caution;

    const calm = (firstHit < 0 && minClear > 70 * GSW) ? 1 : 0.25;
    const agg = CFG.aggression;

    if (c.goal) {
      const d0 = Math.hypot(c.goal.x - c.x, c.goal.y - c.y);
      const d1 = Math.hypot(c.goal.x - x, c.goal.y - y);
      // Force-close when safe: keep strong approach pressure even while "engaged"
      const approachMul = c.forceClose ? 1.35 : (c.engaged ? 0.55 : 1);
      score += (d0 - d1) * 2.6 * agg * calm * approachMul;
    }
    if (c.aimAng != null) {
      const err = Math.abs(normAngle(c.aimAng - r));
      score -= err * (c.engaged ? 70 : 25) * agg * calm;
    }
    if (c.tgt) {
      const dE = Math.hypot(c.tgt.x - x, c.tgt.y - y);
      // Prefer getting into kill range when not about to die; never reward hugging under fire
      if (c.forceClose && calm > 0.5) {
        score += (220 * GSW - Math.min(dE, 220 * GSW)) * 0.55 * agg;
        if (dE < 55 * GSW) score -= (55 * GSW - dE) * 0.35; // tiny soft avoid body-block
      } else if (dE < 110 * GSW) {
        score -= (110 * GSW - dE) * 0.8;
      }
    }

    // exposure: do not stand in front of an enemy barrel with a clear line
    let exp = 0;
    for (let i = 0; i < c.enemies.length; i++) {
      const e = c.enemies[i];
      const dd = Math.hypot(x - e.x, y - e.y);
      if (dd > 540 * GSW) continue;
      const err = Math.abs(normAngle(Math.atan2(x - e.x, -(y - e.y)) - e.rot));
      if (err < 0.45 && segClear(e.x, e.y, x, y, 4 * GSW)) exp += (0.45 - err) * (1 - dd / (560 * GSW));
    }
    score -= exp * 260 * brain.exposure;

    // dead-end / corner penalty
    let blockedRays = 0;
    const rayPad = CFG.collidePad * GSW * 0.9, rayLen = 75 * GSW;
    for (let i = 0; i < 8; i++) {
      const a = i * Math.PI / 4;
      if (!segClear(x, y, x + Math.sin(a) * rayLen, y - Math.cos(a) * rayLen, rayPad)) blockedRays++;
    }
    if (blockedRays >= 3) score -= (blockedRays - 2) * 14 * brain.caution;

    const a1 = plan[0].a;
    score += c.pol[a1.i] * 0.8;
    if (a1 === c.cur) score += CFG.switchBonus;

    return { score, minClear, firstHit, path };
  }

  function think(c) {
    const H = c.H, scored = [];
    for (const a1 of ACTS) {
      for (const a2 of ACTS) {
        const p = [{ a: a1, n: 3 }, { a: a2, n: H - 3 }];
        scored.push({ p, r: evalPlan(p, c, false) });
      }
    }
    if (c.nb > 0) {                      // deeper search only when something is flying at us
      scored.sort((u, v) => v.r.score - u.r.score);
      const top = scored.slice(0, 14);
      for (const s of top) {
        for (const a3 of ACTS) {
          if (a3 === s.p[1].a) continue;
          const p = [{ a: s.p[0].a, n: 3 }, { a: s.p[1].a, n: 6 }, { a: a3, n: H - 9 }];
          scored.push({ p, r: evalPlan(p, c, false) });
        }
      }
    }
    let best = scored[0];
    for (let i = 1; i < scored.length; i++) if (scored[i].r.score > best.r.score) best = scored[i];
    const full = evalPlan(best.p, c, true);
    return { act: best.p[0].a, r: full };
  }

  // ---------------------------------------------------------------- learning from death
  const trail = [];
  let lastTrailAt = 0;

  function onDeath(now) {
    const tr = trail.filter(e => now - e.t < 3200);
    if (tr.length < 3) { trail.length = 0; return; }
    const recent = tr.filter(e => now - e.t < 700);
    let nb = null, nd = 1e9;
    for (const e of recent) for (const b of e.bullets) if (b.d < nd) { nd = b.d; nb = b; }
    if (!nb || nd > 150 * GSW) { trail.length = 0; return; }   // not a bullet kill (round reset etc.)

    brain.deaths++;
    let cause;
    if (nb.mine) cause = "self_kill";
    else {
      let ref = null, bestDiff = 1e9;
      for (const e of tr) {
        const diff = Math.abs((now - e.t) - 500);
        if (diff < bestDiff) { bestDiff = diff; ref = e; }
      }
      if (ref && ref.minClear > 12 * GSW) cause = "model_error";   // bot thought it was safe
      else if (nb.firstD < 150 * GSW) cause = "ambush";            // bullet appeared right next to us
      else cause = "trapped";                                      // no escape existed by then
    }
    brain.causes[cause]++;

    if (CFG.learning) {
      if (cause === "self_kill") {
        brain.selfMargin = Math.min(24, brain.selfMargin + 3);
        if (brain.causes.self_kill % 2 === 0) brain.bounces = Math.max(1, brain.bounces - 1);
      } else if (cause === "model_error") {
        brain.safety = Math.min(22, brain.safety + 1.5);
      } else if (cause === "ambush") {
        brain.exposure = Math.min(2.5, brain.exposure * 1.1);
      } else {
        brain.caution = Math.min(2.4, brain.caution * 1.07);
        for (const e of tr) {                      // the decisions that led into the trap
          const age = now - e.t;
          if (age > 900 && age < 2600 && e.bkt) addPol(e.bkt, e.a1, -3 * (1 - (age - 900) / 1700));
        }
      }
      for (const e of recent) {                    // the last moves before the hit
        if (e.bkt) addPol(e.bkt, e.a1, -3.5 * (1 - (now - e.t) / 700));
      }
      saveBrain(true);
    }
    trail.length = 0;
    CFG._lastCause = cause;
  }

  // ---------------------------------------------------------------- stuck handling
  // When pinned on a wall: reverse (S) first, then reverse+turn, then forward diagonal toward goal.
  const stuck = {
    pos: null, at: 0, until: 0, act: null, moveOk: true,
    phase: 0,          // 0 normal, 1 reverse, 2 reverse+turn, 3 forward escape
    strikes: 0         // consecutive stuck detections
  };
  function checkStuck(now, c0, rot, goal) {
    if (curAct.m === 0) stuck.moveOk = false;
    if (now < stuck.until && stuck.act) return stuck.act;

    // Live "nose in wall while trying to drive" check — react immediately, don't wait for timer
    const fx = c0.x + Math.sin(rot) * (CFG.tankRadius + 12) * GSW;
    const fy = c0.y - Math.cos(rot) * (CFG.tankRadius + 12) * GSW;
    const frontBlocked = hitsWall(fx, fy, CFG.collidePad * GSW * 0.75);
    const tryingForward = curAct.m > 0;
    const nosePinned = frontBlocked && tryingForward;

    if (!stuck.pos || now - stuck.at >= CFG.stuckCheckMs || nosePinned) {
      const moved = stuck.pos
        ? Math.hypot(c0.x - stuck.pos.x, c0.y - stuck.pos.y)
        : 999;
      const isStuck = nosePinned || (stuck.pos && stuck.moveOk && moved < CFG.stuckMinMove * GSW);

      if (isStuck) {
        stuck.strikes = Math.min(6, stuck.strikes + 1);
        const desired = goal
          ? Math.atan2(goal.x - c0.x, -(goal.y - c0.y))
          : rot + (stuck.strikes % 2 === 0 ? 1 : -1);
        const err = normAngle(desired - rot);
        const left = err < 0;

        // Phase machine: wall → reverse, then reverse+turn, then push forward again
        if (nosePinned || stuck.phase === 0 || stuck.phase === 1) {
          // User request: when stuck at wall, press S (and bias turn toward goal)
          if (stuck.strikes <= 1 && nosePinned) {
            stuck.act = ACT.S;                         // pure reverse first
            stuck.phase = 1;
            stuck.until = now + CFG.unstickReverseMs;
          } else {
            stuck.act = left ? ACT.SA : ACT.SD;        // reverse + turn off the wall
            stuck.phase = 2;
            stuck.until = now + CFG.unstickMs;
          }
        } else if (stuck.phase === 2) {
          stuck.act = left ? ACT.WA : ACT.WD;          // forward diagonal toward goal
          stuck.phase = 3;
          stuck.until = now + CFG.unstickMs;
        } else {
          // Still stuck after a full cycle — reverse the other way hard
          stuck.act = left ? ACT.SD : ACT.SA;
          stuck.phase = 1;
          stuck.until = now + CFG.unstickMs + 40;
        }

        stuck.pos = { x: c0.x, y: c0.y };
        stuck.at = now;
        stuck.moveOk = true;
        return stuck.act;
      }

      // Free again
      stuck.strikes = 0;
      stuck.phase = 0;
      stuck.pos = { x: c0.x, y: c0.y };
      stuck.at = now;
      stuck.moveOk = true;
    }
    return null;
  }

  // ---------------------------------------------------------------- main loop
  let wasAlive = false;
  let cachedBoxes = [], boxesAt = 0;
  let lastError = null, warned = false;
  let lastPlanViz = null;

  function bucketOf(c0, rot, bullets, tgt) {
    let sector = 8, bd = 300 * GSW;
    for (const b of bullets) {
      if (b.d >= bd) continue;
      if ((c0.x - b.x) * b.vx + (c0.y - b.y) * b.vy <= 0) continue;   // moving away
      bd = b.d;
      const a = normAngle(Math.atan2(b.x - c0.x, -(b.y - c0.y)) - rot);
      sector = (Math.round(a / (Math.PI / 4)) + 8) % 8;
    }
    const dB = tgt ? (tgt.d < 150 * GSW ? 0 : (tgt.d < 320 * GSW ? 1 : 2)) : 2;
    const wn = wallDist(c0.x, c0.y) < 30 * GSW ? 1 : 0;
    return sector + "|" + dB + "|" + wn;
  }

  function tick() {
    const now = performance.now();
    if (!CFG.enabled) { ensureOverlay(); return; }
    if (now < manualPauseUntil) { releaseAll(); return; }

    const g = findGame();
    const S = g && g.state && typeof g.state.getCurrentState === "function" ? g.state.getCurrentState() : null;
    if (!S || !S.tankGroup) return;

    const ignore = parseIds(CFG.ignoreIds);
    const allTanks = S.tankGroup.children.filter(t => t && t.width);
    const aliveTanks = allTanks.filter(t => t.alive);
    detectStep(aliveTanks.length ? aliveTanks : allTanks, now, ignore);
    const myId = resolveMyId(S, ignore, aliveTanks.length ? aliveTanks : allTanks);
    const me = allTanks.find(t => idOf(t) === myId);

    if (!me || !me.alive) {
      if (wasAlive) {
        releaseAll();
        onDeath(now);
        wasAlive = false;
        BT.clear();
        CAL.prev = null;
      }
      ensureOverlay();
      badge.textContent = "Hybrid Night v3: dead (D:" + brain.deaths + (CFG._lastCause ? " " + CFG._lastCause : "") + ")";
      return;
    }
    wasAlive = true;

    const c0 = stagePos(me), rot = me.rotation || 0;
    GSW = S.mazeWallGroup ? gscale(S.mazeWallGroup) : 1;

    if (now - boxesAt > 200 || !cachedBoxes.length) {
      cachedBoxes = getMazeWallBoxes(S, GSW);
      buildGrid(cachedBoxes);
      boxesAt = now;
    }

    calibrate(now, c0, rot);

    const hitR = (CFG.tankRadius + CFG.bulletRadius + brain.safety) * GSW;
    const enemies = detectEnemies(aliveTanks, myId, c0, now);
    const tgt = enemies[0] || null;
    const { vis, near, mineAlive } = detectBullets(S, c0, enemies, now, hitR);

    const goalPos = updatePath(now, c0, tgt);
    const losDirect = tgt ? segClear(c0.x, c0.y, tgt.x, tgt.y, 4 * GSW) : false;
    const engaged = !!(tgt && losDirect && tgt.d < CFG.keepDist * GSW);

    // aiming
    if (now - AIM.at > CFG.aimRecomputeMs) solveAim(c0, rot, tgt, now);

    // ---- close-range combat layer (bursts + zigzag + force-close). Dodging unchanged.
    const distToTgt = tgt ? tgt.d : 1e9;
    const inClose = !!(tgt && distToTgt <= CFG.closeDist * GSW);
    const inSuper = !!(tgt && distToTgt <= CFG.superCloseDist * GSW);
    const forceClose = !!(tgt && distToTgt <= CFG.closeDist * GSW * 1.35);

    // Start a controlled burst when close enough, have ammo room, and not mid-burst / on cooldown
    if (tgt && !burst.active && now >= burst.doneAt && mineAlive < CFG.maxMyBullets) {
      if (inSuper) {
        burst.active = true;
        burst.left = 2;
        burst.mode = "super2";
        burst.nextShotAt = now;
      } else if (inClose) {
        burst.active = true;
        burst.left = 3;
        burst.mode = "close3";
        burst.nextShotAt = now;
      }
    }

    // firing: only if the bullet's real path (with bounces) hits an enemy and does not come back to me
    // During a burst we still require a non-self-hit path, but allow tighter cooldown between the N shots.
    let canFire = false, firePts = null;
    if (tgt && mineAlive < CFG.maxMyBullets) {
      for (const e of enemies) {
        const t = traceShot(c0.x, c0.y, rot, e, true);
        if (t.hit && !t.self) { canFire = true; firePts = t.pts; break; }
      }
      // Close range: if facing roughly at the enemy with LOS, allow a slightly looser "pressure" shot
      // still blocked if the traced path would self-kill.
      if (!canFire && (inClose || inSuper) && losDirect) {
        const faceErr = Math.abs(normAngle(Math.atan2(tgt.x - c0.x, -(tgt.y - c0.y)) - rot));
        if (faceErr < 0.55) {
          const t = traceShot(c0.x, c0.y, rot, tgt, true);
          if (!t.self) {
            canFire = true;
            firePts = t.pts;
          }
        }
      }
      if (!firePts) firePts = traceShot(c0.x, c0.y, rot, tgt, true).pts;
    }

    const inBurstWindow = burst.active && burst.left > 0 && now >= burst.nextShotAt;
    const cd = (inClose || inSuper || burst.active) ? CFG.closeFireCooldownMs : CFG.fireCooldownMs;
    if (canFire && now - lastFireAt >= cd && (inBurstWindow || !burst.active || burst.left <= 0)) {
      lastFireAt = now;
      lastFireInfo = { t: now, x: c0.x + Math.sin(rot) * 28 * GSW, y: c0.y - Math.cos(rot) * 28 * GSW };
      fireQ();
      if (burst.active && burst.left > 0) {
        burst.left--;
        if (burst.left > 0) {
          burst.nextShotAt = now + CFG.burstGapMs;
        } else {
          burst.active = false;
          burst.doneAt = now + CFG.burstCooldownMs;
          burst.mode = null;
        }
      }
    }
    // If burst timed out / no longer close, drop it cleanly
    if (burst.active && (!tgt || distToTgt > CFG.closeDist * GSW * 1.2)) {
      burst.active = false;
      burst.left = 0;
      burst.doneAt = now + CFG.burstCooldownMs * 0.5;
      burst.mode = null;
    }

    // thinking
    const bucket = bucketOf(c0, rot, near, tgt);
    const H = Math.round(CFG.horizon / CFG.planDt);
    const traj = near.length ? buildTraj(near, H, CFG.planDt) : null;
    const planCtx = {
      x: c0.x, y: c0.y, r: rot, H,
      nb: near.length, traj, hitR,
      goal: goalPos || null,
      aimAng: AIM.ang,
      tgt, enemies, engaged,
      forceClose,
      pol: polArr(bucket),
      cur: curAct,
      startBlocked: tankBlocked(c0.x, c0.y, rot)
    };
    const plan = think(planCtx);
    ctxBucket = bucket;

    // pick what to hold (anti-jitter, but react instantly when in danger)
    // Priority: unstick (S/SA/SD at walls) > dodge plan > zigzag close-in > force toward enemy
    const unstick = checkStuck(now, c0, rot, goalPos || tgt);
    let chosen = plan.act;
    if (unstick) chosen = unstick;
    const danger = plan.r.minClear < hitR * 1.1;
    const wantZig = !danger && !unstick && (inClose || inSuper || burst.active) && tgt;
    if (wantZig) {
      if (now >= zig.until) {
        zig.side = -zig.side;
        zig.until = now + CFG.zigzagHoldMs;
      }
      const desired = Math.atan2(tgt.x - c0.x, -(tgt.y - c0.y));
      const err = normAngle(desired - rot);
      if (Math.abs(err) < 1.1) {
        chosen = zig.side > 0 ? ACT.WD : ACT.WA;
      }
    }
    // Never sit idle when an enemy exists and we are not dodging / unsticking
    if (!danger && !unstick && tgt && chosen === ACT.idle) {
      const desired = Math.atan2(tgt.x - c0.x, -(tgt.y - c0.y));
      const err = normAngle(desired - rot);
      if (Math.abs(err) < 0.35) chosen = ACT.W;
      else chosen = err < 0 ? ACT.WA : ACT.WD;
    }
    // If planner keeps picking pure turn (A/D) for too long while far, add forward drive
    if (!danger && !unstick && tgt && chosen.m === 0 && chosen.t !== 0 && distToTgt > CFG.superCloseDist * GSW) {
      chosen = chosen.t < 0 ? ACT.WA : ACT.WD;
    }
    const holdNeeded = danger
      ? CFG.emergencyHoldMs
      : (unstick ? 20 : (wantZig ? Math.min(CFG.minHoldMs, 40) : CFG.minHoldMs));
    if (chosen !== curAct && (now - actSince >= holdNeeded || unstick || (wantZig && chosen !== curAct))) {
      curAct = chosen;
      actSince = now;
      if (curAct.m !== 0) stuck.moveOk = true;
    }
    ctxA1 = curAct.i;
    applyKeys(new Set(curAct.keys), now);

    // learning trail
    if (now - lastTrailAt >= 40) {
      lastTrailAt = now;
      trail.push({
        t: now, bkt: bucket, a1: curAct.i,
        minClear: plan.r.minClear,
        bullets: near.map(b => ({ d: b.d, mine: b.mine, firstD: b.firstD }))
      });
      if (trail.length > 100) trail.shift();
    }
    if (CFG.learning) {
      if (now - brain.lastRelax > 8000) {   // slowly relax over-cautious settings while surviving
        brain.lastRelax = now;
        brain.safety = Math.max(DEF.safety, brain.safety - 0.2);
        brain.caution = Math.max(1, brain.caution * 0.99);
        brain.exposure = Math.max(1, brain.exposure * 0.99);
      }
      saveBrain(false);
    }

    // overlay
    const predBullets = near.map(b => {
      const pred = [{ x: b.x, y: b.y }];
      if (traj) for (let s = 1; s < traj.length; s += 3) { /* filled below */ }
      return { x: b.x, y: b.y, mine: b.mine, pred };
    });
    if (traj) {
      for (let j = 0; j < near.length; j++) {
        for (let s = 1; s < traj.length; s += 2) predBullets[j].pred.push(traj[s][j]);
      }
    }
    lastPlanViz = plan.r.path;
    renderOverlay(g, {
      me: c0, hitR, path: activePath, wp: goalPos, plan: plan.r.path, enemies,
      bullets: predBullets.concat(vis.filter(v => !near.some(n => n.x === v.x && n.y === v.y))),
      aimPts: firePts, canFire,
      label: curAct.n + " [" + (burst.active ? ("BURST" + burst.left) : (canFire ? "FIRE" : AIM.kind)) +
        (forceClose ? " FC" : "") + "] D:" + brain.deaths +
        " fwd:" + PHY.fwd.toFixed(0) + " trn:" + PHY.turn.toFixed(2) + " bl:" + PHY.bullet.toFixed(0)
    });

    badge.textContent = "Hybrid Night v3: " + curAct.n + " (D:" + brain.deaths + " CC:" + brain.closeCalls + ")";
  }

  // ---------------------------------------------------------------- public console API
  window.__ttBot3 = {
    setMyId(id) { CFG.forceMyId = id ? String(id) : ""; det.id = CFG.forceMyId || null; },
    setAggression(v) { CFG.aggression = clamp(Number(v) || 1, 0.3, 2); },
    getIds() {
      const g = findGame();
      const S = g && g.state && typeof g.state.getCurrentState === "function" ? g.state.getCurrentState() : null;
      const list = (S && S.tankGroup && S.tankGroup.children) || [];
      return list.filter(t => t && t.width).map(t => ({ id: idOf(t), alive: !!t.alive }));
    },
    getStats() {
      return {
        deaths: brain.deaths, closeCalls: brain.closeCalls, causes: { ...brain.causes },
        tuned: {
          safety: brain.safety, caution: brain.caution, exposure: brain.exposure,
          selfMargin: brain.selfMargin, lead: brain.lead, maxBounces: brain.bounces
        },
        physics: { ...PHY },
        policyBuckets: Object.keys(brain.policy).length,
        lastError: lastError ? String(lastError) : null
      };
    },
    resetBrain() {
      brain.policy = {};
      Object.assign(brain, {
        safety: DEF.safety, caution: DEF.caution, exposure: DEF.exposure,
        selfMargin: DEF.selfMargin, lead: DEF.lead, bounces: DEF.bounces,
        deaths: 0, closeCalls: 0, causes: { self_kill: 0, model_error: 0, ambush: 0, trapped: 0 }
      });
      try { localStorage.removeItem(STORAGE_KEY); } catch (e) {}
    }
  };

  setInterval(() => {
    try { tick(); }
    catch (e) {
      lastError = e;
      if (!warned) { warned = true; console.warn("[Hybrid Night v3] tick error:", e); }
    }
  }, CFG.tickMs);
})();
