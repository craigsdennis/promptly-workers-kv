# AGENTS.md

## Project

Promptly is a Cloudflare Workers app built with Hono. It stores educational prompts in Workers KV and presents them sentence-by-sentence for talks and workshops.

## Commands

- `npm run dev`: start local Wrangler development.
- `npm run check`: run TypeScript checks.
- `npm run deploy`: deploy the Worker.
- `npm run types`: regenerate Worker binding types after changing `wrangler.jsonc`.

## Auth Model

- Public routes should stay public unless explicitly requested otherwise.
- `/login` is the intended Cloudflare Access-protected route.
- `/login` captures the Access email and creates a signed HttpOnly `promptly_session` cookie.
- Creation, editing, and deletion require a signed-in author.
- Edit and delete controls should only render when `authorEmail` matches the signed-in email.
- In production with blank `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD`, do not fall back to `local-author@promptly.dev` except on local hosts.
- `AUTH_SESSION_SECRET` should be configured as a Worker secret for production.

## Storage

- Prompt records are stored in KV with keys shaped as `prompt:<slug>`.
- Preserve existing prompt content and metadata unless the task explicitly asks to change it.
- Use `wrangler kv ... --remote` for deployed KV data. Without `--remote`, Wrangler writes local state.

## Editing Guidance

- Keep changes small and direct; this is a single-file Worker in `src/index.ts`.
- Do not add dependencies unless needed.
- Keep docs in `README.md` current when changing routes, auth, KV shape, or deployment setup.
- Run `npm run check` after TypeScript changes.

## Deployment Notes

- Ask before deploying unless the user explicitly requests deployment or the previous workflow clearly included it.
- Never print or hardcode secret values.
- Use `npx wrangler secret put AUTH_SESSION_SECRET` to set the session secret interactively or from a secure temporary file.
