/**
 * Communication session rooms: parent_solo, son_diary, mediated.
 * Diary plaintext never enters parent or mediated room state.
 */
import { randomBytes } from 'crypto';
import {
  SESSION,
  ensureStoreDirs,
  readParentPack,
  assertNoDiaryAccess,
  contextAllowlist,
} from './stores.mjs';
import {
  vaultExists,
  createVault,
  unlockDiary,
  lockDiary,
  isDiaryUnlocked,
  readDiaryPlaintext,
  appendDiaryEntry,
  writeDiaryPlaintext,
} from './diary-crypto.mjs';
import { respond, SESSION as AGENT_SESSION, AI_LABEL } from './agent-adapter.mjs';

function code() {
  return randomBytes(3).toString('hex').toUpperCase();
}

/** roomCode → room state */
const rooms = new Map();

function publicRoomView(room) {
  return {
    roomCode: room.roomCode,
    sessionType: room.sessionType,
    members: room.members.map((m) => ({
      id: m.id,
      role: m.role,
      name: m.name,
    })),
    inviteEnabled: room.sessionType === SESSION.PARENT_SOLO || room.sessionType === SESSION.MEDIATED,
  };
}

export function createCommunicationRoom(sessionType, { parentName = 'Parent' } = {}) {
  ensureStoreDirs();
  if (![SESSION.PARENT_SOLO, SESSION.SON_DIARY, SESSION.MEDIATED].includes(sessionType)) {
    throw new Error('invalid session type');
  }

  if (sessionType === SESSION.PARENT_SOLO || sessionType === SESSION.MEDIATED) {
    assertNoDiaryAccess(sessionType);
  }

  const roomCode = code();
  const room = {
    roomCode,
    sessionType,
    members: [],
    transcript: [], // { role, name, text, at, ai? } — never diary plaintext dumps
    diarySessionId: null,
    createdAt: Date.now(),
  };

  if (sessionType === SESSION.PARENT_SOLO || sessionType === SESSION.MEDIATED) {
    room.members.push({
      id: 'parent',
      role: 'parent',
      name: parentName,
      socketId: null,
    });
  }

  rooms.set(roomCode, room);
  return publicRoomView(room);
}

export function getRoom(roomCode) {
  return rooms.get(String(roomCode || '').toUpperCase()) || null;
}

export function bindSocket(roomCode, role, socketId, name) {
  const room = getRoom(roomCode);
  if (!room) throw new Error('room not found');

  if (role === 'parent') {
    let member = room.members.find((m) => m.role === 'parent');
    if (!member) {
      member = { id: 'parent', role: 'parent', name: name || 'Parent', socketId };
      room.members.push(member);
    } else {
      member.socketId = socketId;
      if (name) member.name = name;
    }
    return publicRoomView(room);
  }

  if (role === 'son') {
    if (room.sessionType === SESSION.PARENT_SOLO) {
      // Promoting parent solo → mediated when son joins
      room.sessionType = SESSION.MEDIATED;
      assertNoDiaryAccess(SESSION.MEDIATED);
    }
    if (room.sessionType !== SESSION.MEDIATED && room.sessionType !== SESSION.SON_DIARY) {
      throw new Error('son cannot join this room type');
    }
    let member = room.members.find((m) => m.role === 'son');
    if (!member) {
      member = { id: 'son', role: 'son', name: name || 'Son', socketId };
      room.members.push(member);
    } else {
      member.socketId = socketId;
      if (name) member.name = name;
    }
    return publicRoomView(room);
  }

  throw new Error('invalid role');
}

export function diaryStatus() {
  return { exists: vaultExists() };
}

export function setupDiary(passphrase, initialText = '') {
  return createVault(passphrase, initialText);
}

