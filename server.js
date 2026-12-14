'use strict';

// Hold the Tuna — Zero-Dependency WebSocket Matchmaking & Relay Server
// Works locally (ws://127.0.0.1:8765) and deploys free on Render / Railway / Fly.io (wss://).
// Compatible with Godot 4.8 WebSocketPeer on Desktop & WebGL 2 (CrazyGames, itch.io, Playgama).

const http = require('http');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8765', 10);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

let nextPeerId = 1;
const peers = new Map(); // peerId -> peer
const rooms = new Map(); // code -> room

function makeRoomCode() {
  for (let tries = 0; tries < 64; tries++) {
    let suffix = '';
    for (let i = 0; i < 3; i++) suffix += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    const code = 'TUNA-' + suffix;
    if (!rooms.has(code)) return code;
  }
  return 'TUNA-' + String(Math.floor(100 + Math.random() * 899));
}

function encodeWsFrame(text, opcode = 0x1) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendJson(peer, obj) {
  if (!peer || peer.closed || !peer.socket || peer.socket.destroyed) return;
  try {
    peer.socket.write(encodeWsFrame(JSON.stringify(obj), 0x1));
  } catch (_) {}
}

function roomSummary(room) {
  const slots = [];
  for (let i = 0; i < 4; i++) {
    const p = room.slots[i];
    if (p) {
      slots.push({
        slot: i,
        peer_id: p.id,
        name: p.name,
        breed: p.breed,
        toy: p.toy,
        gadget: p.gadget,
        ready: p.id === room.hostId ? true : p.ready,
        is_host: p.id === room.hostId,
        is_bot: false,
      });
    } else {
      slots.push({ slot: i, peer_id: 0, is_bot: true, ready: true, is_host: false });
    }
  }
  return {
    t: 'room_state',
    code: room.code,
    is_public: room.isPublic,
    host_id: room.hostId,
    arena: room.arena,
    in_match: room.inMatch,
    slots,
  };
}

function broadcastRoom(room, obj, excludePeerId = 0) {
  const frame = encodeWsFrame(JSON.stringify(obj), 0x1);
  for (const p of room.slots) {
    if (p && p.id !== excludePeerId && !p.closed && p.socket && !p.socket.destroyed) {
      try { p.socket.write(frame); } catch (_) {}
    }
  }
}

function leaveCurrentRoom(peer) {
  if (!peer.roomCode) return;
  const room = rooms.get(peer.roomCode);
  peer.roomCode = '';
  if (!room) return;
  const oldSlot = peer.slot;
  if (oldSlot >= 0 && oldSlot < 4 && room.slots[oldSlot] === peer) {
    room.slots[oldSlot] = null;
  }
  peer.slot = -1;
  peer.ready = false;

  const remaining = room.slots.filter(Boolean);
  if (remaining.length === 0) {
    rooms.delete(room.code);
    return;
  }

  const wasHost = room.hostId === peer.id;
  if (wasHost) {
    room.hostId = remaining[0].id;
    remaining[0].ready = true;
    if (room.inMatch) {
      room.inMatch = false;
      broadcastRoom(room, { t: 'host_left', new_host_id: room.hostId, msg: 'Host disconnected — returned to lobby!' });
    }
  } else if (room.inMatch) {
    broadcastRoom(room, { t: 'peer_left_match', slot: oldSlot, name: peer.name });
  }
  broadcastRoom(room, roomSummary(room));
}

function joinRoom(peer, room) {
  leaveCurrentRoom(peer);
  let openSlot = -1;
  for (let i = 0; i < 4; i++) {
    if (!room.slots[i]) { openSlot = i; break; }
  }
  if (openSlot < 0) {
    sendJson(peer, { t: 'err', msg: 'Room is full (4/4 cats)!' });
    return false;
  }
  room.slots[openSlot] = peer;
  peer.roomCode = room.code;
  peer.slot = openSlot;
  peer.ready = (peer.id === room.hostId);
  sendJson(peer, { t: 'joined', code: room.code, slot: openSlot, peer_id: peer.id, is_host: peer.id === room.hostId });
  broadcastRoom(room, roomSummary(room));
  return true;
}

function createRoom(peer, isPublic, arena) {
  const code = makeRoomCode();
  const room = {
    code,
    isPublic: !!isPublic,
    hostId: peer.id,
    arena: ['backyard', 'pier', 'kitchen', 'circus', 'rotate'].includes(arena) ? arena : 'backyard',
    inMatch: false,
    slots: [null, null, null, null],
  };
  rooms.set(code, room);
  joinRoom(peer, room);
  return room;
}

function sanitizeName(v) {
  const s = String(v || 'TunaCat').replace(/[^\w \-\.]/g, '').trim().slice(0, 14);
  return s || 'TunaCat';
}

