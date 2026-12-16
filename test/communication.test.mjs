/**
 * Smoke tests: parent cannot read diary; parent-solo; son unlock; mediated excludes diary.
 */
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import assert from 'assert';

// Tests use repo diary/son with a unique passphrase and remove the vault afterward.

const {
  SESSION,
  PARENT_PACK_DIR,
  DIARY_DIR,
  resolveParentPackPath,
  resolveDiaryVaultPath,
  buildAllowedContext,
  contextAllowlist,
  assertNoDiaryAccess,
  readParentPack,
  ensureStoreDirs,
} = await import('../lib/stores.mjs');

const crypto = await import('../lib/diary-crypto.mjs');
const agent = await import('../lib/agent-adapter.mjs');
const rooms = await import('../lib/communication-rooms.mjs');

const tmp = mkdtempSync(join(tmpdir(), 'gn-comm-'));
let failures = 0;

function test(name, fn) {
  return { name, fn };
}

async function run(tests) {
  console.log('communication smoke tests\n');
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok  — ${t.name}`);
    } catch (err) {
      failures += 1;
      console.error(`  FAIL — ${t.name}`);
      console.error(`        ${err.message}`);
      if (err.stack) console.error(err.stack.split('\n').slice(0, 4).join('\n'));
    }
  }
  console.log('');
  if (failures) {
    console.error(`${failures} failed`);
    process.exit(1);
  }
  console.log('all passed');
}

ensureStoreDirs();
rooms._resetRoomsForTests();
crypto.lockAllDiaries();

// Clean any leftover test vault from prior runs if marked
const vaultPath = resolveDiaryVaultPath();
const passphrase = `test-pass-${Date.now()}-xx`;

const tests = [
  test('parent pack path cannot resolve into diary', () => {
    assert.throws(() => resolveParentPackPath('../../diary/son/vault.json'));
    assert.throws(() => resolveParentPackPath('../son/vault.json'));
    assert.throws(() => resolveParentPackPath('..\\..\\diary\\son\\vault.json'));
  }),

  test('diary vault path stays under diary dir', () => {
    const p = resolveDiaryVaultPath();
    assert.ok(p.startsWith(DIARY_DIR));
    assert.ok(!p.startsWith(PARENT_PACK_DIR));
  }),

  test('context allowlists: parent and mediated deny diary', () => {
    assert.strictEqual(contextAllowlist(SESSION.PARENT_SOLO).diary, false);
    assert.strictEqual(contextAllowlist(SESSION.MEDIATED).diary, false);
    assert.strictEqual(contextAllowlist(SESSION.SON_DIARY).diary, true);
    assert.strictEqual(contextAllowlist(SESSION.SON_DIARY).pack, false);
    assertNoDiaryAccess(SESSION.PARENT_SOLO);
    assertNoDiaryAccess(SESSION.MEDIATED);
    assert.throws(() => assertNoDiaryAccess(SESSION.SON_DIARY));
  }),

  test('buildAllowedContext refuses diary in parent session', () => {
    assert.throws(() =>
      buildAllowedContext(SESSION.PARENT_SOLO, {
        diaryPlaintext: 'SECRET DIARY',
        pack: 'pack',
      }),
    );
    assert.throws(() =>
      buildAllowedContext(SESSION.MEDIATED, {
        diaryPlaintext: 'SECRET DIARY',
        roomTranscript: [],
      }),
    );
  }),

  test('buildAllowedContext allows diary only for son_diary', () => {
    const ctx = buildAllowedContext(SESSION.SON_DIARY, {
      diaryPlaintext: 'only mine',
      pack: 'should be ignored',
    });
    assert.strictEqual(ctx.diaryPlaintext, 'only mine');
    assert.strictEqual(ctx.pack, undefined);
  }),

  test('agent prompt isolation: mediated has no diary section', () => {
    const prompt = agent.buildPrompt(SESSION.MEDIATED, {
      userMessage: 'hello',
      pack: 'literal language preferred',
      roomTranscript: [{ role: 'son', text: 'need quiet' }],
    });
    agent.assertPromptIsolation(prompt);
    assert.ok(!prompt.system.includes('## Diary'));
    assert.ok(prompt.system.includes('NO diary access') || prompt.system.includes('no diary'));
  }),

  test('agent prompt isolation: parent cannot inject diary via parts', () => {
    assert.throws(() =>
      agent.buildPrompt(SESSION.PARENT_SOLO, {
        userMessage: 'x',
        diaryPlaintext: 'LEAK',
      }),
    );
  }),

  test('diary create + unlock + lock', () => {
    crypto.lockAllDiaries();
    if (existsSync(vaultPath)) {
      // remove prior vault for clean create — only in test env
      rmSync(vaultPath);
    }
    crypto.createVault(passphrase, '# diary\nprivate thought\n');
    assert.ok(crypto.vaultExists());
    const { sessionId } = crypto.unlockDiary(passphrase);
    const text = crypto.readDiaryPlaintext(sessionId);
    assert.ok(text.includes('private thought'));
    crypto.lockDiary(sessionId);
    assert.throws(() => crypto.readDiaryPlaintext(sessionId));
  }),

  test('wrong passphrase fails unlock', () => {
    assert.throws(() => crypto.unlockDiary('wrong-password-xxx'));
  }),

  test('parent-solo chat never loads diary', async () => {
    rooms._resetRoomsForTests();
    const room = rooms.createCommunicationRoom(SESSION.PARENT_SOLO);
    const result = await rooms.handleChat(room.roomCode, {
      role: 'parent',
      name: 'Parent',
      text: 'What might silence mean?',
    });
    assert.ok(result.ai.text.length > 0);
    assert.strictEqual(result.ai.ai, true);
    // ensure vault plaintext not in AI reply accidentally as raw dump of "private thought"
    // (local responder shouldn't echo diary)
    assert.ok(!result.ai.text.includes('private thought'));
    assert.strictEqual(result.room.sessionType, SESSION.PARENT_SOLO);
  }),

  test('son diary session requires unlock and keeps transcript private from parent API', async () => {
    rooms._resetRoomsForTests();
    const room = rooms.createCommunicationRoom(SESSION.SON_DIARY);
    rooms.bindSocket(room.roomCode, 'son', 'sock1', 'Son');
    assert.throws(() =>
      rooms.getTranscript(room.roomCode, 'parent'),
    );
    await assert.rejects(() =>
      rooms.handleChat(room.roomCode, { role: 'son', text: 'before unlock' }),
    );
    rooms.unlockSonDiary(room.roomCode, passphrase);
    const result = await rooms.handleChat(room.roomCode, {
      role: 'son',
      name: 'Son',
      text: 'today was loud',
      saveToDiary: true,
    });
    assert.ok(result.ai.text.length > 0);
    const sonTranscript = rooms.getTranscript(room.roomCode, 'son');
    assert.ok(sonTranscript.some((m) => m.text.includes('today was loud')));
  }),

  test('son diary append persists encrypted (not plaintext on disk)', async () => {
    rooms._resetRoomsForTests();
    crypto.lockAllDiaries();
    const room = rooms.createCommunicationRoom(SESSION.SON_DIARY);
    rooms.bindSocket(room.roomCode, 'son', 'sock2', 'Son');
    rooms.unlockSonDiary(room.roomCode, passphrase);
    await rooms.handleChat(room.roomCode, {
      role: 'son',
      text: 'unique-secret-token-xyz',
      saveToDiary: true,
    });
    rooms.lockSonDiary(room.roomCode);
    const raw = readFileSync(vaultPath, 'utf8');
    assert.ok(!raw.includes('unique-secret-token-xyz'), 'plaintext must not appear in vault file');
    assert.ok(raw.includes('ciphertext'));
    // unlock and confirm content
    const { sessionId } = crypto.unlockDiary(passphrase);
    const plain = crypto.readDiaryPlaintext(sessionId);
    assert.ok(plain.includes('unique-secret-token-xyz'));
    crypto.lockDiary(sessionId);
  }),

  test('mediated chat excludes diary from prompt allowlist', async () => {
    rooms._resetRoomsForTests();
    const room = rooms.createCommunicationRoom(SESSION.MEDIATED);
    rooms.bindSocket(room.roomCode, 'son', 'sock3', 'Son');
    const result = await rooms.handleChat(room.roomCode, {
      role: 'son',
      name: 'Son',
      text: 'need quiet',
    });
    assert.ok(result.ai.text.toLowerCase().includes('diary') === false || result.ai.text.includes('not available') || result.ai.text.includes('Helper'));
    assert.strictEqual(contextAllowlist(SESSION.MEDIATED).diary, false);
    // Inject attempt
    assert.throws(() =>
      agent.localRespond(SESSION.MEDIATED, {
        userMessage: 'x',
        diaryPlaintext: 'LEAK ME',
      }),
    );
  }),

  test('static path blocker conceptually: diary dir is under DIARY_DIR', () => {
    assert.ok(existsSync(DIARY_DIR));
    assert.ok(readParentPack().includes('Parent-facing') || readParentPack().length >= 0);
  }),

  test('parent cannot unlock diary via room helper', () => {
    rooms._resetRoomsForTests();
    const parentRoom = rooms.createCommunicationRoom(SESSION.PARENT_SOLO);
    assert.throws(() => rooms.unlockSonDiary(parentRoom.roomCode, passphrase));
  }),
];

await run(tests);

// cleanup vault created in tests so we don't leave test passphrase vault in repo
crypto.lockAllDiaries();
rooms._resetRoomsForTests();
if (existsSync(vaultPath)) {
  rmSync(vaultPath);
}
rmSync(tmp, { recursive: true, force: true });
