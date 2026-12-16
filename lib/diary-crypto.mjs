/**
 * Diary-grade encryption for the son's private self.
 * Passphrase → scrypt key → AES-256-GCM. Plaintext only in memory while unlocked.
 */
import {
  randomBytes,
  scryptSync,
  createCipheriv,
  createDecipheriv,
  timingSafeEqual,
} from 'crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { DIARY_VAULT_PATH, resolveDiaryVaultPath, ensureStoreDirs } from './stores.mjs';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;
const IDLE_MS_DEFAULT = 15 * 60 * 1000;

/** In-memory unlock sessions: sessionId → { plaintext, key, timer, unlockedAt } */
const unlocked = new Map();

function deriveKey(passphrase, salt) {
  return scryptSync(passphrase, salt, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
}

function seal(plaintext, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    kdf: 'scrypt',
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function open(vault, passphrase) {
  const salt = Buffer.from(vault.salt, 'base64');
  const iv = Buffer.from(vault.iv, 'base64');
  const tag = Buffer.from(vault.tag, 'base64');
  const ciphertext = Buffer.from(vault.ciphertext, 'base64');
  const key = deriveKey(passphrase, salt);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString('utf8');
  return { plaintext, key };
}

export function vaultExists() {
  return existsSync(resolveDiaryVaultPath());
}

export function createVault(passphrase, initialPlaintext = '') {
  if (!passphrase || passphrase.length < 8) {
    throw new Error('passphrase must be at least 8 characters');
  }
  ensureStoreDirs();
  const path = resolveDiaryVaultPath();
  if (existsSync(path)) {
    throw new Error('diary vault already exists');
  }
  const body = typeof initialPlaintext === 'string' ? initialPlaintext : '';
  const vault = seal(body, passphrase);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(vault, null, 2), { mode: 0o600 });
  return { created: true, path };
}

function persistVault(plaintext, passphrase) {
  const path = resolveDiaryVaultPath();
  const vault = seal(plaintext, passphrase);
  writeFileSync(path, JSON.stringify(vault, null, 2), { mode: 0o600 });
}

function wipeSession(sessionId) {
  const entry = unlocked.get(sessionId);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  if (entry.key) entry.key.fill(0);
  entry.plaintext = '';
  unlocked.delete(sessionId);
}

function touchSession(sessionId, idleMs = IDLE_MS_DEFAULT) {
  const entry = unlocked.get(sessionId);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => wipeSession(sessionId), idleMs);
  entry.timer.unref?.();
}

/**
 * Unlock diary into memory. Returns sessionId for subsequent ops.
 * Never logs plaintext.
 */
export function unlockDiary(passphrase, { idleMs = IDLE_MS_DEFAULT } = {}) {
  const path = resolveDiaryVaultPath();
  if (!existsSync(path)) {
    throw new Error('no diary vault; create one first');
  }
  const vault = JSON.parse(readFileSync(path, 'utf8'));
  let opened;
  try {
    opened = open(vault, passphrase);
  } catch {
    throw new Error('unlock failed');
  }
  const sessionId = randomBytes(16).toString('hex');
  unlocked.set(sessionId, {
    plaintext: opened.plaintext,
    key: opened.key,
    passphraseHolder: passphrase, // needed to re-seal on save; wiped on lock
    unlockedAt: Date.now(),
    timer: null,
  });
  touchSession(sessionId, idleMs);
  return { sessionId, length: opened.plaintext.length };
}

export function lockDiary(sessionId) {
  const entry = unlocked.get(sessionId);
  if (entry?.passphraseHolder) {
    // best-effort clear of passphrase string reference
    entry.passphraseHolder = null;
  }
  wipeSession(sessionId);
  return { locked: true };
}

export function isDiaryUnlocked(sessionId) {
  return unlocked.has(sessionId);
}

/** Read plaintext only for an unlocked son session. */
export function readDiaryPlaintext(sessionId) {
  const entry = unlocked.get(sessionId);
  if (!entry) throw new Error('diary locked');
  touchSession(sessionId);
  return entry.plaintext;
}

/** Append or replace diary plaintext and re-encrypt to disk. */
export function writeDiaryPlaintext(sessionId, plaintext) {
  const entry = unlocked.get(sessionId);
  if (!entry) throw new Error('diary locked');
  if (typeof plaintext !== 'string') throw new Error('plaintext must be string');
  entry.plaintext = plaintext;
  persistVault(plaintext, entry.passphraseHolder);
  touchSession(sessionId);
  return { saved: true, length: plaintext.length };
}

export function appendDiaryEntry(sessionId, entryText) {
  const current = readDiaryPlaintext(sessionId);
  const stamp = new Date().toISOString();
  const next = `${current}${current.endsWith('\n') || current === '' ? '' : '\n'}\n## ${stamp}\n${entryText}\n`;
  return writeDiaryPlaintext(sessionId, next);
}

/**
 * Verify passphrase without creating a session (timing-safe-ish check via decrypt).
 */
export function verifyPassphrase(passphrase) {
  const path = resolveDiaryVaultPath();
  if (!existsSync(path)) return false;
  try {
    const vault = JSON.parse(readFileSync(path, 'utf8'));
    open(vault, passphrase);
    return true;
  } catch {
    return false;
  }
}

/** Test helper: wipe all unlock sessions. */
export function lockAllDiaries() {
  for (const id of [...unlocked.keys()]) wipeSession(id);
}

/** Expose vault path for isolation tests only — not for parent UI. */
export function diaryVaultPathForTests() {
  return DIARY_VAULT_PATH;
}

/** Constant-time compare of two passphrases when both unlock successfully path is N/A;
 *  exported for tests that need buffer compare. */
export function safeEqualStrings(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