function handleMessage(peer, msg) {
  if (!msg || typeof msg !== 'object') return;
  const t = String(msg.t || '');

  if (t === 'ping') {
    sendJson(peer, { t: 'pong', ts: msg.ts || 0 });
    return;
  }

  if (t === 'profile' || t === 'create_room' || t === 'join_room' || t === 'quick_match') {
    if (msg.name !== undefined) peer.name = sanitizeName(msg.name);
    if (msg.breed !== undefined) peer.breed = Math.max(0, Math.min(3, parseInt(msg.breed, 10) || 0));
    if (msg.toy !== undefined) peer.toy = String(msg.toy).slice(0, 16);
    if (msg.gadget !== undefined) peer.gadget = String(msg.gadget).slice(0, 16);
    if (msg.ready !== undefined) peer.ready = !!msg.ready;
  }

  if (t === 'profile') {
    const room = rooms.get(peer.roomCode);
    if (room) broadcastRoom(room, roomSummary(room));
    return;
  }

  if (t === 'create_room') {
    createRoom(peer, false, String(msg.arena || 'backyard'));
    return;
  }

  if (t === 'quick_match') {
    let target = null;
    for (const r of rooms.values()) {
      if (r.isPublic && !r.inMatch && r.slots.some(s => s === null)) {
        target = r;
        break;
      }
    }
    if (target) joinRoom(peer, target);
    else createRoom(peer, true, String(msg.arena || 'backyard'));
    return;
  }

  if (t === 'join_room') {
    let code = String(msg.code || '').trim().toUpperCase();
    if (code && !code.startsWith('TUNA-') && code.length === 3) code = 'TUNA-' + code;
    const room = rooms.get(code);
    if (!room) {
      sendJson(peer, { t: 'err', msg: `Room ${code || '????'} not found!` });
      return;
    }
    if (room.inMatch) {
      sendJson(peer, { t: 'err', msg: `Room ${code} is already in a match!` });
      return;
    }
    joinRoom(peer, room);
    return;
  }

  if (t === 'leave_room') {
    leaveCurrentRoom(peer);
    sendJson(peer, { t: 'left' });
    return;
  }

  const room = rooms.get(peer.roomCode);
  if (!room) return;

  if (t === 'set_arena') {
    if (peer.id !== room.hostId) return;
    const a = String(msg.arena || 'backyard');
    if (['backyard', 'pier', 'kitchen', 'circus', 'rotate'].includes(a)) {
      room.arena = a;
      broadcastRoom(room, roomSummary(room));
    }
    return;
  }

  if (t === 'start_match') {
    if (peer.id !== room.hostId) return;
    room.inMatch = true;
    const resolved = ['backyard', 'pier', 'kitchen', 'circus'].includes(msg.arena)
      ? msg.arena
      : (room.arena === 'rotate' ? ['backyard', 'pier', 'kitchen', 'circus'][Math.floor(Math.random() * 4)] : room.arena);
    broadcastRoom(room, { t: 'match_start', arena: resolved, room: roomSummary(room) });
    return;
  }

  if (t === 'return_lobby') {
    if (peer.id !== room.hostId) return;
    room.inMatch = false;
    for (const p of room.slots) {
      if (p) p.ready = (p.id === room.hostId);
    }
    broadcastRoom(room, roomSummary(room));
    return;
  }

  // Real-time guest -> host input forwarding (slot stamped authoritatively by server)
  if (t === 'inp') {
    if (peer.id === room.hostId || peer.slot < 0) return;
    const hostPeer = peers.get(room.hostId);
    if (hostPeer) {
      msg.slot = peer.slot;
      sendJson(hostPeer, msg);
    }
    return;
  }

  // Real-time host -> guests authoritative state snapshot & comedy events
  if (t === 'snap' || t === 'evt') {
    if (peer.id !== room.hostId) return;
    broadcastRoom(room, msg, peer.id);
  }
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', game: 'Hold the Tuna', rooms: rooms.size, players: peers.size }));
    return;
  }
  res.writeHead(404);
  res.end('Not Found');
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);

  const peer = {
    id: nextPeerId++,
    socket,
    buf: Buffer.alloc(0),
    closed: false,
    roomCode: '',
    slot: -1,
    name: 'TunaCat',
    breed: 0,
    toy: 'bat',
    gadget: 'cucumber',
    ready: false,
  };
  peers.set(peer.id, peer);
  sendJson(peer, { t: 'welcome', peer_id: peer.id, online_players: peers.size });

  socket.on('data', (chunk) => {
    peer.buf = Buffer.concat([peer.buf, chunk]);
    while (peer.buf.length >= 2) {
      const b0 = peer.buf[0];
      const b1 = peer.buf[1];
      const opcode = b0 & 0x0F;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7F;
      let offset = 2;
      if (len === 126) {
        if (peer.buf.length < 4) return;
        len = peer.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (peer.buf.length < 10) return;
        len = Number(peer.buf.readBigUInt64BE(2));
        offset = 10;
      }
      if (len > 65536) { socket.destroy(); return; }
      const total = offset + (masked ? 4 : 0) + len;
      if (peer.buf.length < total) return;

      let payload = peer.buf.subarray(offset + (masked ? 4 : 0), total);
      if (masked) {
        const mask = peer.buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      }
      peer.buf = peer.buf.subarray(total);

      if (opcode === 0x8) { socket.end(); return; }
      if (opcode === 0x9) {
        try { socket.write(encodeWsFrame(payload.toString('utf8'), 0xA)); } catch (_) {}
        continue;
      }
      if (opcode === 0x1) {
        try {
          handleMessage(peer, JSON.parse(payload.toString('utf8')));
        } catch (_) {}
      }
    }
  });

  const cleanup = () => {
    if (peer.closed) return;
    peer.closed = true;
    leaveCurrentRoom(peer);
    peers.delete(peer.id);
  };
  socket.on('close', cleanup);
  socket.on('error', cleanup);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`HOLD_THE_TUNA_RELAY_READY port=${PORT}`);
});
