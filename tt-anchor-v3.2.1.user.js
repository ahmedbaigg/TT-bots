// ==UserScript==
// @name         TankTrouble Anchor v3
// @namespace    tt-anchor-v3
// @version      3.2.1
// @description  Anchor v3: Laika-style closest-approach dodging (Killfield), maze pathing, bank shots, force-close, spam when ultra-close. SA/SD unstick on walls.
// @match        *://*/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
  Anchor v3 — fresh bot (inspired by Killfield Anchor V3 name/role: aggressive closer)
  ----------------------------------------------------------------
  Detection (from Hybrid Night lineage):
    - PIXI game / tank group / projectile group / maze wall group
    - local player id resolution + score fallback
    - wall boxes + spatial grid
    - bullet velocity tracking

  Brain:
    1. Laika-style dodge (Killfield): closest-approach on bounced bullet paths
    2. Path to enemy (BFS + string pull)
    3. Face target / bank-shot aim
    4. Fire when path hits and is not a clear self-kill
    5. SPAM fire when enemy is extremely close
    6. Unstick with SA/SD (reverse + turn) on walls
    7. Force-close movement (W / WA / WD)

  Console:  __anchorV3.setMyId("id")  __anchorV3.getIds()  __anchorV3.getStats()
  Click badge = on/off
*/

