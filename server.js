// Bulletyard.io game server — zero dependencies (Node.js 18+). Serves the game files and runs multiplayer rooms.
// Start:  node server/server.js        (uses PORT env var, default 8080)
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");


const PORT = process.env.PORT || 8080;
// works both with the folder layout (server/ + client/) and with all files in one folder
const CLIENT_DIR = fs.existsSync(path.join(__dirname, "..", "client", "sim.js")) ? path.join(__dirname, "..", "client") : __dirname;
const Sim = require(path.join(CLIENT_DIR, "sim.js"));
const ALLOWED = new Set(["index.html", "sim.js"]);
const TICK = 30, SEND_EVERY = 2;            // 30 Hz simulation, 15 Hz snapshots
const MAX_HUMANS = 10, TARGET_PLAYERS = 8;  // bots fill rooms up to this many players

// ---------------- static files ----------------
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".json": "application/json", ".css": "text/css" };
const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url === "/health") { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("ok " + rooms.length + " rooms, " + countHumans() + " players"); return; }
  const file = path.normalize(path.join(CLIENT_DIR, url === "/" ? "index.html" : url));
  if (!file.startsWith(CLIENT_DIR) || !ALLOWED.has(path.basename(file))) { res.writeHead(404); res.end("Not found"); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Access-Control-Allow-Origin": "*" });
    res.end(data);
  });
});

// ---------------- minimal WebSocket implementation (RFC 6455) ----------------
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key || (req.headers.upgrade || "").toLowerCase() !== "websocket") { socket.destroy(); return; }
  const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  socket.setNoDelay(true);
  const conn = { socket, buf: Buffer.alloc(0), alive: true, player: null, room: null, lastMsg: Date.now(), frag: [] };
  socket.on("data", d => { conn.buf = Buffer.concat([conn.buf, d]); parseFrames(conn); });
  socket.on("close", () => closeConn(conn));
  socket.on("error", () => closeConn(conn));
});
function parseFrames(conn) {
  while (conn.buf.length >= 2) {
    const b0 = conn.buf[0], b1 = conn.buf[1], fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f, off = 2;
    if (len === 126) { if (conn.buf.length < 4) return; len = conn.buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (conn.buf.length < 10) return; len = Number(conn.buf.readBigUInt64BE(2)); off = 10; }
    if (len > 65536) { closeConn(conn); return; }
    const need = off + (masked ? 4 : 0) + len;
    if (conn.buf.length < need) return;
    let payload = conn.buf.subarray(off + (masked ? 4 : 0), need);
    if (masked) { const m = conn.buf.subarray(off, off + 4); payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3]; }
    conn.buf = conn.buf.subarray(need);
    if (op === 0x8) { sendRaw(conn, 0x8, Buffer.alloc(0)); closeConn(conn); return; }
    if (op === 0x9) { sendRaw(conn, 0xA, payload); continue; }
    if (op === 0x1 || op === 0x0) {
      conn.frag.push(payload);
      if (fin) { const text = Buffer.concat(conn.frag).toString("utf8"); conn.frag = []; onMessage(conn, text); }
    }
  }
}
function sendRaw(conn, op, payload) {
  if (!conn.alive) return;
  const len = payload.length; let head;
  if (len < 126) { head = Buffer.from([0x80 | op, len]); }
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  try { conn.socket.write(Buffer.concat([head, payload])); } catch (e) { closeConn(conn); }
}
const send = (conn, obj) => sendRaw(conn, 0x1, Buffer.from(JSON.stringify(obj)));
function closeConn(conn) {
  if (!conn.alive) return;
  conn.alive = false;
  try { conn.socket.destroy(); } catch (e) {}
  if (conn.room && conn.player) { Sim.removePlayer(conn.room.world, conn.player.id); conn.room.conns.delete(conn); balanceBots(conn.room); cleanupRooms(); }
}

