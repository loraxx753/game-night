import { createServer } from 'http';
import { Server } from 'socket.io';
import { readFileSync, existsSync, statSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join, normalize, resolve, sep } from 'path';
import {
  createCommunicationRoom,
  getRoom,
  bindSocket,
  handleChat,
  getTranscript,
  diaryStatus,
  setupDiary,
  unlockSonDiary,
  lockSonDiary,
  SESSION,
} from './lib/communication-rooms.mjs';
import { DIARY_DIR, PARENT_PACK_DIR, ensureStoreDirs } from './lib/stores.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
ensureStoreDirs();

const ROOT = resolve(__dirname);

function isBlockedStaticPath(fullPath) {
  const diary = DIARY_DIR.endsWith(sep) ? DIARY_DIR : DIARY_DIR + sep;
  // Never serve diary vault or any file under diary/
  if (fullPath === DIARY_DIR || fullPath.startsWith(diary)) return true;
  // Never serve .env
  if (fullPath.endsWith(`${sep}.env`) || fullPath.endsWith(`${sep}.env.local`)) return true;
  return false;
}

function safeJoinPublic(urlPath) {
  let filePath = urlPath === '/' ? '/index.html' : urlPath;
  filePath = filePath.split('?')[0].split('#')[0];
  const decoded = decodeURIComponent(filePath);
  const normalized = normalize(decoded).replace(/^(\.\.(\/|\\|$))+/, '');
  const full = resolve(join(ROOT, normalized));
  if (full !== ROOT && !full.startsWith(ROOT + sep)) {
    return null;
  }
  if (isBlockedStaticPath(full)) return null;
  return full;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  // --- Communication HTTP API (no diary plaintext ever returned to parent) ---
  if (url.pathname.startsWith('/api/communication/')) {
    try {
      if (req.method === 'GET' && url.pathname === '/api/communication/diary-status') {
        return sendJson(res, 200, diaryStatus());
      }

      if (req.method === 'POST' && url.pathname === '/api/communication/rooms') {
        const body = await readBody(req);
        const sessionType = body.sessionType || SESSION.PARENT_SOLO;
        const room = createCommunicationRoom(sessionType, {
          parentName: body.parentName || 'Parent',
        });
        return sendJson(res, 200, { success: true, room });
      }

      if (req.method === 'POST' && url.pathname === '/api/communication/diary/setup') {
        const body = await readBody(req);
        const result = setupDiary(body.passphrase, body.initialText || '');
        return sendJson(res, 200, { success: true, ...result });
      }

      if (req.method === 'GET' && url.pathname.startsWith('/api/communication/rooms/')) {
        const parts = url.pathname.split('/');
        const roomCode = parts[4];
        const room = getRoom(roomCode);
        if (!room) return sendJson(res, 404, { success: false, error: 'room not found' });
        const role = url.searchParams.get('role') || 'parent';
        if (parts[5] === 'transcript') {
          const transcript = getTranscript(roomCode, role);
          return sendJson(res, 200, { success: true, transcript });
        }
        return sendJson(res, 200, {
          success: true,
          room: {
            roomCode: room.roomCode,
            sessionType: room.sessionType,
            members: room.members.map((m) => ({ id: m.id, role: m.role, name: m.name })),
          },
        });
      }

      return sendJson(res, 404, { success: false, error: 'not found' });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message || 'error' });
    }
  }

  // Block direct pack listing via naive directory? Allow reading pack markdown as static is ok
  // (parent-facing). Diary blocked above.

  const fullPath = safeJoinPublic(url.pathname);
  if (!fullPath || !existsSync(fullPath) || !statSync(fullPath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('File not found');
    return;
  }

  try {
    const content = readFileSync(fullPath);
    const ext = fullPath.split('.').pop();
    const contentTypes = {
      html: 'text/html; charset=utf-8',
      js: 'text/javascript',
      mjs: 'text/javascript',
      css: 'text/css',
      json: 'application/json',
      md: 'text/markdown; charset=utf-8',
    };
    res.writeHead(200, { 'Content-Type': contentTypes[ext] || 'text/plain' });
    res.end(content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('File not found');
  }
});

const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

// Legacy poker rooms
const pokerRooms = new Map();

