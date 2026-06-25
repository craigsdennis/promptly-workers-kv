# Promptly

Promptly is a Cloudflare Workers app for storing educational AI prompts by slug and presenting them one sentence at a time. It is designed for talks, workshops, and demos where you want to teach a prompt sentence-by-sentence and let the audience take the prompt away.

## Features

- Hono server-side routes on Cloudflare Workers
- KV-backed prompt storage through the `PROMPTS` binding
- Slug-based prompt pages at `/p/:slug`
- Keyboard-driven talk mode with sentence focus, faded context, and progress
- Full-screen QR overlay with `Q`
- Light and dark modes
- Keyword highlighting for teaching vocabulary
- Copyable audience takeaway page at `/take/:slug`
- Optional deployed app, repository, and GitHub profile links
- GitHub login through a Cloudflare Access-protected `/login` route
- Author-only editing and deletion
- Signed session cookie for public pages after login
- Optional Access JWT validation for deployments that protect every route

## Requirements

- Node.js 20+
- A Cloudflare account
- Wrangler authenticated with your Cloudflare account
- A GitHub account for the Access login provider

Install dependencies:

```sh
npm install
```

Log in to Cloudflare if needed:

```sh
npx wrangler login
```

## Local Development

Run the Worker locally:

```sh
npm run dev
```

For local testing on `localhost`, Promptly falls back to `local-author@promptly.dev` as the author.

To simulate Cloudflare Access locally, send these request headers:

- `x-dev-user-email`: simulated authenticated user email
- `x-dev-github-username`: optional simulated GitHub username

Example:

```sh
curl -H "x-dev-user-email: you@example.com" \
  -H "x-dev-github-username: your-github-user" \
  http://localhost:8787
```

## KV Setup

Promptly stores prompts in Workers KV.

Create the production namespace:

```sh
npx wrangler kv namespace create PROMPTS
```

Create the preview namespace:

```sh
npx wrangler kv namespace create PROMPTS --preview
```

Copy the returned IDs into `wrangler.jsonc`:

```jsonc
"kv_namespaces": [
  {
    "binding": "PROMPTS",
    "id": "your-production-kv-id",
    "preview_id": "your-preview-kv-id"
  }
]
```

Regenerate Worker binding types after editing `wrangler.jsonc`:

```sh
npm run types
```

## First Deploy

Keep the Access JWT vars blank for the first deploy. You need the deployed Worker and Access application before you can get the Access AUD tag.

In `wrangler.jsonc`:

```jsonc
"vars": {
  "ACCESS_TEAM_DOMAIN": "",
  "ACCESS_AUD": ""
}
```

Deploy:

```sh
npm run deploy
```

Your app will be available at a `workers.dev` URL like:

```txt
https://promptly.<your-workers-subdomain>.workers.dev
```

## GitHub OAuth App

Cloudflare Access needs a GitHub OAuth app so users can sign in with GitHub.

Create it in GitHub:

1. Go to `https://github.com/settings/developers`.
2. Open **OAuth Apps**.
3. Select **New OAuth App**.
4. Fill in the app details.

Use these values:

```txt
Application name:
Promptly

Homepage URL:
https://<your-team-name>.cloudflareaccess.com

Authorization callback URL:
https://<your-team-name>.cloudflareaccess.com/cdn-cgi/access/callback
```

Find your Cloudflare team name in the Cloudflare dashboard under Zero Trust settings. Your team domain looks like:

```txt
https://<your-team-name>.cloudflareaccess.com
```

After creating the OAuth app:

1. Copy the GitHub **Client ID**.
2. Generate a new **Client secret**.
3. Copy the secret immediately.

## Add GitHub To Cloudflare Zero Trust

Open the Zero Trust dashboard:

```txt
https://one.dash.cloudflare.com
```

Add GitHub as a login method:

1. Go to **Settings** > **Authentication** > **Login methods**.
2. Select **Add new**.
3. Choose **GitHub**.
4. Paste the GitHub OAuth values.

Use:

```txt
App ID:
GitHub OAuth Client ID

Client secret:
GitHub OAuth Client Secret
```

If your Cloudflare UI uses the newer integrations wording, use this path instead:

```txt
Zero Trust > Integrations > Identity providers > Add new identity provider > GitHub
```

After saving:

1. Select **Test** or **Finish setup** if shown.
2. Authorize Cloudflare Access in GitHub.

## Login And Access

Promptly is designed to keep prompt browsing public while using GitHub login for creation, editing, and deletion.

The intended production setup is:

- `/`, `/p/:slug`, `/take/:slug`, `/qr/:slug`, and `/api/prompts/:slug` stay public.
- `/login` is protected by Cloudflare Access with GitHub as the identity provider.
- After Access authenticates `/login`, Promptly stores the authenticated email in a signed HttpOnly session cookie.
- The home page shows the creation form only when that session exists.
- Edit and delete links only appear for prompts created by the signed-in email.

Promptly can stay on `workers.dev`. You do not need a custom domain.

Enable Access for only the login route:

1. Open the normal Cloudflare dashboard.
2. Go to **Workers & Pages**.
3. Select the `promptly` Worker.
4. Go to **Settings** > **Domains & Routes**.
5. Find the `workers.dev` route or create an Access self-hosted application for `promptly.<your-workers-subdomain>.workers.dev/login`.
6. Select **Enable Cloudflare Access** or configure the Access application manually.
7. Ensure the protected path is `/login`, not the full Worker host, unless you want every prompt page to require login.

Configure the Access application:

