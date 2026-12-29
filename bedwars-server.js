// Bed War Blocks lobby server (stage 1). Run: npm i ws@8 && node bedwars-server.js
// Covers accounts, friends, invites, rooms, matchmaking, reconnect. It does NOT simulate matches yet.
const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const fs = require('fs');

const PORT = +process.env.PORT || 8080;
const DB = process.env.DB || 'bedwars-db.json';
const GRACE = +process.env.GRACE || 60000;
const FFA_TIME = +process.env.FFA_TIME || 300000;
const TEAMS = ['red', 'blue', 'green', 'yellow', 'purple'];
const SIZES = [2, 4, 8, 10];

const users = new Map();   // id -> user
const rooms = new Map();   // code -> room
try {
  for (const u of JSON.parse(fs.readFileSync(DB, 'utf8')))
    users.set(u.id, { ...u, friends: new Set(u.friends), requests: new Set(u.requests) });
} catch (e) { if (e.code !== 'ENOENT') throw e; }

function save() {
  const data = [...users.values()].map(u => ({ id: u.id, name: u.name, token: u.token, friends: [...u.friends], requests: [...u.requests] }));
  fs.writeFileSync(DB + '.tmp', JSON.stringify(data));
  fs.renameSync(DB + '.tmp', DB);
}
const send = (u, msg) => { if (u && u.ws && u.ws.readyState === 1) u.ws.send(JSON.stringify(msg)); };
const brief = id => { const u = users.get(id); return { id, name: u.name, online: !!u.ws }; };
const sendFriends = u => send(u, { t: 'friends', friends: [...u.friends].map(brief), requests: [...u.requests].map(brief) });
const notifyFriends = u => u.friends.forEach(id => sendFriends(users.get(id)));

function sendRoom(r) {
  const msg = { t: 'room', code: r.code, host: r.host, max: r.max, mode: r.mode, public: r.public, started: r.started,
    players: [...r.players].map(([id, p]) => ({ ...brief(id), team: p.team, ready: p.ready })) };
  r.players.forEach((_, id) => send(users.get(id), msg));
}
function smallestTeam(r) {
  const count = t => [...r.players.values()].filter(p => p.team === t).length;
  return TEAMS.reduce((a, b) => (count(b) < count(a) ? b : a));
}
function leave(u) {
  const r = rooms.get(u.room);
  u.room = null;
  if (!r) return;
  r.players.delete(u.id);
  if (r.match) r.match.p.delete(u.id);
  if (!r.players.size) return rooms.delete(r.code);
  if (r.host === u.id) r.host = r.players.keys().next().value;
  sendRoom(r);
}
function join(u, r) {
  if (!r) return 'Room not found';
  if (r.players.has(u.id)) return;
  if (r.started) return 'Match already started';
  if (r.players.size >= r.max) return 'Room is full';
  leave(u);
  r.players.set(u.id, { team: smallestTeam(r), ready: false });
  u.room = r.code;
  sendRoom(r);
}
function create(u, max, isPublic, mode) {
  let code;
  do code = crypto.randomBytes(3).toString('hex').toUpperCase(); while (rooms.has(code));
  const r = { code, host: u.id, max: SIZES.includes(max) ? max : 10, public: isPublic, mode: mode === 'ffa' ? 'ffa' : 'bedwars', started: false, players: new Map(), banned: new Set() };
  rooms.set(code, r);
  join(u, r);
  return r;
}