io.on('connection', (socket) => {
  console.log(`Client connected: ${socket.id}`);

  // -------- Communication sessions --------
  socket.on('comm:create', (data, callback) => {
    try {
      const room = createCommunicationRoom(data?.sessionType || SESSION.PARENT_SOLO, {
        parentName: data?.parentName || 'Parent',
      });
      const role = data?.role || (data?.sessionType === SESSION.SON_DIARY ? 'son' : 'parent');
      const name = data?.name || data?.parentName || (role === 'son' ? 'Son' : 'Parent');
      bindSocket(room.roomCode, role, socket.id, name);
      socket.join(`comm:${room.roomCode}`);
      socket.commRoom = room.roomCode;
      socket.commRole = role;
      callback?.({ success: true, room: getRoom(room.roomCode) ? {
        roomCode: room.roomCode,
        sessionType: getRoom(room.roomCode).sessionType,
        members: getRoom(room.roomCode).members.map((m) => ({ id: m.id, role: m.role, name: m.name })),
        inviteEnabled: true,
      } : room });
    } catch (err) {
      callback?.({ success: false, error: err.message });
    }
  });

  socket.on('comm:join', (data, callback) => {
    try {
      const roomCode = String(data?.roomCode || '').toUpperCase();
      const room = getRoom(roomCode);
      if (!room) {
        callback?.({ success: false, error: 'Room not found' });
        return;
      }
      const role = data?.role || 'son';
      const view = bindSocket(roomCode, role, socket.id, data?.name);
      socket.join(`comm:${roomCode}`);
      socket.commRoom = roomCode;
      socket.commRole = role;
      io.to(`comm:${roomCode}`).emit('comm:room', view);
      callback?.({ success: true, room: view });
    } catch (err) {
      callback?.({ success: false, error: err.message });
    }
  });

  socket.on('comm:diary-setup', (data, callback) => {
    try {
      const result = setupDiary(data?.passphrase, data?.initialText || '');
      callback?.({ success: true, ...result });
    } catch (err) {
      callback?.({ success: false, error: err.message });
    }
  });

  socket.on('comm:diary-status', (_data, callback) => {
    callback?.({ success: true, ...diaryStatus() });
  });

  socket.on('comm:diary-unlock', (data, callback) => {
    try {
      const roomCode = socket.commRoom || data?.roomCode;
      if (socket.commRole === 'parent') {
        callback?.({ success: false, error: 'parent cannot unlock diary' });
        return;
      }
      const result = unlockSonDiary(roomCode, data?.passphrase);
      // Do not emit diary plaintext to the room
      socket.emit('comm:diary-unlocked', { unlocked: true });
      callback?.({ success: true, ...result });
    } catch (err) {
      callback?.({ success: false, error: err.message });
    }
  });

  socket.on('comm:diary-lock', (_data, callback) => {
    try {
      if (socket.commRoom) lockSonDiary(socket.commRoom);
      callback?.({ success: true, locked: true });
    } catch (err) {
      callback?.({ success: false, error: err.message });
    }
  });

  socket.on('comm:chat', async (data, callback) => {
    try {
      const roomCode = socket.commRoom || data?.roomCode;
      const room = getRoom(roomCode);
      if (!room) {
        callback?.({ success: false, error: 'room not found' });
        return;
      }
      // Parent must not chat on son_diary rooms
      if (room.sessionType === SESSION.SON_DIARY && socket.commRole === 'parent') {
        callback?.({ success: false, error: 'parent cannot access diary session' });
        return;
      }

      const result = await handleChat(roomCode, {
        role: socket.commRole || data?.role || 'parent',
        name: data?.name,
        text: data?.text || '',
        saveToDiary: Boolean(data?.saveToDiary) && room.sessionType === SESSION.SON_DIARY,
      });

      // Son diary: only emit to this socket (private). Parent/mediated: room broadcast.
      if (room.sessionType === SESSION.SON_DIARY) {
        socket.emit('comm:message', result.human);
        socket.emit('comm:message', result.ai);
      } else {
        io.to(`comm:${roomCode}`).emit('comm:message', result.human);
        io.to(`comm:${roomCode}`).emit('comm:message', result.ai);
      }
      callback?.({ success: true, ai: result.ai });
    } catch (err) {
      callback?.({ success: false, error: err.message });
    }
  });

  // -------- Legacy poker --------
  socket.on('create-room', (callback) => {
    const roomCode = Math.random().toString(36).slice(2, 8).toUpperCase();
    pokerRooms.set(roomCode, {
      host: socket.id,
      players: new Set(),
      gameType: 'poker',
    });
    socket.join(roomCode);
    socket.roomCode = roomCode;
    socket.isHost = true;
    callback?.({ success: true, roomCode });
  });

  socket.on('join-room', (data, callback) => {
    const { roomCode, playerId, chips } = data || {};
    const room = pokerRooms.get(roomCode);
    if (!room) {
      callback?.({ success: false, error: 'Room not found' });
      return;
    }
    socket.join(roomCode);
    room.players.add(playerId);
    socket.roomCode = roomCode;
    socket.playerId = playerId;
    socket.isHost = false;
    socket.emit('room-info', {
      roomCode,
      gameType: room.gameType || 'basic',
      playerCount: room.players.size,
    });
    socket.to(roomCode).emit('player-joined', { playerId, chips });
    callback?.({ success: true, roomCode });
  });

  socket.on('relay-message', (message) => {
    if (!socket.roomCode) return;
    const messageWithSender = { from: socket.id, ...message };
    if (message.targetPlayer) {
      const room = pokerRooms.get(socket.roomCode);
      if (room && room.players.has(message.targetPlayer)) {
        const targetSocket = Array.from(io.sockets.sockets.values()).find(
          (s) => s.roomCode === socket.roomCode && s.playerId === message.targetPlayer,
        );
        if (targetSocket) targetSocket.emit('message', messageWithSender);
      }
    } else {
      io.to(socket.roomCode).emit('message', messageWithSender);
    }
  });

  socket.on('send-message', (message) => {
    if (!socket.roomCode) return;
    io.to(socket.roomCode).emit('message', {
      from: socket.id,
      fromPlayerId: socket.playerId,
      ...message,
    });
  });

  socket.on('disconnect', () => {
    if (socket.commRoom && socket.commRole === 'son') {
      lockSonDiary(socket.commRoom);
    }
    if (socket.roomCode && pokerRooms.has(socket.roomCode)) {
      const room = pokerRooms.get(socket.roomCode);
      if (socket.isHost) {
        socket.to(socket.roomCode).emit('host-disconnected');
        pokerRooms.delete(socket.roomCode);
      } else {
        room.players.delete(socket.playerId);
        socket.to(socket.roomCode).emit('relay-message', {
          from: socket.id,
          type: 'player-left',
        });
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Game Night server on http://localhost:${PORT}`);
  console.log(`Communication: /parent.html  /son.html  /mediated.html`);
  console.log(`Parent pack dir: ${PARENT_PACK_DIR}`);
  console.log(`Diary dir (not served): ${DIARY_DIR}`);
});