export function unlockSonDiary(roomCode, passphrase) {
  const room = getRoom(roomCode);
  if (!room) throw new Error('room not found');
  if (room.sessionType !== SESSION.SON_DIARY) {
    throw new Error('diary unlock only on son_diary sessions');
  }
  if (room.diarySessionId && isDiaryUnlocked(room.diarySessionId)) {
    lockDiary(room.diarySessionId);
  }
  const { sessionId, length } = unlockDiary(passphrase);
  room.diarySessionId = sessionId;
  return { unlocked: true, length };
}

export function lockSonDiary(roomCode) {
  const room = getRoom(roomCode);
  if (!room) return { locked: true };
  if (room.diarySessionId) {
    lockDiary(room.diarySessionId);
    room.diarySessionId = null;
  }
  return { locked: true };
}

function pushTranscript(room, entry) {
  // Never accept a field named diaryPlaintext into shared transcript
  const safe = {
    role: entry.role,
    name: entry.name,
    text: String(entry.text || ''),
    at: new Date().toISOString(),
    ai: Boolean(entry.ai),
  };
  room.transcript.push(safe);
  if (room.transcript.length > 200) {
    room.transcript.splice(0, room.transcript.length - 200);
  }
  return safe;
}

/**
 * Handle a human chat message and optionally produce an AI reply.
 * Isolation: diary only loaded for SON_DIARY; never for parent/mediated.
 */
export async function handleChat(roomCode, { role, name, text, saveToDiary = false }) {
  const room = getRoom(roomCode);
  if (!room) throw new Error('room not found');

  const allow = contextAllowlist(room.sessionType);
  const human = pushTranscript(room, {
    role,
    name: name || role,
    text,
    ai: false,
  });

  let diaryPlaintext;
  if (allow.diary) {
    if (!room.diarySessionId || !isDiaryUnlocked(room.diarySessionId)) {
      throw new Error('diary locked — unlock first');
    }
    diaryPlaintext = readDiaryPlaintext(room.diarySessionId);
    if (saveToDiary && text) {
      appendDiaryEntry(room.diarySessionId, text);
      diaryPlaintext = readDiaryPlaintext(room.diarySessionId);
    }
  } else {
    // Belt: ensure we never accidentally read diary
    diaryPlaintext = undefined;
  }

  const pack = allow.pack ? readParentPack() : undefined;
  const roomTranscript = allow.roomTranscript
    ? room.transcript.map((m) => ({ role: m.role, text: m.text }))
    : undefined;

  // Final isolation check before agent call
  if (!allow.diary && diaryPlaintext != null) {
    throw new Error('isolation breach before agent');
  }

  const ai = await respond(room.sessionType, {
    userMessage: text,
    pack,
    roomTranscript,
    diaryPlaintext,
  });

  if (ai.allowlist && ai.allowlist.diary !== allow.diary) {
    throw new Error('agent allowlist mismatch');
  }

  const aiEntry = pushTranscript(room, {
    role: AI_LABEL,
    name: AI_LABEL,
    text: ai.text,
    ai: true,
  });

  return {
    human,
    ai: aiEntry,
    room: publicRoomView(room),
    transcript: room.sessionType === SESSION.SON_DIARY
      ? room.transcript // son's own session only
      : room.transcript,
  };
}

export function getTranscript(roomCode, requesterRole) {
  const room = getRoom(roomCode);
  if (!room) throw new Error('room not found');
  // Parent must never get a diary dump endpoint — transcript for diary rooms
  // is only for the son session itself.
  if (room.sessionType === SESSION.SON_DIARY && requesterRole === 'parent') {
    throw new Error('parent cannot read diary session transcript');
  }
  return room.transcript.slice();
}

/** Test helper */
export function _resetRoomsForTests() {
  for (const room of rooms.values()) {
    if (room.diarySessionId) lockDiary(room.diarySessionId);
  }
  rooms.clear();
}

export { SESSION, AI_LABEL, writeDiaryPlaintext, readDiaryPlaintext, isDiaryUnlocked };