const player = u => { const r = rooms.get(u.room); return r && r.match && r.match.p.get(u.id); };
const tell = (r, msg) => r.players.forEach((_, id) => send(users.get(id), msg));
const spawnAt = i => { const a = (i / 10) * Math.PI * 2; return { x: Math.cos(a) * 3.5 + 0.5, y: 1, z: Math.sin(a) * 3.5 + 0.5 }; };
const startMsg = (r, id) => ({ t: 'ffa_start', you: id, players: [...r.match.p].map(([pid, s]) => ({ id: pid, name: users.get(pid).name, x: s.x, y: s.y, z: s.z, dead: s.dead })) });
function startFFA(r) {
  const now = Date.now();
  r.match = { end: now + FFA_TIME, p: new Map() };
  [...r.players.keys()].forEach((id, i) => r.match.p.set(id, { ...spawnAt(Math.floor(i * 10 / r.players.size)), slot: i, yaw: 0, hp: 20, k: 0, d: 0, dead: false, back: 0, safe: now + 2000, moved: now, attacked: 0, hitAt: 0, by: null }));
  r.players.forEach((_, id) => send(users.get(id), startMsg(r, id)));
}
function kill(r, id, by) {
  const s = r.match.p.get(id), k = by && r.match.p.get(by);
  if (s.dead) return;
  Object.assign(s, { dead: true, hp: 0, d: s.d + 1, back: Date.now() + 3000, by: null });
  if (k && k !== s) k.k++;
}
function tickFFA(r, now) {
  const m = r.match;
  m.p.forEach(s => { if (s.dead && now >= s.back) Object.assign(s, spawnAt(Math.floor(Math.random() * 10)), { dead: false, hp: 20, safe: now + 2000, moved: now }); });
  const list = [...m.p].map(([id, s]) => ({ id, name: users.get(id).name, x: s.x, y: s.y, z: s.z, yaw: s.yaw, hp: s.hp, k: s.k, d: s.d, dead: s.dead }));
  tell(r, { t: 'ffa_state', left: Math.max(0, m.end - now), players: list });
  if (now < m.end && m.p.size > 1) return;
  const rank = list.sort((a, b) => b.k - a.k || a.d - b.d);
  const draw = rank.length > 1 && rank[0].k === rank[1].k && rank[0].d === rank[1].d;
  tell(r, { t: 'ffa_end', winner: draw || !rank.length ? null : rank[0].name, rank });
  r.match = null; r.started = false;
  r.players.forEach(p => (p.ready = false));
  sendRoom(r);
}
setInterval(() => { const now = Date.now(); rooms.forEach(r => r.match && tickFFA(r, now)); }, 100);

const actions = {
  search(u, m) {
    const q = String(m.q || '').toLowerCase();
    if (q.length < 2) return 'Type at least 2 characters';
    send(u, { t: 'results', users: [...users.values()].filter(o => o !== u && (o.id === q || o.name.toLowerCase().startsWith(q))).slice(0, 10).map(o => brief(o.id)) });
  },
  friend_request(u, m) {
    const o = users.get(m.to);
    if (!o || o === u) return 'Player not found';
    if (u.friends.has(o.id)) return 'Already friends';
    o.requests.add(u.id); save(); sendFriends(o);
  },
  friend_accept(u, m) {
    if (!u.requests.delete(m.from)) return 'No such request';
    const o = users.get(m.from);
    u.friends.add(o.id); o.friends.add(u.id); save(); sendFriends(u); sendFriends(o);
  },
  friend_reject(u, m) {
    if (!u.requests.delete(m.from)) return 'No such request';
    save(); sendFriends(u);
  },
  friend_remove(u, m) {
    if (!u.friends.delete(m.id)) return 'Not your friend';
    const o = users.get(m.id);
    o.friends.delete(u.id); save(); sendFriends(u); sendFriends(o);
  },
  create(u, m) { create(u, m.max, false, m.mode); },
  join(u, m) {
    const r = rooms.get(String(m.code || '').toUpperCase());
    if (r && r.banned.has(u.id)) return 'You were removed from this room';
    return join(u, r);
  },
  quick(u, m) {
    const max = SIZES.includes(m.max) ? m.max : 4;
    const r = [...rooms.values()].find(x => x.public && !x.started && x.mode === (m.mode === 'ffa' ? 'ffa' : 'bedwars') && x.max === max && x.players.size < max && !x.banned.has(u.id));
    if (r) return join(u, r);
    create(u, max, true, m.mode);
  },
  invite(u, m) {
    if (!u.room) return 'Create a room first';
    if (!u.friends.has(m.to)) return 'You can only invite friends';
    send(users.get(m.to), { t: 'invite', from: brief(u.id), code: u.room });
  },
  team(u, m) {
    const r = rooms.get(u.room);
    if (!r || r.started || !TEAMS.includes(m.team)) return 'Cannot change team';
    const limit = Math.ceil(r.max / 2);
    if ([...r.players].filter(([id, p]) => id !== u.id && p.team === m.team).length >= limit) return 'Team is full';
    Object.assign(r.players.get(u.id), { team: m.team, ready: false }); sendRoom(r);
  },
  ready(u, m) {
    const r = rooms.get(u.room);
    if (!r || r.started) return 'Not in a lobby';
    r.players.get(u.id).ready = !!m.ready; sendRoom(r);
  },
  kick(u, m) {
    const r = rooms.get(u.room);
    if (!r || r.host !== u.id || m.id === u.id || !r.players.has(m.id)) return 'Not allowed';
    const o = users.get(m.id);
    r.banned.add(o.id); leave(o); send(o, { t: 'kicked' });
  },
  start(u) {
    const r = rooms.get(u.room);
    if (!r || r.host !== u.id || r.started) return 'Only the host can start';
    const list = [...r.players];
    if (list.length < 2 || (r.mode !== 'ffa' && new Set(list.map(([, p]) => p.team)).size < 2)) return 'Need at least 2 players (2 teams in BedWars)';
    if (list.some(([id]) => !users.get(id).ws)) return 'A player is offline';
    if (list.some(([id, p]) => id !== r.host && !p.ready)) return 'Not everyone is ready';
    r.started = true; sendRoom(r);
    if (r.mode === 'ffa') startFFA(r);
  },
  leave(u) { leave(u); },
  mv(u, m) {
    const s = player(u), now = Date.now();
    if (!s || s.dead || ![m.x, m.y, m.z, m.yaw].every(Number.isFinite)) return;
    const dt = Math.min(1, (now - s.moved) / 1000);
    if (Math.hypot(m.x - s.x, m.z - s.z) > 9 * dt + 1.5 || m.y - s.y > 12 * dt + 1.5 || Math.abs(m.x) > 120 || Math.abs(m.z) > 120 || m.y > 30)
      return send(u, { t: 'ffa_pos', x: s.x, y: s.y, z: s.z });
    Object.assign(s, { x: m.x, y: m.y, z: m.z, yaw: m.yaw, moved: now });
    if (s.y < -10) kill(rooms.get(u.room), u.id, now - s.hitAt < 8000 ? s.by : null);
  },
  atk(u, m) {
    const s = player(u), o = s && rooms.get(u.room).match.p.get(m.id), now = Date.now();
    if (!o || o === s || s.dead || o.dead || now - s.attacked < 450 || now < o.safe) return;
    s.attacked = now;
    const dx = o.x - s.x, dz = o.z - s.z, d = Math.hypot(dx, dz);
    if (d > 4.2 || Math.abs(o.y - s.y) > 3 || (d > 0.8 && (-Math.sin(s.yaw) * dx - Math.cos(s.yaw) * dz) / d < 0.4)) return;
    Object.assign(o, { hp: o.hp - 4, by: u.id, hitAt: now });
    tell(rooms.get(u.room), { t: 'ffa_hit', id: m.id, by: u.id, kx: dx / (d || 1), kz: dz / (d || 1) });
    if (o.hp <= 0) kill(rooms.get(u.room), m.id, u.id);
  }
};

