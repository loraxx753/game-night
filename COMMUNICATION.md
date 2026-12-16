# Local communication persona

Parent-solo practice AI, son diary-grade private self, optional mediated room.

## Privacy model

| Store | Who | Used by | Never used by |
| --- | --- | --- | --- |
| `packs/parent/` | Parent / host | Parent solo AI, mediated helper | Son diary UI |
| `diary/son/vault.json` (encrypted) | Son passphrase | Son diary AI only | Parent UI, parent AI, mediated prompts, static HTTP |

Diary is AES-256-GCM at rest. Unlock holds plaintext in memory only; lock/idle/disconnect wipes it. The HTTP server refuses to serve anything under `diary/`.

## Run

```bash
npm install
npm start
```

- Parent: http://localhost:3000/parent.html  
- Son diary: http://localhost:3000/son.html  
- Mediated: http://localhost:3000/mediated.html  

Optional: set `OPENAI_API_KEY` (and optional `OPENAI_BASE_URL` / `OPENAI_MODEL`) for live LLM replies. Without a key, a local pack-aware responder is used.

## Tests

```bash
npm test
```

## Limits

Same as a paper diary in the house: an OS admin on this machine can attack the ciphertext. No cloud sync in v1.