// ---------------- rooms ----------------
const rooms = [];
function countHumans() { return rooms.reduce((n, r) => n + r.conns.size, 0); }
let roomSeq = 0;
function makeCode() { const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let c; do { c = ""; for (let i = 0; i < 5; i++) c += A[crypto.randomInt(A.length)]; } while (rooms.some(r => r.code === c)); return c; }
function newRoom(code, pub) { const r = { id: ++roomSeq, code: code || makeCode(), pub: !!pub, world: Sim.createWorld(), conns: new Set(), tick: 0 }; rooms.push(r); balanceBots(r); return r; }
// code: undefined = public matchmaking, "new" = new private room (party leader), other = join that room (invite link)
function findRoom(code) {
  if (code === "new") return newRoom(null, false);
  if (code) {
    const r = rooms.find(x => x.code === code);
    if (r && r.conns.size < MAX_HUMANS) return r;
    if (!r) return newRoom(code, false);          // keeps invite links working after a server restart
  }
  return rooms.find(r => r.pub && r.conns.size < MAX_HUMANS) || newRoom(null, true);
}
function cleanupRooms() { for (let i = rooms.length - 1; i >= 0; i--) if (rooms[i].conns.size === 0 && (!rooms[i].pub || rooms.filter(r => r.pub).length > 1)) rooms.splice(i, 1); }
function balanceBots(room) {
  const W = room.world, bots = [...W.players.values()].filter(p => p.bot);
  const want = Math.max(0, TARGET_PLAYERS - room.conns.size);
  while (bots.length > want) Sim.removePlayer(W, bots.pop().id);
  for (let i = bots.length; i < want; i++) Sim.addBot(W);
}
function clean(s) { return String(s || "").replace(/[^\p{L}\p{N} _\-.!?]/gu, "").trim().slice(0, 14) || "Soldier"; }

function onMessage(conn, text) {
  let m; try { m = JSON.parse(text); } catch (e) { return; }
  conn.lastMsg = Date.now();
  if (m.t === "join" && !conn.player) {
    const code = typeof m.room === "string" ? m.room.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8) || undefined : undefined;
    const room = findRoom(code);
    const skin = Number.isInteger(m.skin) && m.skin >= 0 && m.skin < 6 ? m.skin : 0;
    conn.room = room; conn.player = Sim.addPlayer(room.world, { name: clean(m.name), skin });
    room.conns.add(conn); balanceBots(room);
    send(conn, { t: "welcome", id: conn.player.id, room: room.code, pub: room.pub });
  } else if (m.t === "in" && conn.player) {
    const i = conn.player.input;
    i.mx = Math.max(-1, Math.min(1, +m.mx || 0)); i.my = Math.max(-1, Math.min(1, +m.my || 0));
    i.a = +m.a || 0; i.s = !!m.s;
  } else if (m.t === "respawn" && conn.player && !conn.player.alive) {
    Sim.spawn(conn.room.world, conn.player);
    if (m.bonus) conn.player.rapidT = 8;
  } else if (m.t === "ping") send(conn, { t: "pong", c: m.c });
}

function snapshot(room) {
  const W = room.world, r1 = v => Math.round(v);
  return {
    t: "s", time: +W.time.toFixed(3),
    p: [...W.players.values()].map(p => [p.id, r1(p.x), r1(p.y), +p.angle.toFixed(2), Math.ceil(p.hp), p.alive ? 1 : 0, p.score, p.shield > 0 ? 1 : 0, p.rapidT > 0 ? 1 : 0, p.spawnT > 0 ? 1 : 0, p.name, p.color, p.skin, p.killer || ""]),
    b: W.bullets.map(b => [b.id, r1(b.x), r1(b.y), r1(b.vx), r1(b.vy), b.c]),
    k: W.pickups.map(k => k.active ? 1 : 0),
    e: W.events,
  };
}

setInterval(() => {
  for (const room of rooms) {
    Sim.step(room.world, 1 / TICK);
    room.tick++;
    if (room.tick % SEND_EVERY === 0) {
      const msg = Buffer.from(JSON.stringify(snapshot(room)));
      for (const c of room.conns) sendRaw(c, 0x1, msg);
      room.world.events.length = 0;
    }
    // drop idle connections (no message for 30 s)
    for (const c of room.conns) if (Date.now() - c.lastMsg > 30000) closeConn(c);
  }
}, 1000 / TICK);

server.listen(PORT, () => console.log("Bulletyard.io server running on port " + PORT));