function hello(ws, m) {
  let u = m.token && [...users.values()].find(x => x.token === m.token);
  if (!u) {
    const name = String(m.name || '').trim();
    if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) return ws.send(JSON.stringify({ t: 'error', error: 'Name: 3-16 letters, numbers or _' }));
    if ([...users.values()].some(x => x.name.toLowerCase() === name.toLowerCase())) return ws.send(JSON.stringify({ t: 'error', error: 'Name is taken' }));
    u = { id: crypto.randomBytes(4).toString('hex'), name, token: crypto.randomBytes(24).toString('hex'), friends: new Set(), requests: new Set() };
    users.set(u.id, u); save();
  }
  clearTimeout(u.timer);
  if (u.ws) u.ws.close();
  u.ws = ws; ws.user = u;
  send(u, { t: 'welcome', id: u.id, name: u.name, token: u.token });
  sendFriends(u); notifyFriends(u);
  if (rooms.has(u.room)) sendRoom(rooms.get(u.room));
  if (player(u)) send(u, startMsg(rooms.get(u.room), u.id));
}


// ---- Web app: serves the published game from this address, with our own manifest and icons ----
const http = require('http');
const GAME = (process.env.GAME_URL || 'https://game-my2htkvv-h68y.cinevva.games').replace(/\/$/, '');
const ICONS = { '/icon-192.png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAIAAADdvvtQAAAWfmNhQlgAABZ+anVtYgAAAB5qdW1kYzJwYQARABCAAACqADibcQNjMnBhAAAAFlhqdW1iAAAAR2p1bWRjMm1hABEAEIAAAKoAOJtxA3VybjpjMnBhOjI5OTM0OTUyLTE3NmMtNDk3Mi1iMmRiLTkyNmM0NWVmNzIxMwAAAAOTanVtYgAAAClqdW1kYzJhcwARABCAAACqADibcQNjMnBhLmFzc2VydGlvbnMAAAAAuGp1bWIAAABEanVtZGNib3IAEQAQgAAAqgA4m3ETYzJwYS5pbmdyZWRpZW50LnYzAAAAABhjMnNorHvMf3ewtj1ul6coRDLT9QAAAGxjYm9yo2lkYzpmb3JtYXRpaW1hZ2UvcG5namluc3RhbmNlSUR4LHhtcDppaWQ6OWM0NmQ0ZTEtY2UwZS00ZWFjLThjY2YtNGQxOGU0MmY5NGZibHJlbGF0aW9uc2hpcGhwYXJlbnRPZgAAAeJqdW1iAAAAQWp1bWRjYm9yABEAEIAAAKoAOJtxE2MycGEuYWN0aW9ucy52MgAAAAAYYzJzaFubtMEITfkK58WQ3Lhz4vUAAAGZY2JvcqJnYWN0aW9uc4KiZmFjdGlvbmtjMnBhLm9wZW5lZGpwYXJhbWV0ZXJzoWtpbmdyZWRpZW50c4GiY3VybHgtc2VsZiNqdW1iZj1jMnBhLmFzc2VydGlvbnMvYzJwYS5pbmdyZWRpZW50LnYzZGhhc2hYIAKvGjKfJ8HhuyN02A0CpWlwaGKnJvV6uYXSx2FiqSCzpGZhY3Rpb254HWNvbS5hbnRocm9waWMuY2xhdWRlLnByb3ZpZGVkanBhcmFtZXRlcnOheB9jb20uYW50aHJvcGljLm9yaWdpbi1jb25maWRlbmNlZ3Vua25vd25rZGVzY3JpcHRpb254ZkNsYXVkZSBwcm92aWRlZCB0aGlzIGZpbGUgYXQgdGhlIHJlcXVlc3Qgb2YgYSB1c2VyIGFuZCBtYXkgaGF2ZSBjcmVhdGVkIG9yIG1vZGlmaWVkIHRoZSBmaWxlIGNvbnRlbnRzLm1zb2Z0d2FyZUFnZW50oWRuYW1lZkNsYXVkZXJhbGxBY3Rpb25zSW5jbHVkZWT1AAAAyGp1bWIAAABAanVtZGNib3IAEQAQgAAAqgA4m3ETYzJwYS5oYXNoLmRhdGEAAAAAGGMyc2i7xAUw/9sK/E0Ee1lBGJm0AAAAgGNib3KlY2FsZ2ZzaGEyNTZjcGFkTQAAAAAAAAAAAAAAAABkaGFzaFggxgJ713QZyI4pLodW5m5lBRo5ryFJ+S0VuvmUAOHEpXlkbmFtZW5qdW1iZiBtYW5pZmVzdGpleGNsdXNpb25zgaJlc3RhcnQYIWZsZW5ndGgZFooAAAI+anVtYgAAACdqdW1kYzJjbAARABCAAACqADibcQNjMnBhLmNsYWltLnYyAAAAAg9jYm9ypWNhbGdmc2hhMjU2aXNpZ25hdHVyZXhNc2VsZiNqdW1iZj0vYzJwYS91cm46YzJwYToyOTkzNDk1Mi0xNzZjLTQ5NzItYjJkYi05MjZjNDVlZjcyMTMvYzJwYS5zaWduYXR1cmVqaW5zdGFuY2VJRHgseG1wOmlpZDo0NWRlYmIwYi04ZGI0LTQ0MTUtOTRiNS0wODFlYWJmZTVhNDdyY3JlYXRlZF9hc3NlcnRpb25zg6JjdXJseC1zZWxmI2p1bWJmPWMycGEuYXNzZXJ0aW9ucy9jMnBhLmluZ3JlZGllbnQudjNkaGFzaFggAq8aMp8nweG7I3TYDQKlaXBoYqcm9Xq5hdLHYWKpILOiY3VybHgqc2VsZiNqdW1iZj1jMnBhLmFzc2VydGlvbnMvYzJwYS5hY3Rpb25zLnYyZGhhc2hYIECdwO8wicVubB93K+PnI2zPqQa6qbIizzFTHveRlEKLomN1cmx4KXNlbGYjanVtYmY9YzJwYS5hc3NlcnRpb25zL2MycGEuaGFzaC5kYXRhZGhhc2hYIMg9p/4bQ66Idvu1XwgPemoI/0Fo+JrLTXgi7duizf+3dGNsYWltX2dlbmVyYXRvcl9pbmZvo2RuYW1lb0FudGhyb3BpYyBGaWxlc2d2ZXJzaW9uZTEuMC4wa3NwZWNWZXJzaW9uZTIuNC4wAAAQOGp1bWIAAAAoanVtZGMyY3MAEQAQgAAAqgA4m3EDYzJwYS5zaWduYXR1cmUAAAAQCGNib3LShFkCEqIBJhghWQIKMIICBjCCAY2gAwIBAgIUQOWgCu7COdC+uIP6BkIFPWdVEwAwCgYIKoZIzj0EAwMwSTEXMBUGA1UEChMOQW50aHJvcGljLCBQQkMxLjAsBgNVBAMTJUFudGhyb3BpYyBDb250ZW50IENyZWRlbnRpYWxzIFJvb3QgQ0EwHhcNMjYwODA3MTg0MzU2WhcNMjgwODA2MTk0MzU2WjBEMRcwFQYDVQQKEw5BbnRocm9waWMsIFBCQzEpMCcGA1UEAxMgQW50aHJvcGljIENsYXVkZSBDb250ZW50IFNpZ25pbmcwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAASYegpry1AYBRTVNL1CpTlbROnY3dey+UrsF9C3phYrATN3ZHf93Mo8RQN0KOUuOn19P4oWNFWe5n2/She9N7eTo1gwVjAOBgNVHQ8BAf8EBAMCB4AwFQYDVR0lBA4wDAYKKwYBBAGD6F4CATAMBgNVHRMBAf8EAjAAMB8GA1UdIwQYMBaAFM5R4gSBTmRbI/jjxM+aPpzB11zCMAoGCCqGSM49BAMDA2cAMGQCMDFzHRSeAXrSy1WOzkbhPZ6Km2wGTmZ/2gK18k8BQGXyqz88Rdrz6CTX9flAnYNVxgIwcF9c3fVhqmJKpi+UhasNUMko69cyX6STPfta3Q8EjyzDjzoyrol46FP6VFHhvUcJoWNwYWRZDZ4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2WEDjv7q5rPJsx8zKJ8+mreYbWQXYOJGhCutVymA94Trq5+p9q9YysI3f+7JBA2ubaDpWbSwFJcPHM/peDpw8Vyf5A632NQAAAvhJREFUeJzt3SFrVmEYgOFNTSoYhK3YlgzTaFO71Z9gMg+LmKz+BP+AaJ1gE5tRFwTDxsAiaBCGTTDadg7eL+fbN64rv5xzws1THt7v29zaubcB/+vCqj+A9SYgEgGRCIhEQCQCIhEQiYBIBEQiIBIBkVxa9Qfwz+eD90Oec2v3/pDnzGECkQiIREAkAiIREImASAREIiASAZEIiERAJHZhC3n1/u3kmS8/f0+euXn98ojPGcYEIhEQiYBIBEQiIBIBkQiIREAkAiIREImASOzCBhh1n2vOLmzJO19zmEAkAiIREImASAREIiASAZEIiERAJAIiERDJ5nn9v7Dvb04mz2w/vDp5Zs59rjnm3Oc6a3uuOUwgEgGRCIhEQCQCIhEQiYBIBEQiIBIBkQiIxL2whazjnmsOE4hEQCQCIhEQiYBIBEQiIBIBkQiIREAkAiI5t7uwp8//TJ6Zc3ds48fdySNz7pedVyYQiYBIBEQiIBIBkQiIREAkAiIREImASAREMuw3EvfuTO+VXnwcszN6dPvX5JmXn64NeRenM4FIBEQiIBIBkQiIREAkAiIREImASAREIiCStbwXZs91dphAJAIiERCJgEgERCIgEgGRCIhEQCQCIhEQyaK7sMNP+0u+btKVJ49X/Qkrs/3ueMhzTCASAZEIiERAJAIiERCJgEgERCIgEgGRCIhkLe+FjXL89XDVn7BCF4c8xQQiERCJgEgERCIgEgGRCIhEQCQCIhEQiYBIFt2F7T97sOTrpu2O2QetpaMxjzGBSAREIiASAZEIiERAJAIiERCJgEgERCIgkkV3YR8Ovi35Ok51Y8hTTCASAZEIiERAJAIiERCJgEgERCIgEgGRCIhk0V3Y66Mx+xdOt3fnZPqQe2GcBQIiERCJgEgERCIgEgGRCIhEQCQCIhEQyebWzr1VfwNrzAQiERCJgEgERCIgEgGRCIhEQCQCIhEQiYBIBEQiIBIBkQiIREAkAiIREImASAREIiASAZEIiOQvr2s2aV5HKcMAAAAASUVORK5CYII=', 'base64'), '/icon-512.png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAIAAAB7GkOtAAAWfmNhQlgAABZ+anVtYgAAAB5qdW1kYzJwYQARABCAAACqADibcQNjMnBhAAAAFlhqdW1iAAAAR2p1bWRjMm1hABEAEIAAAKoAOJtxA3VybjpjMnBhOjM3YThkZTIyLWQ3ZjEtNDhlNi04MjU1LTBjZGE2YTllNDI3MQAAAAOTanVtYgAAAClqdW1kYzJhcwARABCAAACqADibcQNjMnBhLmFzc2VydGlvbnMAAAAAuGp1bWIAAABEanVtZGNib3IAEQAQgAAAqgA4m3ETYzJwYS5pbmdyZWRpZW50LnYzAAAAABhjMnNoTQDXpvR857Sc9vEa8dG2AwAAAGxjYm9yo2lkYzpmb3JtYXRpaW1hZ2UvcG5namluc3RhbmNlSUR4LHhtcDppaWQ6OGQzMDBkZDMtNWUxNy00MDZjLTkzYmUtMzE2YTc2MzhjM2ExbHJlbGF0aW9uc2hpcGhwYXJlbnRPZgAAAeJqdW1iAAAAQWp1bWRjYm9yABEAEIAAAKoAOJtxE2MycGEuYWN0aW9ucy52MgAAAAAYYzJzaNRRzH6w56wJL22g+0z3CnoAAAGZY2JvcqJnYWN0aW9uc4KiZmFjdGlvbmtjMnBhLm9wZW5lZGpwYXJhbWV0ZXJzoWtpbmdyZWRpZW50c4GiY3VybHgtc2VsZiNqdW1iZj1jMnBhLmFzc2VydGlvbnMvYzJwYS5pbmdyZWRpZW50LnYzZGhhc2hYIJrPt+1l5/SggI3H/gj3qoFuWXFt9tzOiRl3zILStXBBpGZhY3Rpb254HWNvbS5hbnRocm9waWMuY2xhdWRlLnByb3ZpZGVkanBhcmFtZXRlcnOheB9jb20uYW50aHJvcGljLm9yaWdpbi1jb25maWRlbmNlZ3Vua25vd25rZGVzY3JpcHRpb254ZkNsYXVkZSBwcm92aWRlZCB0aGlzIGZpbGUgYXQgdGhlIHJlcXVlc3Qgb2YgYSB1c2VyIGFuZCBtYXkgaGF2ZSBjcmVhdGVkIG9yIG1vZGlmaWVkIHRoZSBmaWxlIGNvbnRlbnRzLm1zb2Z0d2FyZUFnZW50oWRuYW1lZkNsYXVkZXJhbGxBY3Rpb25zSW5jbHVkZWT1AAAAyGp1bWIAAABAanVtZGNib3IAEQAQgAAAqgA4m3ETYzJwYS5oYXNoLmRhdGEAAAAAGGMyc2iURuR9U8QWQh4NdIHO0d1uAAAAgGNib3KlY2FsZ2ZzaGEyNTZjcGFkTQAAAAAAAAAAAAAAAABkaGFzaFggwkyw1Gsn3cdan+51RSZKi1bLQ10BGHbLFY0zzDZt0nhkbmFtZW5qdW1iZiBtYW5pZmVzdGpleGNsdXNpb25zgaJlc3RhcnQYIWZsZW5ndGgZFooAAAI+anVtYgAAACdqdW1kYzJjbAARABCAAACqADibcQNjMnBhLmNsYWltLnYyAAAAAg9jYm9ypWNhbGdmc2hhMjU2aXNpZ25hdHVyZXhNc2VsZiNqdW1iZj0vYzJwYS91cm46YzJwYTozN2E4ZGUyMi1kN2YxLTQ4ZTYtODI1NS0wY2RhNmE5ZTQyNzEvYzJwYS5zaWduYXR1cmVqaW5zdGFuY2VJRHgseG1wOmlpZDo3YTg0YWJlYy0zZmM0LTQzMTEtYTdjYS0yZjk2NzJjMjZjYzhyY3JlYXRlZF9hc3NlcnRpb25zg6JjdXJseC1zZWxmI2p1bWJmPWMycGEuYXNzZXJ0aW9ucy9jMnBhLmluZ3JlZGllbnQudjNkaGFzaFggms+37WXn9KCAjcf+CPeqgW5ZcW323M6JGXfMgtK1cEGiY3VybHgqc2VsZiNqdW1iZj1jMnBhLmFzc2VydGlvbnMvYzJwYS5hY3Rpb25zLnYyZGhhc2hYIHOb434V9A7W1Aun0sxYaKxkhvaF4haKN+ta/SA5kRczomN1cmx4KXNlbGYjanVtYmY9YzJwYS5hc3NlcnRpb25zL2MycGEuaGFzaC5kYXRhZGhhc2hYIEWoCvBMel7YbN+zvYfxp5PSQ2nq9TfnC9HWslk80KvxdGNsYWltX2dlbmVyYXRvcl9pbmZvo2RuYW1lb0FudGhyb3BpYyBGaWxlc2d2ZXJzaW9uZTEuMC4wa3NwZWNWZXJzaW9uZTIuNC4wAAAQOGp1bWIAAAAoanVtZGMyY3MAEQAQgAAAqgA4m3EDYzJwYS5zaWduYXR1cmUAAAAQCGNib3LShFkCEqIBJhghWQIKMIICBjCCAY2gAwIBAgIUQOWgCu7COdC+uIP6BkIFPWdVEwAwCgYIKoZIzj0EAwMwSTEXMBUGA1UEChMOQW50aHJvcGljLCBQQkMxLjAsBgNVBAMTJUFudGhyb3BpYyBDb250ZW50IENyZWRlbnRpYWxzIFJvb3QgQ0EwHhcNMjYwODA3MTg0MzU2WhcNMjgwODA2MTk0MzU2WjBEMRcwFQYDVQQKEw5BbnRocm9waWMsIFBCQzEpMCcGA1UEAxMgQW50aHJvcGljIENsYXVkZSBDb250ZW50IFNpZ25pbmcwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAASYegpry1AYBRTVNL1CpTlbROnY3dey+UrsF9C3phYrATN3ZHf93Mo8RQN0KOUuOn19P4oWNFWe5n2/She9N7eTo1gwVjAOBgNVHQ8BAf8EBAMCB4AwFQYDVR0lBA4wDAYKKwYBBAGD6F4CATAMBgNVHRMBAf8EAjAAMB8GA1UdIwQYMBaAFM5R4gSBTmRbI/jjxM+aPpzB11zCMAoGCCqGSM49BAMDA2cAMGQCMDFzHRSeAXrSy1WOzkbhPZ6Km2wGTmZ/2gK18k8BQGXyqz88Rdrz6CTX9flAnYNVxgIwcF9c3fVhqmJKpi+UhasNUMko69cyX6STPfta3Q8EjyzDjzoyrol46FP6VFHhvUcJoWNwYWRZDZ4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2WEA9xhYsInFuCNEcmKID8VnaM2r6/yRDc7wYO3I4mv2DTn2UD2YPJPo9l49/ms5nToxcQZlHuY2rv05i7rd/FMjLZnYuXAAACF1JREFUeJzt1yFu1VkchmFK/wqaIEhag6tC3CJxtH4sS0CNJhiCwrIENkAGSxNcgxtZKkhG0JCMIQExSYMjYQVU9Obk3M77PAv4nc+9OVu7+4c3AOi5OXsAAHMIAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQtswcAm+vj2cnsCWs5WB3NnrDR/AAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAopbZA4Cre3NyPPT+p+8/ht6/f/fW0Ptczg8AIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIGqZPQD+zz6encyesJZP338MvX+wOhp6n8v5AQBECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABEbe3uH87ewDX29e3F0Pt7j3eG3n9zcjz0/mj3794aev9gdTT0PnP5AQBECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABELbMHAFd3sDqaPYFrzA8AIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIGqZPYDr7fnLn0Pvf317MfT+jW+Php7fe7wz9D6sww8AIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIGprd/9w9oa1PH14MfT+q793ht4f7cmD/4bef316Z+h9YBw/AIAoAQCIEgCAKAEAiBIAgCgBAIgSAIAoAQCIEgCAKAEAiBIAgCgBAIgSAIAoAQCIEgCAKAEAiBIAgCgBAIgSAIAoAQCIEgCAKAEAiBIAgCgBAIgSAIAoAQCIEgCAKAEAiBIAgCgBAIgSAICoZfYAxnp9emf2BGBD+QEARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARC2zB2y6z6fvZk9Iu/3sz9kT4Lf23n+ZPWEtfgAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUcvsAXCZL/98nj0BLrE9e8Ba/AAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAopbZAzbduxd/zJ7QttqevQB+73z2gPX4AQBECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABELbMHbLoPZ//OngBsrHuzB6zFDwAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgSgAAogQAIEoAAKIEACBKAACiBAAgapk9YNP9dX5v9gTgip4+vBj7wPnY86P5AQBECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABECQBAlAAARAkAQJQAAEQJAECUAABEbe3uH87eAMAEfgAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFECABAlAABRAgAQJQAAUQIAECUAAFG/AD5uOOmkVOEZAAAAAElFTkSuQmCC', 'base64') };
const DESC = 'Block island bed battle game with offline bots and online free for all.';
const MANIFEST = JSON.stringify({
  id: '/', name: 'Bed War Blocks', short_name: 'BedWar Blocks', description: DESC,
  start_url: '/', scope: '/', display: 'fullscreen', orientation: 'landscape',
  background_color: '#16233f', theme_color: '#16233f', categories: ['games'],
  icons: [192, 512].map(n => ({ src: '/icon-' + n + '.png', sizes: n + 'x' + n, type: 'image/png', purpose: 'any' }))
    .concat({ src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' })
});
// Network first; falls back to the saved copy when offline or while a sleeping server wakes up.
const SW = `const C='bwb-web-1';
self.addEventListener('install',e=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',e=>{const q=e.request;if(q.method!=='GET'||!q.url.startsWith('http'))return;
const net=fetch(q).then(r=>{if(r.ok||r.type==='opaque'){const c=r.clone();caches.open(C).then(x=>x.put(q,c))}return r});
e.waitUntil(net.catch(()=>{}));
e.respondWith(caches.match(q).then(hit=>hit?Promise.race([net.then(r=>r.ok||r.type==='opaque'?r:hit),new Promise(done=>setTimeout(()=>done(hit),4000))]).catch(()=>hit):net))});`;

async function web(req, res) {
  const path = req.url.split('?')[0];
  const reply = (status, type, body) => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache' }); res.end(body); };
  if (req.method !== 'GET' && req.method !== 'HEAD') return reply(405, 'text/plain', 'Method not allowed');
  if (path === '/manifest.json') return reply(200, 'application/manifest+json', MANIFEST);
  if (path === '/sw.js') return reply(200, 'text/javascript', SW);
  if (ICONS[path]) return reply(200, 'image/png', ICONS[path]);
  if (path === '/.well-known/assetlinks.json') return reply(200, 'application/json', process.env.ASSETLINKS || '[]');
  if (!/^\/([\w-]+\.(js|css|svg|png|jpg|json|mp3|ogg|html))?$/.test(path)) return reply(404, 'text/plain', 'Not found');
  try {
    const up = await fetch(GAME + path, { signal: AbortSignal.timeout(15000) });
    const type = up.headers.get('content-type') || 'application/octet-stream';
    if (!type.includes('text/html')) return reply(up.status, type, Buffer.from(await up.arrayBuffer()));
    const html = (await up.text())
      .replace(/<link[^>]+rel=["'](manifest|icon|apple-touch-icon)["'][^>]*>/gi, '')
      .replace(/<meta[^>]+(name|property)=["'][^"']*description["'][^>]*>/gi, '')
      .replace(/<\/head>/i, `<link rel="manifest" href="/manifest.json"><link rel="icon" href="/icon-192.png"><meta name="description" content="${DESC}"></head>`);
    reply(up.status, 'text/html; charset=utf-8', html);
  } catch (e) {
    console.error('Game fetch failed:', e.message);
    reply(502, 'text/plain', 'Game could not be loaded. Try again.');
  }
}

const server = http.createServer(web);
const wss = new WebSocketServer({ server, maxPayload: 2048 });
server.listen(PORT);
wss.on('connection', ws => {
  let count = 0;
  const reset = setInterval(() => (count = 0), 1000);
  ws.on('error', () => {});
  ws.on('message', raw => {
    if (++count > 40) return ws.close(1008, 'Too many messages');
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hello') return ws.user ? undefined : hello(ws, m);
    if (!ws.user || !Object.hasOwn(actions, m.t)) return;
    const error = actions[m.t](ws.user, m);
    if (typeof error === 'string') send(ws.user, { t: 'error', error });
  });
  ws.on('close', () => {
    clearInterval(reset);
    const u = ws.user;
    if (!u || u.ws !== ws) return;
    u.ws = null;
    notifyFriends(u);
    if (rooms.has(u.room)) sendRoom(rooms.get(u.room));
    u.timer = setTimeout(() => leave(u), GRACE);
  });
});
console.log('Lobby server on port ' + PORT);
