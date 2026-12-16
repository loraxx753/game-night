/**
 * Hard path isolation between parent-facing pack and son diary.
 * Parent sessions must never resolve diary paths; diary sessions
 * must never write into the parent pack.
 */
import { mkdirSync, existsSync, readdirSync, readFileSync } from 'fs';
import { dirname, join, normalize, resolve, sep } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(join(__dirname, '..'));
export const PARENT_PACK_DIR = resolve(join(ROOT, 'packs', 'parent'));
export const DIARY_DIR = resolve(join(ROOT, 'diary', 'son'));
export const DIARY_VAULT_PATH = resolve(join(DIARY_DIR, 'vault.json'));

export const SESSION = Object.freeze({
  PARENT_SOLO: 'parent_solo',
  SON_DIARY: 'son_diary',
  MEDIATED: 'mediated',
});

function assertInside(baseDir, candidatePath, label) {
  const base = resolve(baseDir) + sep;
  const target = resolve(candidatePath);
  if (target !== resolve(baseDir) && !target.startsWith(base)) {
    throw new Error(`${label} path escapes store: ${candidatePath}`);
  }
  return target;
}

/** Ensure store directories exist. Does not create diary plaintext. */
export function ensureStoreDirs() {
  mkdirSync(PARENT_PACK_DIR, { recursive: true });
  mkdirSync(DIARY_DIR, { recursive: true });
}

/**
 * Resolve a file inside the parent pack only.
 * Throws if the path would touch the diary tree or escape the pack dir.
 */
export function resolveParentPackPath(relativePath = 'communication.md') {
  const raw = String(relativePath || '');
  if (raw.includes('\0') || raw.split(/[/\\]/).includes('..')) {
    throw new Error('parent pack path refuses traversal');
  }
  const safeRel = normalize(raw).replace(/^(\.\.(\/|\\|$))+/, '');
  if (safeRel.split(/[/\\]/).includes('..')) {
    throw new Error('parent pack path refuses traversal');
  }
  const full = assertInside(PARENT_PACK_DIR, join(PARENT_PACK_DIR, safeRel), 'parent pack');
  if (full.startsWith(DIARY_DIR + sep) || full === DIARY_DIR) {
    throw new Error('parent pack resolver refused diary path');
  }
  return full;
}

/**
 * Resolve the diary vault path only. Parent sessions must not call this.
 */
export function resolveDiaryVaultPath() {
  assertInside(DIARY_DIR, DIARY_VAULT_PATH, 'diary');
  if (DIARY_VAULT_PATH.startsWith(PARENT_PACK_DIR + sep)) {
    throw new Error('diary resolver refused parent pack path');
  }
  return DIARY_VAULT_PATH;
}

/** Context allowlists by session type — what the agent may see. */
export function contextAllowlist(sessionType) {
  switch (sessionType) {
    case SESSION.PARENT_SOLO:
      return Object.freeze({ pack: true, roomTranscript: true, diary: false });
    case SESSION.SON_DIARY:
      return Object.freeze({ pack: false, roomTranscript: false, diary: true });
    case SESSION.MEDIATED:
      return Object.freeze({ pack: true, roomTranscript: true, diary: false });
    default:
      throw new Error(`unknown session type: ${sessionType}`);
  }
}

/** Read parent pack markdown. Never opens diary files. */
export function readParentPack(relativePath = 'communication.md') {
  const path = resolveParentPackPath(relativePath);
  if (!existsSync(path)) {
    return '';
  }
  return readFileSync(path, 'utf8');
}

/** List parent pack filenames (not contents of diary). */
export function listParentPackFiles() {
  if (!existsSync(PARENT_PACK_DIR)) return [];
  return readdirSync(PARENT_PACK_DIR).filter((f) => f.endsWith('.md'));
}

/**
 * Assert a session type is not allowed to touch diary.
 * Used by parent/mediated code paths as a belt-and-suspenders check.
 */
export function assertNoDiaryAccess(sessionType) {
  const allow = contextAllowlist(sessionType);
  if (allow.diary) {
    throw new Error(`session ${sessionType} is diary-capable; refuse parent assert`);
  }
}

/**
 * Build a prompt context object that only includes allowed fields.
 * Passing diaryPlaintext into a non-diary session throws.
 */
export function buildAllowedContext(sessionType, parts = {}) {
  const allow = contextAllowlist(sessionType);
  const ctx = { sessionType, allowlist: allow };

  if (parts.diaryPlaintext != null && parts.diaryPlaintext !== '') {
    if (!allow.diary) {
      throw new Error(`diary content refused for session ${sessionType}`);
    }
    ctx.diaryPlaintext = parts.diaryPlaintext;
  }

  if (allow.pack) {
    ctx.pack = parts.pack ?? readParentPack(parts.packFile);
  } else if (parts.pack != null || parts.packFile != null) {
    // Silently drop pack for diary sessions — do not leak into prompt.
  }

  if (allow.roomTranscript) {
    ctx.roomTranscript = Array.isArray(parts.roomTranscript) ? parts.roomTranscript : [];
  }

  return ctx;
}
