# PixelProTech Workflow Studio
Workflow builder and runner for PixelProTech Solutions (Pty) Ltd, Reg 2026/622131/07. Cloudflare Worker + KV + static PWA, flat root. Palette: stone `#f3f1ea`, ink `#07070a`, deep teal `#00705c` (a darker shade of the brand teal `#00d4aa` so it stays readable on light).

## Setup
```
npm install
npx wrangler kv namespace create STUDIO     # paste the id into wrangler.toml
cp .dev.vars.example .dev.vars              # local only, never commit
npx wrangler secret put OPENROUTER_API_KEY  # production secret
npx wrangler secret put STUDIO_TOKEN        # optional access code (or use Cloudflare Access)
npm test && npm run check
npm run dev      # local
npm run deploy
```
Variables (names only): `OPENROUTER_API_KEY` (secret), `OPENROUTER_MODEL`, `HTTP_ALLOWED_HOSTS`, `STUDIO_TOKEN` (secret, optional), `AI_BASE_URL` (optional), `CRED_<NAME>` (secrets for HTTP steps; workflows reference only `<NAME>`).

## Step types
manual_input, template, condition (exists, not_exists, equals, not_equals, contains, gt, gte, lt, lte), http_request (GET/POST, https, allowlisted hosts, no redirects, 8 s timeout), ai_call (OpenRouter), output. Steps run in list order; `needs` must point to earlier steps; `when` gates a step on a condition branch. Missing values fail a step except for exists/not_exists; numeric operators fail on non-numbers.
Workflow JSON format: `{ "schema": 1, "name", "steps": [{ "id", "name", "type", "needs", "when", "approval", "config" }] }`.

## Safety
POST steps and any step marked "requires approval" pause the run and show the exact action first; the server enforces this. Failed POST steps are never retried. Run records redact secret-like strings. Limits: 20 steps, 100 KB request, 25 s per execution call, 20 KB response.

## Honest limits
No scheduler (labelled "not configured"). No freeform drag canvas: the flow is an ordered node list with connectors, which is also the mobile editor. KV is eventually consistent and not atomic, so avoid double-clicking approve. Offline: the shell opens; loading, saving and running need the network. Runs execute inside one request, so long AI calls near the limit can fail. Run records expire after 90 days. Rate limiting is per-isolate memory.
