/**
 * Agent adapter with explicit context allowlists per session type.
 * Parent/mediated never receive diary. Diary sessions never receive pack/room.
 */
import { buildAllowedContext, SESSION, contextAllowlist } from './stores.mjs';

const AI_LABEL = 'AI';

function truncate(text, max = 4000) {
  if (!text) return '';
  return text.length <= max ? text : `${text.slice(0, max)}\n…`;
}

function formatTranscript(transcript) {
  if (!Array.isArray(transcript) || transcript.length === 0) return '(no prior messages)';
  return transcript
    .slice(-20)
    .map((m) => `${m.role || m.from || 'user'}: ${m.text || m.content || ''}`)
    .join('\n');
}

/**
 * Build the system + user prompt from an allowlisted context only.
 * Throws if diary sneaks into a non-diary session (buildAllowedContext already guards).
 */
export function buildPrompt(sessionType, { userMessage, pack, packFile, roomTranscript, diaryPlaintext } = {}) {
  const ctx = buildAllowedContext(sessionType, {
    pack,
    packFile,
    roomTranscript,
    diaryPlaintext,
  });

  if (sessionType === SESSION.PARENT_SOLO) {
    return {
      system: [
        'You help a parent understand how their autistic child tends to communicate.',
        'Use only the parent-facing pack. Never invent private diary contents.',
        'Do not claim certainty about internal state. Offer 1–3 possible readings and say when unsure.',
        'You are a practice partner, not the child.',
        '',
        '## Parent-facing pack',
        truncate(ctx.pack || '(empty pack)'),
      ].join('\n'),
      user: [
        '## Recent conversation',
        formatTranscript(ctx.roomTranscript),
        '',
        '## Parent message',
        userMessage || '',
      ].join('\n'),
      allowlist: ctx.allowlist,
      sessionType,
    };
  }

  if (sessionType === SESSION.MEDIATED) {
    return {
      system: [
        'You are a labeled helper seat in a shared room with a parent and a child.',
        'Use only the parent-facing pack and live room messages. You have NO diary access.',
        'Never speak as the child without labeling it as a guess.',
        'Prefer short possible meanings and optional clearer rephrases. Say when unsure.',
        '',
        '## Parent-facing pack',
        truncate(ctx.pack || '(empty pack)'),
      ].join('\n'),
      user: [
        '## Room transcript',
        formatTranscript(ctx.roomTranscript),
        '',
        '## Latest message',
        userMessage || '',
      ].join('\n'),
      allowlist: ctx.allowlist,
      sessionType,
    };
  }

  if (sessionType === SESSION.SON_DIARY) {
    return {
      system: [
        'You are the son\'s private self — as secure as a diary.',
        'Only the diary contents below exist for you. No parent pack. No shared room.',
        'Be a reflective, private companion. Do not suggest sharing diary contents with anyone.',
        '',
        '## Diary',
        truncate(ctx.diaryPlaintext || '(empty diary)'),
      ].join('\n'),
      user: userMessage || '',
      allowlist: ctx.allowlist,
      sessionType,
    };
  }

  throw new Error(`unknown session type: ${sessionType}`);
}

/** Assert prompt payload never contains diary when disallowlisted. */
export function assertPromptIsolation(prompt) {
  const allow = prompt.allowlist || contextAllowlist(prompt.sessionType);
  if (!allow.diary) {
    const blob = `${prompt.system}\n${prompt.user}`;
    if (/\n## Diary\n/.test(blob)) {
      throw new Error('isolation breach: diary section in non-diary prompt');
    }
  }
  if (!allow.pack) {
    const blob = `${prompt.system}\n${prompt.user}`;
    if (/\n## Parent-facing pack\n/.test(blob)) {
      throw new Error('isolation breach: pack section in diary prompt');
    }
  }
  return true;
}

/**
 * Offline / test responder — uses pack or diary snippets, no network.
 * Still goes through buildPrompt + isolation asserts.
 */
export function localRespond(sessionType, parts) {
  const prompt = buildPrompt(sessionType, parts);
  assertPromptIsolation(prompt);
  const msg = (parts.userMessage || '').trim();

  if (sessionType === SESSION.SON_DIARY) {
    return {
      role: AI_LABEL,
      text: msg
        ? `Private note received. I'm only holding your diary — nothing leaves this unlock. You wrote about: “${msg.slice(0, 120)}${msg.length > 120 ? '…' : ''}”. Want to add that to the diary, or keep talking?`
        : 'Diary is unlocked. This space is only yours.',
      source: 'local',
      sessionType,
      allowlist: prompt.allowlist,
    };
  }

  const pack = prompt.system.includes('(empty pack)')
    ? ''
    : (parts.pack || '');

  if (sessionType === SESSION.PARENT_SOLO) {
    const hint = pack
      ? 'From the parent-facing pack, I can only use shared patterns — not anything private.'
      : 'The parent-facing pack is empty; add packs/parent/communication.md for richer practice.';
    return {
      role: AI_LABEL,
      text: [
        hint,
        msg
          ? `About “${msg.slice(0, 160)}${msg.length > 160 ? '…' : ''}”: possible readings (uncertain): (1) literal request, (2) overload / need for space, (3) preference stated bluntly. Which fits the moment?`
          : 'Ask what a phrase might mean, or practice a reply. I will stay uncertain on purpose.',
      ].join('\n\n'),
      source: 'local',
      sessionType,
      allowlist: prompt.allowlist,
    };
  }

  // mediated
  return {
    role: AI_LABEL,
    text: [
      '[Helper — not speaking as anyone in the room]',
      msg
        ? `Possible meanings for the latest line (guesses): (1) direct need, (2) boundary, (3) topic change. Pack-only context; diary is not available here.`
        : 'I can help rephrase when someone posts. I cannot see the diary.',
    ].join('\n'),
    source: 'local',
    sessionType,
    allowlist: prompt.allowlist,
  };
}

/**
 * Optional OpenAI-compatible chat. Falls back to localRespond if no key.
 */
export async function respond(sessionType, parts) {
  const prompt = buildPrompt(sessionType, parts);
  assertPromptIsolation(prompt);

  const key = process.env.OPENAI_API_KEY;
  const base = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';

  if (!key) {
    return localRespond(sessionType, parts);
  }

  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      temperature: 0.4,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    console.error('AI request failed (no diary logged):', res.status);
    return {
      ...localRespond(sessionType, parts),
      text: `AI upstream error (${res.status}). Local fallback:\n\n${localRespond(sessionType, parts).text}`,
      upstreamError: true,
      detail: errText.slice(0, 200),
    };
  }

  const data = await res.json();
  const text = data.choices?.[0]?.message?.content?.trim() || localRespond(sessionType, parts).text;
  return {
    role: AI_LABEL,
    text,
    source: 'openai',
    sessionType,
    allowlist: prompt.allowlist,
  };
}

export { SESSION, AI_LABEL };