- Identity provider: GitHub only
- Policy action: Allow
- Include: Everyone
- Optional requirement: Login method equals GitHub

Use the optional Login Method requirement if your Zero Trust account has multiple login methods enabled globally.

If you see an option named **Instant Auth**, **Apply instant authentication**, or **Skip identity provider selection**, enable it. That sends users directly to GitHub instead of showing an identity provider picker.

Set a session signing secret before using login in production:

```sh
npx wrangler secret put AUTH_SESSION_SECRET
```

Use a long random value. This secret signs the `promptly_session` cookie that remembers the Access email after `/login` redirects back to the public app.

## Routes

- `GET /`: public library and creator page. Shows a sign-in CTA when logged out and the creation form when logged in.
- `GET /login`: protected by Cloudflare Access. Creates the signed Promptly session and redirects to `returnTo` or `/`.
- `GET /logout`: clears the Promptly session.
- `POST /prompts`: creates or updates a prompt. Redirects to `/login` when logged out and rejects non-authors.
- `GET /p/:slug`: public presenter view. Shows `edit` only to the signed-in author.
- `GET /edit/:slug`: author-only edit page. Redirects logged-out users through `/login`.
- `POST /delete/:slug`: author-only delete action from the edit page.
- `GET /take/:slug`: public audience takeaway page.
- `GET /qr/:slug`: public QR code SVG for the takeaway page.
- `GET /api/prompts/:slug`: public JSON for a prompt.

## Enable JWT Validation

Promptly can validate Cloudflare Access JWTs in the Worker. This prevents the app from trusting spoofable identity headers directly.

After enabling Access for the Worker, find the Access application AUD tag:

1. Go to **Zero Trust** > **Access** > **Applications**.
2. Open the Promptly Worker Access application.
3. Find **Application Audience (AUD) Tag**.
4. Copy the AUD value.

Then update `wrangler.jsonc`:

```jsonc
"vars": {
  "ACCESS_TEAM_DOMAIN": "https://<your-team-name>.cloudflareaccess.com",
  "ACCESS_AUD": "your-access-application-aud-tag"
}
```

Regenerate types and deploy again:

```sh
npm run types
npm run deploy
```

When both vars are set, every request must include a valid `Cf-Access-Jwt-Assertion` token from Cloudflare Access. Promptly uses the verified JWT `email` claim for author ownership.

When either var is blank, JWT validation is skipped. This is useful for local development, the first deploy, and the recommended `/login`-only Access setup. In production with blank JWT vars, Promptly only trusts `Cf-Access-Authenticated-User-Email` on `/login`; public routes rely on the signed session cookie instead.

## Author Ownership

Promptly stores the creating author on each prompt.

- With JWT validation enabled, the author is the verified Access JWT `email` claim.
- With `/login`-only Access, the author is the `Cf-Access-Authenticated-User-Email` value captured during login and stored in the signed session.
- In local development, the author can be simulated with `x-dev-user-email` or falls back to `local-author@promptly.dev` on local hosts.
- Existing prompts without an author can be claimed by the first user who edits them.

Only the stored author can edit, overwrite, or delete an authored prompt.

## GitHub Profiles

Promptly can link back to an author's GitHub profile.

There are two ways this works:

- If the authenticated email is a GitHub noreply email like `12345+octocat@users.noreply.github.com`, Promptly infers `octocat`.
- Otherwise, authors can set the optional **GitHub username** field when creating or editing a prompt.

The GitHub profile link appears on the presenter and takeaway pages.

## Prompt Fields

Each prompt supports:

- Slug
- Title
- Prompt text
- Highlight keywords
- Optional deployed app URL
- Optional repository URL
- Optional GitHub username

The deployed app and repository links appear in the presenter header and takeaway page.

## Presenter Controls

- `Space`, `Enter`, `ArrowRight`, `PageDown`, or `J`: next sentence
- `ArrowLeft`, `Backspace`, `PageUp`, or `K`: previous sentence
- `Home`: first sentence
- `End`: final sentence
- `Q`: open or close the QR overlay
- `Escape`: close the QR overlay
- Click the stage: next sentence

## Useful Commands

```sh
npm run dev       # Start local development
npm run types     # Regenerate Worker binding types
npm run check     # TypeScript check
npm run deploy    # Deploy to Cloudflare Workers
```

## Troubleshooting

If users are not redirected to GitHub:

- Confirm GitHub is configured as a Zero Trust login method.
- Confirm `/login` is covered by the Access application.
- Confirm the Access application allows GitHub as an identity provider.
- Enable Instant Auth if available.

If `/login` signs in as `local-author@promptly.dev` after deploy:

- Confirm the latest Worker is deployed.
- Confirm Access sends `Cf-Access-Authenticated-User-Email` to `/login`.
- Confirm the Access application protects `/login`; public routes should not need that header.
- Confirm `AUTH_SESSION_SECRET` is set with `npx wrangler secret put AUTH_SESSION_SECRET`.

If author editing does not work:

- Confirm the same GitHub account/email is used when creating and editing.
- Confirm the prompt's stored `authorEmail` matches the Access email from `/login`.
- Confirm `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are correct if JWT validation is enabled.
- Temporarily blank one Access var locally to skip JWT validation during development.

If JWT validation fails after deploy:

- Confirm `ACCESS_TEAM_DOMAIN` includes `https://` and has no trailing path.
- Confirm `ACCESS_AUD` is the Promptly Access application AUD tag.
- Confirm the request is going through Cloudflare Access, not directly through a local dev URL.
