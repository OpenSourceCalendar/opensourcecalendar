# Open Source Calendar: notes for AI coding tools

Open-source appointment booking software that runs on Cloudflare (Workers, D1, R2), with a React front end.

## Setting it up for someone

If the person asks you to install, set up, self-host or deploy this, read and follow
`skills/self-host/SKILL.md` from start to finish.

Skills live in `skills/<name>/SKILL.md`.

## Rules that always apply

- Never print, echo or open a secret, a password or anything in `.secrets/`, and never ask for one in the chat.
- Never type the person's Cloudflare or Google password, and never click an approval button for them.
- If a command fails, stop and explain. Don't work around it.
- Don't run a command that waits for a typed answer.

## Working on the code

- Tests: `npm test` runs everything and is slow. Run one file with `npx vitest run test/<file>.test.ts`.
- Tests for the helper scripts: `npm run test:scripts`.
- Server code is in `src/worker/`, the React app in `src/react-app/`, database migrations in `migrations/`.
