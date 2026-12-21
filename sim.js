// Bulletyard.io shared game simulation (runs on the server and, for offline play, in the browser)
(function (root) {
  "use strict";
  const WORLD = 2400;
  const R = 22;                 // player radius
  const SPEED = 270;
  const BULLET_SPEED = 950;
  const BULLET_LIFE = 0.85;
  const MAX_HP = 100;
  const COLORS = ["#9bc25a", "#a9aeb8", "#e0c07f", "#6c9de0", "#e9776a", "#dfe9f5"];  // one per character skin
  const SKINS = ["Ranger", "Shadow", "Desert", "Police", "Rebel", "Arctic"];
  const BOT_NAMES = ["Viper", "Hawk", "Ghost", "Blaze", "Raptor", "Nova", "Titan", "Cobra", "Falcon", "Storm",
    "Rookie", "Ace", "Bolt", "Maverick", "Sarge", "Jinx", "Echo", "Rex", "Kilo", "Frost"];

  // ---------- deterministic map ----------
  function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  function buildWalls() {
    const rnd = mulberry32(2026), walls = [];
    const T = 40;
    walls.push({ x: -T, y: -T, w: WORLD + 2 * T, h: T }, { x: -T, y: WORLD, w: WORLD + 2 * T, h: T },
      { x: -T, y: 0, w: T, h: WORLD }, { x: WORLD, y: 0, w: T, h: WORLD });
    // symmetric-ish cover blocks
    for (let i = 0; i < 26; i++) {
      const horiz = rnd() < 0.5;
      const w = horiz ? 140 + rnd() * 160 : 50 + rnd() * 20;
      const h = horiz ? 50 + rnd() * 20 : 140 + rnd() * 160;
      const x = 150 + rnd() * (WORLD - 300 - w), y = 150 + rnd() * (WORLD - 300 - h);
      if (Math.abs(x + w / 2 - WORLD / 2) < 220 && Math.abs(y + h / 2 - WORLD / 2) < 220) continue;
      walls.push({ x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) });
    }
    // center plus
    walls.push({ x: WORLD / 2 - 120, y: WORLD / 2 - 25, w: 240, h: 50 }, { x: WORLD / 2 - 25, y: WORLD / 2 - 120, w: 50, h: 240 });
    return walls;
  }
  const WALLS = buildWalls();

  function circleRectPush(o, r, rc) {
    const cx = Math.max(rc.x, Math.min(o.x, rc.x + rc.w)), cy = Math.max(rc.y, Math.min(o.y, rc.y + rc.h));
    let dx = o.x - cx, dy = o.y - cy; const d2 = dx * dx + dy * dy;
    if (d2 >= r * r) return false;
    if (d2 === 0) { // center inside rect: push out along smallest axis
      const l = o.x - rc.x, rr = rc.x + rc.w - o.x, t = o.y - rc.y, b = rc.y + rc.h - o.y, m = Math.min(l, rr, t, b);
      if (m === l) o.x = rc.x - r; else if (m === rr) o.x = rc.x + rc.w + r; else if (m === t) o.y = rc.y - r; else o.y = rc.y + rc.h + r;
      return true;
    }
    const d = Math.sqrt(d2); o.x = cx + dx / d * r; o.y = cy + dy / d * r; return true;
  }
  function pointInWall(x, y) { for (const w of WALLS) if (x > w.x && x < w.x + w.w && y > w.y && y < w.y + w.h) return true; return false; }
  function lineOfSight(x1, y1, x2, y2) {
    const d = Math.hypot(x2 - x1, y2 - y1), n = Math.ceil(d / 30);
    for (let i = 1; i < n; i++) { const t = i / n; if (pointInWall(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t)) return false; }
    return true;
  }
  function freeSpot(rnd) {
    for (let k = 0; k < 60; k++) {
      const p = { x: 100 + rnd() * (WORLD - 200), y: 100 + rnd() * (WORLD - 200) };
      let ok = true; for (const w of WALLS) if (p.x > w.x - 40 && p.x < w.x + w.w + 40 && p.y > w.y - 40 && p.y < w.y + w.h + 40) { ok = false; break; }
      if (ok) return p;
    }
    return { x: 200, y: 200 };
  }

  // ---------- world ----------
  function createWorld() {
    const W = { players: new Map(), bullets: [], pickups: [], events: [], nextId: 1, time: 0, rnd: Math.random };
    const PICK = [["heal", 7], ["rapid", 4], ["shield", 4]];
    const r2 = mulberry32(99);
    for (const [type, n] of PICK) for (let i = 0; i < n; i++) { const p = freeSpot(r2); W.pickups.push({ id: W.nextId++, type, x: p.x, y: p.y, active: true, t: 0 }); }
    return W;
  }
  function addPlayer(W, opts) {
    const id = opts.id || W.nextId++;
    const p = {
      id, name: (opts.name || "Soldier").slice(0, 14), skin: opts.skin >= 0 && opts.skin < 6 ? opts.skin : id % 6, color: "", bot: !!opts.bot,
      x: 0, y: 0, vx: 0, vy: 0, angle: 0, hp: MAX_HP, alive: false, respawnT: 0, score: 0, deaths: 0, streak: 0,
      fireCd: 0, rapidT: 0, shield: 0, spawnT: 0, input: { mx: 0, my: 0, a: 0, s: false },
      ai: { think: 0, tx: 0, ty: 0, strafe: 1, skill: 0.45 + Math.random() * 0.4, target: null },
    };
    p.color = COLORS[p.skin];
    W.players.set(id, p); spawn(W, p); return p;
  }
  function spawn(W, p) {
    let best = null, bestD = -1;
    for (let k = 0; k < 8; k++) {      // pick a spot far from others
      const s = freeSpot(W.rnd); let md = 1e9;
      for (const o of W.players.values()) if (o !== p && o.alive) md = Math.min(md, Math.hypot(o.x - s.x, o.y - s.y));
      if (md > bestD) { bestD = md; best = s; }
    }
    p.x = best.x; p.y = best.y; p.vx = p.vy = 0; p.hp = MAX_HP; p.alive = true; p.spawnT = 2; p.shield = 0; p.rapidT = 0; p.streak = 0;
  }
  function removePlayer(W, id) { W.players.delete(id); }
  function addBot(W) {
    const used = new Set([...W.players.values()].map(p => p.name));
    const free = BOT_NAMES.filter(n => !used.has(n));
    const name = free.length ? free[Math.floor(Math.random() * free.length)] : "Bot" + Math.floor(Math.random() * 999);
    return addPlayer(W, { name, bot: true, skin: Math.floor(Math.random() * 6) });
  }

  function movePlayer(p, dt) {
    let mx = p.input.mx, my = p.input.my; const m = Math.hypot(mx, my);
    if (m > 1) { mx /= m; my /= m; }
    const tvx = mx * SPEED, tvy = my * SPEED, k = Math.min(1, dt * 12);
    p.vx += (tvx - p.vx) * k; p.vy += (tvy - p.vy) * k;
    p.x += p.vx * dt; p.y += p.vy * dt;
    for (let it = 0; it < 2; it++) for (const w of WALLS) circleRectPush(p, R, w);
  }

  function botThink(W, p, dt) {
    const ai = p.ai; ai.think -= dt;
    if (ai.think <= 0) {
      ai.think = 0.18 + Math.random() * 0.12;
      let best = null, bd = 760;
      for (const o of W.players.values()) {
        if (o === p || !o.alive || o.spawnT > 0) continue;
        const d = Math.hypot(o.x - p.x, o.y - p.y);
        if (d < bd && lineOfSight(p.x, p.y, o.x, o.y)) { bd = d; best = o; }
      }
      ai.target = best;
      if (p.hp < 45) {
        const heal = W.pickups.filter(k => k.active && k.type === "heal").sort((a, b) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(b.x - p.x, b.y - p.y))[0];
        if (heal && Math.hypot(heal.x - p.x, heal.y - p.y) < 700) { ai.tx = heal.x; ai.ty = heal.y; ai.target = best && bd < 300 ? best : null; ai.goHeal = true; }
        else ai.goHeal = false;
      } else ai.goHeal = false;
      if (Math.random() < 0.08) ai.strafe *= -1;
      if (!best && !ai.goHeal && (Math.hypot(ai.tx - p.x, ai.ty - p.y) < 60 || Math.random() < 0.02 || Math.hypot(p.vx, p.vy) < 20)) {
        const s = freeSpot(Math.random); ai.tx = s.x; ai.ty = s.y;
      }
    }
    const t = ai.target && ai.target.alive ? ai.target : null;
    let mx = 0, my = 0;
    if (ai.goHeal || !t) { const d = Math.hypot(ai.tx - p.x, ai.ty - p.y) || 1; mx = (ai.tx - p.x) / d; my = (ai.ty - p.y) / d; }
    if (t) {
      const dx = t.x - p.x, dy = t.y - p.y, d = Math.hypot(dx, dy) || 1, ux = dx / d, uy = dy / d;
      if (!ai.goHeal) { const want = d > 330 ? 1 : d < 200 ? -1 : 0; mx = ux * want - uy * ai.strafe * 0.9; my = uy * want + ux * ai.strafe * 0.9; }
      const lead = d / BULLET_SPEED;
      const ax = t.x + t.vx * lead * ai.skill, ay = t.y + t.vy * lead * ai.skill;
      const noise = (1 - ai.skill) * 0.35 * Math.sin(W.time * 3 + p.id);
      p.input.a = Math.atan2(ay - p.y, ax - p.x) + noise;
      p.input.s = d < 680;
    } else { p.input.s = false; if (mx || my) p.input.a = Math.atan2(my, mx); }
    p.input.mx = mx; p.input.my = my;
  }

  function fire(W, p) {
    const cd = (p.rapidT > 0 ? 0.085 : 0.17) * (p.bot ? 1.35 : 1);
    if (p.fireCd > 0) return;
    p.fireCd = cd;
    const a = p.input.a + (Math.random() - 0.5) * 0.06;
    const bx = p.x + Math.cos(a) * (R + 14), by = p.y + Math.sin(a) * (R + 14);
    if (pointInWall(bx, by)) return;
    W.bullets.push({ id: W.nextId++, o: p.id, x: bx, y: by, vx: Math.cos(a) * BULLET_SPEED, vy: Math.sin(a) * BULLET_SPEED, life: BULLET_LIFE, c: p.color });
    W.events.push({ t: "shot", id: p.id });
  }

  function damage(W, victim, attacker, dmg) {
    if (victim.spawnT > 0 || !victim.alive) return;
    if (victim.shield > 0) { const s = Math.min(victim.shield, dmg); victim.shield -= s; dmg -= s; }
    victim.hp -= dmg;
    W.events.push({ t: "hit", id: victim.id, x: victim.x, y: victim.y });
    if (victim.hp <= 0) {
      victim.hp = 0; victim.alive = false; victim.deaths++; victim.respawnT = victim.bot ? 2.5 + Math.random() * 2 : 0;
      victim.killer = attacker ? attacker.name : "";
      if (attacker) { attacker.score++; attacker.streak++; attacker.hp = Math.min(MAX_HP, attacker.hp + 20); }
      W.events.push({ t: "kill", k: attacker ? attacker.name : "?", kc: attacker ? attacker.color : "#fff", v: victim.name, vc: victim.color, kid: attacker ? attacker.id : 0, vid: victim.id, x: victim.x, y: victim.y, streak: attacker ? attacker.streak : 0 });
    }
  }

  function step(W, dt) {
    W.time += dt;
    for (const p of W.players.values()) {
      if (!p.alive) {
        if (p.bot) { p.respawnT -= dt; if (p.respawnT <= 0) spawn(W, p); }
        continue;
      }
      if (p.bot) botThink(W, p, dt);
      movePlayer(p, dt);
      p.angle = p.input.a;
      p.fireCd -= dt; if (p.rapidT > 0) p.rapidT -= dt; if (p.spawnT > 0) p.spawnT -= dt;
      if (p.input.s) { fire(W, p); if (p.spawnT > 0) p.spawnT = 0; }
      for (const k of W.pickups) {
        if (!k.active || Math.hypot(k.x - p.x, k.y - p.y) > R + 18) continue;
        if (k.type === "heal" && p.hp >= MAX_HP) continue;
        k.active = false; k.t = 12;
        if (k.type === "heal") p.hp = Math.min(MAX_HP, p.hp + 45);
        else if (k.type === "rapid") p.rapidT = 7;
        else p.shield = 50;
        W.events.push({ t: "pick", id: p.id, type: k.type, x: k.x, y: k.y });
      }
    }
    for (const k of W.pickups) if (!k.active) { k.t -= dt; if (k.t <= 0) k.active = true; }
    for (let i = W.bullets.length - 1; i >= 0; i--) {
      const b = W.bullets[i];
      b.x += b.vx * dt; b.y += b.vy * dt; b.life -= dt;
      let dead = b.life <= 0 || pointInWall(b.x, b.y);
      if (dead && b.life > 0) W.events.push({ t: "wall", x: b.x, y: b.y, c: b.c });
      if (!dead) for (const p of W.players.values()) {
        if (!p.alive || p.id === b.o) continue;
        if ((p.x - b.x) ** 2 + (p.y - b.y) ** 2 < (R + 5) ** 2) { damage(W, p, W.players.get(b.o), 14); dead = true; break; }
      }
      if (dead) W.bullets.splice(i, 1);
    }
  }

  const api = { WORLD, R, SPEED, MAX_HP, COLORS, SKINS, WALLS, createWorld, addPlayer, removePlayer, addBot, spawn, step, movePlayer, lineOfSight };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.BlobSim = api;
})(typeof window !== "undefined" ? window : globalThis);