(function () {
  "use strict";
  if (window.__ttAnchorV3) return;
  window.__ttAnchorV3 = true;

  const CFG = {
    enabled: true,
    showOverlay: true,
    forceMyId: "",
    ignoreIds: "",

    // geometry (world units × maze scale)
    tankRadius: 22.5,
    bulletRadius: 6.5,
    wallThickness: 16,
    wallClear: 22,
    wallComfort: 48,   // soft stay-away-from-walls distance
    collidePad: 18.5,

    // timing
    tickMs: 20,
    minHoldMs: 45,
    pathRecomputeMs: 160,
    waypointReach: 24,
    aimRecomputeMs: 80,

    // movement
    stuckCheckMs: 140,
    stuckMinMove: 3,
    unstickMs: 240,
    unstickReverseMs: 170,

    // shooting
    fireKey: "Q",
    fireKeyCode: 81,
    fireCooldownMs: 120,
    spamCooldownMs: 40,       // dump bullets hard when super close
    maxMyBullets: 5,
    maxFlightSec: 1.7,
    aimScanDeg: 3,
    lead: 0.85,
    maxBounces: 3,
    selfMargin: 14,         // larger self-kill safety bubble
    selfEarlySec: 0.42,     // any bounce that returns this soon = self
    selfCheckSec: 1.35,     // keep checking self-hit longer along path

    // ranges
    spamDist: 110,          // super close → spam ALL remaining bullets
    closeDist: 180,
    keepDist: 240,

    // Laika / Killfield-style dodge (closest-approach)
    dodgeHorizonSec: 1.25,  // ~75 frames at 60fps style horizon
    dodgeHitMul: 1.35,      // how close approach must be (× tank+bullet radius)
    dodgeMinUrgency: 0.15,
    dodgeRadius: 420        // ignore far bullets
  };

  // Live-calibrated physics seeds
  const PHY = {
    fwd: 135, back: 101, turn: 3.25, bullet: 280,
    fMeas: false, bMeas: false, tMeas: false, sMeas: false
  };

  const ACTS = [
    { n: "idle", keys: [], m: 0, t: 0 },
    { n: "W", keys: ["W"], m: 1, t: 0 },
    { n: "WA", keys: ["W", "A"], m: 1, t: -1 },
    { n: "WD", keys: ["W", "D"], m: 1, t: 1 },
    { n: "S", keys: ["S"], m: -1, t: 0 },
    { n: "SA", keys: ["S", "A"], m: -1, t: -1 },
    { n: "SD", keys: ["S", "D"], m: -1, t: 1 },
    { n: "A", keys: ["A"], m: 0, t: -1 },
    { n: "D", keys: ["D"], m: 0, t: 1 }
  ];
  const ACT = {};
  ACTS.forEach((a, i) => { a.i = i; ACT[a.n] = a; });

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  function normAngle(a) {
    while (a > Math.PI) a -= 2 * Math.PI;
    while (a < -Math.PI) a += 2 * Math.PI;
    return a;
  }

  // ---------------------------------------------------------------- UI
  const badge = document.createElement("div");
  badge.style.cssText =
    "position:fixed;top:10px;right:10px;z-index:999999;background:#0b1220;color:#a78bfa;" +
    "font:12px monospace;padding:6px 10px;border:1px solid #312e81;border-radius:6px;cursor:pointer;";
  badge.textContent = "Anchor v3: ON";
  document.body.appendChild(badge);
  badge.addEventListener("click", () => {
    CFG.enabled = !CFG.enabled;
    badge.style.color = CFG.enabled ? "#a78bfa" : "#f43f5e";
    if (!CFG.enabled) {
      releaseAll();
      badge.textContent = "Anchor v3: OFF";
    } else badge.textContent = "Anchor v3: ON";
  });

  // ---------------------------------------------------------------- overlay
  let overlayCanvas = null, overlayCtx = null;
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
      overlayCanvas.width = w; overlayCanvas.height = h;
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
      if (!started) { ctx.moveTo(p.x, p.y); started = true; }
      else ctx.lineTo(p.x, p.y);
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
    ctx.fillStyle = "#a78bfa";
    ctx.beginPath(); ctx.arc(me.x, me.y, 4.5, 0, Math.PI * 2); ctx.fill();

    drawLine(ctx, [v.me].concat(v.path || []), game, gameCanvas, rect, "#818cf8", 2);
    drawLine(ctx, v.aimPts, game, gameCanvas, rect, v.canFire ? "rgba(244,63,94,0.95)" : "rgba(251,146,60,0.75)", 1.8);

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
    }
    if (v.label) {
      ctx.fillStyle = "#c4b5fd";
      ctx.font = "11px monospace";
      ctx.fillText(v.label, me.x + 12, me.y - 12);
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------- keyboard
  const MOVE_KEYS = new Set([87, 65, 83, 68, 69, 70, 37, 38, 39, 40]);
  const held = new Set();
  const keysDown = new Set();
  let lastKeyEvt = 0, manualPauseUntil = 0, lastSwitch = 0, heldSince = 0;
  let curAct = ACT.idle, actSince = 0;
  let lastFireAt = 0;
  let lastFireInfo = null;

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
    if (now - lastSwitch < 12) return;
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

  // ---------------------------------------------------------------- game helpers (detection from Hybrid Night lineage)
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
  const stagePos = (sp) => ({ x: sp.worldTransform.tx, y: sp.worldTransform.ty });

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
      if (isFinite(x1) && isFinite(y1) && isFinite(x2) && isFinite(y2) && (x2 - x1) > 3 && (y2 - y1) > 3) {
        boxes.push({ x1, y1, x2, y2 });
      }
    }
    return boxes;
  }

  function getMazeWallBoxes(S, gs) {
    const raw = getWallBoxesClean(S && S.mazeWallGroup);
    const T = CFG.wallThickness * gs;
    const minSpan = Math.max(6, 4 * gs);
    const out = [];
    for (const b of raw) {
      let w = b.x2 - b.x1, h = b.y2 - b.y1;
      if (w < 2 || h < 2) continue;
      const wide = w >= h;
      const thin = wide ? h : w;
      const et = T > 0 ? Math.max(0, (thin - T) / 2) : 0;
      let x1 = b.x1, y1 = b.y1, x2 = b.x2, y2 = b.y2;
      if (wide) {
        y1 += et; y2 -= et;
        if (y2 - y1 < minSpan) {
          const mid = (b.y1 + b.y2) * 0.5;
          y1 = mid - minSpan * 0.5; y2 = mid + minSpan * 0.5;
        }
      } else {
        x1 += et; x2 -= et;
        if (x2 - x1 < minSpan) {
          const mid = (b.x1 + b.x2) * 0.5;
          x1 = mid - minSpan * 0.5; x2 = mid + minSpan * 0.5;
        }
      }
      out.push({ x1, y1, x2, y2 });
    }
    return out;
  }

  // spatial grid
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
    // Approximate distance to nearest wall surface (0 = inside/on wall)
    let best = 1e9;
    const l = cellBoxes(x, y);
    // also sample neighboring cells
    const cx = Math.floor(x / G.cell), cy = Math.floor(y / G.cell);
    const boxes = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const arr = G.map.get(gridKey(cx + dx, cy + dy));
        if (arr) for (const b of arr) boxes.push(b);
      }
    }
    if (!boxes.length) return 200 * GSW;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      // outside distance to AABB
      const dx = x < b.x1 ? b.x1 - x : (x > b.x2 ? x - b.x2 : 0);
      const dy = y < b.y1 ? b.y1 - y : (y > b.y2 ? y - b.y2 : 0);
      let d;
      if (dx === 0 && dy === 0) {
        // inside box → negative clearance from nearest edge
        d = -Math.min(x - b.x1, b.x2 - x, y - b.y1, b.y2 - y);
      } else if (dx === 0) d = dy;
      else if (dy === 0) d = dx;
      else d = Math.hypot(dx, dy);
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

  function tankBlocked(x, y, r) {
    const R = CFG.tankRadius * GSW * 0.85;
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

  // ---------------------------------------------------------------- tanks / bullets
  const BT = new Map();

  function detectEnemies(aliveTanks, myId, c0, now) {
    const list = [];
    for (const t of aliveTanks) {
      if (idOf(t) === myId) continue;
      const p = stagePos(t);
      let r = t.__anchorV3;
      if (!r) r = t.__anchorV3 = { x: p.x, y: p.y, t: now, vx: 0, vy: 0 };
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

  function detectBullets(S, c0, now) {
    const projs = (S.projectileGroup && S.projectileGroup.children) || [];
    const seen = new Set();
    const vis = [];
    const near = [];
    let mineAlive = 0;

    for (let i = 0; i < projs.length; i++) {
      const sp = projs[i];
      if (!sp || !sp.alive || (!sp.width && !sp.height)) continue;
      const p = stagePos(sp);
      const d = Math.hypot(p.x - c0.x, p.y - c0.y);
      let r = BT.get(sp);
      if (r && (now - r.t > 250 || Math.hypot(p.x - r.x, p.y - r.y) > 90)) { BT.delete(sp); r = null; }
      if (!r) {
        r = { x: p.x, y: p.y, t: now, dx: 0, dy: 0, has: false, mine: false, firstD: d };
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
      vis.push({ x: p.x, y: p.y, mine: r.mine });
      if (r.mine) mineAlive++;
      // Laika quirk: also treat own bullets as dodgable threats
      if (r.has && d <= CFG.dodgeRadius * GSW) {
        near.push({
          x: p.x, y: p.y,
          vx: r.dx * PHY.bullet, vy: r.dy * PHY.bullet,
          mine: r.mine, d, firstD: r.firstD
        });
      }
    }
    for (const [sp, r] of BT) {
      if (!seen.has(sp) && now - r.t > 120) BT.delete(sp);
    }
    return { vis, near, mineAlive };
  }

  // ---------------------------------------------------------------- id detection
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

  // ---------------------------------------------------------------- pathfinding
  let activePath = [], lockedWaypoint = null, lastPathAt = 0, lastGoalKey = "";

  function computePath(c0, enemyPos) {
    const minWall = Math.max(CFG.wallClear, CFG.wallComfort * 0.55) * GSW;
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
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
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

  // ---------------------------------------------------------------- aiming / shooting
  function traceShot(sx, sy, ang, en, wantPts) {
    const step = 5, v = Math.max(60, PHY.bullet), dtS = step / v;
    let x = sx + Math.sin(ang) * 28 * GSW, y = sy - Math.cos(ang) * 28 * GSW;
    const res = { hit: false, self: false, bounces: 0, t: 0, pts: wantPts ? [{ x, y }] : null };
    if (hitsWall(x, y, 2 * GSW)) { res.self = true; return res; }
    let vx = Math.sin(ang), vy = -Math.cos(ang);
    const maxSteps = Math.ceil(v * CFG.maxFlightSec / step);
    const er = (CFG.tankRadius * 0.9 + CFG.bulletRadius) * GSW + 2 * GSW;
    const selfR = (CFG.tankRadius + CFG.bulletRadius + CFG.selfMargin) * GSW;
    // Predict our own short drift while the bullet flies (reduces self-kills while rolling)
    const ox = Math.sin(ang), oy = -Math.cos(ang);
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
      if (res.bounces > CFG.maxBounces) return res;
      // Early return after any bounce is almost always a self-kill risk
      if (res.bounces > 0 && t < CFG.selfEarlySec) { res.self = true; return res; }
      // Self-hit check against current and slightly forward tank position
      if (t > 0.12 && t < CFG.selfCheckSec) {
        const drift = Math.min(t, 0.35) * PHY.fwd * 0.35; // assume mild forward hold
        const mx = sx + ox * drift, my = sy + oy * drift;
        if (Math.hypot(x - sx, y - sy) < selfR || Math.hypot(x - mx, y - my) < selfR * 0.92) {
          res.self = true; return res;
        }
      }
      if (en) {
        const lt = Math.min(t, 1.1) * CFG.lead;
        if (Math.hypot(x - (en.x + en.vx * lt), y - (en.y + en.vy * lt)) < er) {
          res.hit = true; res.t = t;
          return res;
        }
      }
    }
    return res;
  }

  let AIM = { ang: null, kind: "none", at: 0 };
  function solveAim(c0, rot, enemy, now) {
    if (!enemy) { AIM = { ang: null, kind: "none", at: now }; return; }
    const lt = Math.min(enemy.d / Math.max(60, PHY.bullet), 1.1) * CFG.lead;
    const lx = enemy.x + enemy.vx * lt, ly = enemy.y + enemy.vy * lt;
    const direct = Math.atan2(lx - c0.x, -(ly - c0.y));
    let best = null, bestCost = Infinity;
    const stepRad = CFG.aimScanDeg * Math.PI / 180;
    const n = Math.round(Math.PI * 2 / stepRad);
    const tryAng = (ang) => {
      const t = traceShot(c0.x, c0.y, ang, enemy, false);
      if (!t.hit || t.self) return;
      const cost = t.bounces * 25 + Math.abs(normAngle(ang - rot)) * 35 + t.t * 15;
      if (cost < bestCost) { bestCost = cost; best = { ang, kind: t.bounces ? "bank" + t.bounces : "direct", at: now }; }
    };
    tryAng(direct);
    for (let i = 0; i < n; i++) tryAng(normAngle(i * stepRad));
    if (best) { AIM = best; return; }
    AIM = { ang: direct, kind: "track", at: now };
  }

  // ---------------------------------------------------------------- Laika / Killfield-style dodge
  // Closest-approach along bounced bullet path. If a bullet will pass near us
  // soon, move perpendicular away from the closest-approach point (prefer forward
  // diagonal; reverse if the threat is in front of the nose).
  function closestApproachBounced(b, mx, my, horizonSec) {
    const step = 6;
    const sp = Math.hypot(b.vx, b.vy) || PHY.bullet;
    const dt = step / sp;
    const maxSteps = Math.max(4, Math.ceil(horizonSec / dt));
    let x = b.x, y = b.y, vx = b.vx, vy = b.vy;
    let bestD = Infinity, bestT = 0, bestX = x, bestY = y;
    for (let i = 0; i < maxSteps; i++) {
      x += (vx / sp) * step;
      y += (vy / sp) * step;
      // wall bounce (same idea as aim tracer)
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
      const d = Math.hypot(x - mx, y - my);
      const t = (i + 1) * dt;
      if (d < bestD) { bestD = d; bestT = t; bestX = x; bestY = y; }
      // early exit if already diverging hard after a near miss
      if (t > 0.2 && d > bestD + 40 * GSW) break;
    }
    return { d: bestD, t: bestT, cx: bestX, cy: bestY };
  }

  function laikaDodge(c0, rot, near) {
    if (!near || !near.length) return null;
    const hitR = (CFG.tankRadius + CFG.bulletRadius) * CFG.dodgeHitMul * GSW;
    let best = null;
    for (const b of near) {
      // only care about bullets still approaching us
      const approach = (c0.x - b.x) * b.vx + (c0.y - b.y) * b.vy;
      // allow slight past-closest cases (Laika also reacts late)
      const ca = closestApproachBounced(b, c0.x, c0.y, CFG.dodgeHorizonSec);
      if (ca.d > hitR) continue;
      if (ca.t < 0 || ca.t > CFG.dodgeHorizonSec) continue;
      const urgency = 1 - Math.min(ca.t / CFG.dodgeHorizonSec, 1);
      if (urgency < CFG.dodgeMinUrgency && approach >= 0) continue;
      if (!best || urgency > best.urgency || (Math.abs(urgency - best.urgency) < 0.05 && ca.d < best.d)) {
        best = { urgency, d: ca.d, t: ca.t, cx: ca.cx, cy: ca.cy, b };
      }
    }
    if (!best) return null;

    // Escape direction: away from closest-approach point
    let ex = c0.x - best.cx, ey = c0.y - best.cy;
    let el = Math.hypot(ex, ey);
    if (el < 1e-3) {
      // fall back to perpendicular to bullet velocity
      ex = -best.b.vy; ey = best.b.vx;
      el = Math.hypot(ex, ey) || 1;
    }
    ex /= el; ey /= el;

    // Prefer the side that keeps some forward progress if both are ok
    const desired = Math.atan2(ex, -ey); // world heading of escape
    const err = normAngle(desired - rot);
    const abs = Math.abs(err);

    // Threat in front and very urgent → reverse + turn away
    const fx = Math.sin(rot), fy = -Math.cos(rot);
    const threatAhead = (best.cx - c0.x) * fx + (best.cy - c0.y) * fy > 0;
    if (best.urgency > 0.7 && threatAhead && abs > 0.6) {
      return { act: err < 0 ? ACT.SA : ACT.SD, urgency: best.urgency, label: "dodgeR" };
    }
    if (abs < 0.35) return { act: ACT.W, urgency: best.urgency, label: "dodgeW" };
    if (abs < 1.2) return { act: err < 0 ? ACT.WA : ACT.WD, urgency: best.urgency, label: "dodgeF" };
    // Need pure turn first
    return { act: err < 0 ? ACT.A : ACT.D, urgency: best.urgency, label: "dodgeT" };
  }

  // ---------------------------------------------------------------- movement brain
  function chooseDrive(c0, rot, goal, tgt) {
    if (!goal && !tgt) return ACT.idle;
    const gx = goal ? goal.x : tgt.x;
    const gy = goal ? goal.y : tgt.y;
    let desired = Math.atan2(gx - c0.x, -(gy - c0.y));

    // Soft wall avoidance: if too close to a wall, bias heading away from it
    const comfort = CFG.wallComfort * GSW;
    const wd = wallDist(c0.x, c0.y);
    if (wd < comfort) {
      // Probe 8 directions; pick the freest side and blend into desired heading
      let bestA = desired, bestW = -1e9;
      for (let i = 0; i < 8; i++) {
        const a = i * Math.PI / 4;
        const px = c0.x + Math.sin(a) * comfort * 0.85;
        const py = c0.y - Math.cos(a) * comfort * 0.85;
        const w = wallDist(px, py);
        // prefer open space, but still roughly toward goal
        const align = Math.cos(normAngle(a - desired));
        const score = w * 2.2 + align * (wd / comfort) * 30;
        if (score > bestW) { bestW = score; bestA = a; }
      }
      // Blend stronger the closer we are to the wall
      const t = clamp(1 - wd / comfort, 0, 1);
      const blend = 0.35 + t * 0.55;
      desired = normAngle(desired + normAngle(bestA - desired) * blend);
    }

    const err = normAngle(desired - rot);
    const abs = Math.abs(err);

    // If nose is tight on a wall, prefer reverse-turn instead of pushing in
    const fx = c0.x + Math.sin(rot) * (CFG.tankRadius + 10) * GSW;
    const fy = c0.y - Math.cos(rot) * (CFG.tankRadius + 10) * GSW;
    const noseTight = hitsWall(fx, fy, CFG.collidePad * GSW * 0.55) || wallDist(fx, fy) < 8 * GSW;
    if (noseTight && abs > 0.35) {
      return err < 0 ? ACT.SA : ACT.SD;
    }

    if (abs < 0.28) return ACT.W;
    if (abs < 1.15) return err < 0 ? ACT.WA : ACT.WD;
    if (abs < 2.2) return err < 0 ? ACT.A : ACT.D;
    return err < 0 ? ACT.SA : ACT.SD;
  }

  // stuck: reverse (S) then reverse+turn then forward
  const stuck = { pos: null, at: 0, until: 0, act: null, moveOk: true, phase: 0, strikes: 0 };
  function checkStuck(now, c0, rot, goal) {
    if (curAct.m === 0) stuck.moveOk = false;
    if (now < stuck.until && stuck.act) return stuck.act;

    const fx = c0.x + Math.sin(rot) * (CFG.tankRadius + 12) * GSW;
    const fy = c0.y - Math.cos(rot) * (CFG.tankRadius + 12) * GSW;
    const frontBlocked = hitsWall(fx, fy, CFG.collidePad * GSW * 0.55);
    const tryingForward = curAct.m > 0;
    const nosePinned = frontBlocked && tryingForward;

    if (!stuck.pos || now - stuck.at >= CFG.stuckCheckMs || nosePinned) {
      const moved = stuck.pos ? Math.hypot(c0.x - stuck.pos.x, c0.y - stuck.pos.y) : 999;
      const isStuck = nosePinned || (stuck.pos && stuck.moveOk && moved < CFG.stuckMinMove * GSW);
      if (isStuck) {
        stuck.strikes = Math.min(6, stuck.strikes + 1);
        const desired = goal ? Math.atan2(goal.x - c0.x, -(goal.y - c0.y)) : rot + 1;
        const left = normAngle(desired - rot) < 0;
        // User request: when stuck on wall, reverse-turn with S+A or S+D
        if (nosePinned || stuck.phase <= 1) {
          // Alternate side on repeated strikes so we don't stay jammed
          const sideLeft = stuck.strikes % 2 === 0 ? left : !left;
          stuck.act = sideLeft ? ACT.SA : ACT.SD;
          stuck.phase = 2;
          stuck.until = now + (nosePinned ? CFG.unstickReverseMs : CFG.unstickMs);
        } else if (stuck.phase === 2) {
          stuck.act = left ? ACT.WA : ACT.WD;
          stuck.phase = 3;
          stuck.until = now + CFG.unstickMs;
        } else {
          // Still stuck — reverse-turn the other way hard
          stuck.act = left ? ACT.SD : ACT.SA;
          stuck.phase = 1;
          stuck.until = now + CFG.unstickMs + 40;
        }
        stuck.pos = { x: c0.x, y: c0.y };
        stuck.at = now;
        stuck.moveOk = true;
        return stuck.act;
      }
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
  let deaths = 0;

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
        deaths++;
        wasAlive = false;
        BT.clear();
        CAL.prev = null;
      }
      ensureOverlay();
      badge.textContent = "Anchor v3: dead (D:" + deaths + ")";
      return;
    }
    wasAlive = true;

    const c0 = stagePos(me), rot = me.rotation || 0;
    const newGSW = S.mazeWallGroup ? gscale(S.mazeWallGroup) : 1;
    const scaleJump = Math.abs(newGSW - GSW) > 0.08 * Math.max(1e-6, GSW);
    GSW = newGSW;

    if (now - boxesAt > 160 || !cachedBoxes.length || scaleJump) {
      cachedBoxes = getMazeWallBoxes(S, GSW);
      buildGrid(cachedBoxes);
      boxesAt = now;
    }

    calibrate(now, c0, rot);

    const enemies = detectEnemies(aliveTanks, myId, c0, now);
    const tgt = enemies[0] || null;
    const { vis, near, mineAlive } = detectBullets(S, c0, now);
    const goalPos = updatePath(now, c0, tgt);
    const distToTgt = tgt ? tgt.d : 1e9;
    const inSpam = !!(tgt && distToTgt <= CFG.spamDist * GSW);
    const inClose = !!(tgt && distToTgt <= CFG.closeDist * GSW);
    const losDirect = tgt ? segClear(c0.x, c0.y, tgt.x, tgt.y, 4 * GSW) : false;

    // aim
    if (now - AIM.at > CFG.aimRecomputeMs) solveAim(c0, rot, tgt, now);

    // fire: never self-kill; when super close, spam ALL remaining bullets
    let canFire = false, firePts = null;
    const ammoLeft = CFG.maxMyBullets - mineAlive;
    if (tgt && ammoLeft > 0) {
      // 1) Facing shot that hits enemy and is safe
      for (const e of enemies) {
        const t = traceShot(c0.x, c0.y, rot, e, true);
        if (t.hit && !t.self) { canFire = true; firePts = t.pts; break; }
      }
      // 2) Super close: dump every bullet while facing the enemy (still block self)
      if (!canFire && inSpam) {
        const faceErr = Math.abs(normAngle(Math.atan2(tgt.x - c0.x, -(tgt.y - c0.y)) - rot));
        if (faceErr < 0.85) {
          const t = traceShot(c0.x, c0.y, rot, tgt, true);
          // In spam range allow pressure shots even if not a perfect predicted hit,
          // but NEVER if the path comes back to us.
          if (!t.self) { canFire = true; firePts = t.pts; }
        }
      }
      // 3) Close LOS pressure, still self-safe
      if (!canFire && inClose && losDirect) {
        const faceErr = Math.abs(normAngle(Math.atan2(tgt.x - c0.x, -(tgt.y - c0.y)) - rot));
        if (faceErr < 0.45) {
          const t = traceShot(c0.x, c0.y, rot, tgt, true);
          if (t.hit && !t.self) { canFire = true; firePts = t.pts; }
        }
      }
      // Absolute veto: if traced facing path is a self-kill, do not fire
      if (canFire) {
        const safety = traceShot(c0.x, c0.y, rot, null, false);
        if (safety.self) { canFire = false; }
      }
      if (!firePts) firePts = traceShot(c0.x, c0.y, rot, tgt, true).pts;
    }

    // Super close → fire as fast as possible until magazine is empty
    const cd = inSpam ? CFG.spamCooldownMs : CFG.fireCooldownMs;
    if (canFire && now - lastFireAt >= cd) {
      lastFireAt = now;
      lastFireInfo = {
        t: now,
        x: c0.x + Math.sin(rot) * 28 * GSW,
        y: c0.y - Math.cos(rot) * 28 * GSW
      };
      fireQ();
      // While spamming, try to empty the clip in this engagement
      if (inSpam && ammoLeft > 1) {
        // schedule is handled by lower cooldown; mode tag for overlay
        CFG._spamDump = true;
      } else {
        CFG._spamDump = false;
      }
    }

    // movement priority: unstick > Laika dodge > aim/close > path drive
    const unstick = checkStuck(now, c0, rot, goalPos || tgt);
    const dodge = (!unstick) ? laikaDodge(c0, rot, near) : null;
    let chosen;
    let modeTag = "";
    if (unstick) {
      chosen = unstick;
      modeTag = "unstick";
    } else if (dodge && dodge.urgency >= CFG.dodgeMinUrgency) {
      chosen = dodge.act;
      modeTag = dodge.label;
    } else if (inSpam && tgt) {
      // Super close: snap face onto enemy so spam can empty the magazine
      const faceErr = normAngle(Math.atan2(tgt.x - c0.x, -(tgt.y - c0.y)) - rot);
      if (Math.abs(faceErr) > 0.25) {
        chosen = faceErr < 0 ? ACT.A : ACT.D;
        modeTag = "spamFace";
      } else {
        chosen = ACT.W;
        modeTag = "spamPush";
      }
    } else if (AIM.ang != null && tgt) {
      const aimErr = normAngle(AIM.ang - rot);
      if (Math.abs(aimErr) > 0.55 && inClose) {
        chosen = aimErr < 0 ? ACT.A : ACT.D;
        modeTag = "aim";
      } else {
        chosen = chooseDrive(c0, rot, goalPos, tgt);
        if (chosen === ACT.W && Math.abs(aimErr) > 0.18) {
          chosen = aimErr < 0 ? ACT.WA : ACT.WD;
        }
        modeTag = "close";
      }
    } else {
      chosen = chooseDrive(c0, rot, goalPos, tgt);
      modeTag = "path";
    }

    // never idle if enemy exists
    if (tgt && chosen === ACT.idle) {
      const err = normAngle(Math.atan2(tgt.x - c0.x, -(tgt.y - c0.y)) - rot);
      chosen = Math.abs(err) < 0.35 ? ACT.W : (err < 0 ? ACT.WA : ACT.WD);
    }

    const holdNeeded = (unstick || (dodge && dodge.urgency > 0.55)) ? 18 : CFG.minHoldMs;
    if (chosen !== curAct && (now - actSince >= holdNeeded || unstick || (dodge && dodge.urgency > 0.7))) {
      curAct = chosen;
      actSince = now;
      if (curAct.m !== 0) stuck.moveOk = true;
    }
    applyKeys(new Set(curAct.keys), now);
    CFG._modeTag = modeTag;

    // overlay
    renderOverlay(g, {
      me: c0,
      path: activePath,
      wp: goalPos,
      enemies,
      bullets: vis,
      aimPts: firePts,
      canFire,
      label: curAct.n + " [" + (CFG._modeTag || "") + (inSpam ? " SPAM" : (canFire ? " FIRE" : " " + AIM.kind)) + "] D:" + deaths
    });

    badge.textContent = "Anchor v3: " + curAct.n + (CFG._modeTag ? " " + CFG._modeTag : "") + (inSpam ? " SPAM" : "") + " (D:" + deaths + ")";
  }

  window.__anchorV3 = {
    setMyId(id) { CFG.forceMyId = id ? String(id) : ""; det.id = CFG.forceMyId || null; },
    getIds() {
      const g = findGame();
      const S = g && g.state && typeof g.state.getCurrentState === "function" ? g.state.getCurrentState() : null;
      const list = (S && S.tankGroup && S.tankGroup.children) || [];
      return list.filter(t => t && t.width).map(t => ({ id: idOf(t), alive: !!t.alive }));
    },
    getStats() {
      return {
        deaths,
        physics: { ...PHY },
        lastError: lastError ? String(lastError) : null
      };
    }
  };

  setInterval(() => {
    try { tick(); }
    catch (e) {
      lastError = e;
      if (!warned) { warned = true; console.warn("[Anchor v3] tick error:", e); }
    }
  }, CFG.tickMs);
})();
