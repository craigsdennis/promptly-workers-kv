import { Hono } from "hono";
import { getSignedCookie, setSignedCookie } from "hono/cookie";
import type { Context } from "hono";
import { createRemoteJWKSet, jwtVerify } from "jose";
import QRCode from "qrcode-svg";

type PromptRecord = {
  slug: string;
  title: string;
  prompt: string;
  keywords: string[];
  appUrl?: string;
  repoUrl?: string;
  githubUsername?: string;
  authorEmail?: string;
  createdAt: string;
  updatedAt: string;
};

type Env = Cloudflare.Env & {
  ACCESS_AUD: string;
  ACCESS_TEAM_DOMAIN: string;
  AUTH_SESSION_SECRET?: string;
};

type AppBindings = {
  Bindings: Env;
  Variables: {
    accessEmail?: string;
  };
};

const app = new Hono<AppBindings>();

const sessionCookieName = "promptly_session";
const jwksByTeamDomain = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

app.use("*", async (c, next) => {
  const accessEmail = await getAccessEmail(c);
  if (accessEmail) {
    c.set("accessEmail", accessEmail);
    await next();
    return;
  }

  const sessionEmail = await getSessionEmail(c);
  if (sessionEmail) {
    c.set("accessEmail", sessionEmail);
  }

  await next();
});

app.get("/login", async (c) => {
  const authorEmail = getAuthorEmail(c);
  if (!authorEmail) {
    return c.html(
      page({ title: "Promptly - Sign in required", body: noticePage("Sign in required", "Use the protected /login route to sign in with GitHub before creating or editing prompts.") }),
      403,
    );
  }

  await setSignedCookie(c, sessionCookieName, authorEmail, getSessionSecret(c), {
    httpOnly: true,
    maxAge: 60 * 60 * 24 * 30,
    path: "/",
    sameSite: "Lax",
    secure: new URL(c.req.url).protocol === "https:",
  });

  return c.redirect(getSafeReturnPath(c.req.query("returnTo")) ?? "/", 303);
});

app.get("/logout", async (c) => {
  await setSignedCookie(c, sessionCookieName, "", getSessionSecret(c), {
    httpOnly: true,
    maxAge: 0,
    path: "/",
    sameSite: "Lax",
    secure: new URL(c.req.url).protocol === "https:",
  });

  return c.redirect("/", 303);
});

async function getAccessEmail(c: Context<AppBindings>): Promise<string | null> {
  const teamDomain = c.env.ACCESS_TEAM_DOMAIN?.trim();
  const audience = c.env.ACCESS_AUD?.trim();
  const accessHeaderEmail = getAccessHeaderEmail(c);

  if (!teamDomain || !audience) {
    if (c.req.path === "/login" && accessHeaderEmail) {
      return accessHeaderEmail;
    }

    const devEmail = c.req.header("x-dev-user-email");
    if (devEmail || isLocalRequest(c)) {
      return (devEmail ?? "local-author@promptly.dev").toLowerCase();
    }

    return null;
  }

  const token = c.req.header("cf-access-jwt-assertion");
  if (!token) {
    return null;
  }

  try {
    const normalizedTeamDomain = normalizeTeamDomain(teamDomain);
    const jwks = getAccessJwks(normalizedTeamDomain);
    const { payload } = await jwtVerify(token, jwks, {
      issuer: normalizedTeamDomain,
      audience,
    });

    if (typeof payload.email !== "string") {
      throw new Error("Access token did not include an email claim");
    }

    return payload.email.toLowerCase();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown JWT validation error";
    console.error(JSON.stringify({ level: "warn", message: "Access JWT validation failed", reason: message, path: c.req.path }));
    return null;
  }
}

function getAccessHeaderEmail(c: Context<AppBindings>): string | null {
  const email = c.req.header("cf-access-authenticated-user-email") ?? c.req.header("Cf-Access-Authenticated-User-Email");
  return email ? email.toLowerCase() : null;
}

function isLocalRequest(c: Context<AppBindings>): boolean {
  const hostname = new URL(c.req.url).hostname;
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "0.0.0.0";
}

app.get("/", async (c) => {
  const prompts = await listPrompts(c.env.PROMPTS);
  const authorEmail = getAuthorEmail(c);
  return c.html(page({ title: "Promptly", body: homePage(prompts, authorEmail) }));
});

app.post("/prompts", async (c) => {
  const authorEmail = getAuthorEmail(c);
  if (!authorEmail) {
    return redirectToLogin(c, "/");
  }

  const form = await c.req.formData();
  const slug = normalizeSlug(String(form.get("slug") ?? ""));
  const title = String(form.get("title") ?? "").trim();
  const prompt = String(form.get("prompt") ?? "").trim();
  const keywords = parseKeywords(String(form.get("keywords") ?? ""));
  const appUrl = normalizeOptionalUrl(String(form.get("appUrl") ?? ""));
  const repoUrl = normalizeOptionalUrl(String(form.get("repoUrl") ?? ""));
  const githubUsername = normalizeGithubUsername(String(form.get("githubUsername") ?? "")) ?? inferGithubUsername(authorEmail, c);

  if (!slug || !title || !prompt) {
    return c.html(
      page({
        title: "Promptly - Missing details",
        body: noticePage("Missing details", "Add a slug, title, and prompt before saving."),
      }),
      400,
    );
  }

  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(slug)) {
    return c.html(
      page({
        title: "Promptly - Invalid slug",
        body: noticePage("Invalid slug", "Use 3-64 lowercase letters, numbers, and hyphens. Start and end with a letter or number."),
      }),
      400,
    );
  }

  if (appUrl === null) {
    return c.html(
      page({
        title: "Promptly - Invalid app link",
        body: noticePage("Invalid app link", "Use a full http or https URL for the deployed app link."),
      }),
      400,
    );
  }

  if (repoUrl === null) {
    return c.html(
      page({
        title: "Promptly - Invalid repo link",
        body: noticePage("Invalid repo link", "Use a full http or https URL for the repository link."),
      }),
      400,
    );
  }

  const now = new Date().toISOString();
  const existing = await getPrompt(c.env.PROMPTS, slug);
  if (existing && !canEditPrompt(existing, authorEmail)) {
    return forbidden(c);
  }

  const record: PromptRecord = {
    slug,
    title,
    prompt,
    keywords,
    ...(appUrl ? { appUrl } : {}),
    ...(repoUrl ? { repoUrl } : {}),
    ...(githubUsername ? { githubUsername } : {}),
    authorEmail: existing?.authorEmail ?? authorEmail,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  await c.env.PROMPTS.put(promptKey(slug), JSON.stringify(record));
  return c.redirect(`/p/${slug}`, 303);
});

app.post("/delete/:slug", async (c) => {
  const prompt = await getPrompt(c.env.PROMPTS, c.req.param("slug") ?? "");
  if (!prompt) {
    return notFound(c);
  }

  const authorEmail = getAuthorEmail(c);
  if (!authorEmail) {
    return redirectToLogin(c, c.req.path);
  }

  if (!canEditPrompt(prompt, authorEmail)) {
    return forbidden(c);
  }

  await c.env.PROMPTS.delete(promptKey(prompt.slug));
  return c.redirect("/", 303);
});

app.get("/p/:slug", async (c) => {
  const prompt = await getPrompt(c.env.PROMPTS, c.req.param("slug") ?? "");
  if (!prompt) {
    return notFound(c);
  }

  const shareUrl = new URL(`/take/${prompt.slug}`, c.req.url).toString();
  return c.html(page({ title: `${prompt.title} - Promptly`, body: playerPage(prompt, shareUrl, canEditPrompt(prompt, getAuthorEmail(c))), player: true }));
});

app.get("/take/:slug", async (c) => {
  const prompt = await getPrompt(c.env.PROMPTS, c.req.param("slug") ?? "");
  if (!prompt) {
    return notFound(c);
  }

  return c.html(page({ title: `${prompt.title} - Promptly`, body: takePage(prompt) }));
});

app.get("/edit/:slug", async (c) => {
  const prompt = await getPrompt(c.env.PROMPTS, c.req.param("slug") ?? "");
  if (!prompt) {
    return notFound(c);
  }

  const authorEmail = getAuthorEmail(c);
  if (!authorEmail) {
    return redirectToLogin(c, c.req.path);
  }

  if (!canEditPrompt(prompt, authorEmail)) {
    return forbidden(c);
  }

  return c.html(page({ title: `Edit ${prompt.title} - Promptly`, body: homePage([], authorEmail, prompt) }));
});

app.get("/api/prompts/:slug", async (c) => {
  const prompt = await getPrompt(c.env.PROMPTS, c.req.param("slug") ?? "");
  if (!prompt) {
    return c.json({ error: "Prompt not found" }, 404);
  }

  return c.json(prompt);
});

app.get("/qr/:slug", async (c) => {
  const prompt = await getPrompt(c.env.PROMPTS, c.req.param("slug") ?? "");
  if (!prompt) {
    return c.text("Prompt not found", 404);
  }

  const shareUrl = new URL(`/take/${prompt.slug}`, c.req.url).toString();
  const qr = new QRCode({ content: shareUrl, padding: 2, width: 768, height: 768, color: "#111111", background: "#fff7e8", ecl: "M" });

  return c.body(qr.svg(), 200, {
    "content-type": "image/svg+xml; charset=utf-8",
    "cache-control": "public, max-age=300",
  });
});

app.notFound((c) => notFound(c));

app.onError((error, c) => {
  console.error(JSON.stringify({ level: "error", message: error.message, path: c.req.path }));
  return c.html(page({ title: "Promptly - Error", body: noticePage("Something went wrong", "The prompt could not be loaded. Try again in a moment.") }), 500);
});

export default app;

async function listPrompts(kv: KVNamespace): Promise<PromptRecord[]> {
  const list = await kv.list({ prefix: "prompt:", limit: 20 });
  const records = await Promise.all(list.keys.map((key) => kv.get<PromptRecord>(key.name, "json")));
  return records
    .filter((record): record is PromptRecord => record !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function getPrompt(kv: KVNamespace, slug: string): Promise<PromptRecord | null> {
  return kv.get<PromptRecord>(promptKey(normalizeSlug(slug)), "json");
}

function promptKey(slug: string): string {
  return `prompt:${slug}`;
}

function getAuthorEmail(c: Context<AppBindings>): string | null {
  return c.get("accessEmail") ?? null;
}

function canEditPrompt(prompt: PromptRecord, authorEmail: string | null): boolean {
  return Boolean(authorEmail) && (!prompt.authorEmail || prompt.authorEmail.toLowerCase() === authorEmail);
}

async function getSessionEmail(c: Context<AppBindings>): Promise<string | null> {
  const sessionEmail = await getSignedCookie(c, getSessionSecret(c), sessionCookieName);
  return typeof sessionEmail === "string" ? sessionEmail.toLowerCase() : null;
}

function getSessionSecret(c: Context<AppBindings>): string {
  return c.env.AUTH_SESSION_SECRET?.trim() || c.env.ACCESS_AUD?.trim() || "local-dev-session-secret";
}

function redirectToLogin(c: Context<AppBindings>, returnTo: string): Response {
  return c.redirect(loginPath(returnTo), 303);
}

function loginPath(returnTo: string): string {
  return `/login?returnTo=${encodeURIComponent(returnTo)}`;
}

function getSafeReturnPath(returnTo: string | undefined): string | null {
  if (!returnTo || !returnTo.startsWith("/") || returnTo.startsWith("//")) {
    return null;
  }

  return returnTo;
}

function normalizeTeamDomain(value: string): string {
  const withProtocol = value.startsWith("https://") ? value : `https://${value}`;
  return withProtocol.replace(/\/$/, "");
}

function getAccessJwks(teamDomain: string): ReturnType<typeof createRemoteJWKSet> {
  const cached = jwksByTeamDomain.get(teamDomain);
  if (cached) {
    return cached;
  }

  const jwks = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));
  jwksByTeamDomain.set(teamDomain, jwks);
  return jwks;
}

function normalizeOptionalUrl(value: string): string | null | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function normalizeGithubUsername(value: string): string | undefined {
  const username = value.trim().replace(/^@/, "");
  return /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(username) ? username : undefined;
}

function inferGithubUsername(authorEmail: string, c: Context<AppBindings>): string | undefined {
  const headerUsername = normalizeGithubUsername(c.req.header("x-dev-github-username") ?? "");
  if (headerUsername) {
    return headerUsername;
  }

  const noreplyMatch = authorEmail.match(/^(?:\d+\+)?([a-zA-Z0-9-]+)@users\.noreply\.github\.com$/);
  return noreplyMatch ? normalizeGithubUsername(noreplyMatch[1]) : undefined;
}

function githubProfileLink(prompt: PromptRecord): string | undefined {
  return prompt.githubUsername ? `https://github.com/${prompt.githubUsername}` : undefined;
}

function normalizeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-\s]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function parseKeywords(value: string): string[] {
  return [...new Set(value.split(",").map((keyword) => keyword.trim()).filter(Boolean))].slice(0, 24);
}

function splitIntoBeats(prompt: string): string[] {
  return prompt
    .split(/\n+/)
    .flatMap((line) => line.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [line])
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function highlightKeywords(text: string, keywords: string[]): string {
  if (keywords.length === 0) {
    return escapeHtml(text);
  }

  const escaped = keywords.map(escapeRegExp).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(${escaped.join("|")})`, "gi");
  return escapeHtml(text).replace(pattern, "<mark>$1</mark>");
}

function page(options: { title: string; body: string; player?: boolean }): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <link rel="icon" href="data:image/svg+xml,${faviconSvg()}">
  <title>🔬 ${escapeHtml(options.title)}</title>
  <script>${themeBootScript()}</script>
  <style>${styles()}</style>
</head>
<body class="${options.player ? "player-mode" : ""}">
  ${options.body}
  <script>${themeScript()}</script>
</body>
</html>`;
}

function faviconSvg(): string {
  return encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text y="0.9em" font-size="90">🔬</text></svg>`);
}

function homePage(prompts: PromptRecord[], authorEmail: string | null, editing?: PromptRecord): string {
  const authorControl = authorEmail
    ? `<span class="author-pill">${escapeHtml(authorEmail)}</span><a class="auth-link" href="/logout">Sign out</a>`
    : `<a class="author-pill auth-link" href="${escapeAttribute(loginPath("/"))}">Sign in with GitHub</a>`;
  const creatorPanel = authorEmail ? editPanel(editing) : createGate();

  return `<main class="shell">
  <header class="hero">
    <nav class="nav"><a href="/" class="brand"><span aria-hidden="true">🔬</span> promptly</a><span>educational prompt player</span>${authorControl}<button class="theme-toggle" type="button" data-theme-toggle>Dark mode</button></nav>
    <section class="hero-grid">
      <div>
        <p class="eyebrow">Store. Step. Teach.</p>
        <h1>Prompts built for the room, not the repo.</h1>
        <p class="lede">Create a prompt by slug, highlight the teaching vocabulary, then present it one sentence at a time with keyboard controls and a QR code for the audience.</p>
      </div>
      ${creatorPanel}
    </section>
  </header>
  ${prompts.length > 0 ? promptList(prompts, authorEmail) : ""}
</main>`;
}

function editPanel(editing?: PromptRecord): string {
  return `<div class="edit-panel">${promptForm(editing)}${editing ? deleteForm(editing) : ""}</div>`;
}

function promptForm(editing?: PromptRecord): string {
  return `<form class="card prompt-form" action="/prompts" method="post">
    <label>Slug
      <input name="slug" required minlength="3" maxlength="64" pattern="[a-z0-9][a-z0-9-]{1,62}[a-z0-9]" placeholder="agents-system-prompt" value="${escapeAttribute(editing?.slug ?? "")}">
    </label>
    <label>Title
      <input name="title" required placeholder="Agents System Prompt" value="${escapeAttribute(editing?.title ?? "")}">
    </label>
    <label>Keywords to highlight
      <input name="keywords" placeholder="tools, memory, instructions" value="${escapeAttribute(editing?.keywords.join(", ") ?? "")}">
    </label>
    <label>Deployed app link
      <input name="appUrl" type="url" inputmode="url" placeholder="https://your-demo.workers.dev" value="${escapeAttribute(editing?.appUrl ?? "")}">
    </label>
    <label>Repository link
      <input name="repoUrl" type="url" inputmode="url" placeholder="https://github.com/you/repo" value="${escapeAttribute(editing?.repoUrl ?? "")}">
    </label>
    <label>GitHub username
      <input name="githubUsername" autocomplete="username" placeholder="octocat" value="${escapeAttribute(editing?.githubUsername ?? "")}">
    </label>
    <label>Prompt
      <textarea name="prompt" required rows="13" placeholder="Paste the prompt you want to teach...">${escapeHtml(editing?.prompt ?? "")}</textarea>
    </label>
    <button type="submit">${editing ? "Update prompt" : "Save and present"}</button>
  </form>`;
}

function deleteForm(prompt: PromptRecord): string {
  return `<form class="card delete-form" action="/delete/${escapeAttribute(prompt.slug)}" method="post" onsubmit="return confirm('Delete this prompt? This cannot be undone.')">
    <div>
      <p class="eyebrow">Danger zone</p>
      <h2>Delete prompt</h2>
      <p>Remove this prompt from the public library, presentation view, and takeaway page.</p>
    </div>
    <button class="delete-button" type="submit">Delete ${escapeHtml(prompt.title)}</button>
  </form>`;
}

function createGate(): string {
  return `<section class="card create-gate">
    <p class="eyebrow">Creator login</p>
    <h2>Sign in to make one.</h2>
    <p>Prompt creation is routed through GitHub login. After you sign in, new prompts are attached to your Access email and only you will see the edit links.</p>
    <a href="${escapeAttribute(loginPath("/"))}">Create a prompt</a>
  </section>`;
}

function promptList(prompts: PromptRecord[], authorEmail: string | null): string {
  return `<section class="library" aria-labelledby="library-title">
  <div>
    <p class="eyebrow">Library</p>
    <h2 id="library-title">Recent prompts</h2>
  </div>
  <div class="prompt-list">
    ${prompts
      .map(
        (prompt) => `<article class="prompt-row">
      <div>
        <h3>${escapeHtml(prompt.title)}</h3>
        <p>/${escapeHtml(prompt.slug)} · ${prompt.keywords.length} keywords${prompt.appUrl ? " · app linked" : ""}${prompt.repoUrl ? " · repo linked" : ""}${prompt.githubUsername ? ` · @${escapeHtml(prompt.githubUsername)}` : prompt.authorEmail ? ` · ${escapeHtml(prompt.authorEmail)}` : ""}</p>
      </div>
      <div class="row-actions">
        <a href="/p/${escapeAttribute(prompt.slug)}">Present</a>
        <a href="/take/${escapeAttribute(prompt.slug)}">Share</a>
        ${canEditPrompt(prompt, authorEmail) ? `<a href="/edit/${escapeAttribute(prompt.slug)}">Edit</a>` : ""}
      </div>
    </article>`,
      )
      .join("")}
  </div>
</section>`;
}

function playerPage(prompt: PromptRecord, shareUrl: string, canEdit: boolean): string {
  const beats = splitIntoBeats(prompt.prompt);
  const editLink = canEdit ? `<a href="/edit/${escapeAttribute(prompt.slug)}">edit</a>` : "";
  const appLink = prompt.appUrl ? `<a href="${escapeAttribute(prompt.appUrl)}" target="_blank" rel="noopener noreferrer">open app</a>` : "";
  const repoLink = prompt.repoUrl ? `<a href="${escapeAttribute(prompt.repoUrl)}" target="_blank" rel="noopener noreferrer">repo</a>` : "";
  const githubLink = githubProfileLink(prompt);
  const authorLink = githubLink ? `<a href="${escapeAttribute(githubLink)}" target="_blank" rel="noopener noreferrer">@${escapeHtml(prompt.githubUsername ?? "github")}</a>` : "";
  return `<main class="stage" data-beats="${escapeAttribute(JSON.stringify(beats))}">
  <div class="stage-topbar">
    <a href="/" class="brand"><span aria-hidden="true">🔬</span> promptly</a>
    <div class="stage-meta"><strong>${escapeHtml(prompt.title)}</strong>${authorLink}<span id="counter">1 / ${beats.length}</span></div>
    <div class="stage-links"><button class="theme-toggle" type="button" data-theme-toggle>Light mode</button><button type="button" data-qr-open>QR</button>${appLink}${repoLink}<a href="/take/${escapeAttribute(prompt.slug)}">take prompt</a>${editLink}</div>
  </div>
  <div class="progress"><span id="progress-bar"></span></div>
  <section class="stage-grid">
    <article class="sentence-rail" aria-live="polite">
      ${beats.map((beat, index) => `<p class="sentence" data-index="${index}">${highlightKeywords(beat, prompt.keywords)}</p>`).join("")}
    </article>
  </section>
  <section class="qr-overlay" aria-hidden="true" data-qr-overlay>
    <button type="button" data-qr-close aria-label="Close QR code">Close</button>
    <div>
      <p class="eyebrow">Scan to take the prompt</p>
      <img src="/qr/${escapeAttribute(prompt.slug)}" width="720" height="720" alt="QR code for ${escapeAttribute(prompt.title)}">
      <a href="${escapeAttribute(shareUrl)}">${escapeHtml(new URL(shareUrl).pathname)}</a>
    </div>
  </section>
  <script>${playerScript()}</script>
</main>`;
}

function takePage(prompt: PromptRecord): string {
  const appLink = prompt.appUrl ? `<a class="app-link" href="${escapeAttribute(prompt.appUrl)}" target="_blank" rel="noopener noreferrer">Open deployed app</a>` : "";
  const repoLink = prompt.repoUrl ? `<a class="app-link secondary" href="${escapeAttribute(prompt.repoUrl)}" target="_blank" rel="noopener noreferrer">View repository</a>` : "";
  const githubLink = githubProfileLink(prompt);
  const authorLine = githubLink ? `<p class="author-line">Created by <a href="${escapeAttribute(githubLink)}" target="_blank" rel="noopener noreferrer">@${escapeHtml(prompt.githubUsername ?? "github")}</a></p>` : "";
  return `<main class="shell take-shell">
  <nav class="nav"><a href="/" class="brand"><span aria-hidden="true">🔬</span> promptly</a>${prompt.appUrl ? `<a href="${escapeAttribute(prompt.appUrl)}" target="_blank" rel="noopener noreferrer">open app</a>` : ""}${prompt.repoUrl ? `<a href="${escapeAttribute(prompt.repoUrl)}" target="_blank" rel="noopener noreferrer">repo</a>` : ""}<a href="/p/${escapeAttribute(prompt.slug)}">present</a><button class="theme-toggle" type="button" data-theme-toggle>Dark mode</button></nav>
  <article class="card take-card">
    <p class="eyebrow">Takeaway prompt</p>
    <h1>${escapeHtml(prompt.title)}</h1>
    ${authorLine}
    <div class="keyword-strip">${prompt.keywords.map((keyword) => `<span>${escapeHtml(keyword)}</span>`).join("")}</div>
    <div class="resource-links">${appLink}${repoLink}</div>
    <pre id="prompt-copy">${escapeHtml(prompt.prompt)}</pre>
    <button type="button" onclick="navigator.clipboard.writeText(document.getElementById('prompt-copy').innerText).then(() => this.textContent = 'Copied')">Copy prompt</button>
  </article>
</main>`;
}

function noticePage(title: string, message: string): string {
  return `<main class="shell take-shell"><section class="card notice"><p class="eyebrow">Promptly</p><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><a href="/">Back to creator</a></section></main>`;
}

function notFound(c: Context<AppBindings>): Response | Promise<Response> {
  return c.html(page({ title: "Promptly - Not found", body: noticePage("Prompt not found", "Check the slug or create a new prompt.") }), 404);
}

function forbidden(c: Context<AppBindings>): Response | Promise<Response> {
  return c.html(page({ title: "Promptly - Not allowed", body: noticePage("Author only", "Only the Cloudflare Access-authenticated author can edit this prompt.") }), 403);
}

function themeBootScript(): string {
  return `(() => {
  const stored = localStorage.getItem('promptly-theme');
  const theme = stored || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
})();`;
}

function themeScript(): string {
  return `(() => {
  const buttons = [...document.querySelectorAll('[data-theme-toggle]')];
  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('promptly-theme', theme);
    buttons.forEach((button) => button.textContent = theme === 'dark' ? 'Light mode' : 'Dark mode');
  }
  buttons.forEach((button) => button.addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark')));
  setTheme(document.documentElement.dataset.theme || 'light');
})();`;
}

function playerScript(): string {
  return `(() => {
  const stage = document.querySelector('.stage');
  const sentences = [...document.querySelectorAll('.sentence')];
  const counter = document.getElementById('counter');
  const progress = document.getElementById('progress-bar');
  const qrOverlay = document.querySelector('[data-qr-overlay]');
  const qrOpen = document.querySelector('[data-qr-open]');
  const qrClose = document.querySelector('[data-qr-close]');
  let index = Math.min(Math.max(Number(location.hash.slice(1)) - 1 || 0, 0), sentences.length - 1);

  function setQrOpen(open) {
    qrOverlay.classList.toggle('is-open', open);
    qrOverlay.setAttribute('aria-hidden', open ? 'false' : 'true');
  }

  function render() {
    sentences.forEach((sentence, sentenceIndex) => {
      sentence.classList.toggle('is-active', sentenceIndex === index);
      sentence.classList.toggle('is-past', sentenceIndex < index);
      sentence.classList.toggle('is-future', sentenceIndex > index);
    });
    counter.textContent = String(index + 1) + ' / ' + String(sentences.length);
    progress.style.width = String(((index + 1) / sentences.length) * 100) + '%';
    sentences[index].scrollIntoView({ behavior: 'smooth', block: 'center' });
    history.replaceState(null, '', '#' + String(index + 1));
  }

  function move(delta) {
    index = Math.min(Math.max(index + delta, 0), sentences.length - 1);
    render();
  }

  document.addEventListener('keydown', (event) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
    if (event.key === 'q' || event.key === 'Q') {
      event.preventDefault();
      setQrOpen(!qrOverlay.classList.contains('is-open'));
      return;
    }
    if (event.key === 'Escape' && qrOverlay.classList.contains('is-open')) {
      event.preventDefault();
      setQrOpen(false);
      return;
    }
    if (qrOverlay.classList.contains('is-open')) return;
    if (['ArrowRight', ' ', 'Enter', 'PageDown', 'j', 'J'].includes(event.key)) {
      event.preventDefault();
      move(1);
    }
    if (['ArrowLeft', 'Backspace', 'PageUp', 'k', 'K'].includes(event.key)) {
      event.preventDefault();
      move(-1);
    }
    if (event.key === 'Home') {
      event.preventDefault();
      index = 0;
      render();
    }
    if (event.key === 'End') {
      event.preventDefault();
      index = sentences.length - 1;
      render();
    }
  });

  stage.addEventListener('click', (event) => {
    if (qrOverlay.classList.contains('is-open')) return;
    if (event.target.closest('a, button')) return;
    move(1);
  });

  qrOpen.addEventListener('click', () => setQrOpen(true));
  qrClose.addEventListener('click', () => setQrOpen(false));
  qrOverlay.addEventListener('click', (event) => {
    if (event.target === qrOverlay) setQrOpen(false);
  });

  render();
})();`;
}

function styles(): string {
  return `:root {
  color-scheme: light;
  --ink: #17130d;
  --muted: #766c5e;
  --paper: #f8f2e8;
  --paper-2: #efe3d1;
  --card: rgba(255, 252, 246, 0.86);
  --line: rgba(23, 19, 13, 0.14);
  --orange: #f6821f;
  --orange-dark: #b94e00;
  --blue: #1f56ff;
  --shadow: 0 24px 90px rgba(63, 40, 12, 0.16);
  --stage-bg: radial-gradient(circle at 15% 20%, rgba(246, 130, 31, 0.22), transparent 28rem), linear-gradient(145deg, #fff8ea, #f3e5d3 70%);
  --stage-ink: #17130d;
  --stage-muted: rgba(23, 19, 13, 0.58);
  --stage-line: rgba(23, 19, 13, 0.14);
  --stage-panel: rgba(255, 252, 246, 0.72);
  --stage-link: #8c3c00;
  font-family: 'Atkinson Hyperlegible', 'Aptos', 'Segoe UI', system-ui, sans-serif;
}

:root[data-theme="dark"] {
  color-scheme: dark;
  --ink: #fff7e8;
  --muted: #c9bba8;
  --paper: #12100d;
  --paper-2: #070706;
  --card: rgba(29, 25, 20, 0.86);
  --line: rgba(255, 247, 232, 0.16);
  --orange-dark: #ffb36d;
  --shadow: 0 24px 90px rgba(0, 0, 0, 0.36);
  --stage-bg: radial-gradient(circle at 15% 20%, rgba(246, 130, 31, 0.3), transparent 28rem), linear-gradient(145deg, #181511, #070706 70%);
  --stage-ink: #fff7e8;
  --stage-muted: rgba(255, 247, 232, 0.68);
  --stage-line: rgba(255,255,255,0.16);
  --stage-panel: rgba(255,247,232,0.08);
  --stage-link: #ffd8a5;
}

* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  color: var(--ink);
  background:
    radial-gradient(circle at 15% 10%, rgba(246, 130, 31, 0.24), transparent 30rem),
    radial-gradient(circle at 85% 5%, rgba(31, 86, 255, 0.13), transparent 28rem),
    linear-gradient(135deg, #fffaf0 0%, var(--paper) 48%, var(--paper-2) 100%);
}

:root[data-theme="dark"] body { background: radial-gradient(circle at 15% 10%, rgba(246, 130, 31, 0.16), transparent 30rem), radial-gradient(circle at 85% 5%, rgba(31, 86, 255, 0.13), transparent 28rem), linear-gradient(135deg, #1d1812 0%, var(--paper) 52%, var(--paper-2) 100%); }

a { color: inherit; text-decoration-thickness: 0.08em; text-underline-offset: 0.2em; }
.shell { width: min(1180px, calc(100% - 32px)); margin: 0 auto; padding: 26px 0 64px; }
.nav, .stage-topbar { display: flex; align-items: center; justify-content: space-between; gap: 18px; font-family: ui-sans-serif, system-ui, sans-serif; }
.brand { font-weight: 900; letter-spacing: -0.06em; text-decoration: none; font-size: 1.4rem; }
.nav span, .stage-meta span { color: var(--muted); font-size: 0.92rem; }
.author-pill { margin-left: auto; max-width: 28ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border: 1px solid var(--line); border-radius: 999px; padding: 8px 12px; }
.auth-link { font: 900 0.86rem/1 ui-sans-serif, system-ui, sans-serif; text-decoration: none; color: var(--orange-dark); }
.hero { min-height: 90vh; display: flex; flex-direction: column; }
.hero-grid { display: grid; grid-template-columns: minmax(0, 0.88fr) minmax(360px, 0.7fr); gap: 42px; align-items: center; flex: 1; padding: 52px 0; }
.eyebrow { margin: 0 0 14px; font: 800 0.76rem/1 ui-sans-serif, system-ui, sans-serif; letter-spacing: 0.18em; text-transform: uppercase; color: var(--orange-dark); }
h1 { margin: 0; font-size: clamp(3.7rem, 8vw, 8.4rem); line-height: 0.86; letter-spacing: -0.075em; }
h2 { margin: 0; font-size: clamp(2.4rem, 5vw, 4.8rem); line-height: 0.9; letter-spacing: -0.06em; }
h3 { margin: 0 0 6px; font-size: 1.2rem; }
.lede { max-width: 58ch; color: var(--muted); font: 1.2rem/1.6 ui-sans-serif, system-ui, sans-serif; }
.card { background: var(--card); border: 1px solid var(--line); box-shadow: var(--shadow); backdrop-filter: blur(18px); border-radius: 30px; }
.edit-panel { display: grid; gap: 16px; }
.prompt-form { padding: 24px; display: grid; gap: 16px; }
.create-gate { padding: 34px; align-self: center; }
.create-gate h2 { font-size: clamp(2.8rem, 5vw, 5.8rem); }
.create-gate p:not(.eyebrow) { color: var(--muted); font: 1.08rem/1.6 ui-sans-serif, system-ui, sans-serif; }
.delete-form { padding: 24px; display: grid; gap: 18px; border-color: rgba(185, 78, 0, 0.38); box-shadow: none; }
.delete-form h2 { font-size: 2rem; }
.delete-form p:not(.eyebrow) { margin: 8px 0 0; color: var(--muted); font: 0.98rem/1.5 ui-sans-serif, system-ui, sans-serif; }
label { display: grid; gap: 8px; font: 800 0.8rem/1.2 ui-sans-serif, system-ui, sans-serif; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
input, textarea { width: 100%; border: 1px solid var(--line); border-radius: 16px; background: rgba(255, 255, 255, 0.72); color: var(--ink); font: 1rem/1.5 ui-sans-serif, system-ui, sans-serif; padding: 14px 16px; outline: none; }
:root[data-theme="dark"] input, :root[data-theme="dark"] textarea, :root[data-theme="dark"] pre { background: rgba(255, 247, 232, 0.08); }
textarea { resize: vertical; }
input:focus, textarea:focus { border-color: var(--orange); box-shadow: 0 0 0 4px rgba(246, 130, 31, 0.16); }
button, .row-actions a, .stage-links a, .notice a, .create-gate a { border: 0; border-radius: 999px; background: var(--ink); color: var(--paper); font: 900 0.9rem/1 ui-sans-serif, system-ui, sans-serif; padding: 14px 18px; text-decoration: none; cursor: pointer; }
button:hover, .row-actions a:hover, .stage-links a:hover, .create-gate a:hover { background: var(--orange-dark); }
.delete-button { background: #9f1d12; color: #fff7e8; }
.delete-button:hover { background: #6f120b; }
.library { display: grid; gap: 24px; padding-top: 36px; }
.prompt-list { display: grid; gap: 12px; }
.prompt-row { display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 18px 20px; border: 1px solid var(--line); border-radius: 22px; background: rgba(255, 252, 246, 0.68); }
.prompt-row p { margin: 0; color: var(--muted); font-family: ui-sans-serif, system-ui, sans-serif; }
.row-actions { display: flex; gap: 10px; }
.row-actions a { padding: 11px 14px; font-size: 0.8rem; }

.player-mode { overflow: hidden; background: var(--paper); color: var(--stage-ink); }
.stage { height: 100vh; padding: 22px; background: var(--stage-bg); color: var(--stage-ink); cursor: e-resize; }
.stage-topbar { height: 54px; color: var(--stage-ink); }
.stage-meta { display: flex; align-items: baseline; gap: 12px; font-family: ui-sans-serif, system-ui, sans-serif; }
.stage-meta a { color: var(--stage-link); font-weight: 900; text-decoration: none; }
.stage-links { display: flex; gap: 10px; }
.stage-links a, .stage-links button { background: var(--stage-panel); border: 1px solid var(--stage-line); color: var(--stage-ink); }
.progress { height: 3px; background: var(--stage-line); border-radius: 999px; overflow: hidden; }
.progress span { display: block; height: 100%; width: 0; background: var(--orange); transition: width 220ms ease; }
.stage-grid { height: calc(100vh - 98px); display: grid; grid-template-columns: minmax(0, 1fr); gap: 24px; align-items: stretch; }
.sentence-rail { overflow: hidden; padding: 18vh 3vw; scroll-behavior: smooth; }
.sentence { margin: 0 0 5.4vh; max-width: 18ch; font-family: 'Atkinson Hyperlegible', 'Aptos Display', 'Segoe UI', system-ui, sans-serif; font-weight: 850; font-size: clamp(3.1rem, 7.6vw, 10.8rem); line-height: 0.98; letter-spacing: -0.035em; opacity: 0.24; transform: translateY(16px) scale(0.96); filter: blur(0.6px); transition: opacity 260ms ease, transform 260ms ease, filter 260ms ease; }
.sentence.is-active { opacity: 1; transform: translateY(0) scale(1); filter: none; }
.sentence.is-past { opacity: 0.1; transform: translateY(-24px) scale(0.9); }
.sentence.is-future { opacity: 0.25; }
mark { background: linear-gradient(90deg, rgba(246,130,31,0.95), rgba(255,196,87,0.95)); color: #120e08; padding: 0 0.08em; border-radius: 0.08em; }
.qr-overlay { position: fixed; inset: 0; z-index: 20; display: grid; place-items: center; padding: 28px; background: rgba(7, 7, 6, 0.84); opacity: 0; pointer-events: none; transition: opacity 180ms ease; }
.qr-overlay.is-open { opacity: 1; pointer-events: auto; }
.qr-overlay > button { position: fixed; top: 22px; right: 22px; background: #fff7e8; color: #17130d; }
.qr-overlay > div { display: grid; place-items: center; gap: 14px; width: min(92vmin, 860px); padding: min(4vmin, 34px); border-radius: 34px; background: #fff7e8; color: #17130d; box-shadow: 0 32px 120px rgba(0,0,0,0.5); }
.qr-overlay img { width: min(78vmin, 720px); height: auto; border-radius: 22px; }
.qr-overlay a { color: #8c3c00; font: 900 clamp(1.1rem, 3vw, 2rem)/1.1 ui-sans-serif, system-ui, sans-serif; overflow-wrap: anywhere; text-align: center; }
.take-shell { min-height: 100vh; display: grid; align-content: start; gap: 32px; }
.take-card { padding: clamp(22px, 5vw, 60px); }
.take-card h1 { font-size: clamp(3rem, 7vw, 7rem); }
.author-line { margin: 16px 0 0; color: var(--muted); font: 1.05rem/1.4 ui-sans-serif, system-ui, sans-serif; }
.author-line a { color: var(--orange-dark); font-weight: 900; }
.resource-links { display: flex; flex-wrap: wrap; gap: 10px; }
.app-link { display: inline-flex; width: fit-content; margin: 0 0 24px; border-radius: 999px; background: var(--orange); color: #120e08; font: 900 1rem/1 ui-sans-serif, system-ui, sans-serif; padding: 14px 18px; text-decoration: none; }
.app-link.secondary { background: var(--ink); color: var(--paper); }
.app-link:hover { background: #ffb36d; }
.keyword-strip { display: flex; gap: 8px; flex-wrap: wrap; margin: 24px 0; }
.keyword-strip span { border: 1px solid var(--line); border-radius: 999px; padding: 8px 12px; font: 800 0.82rem/1 ui-sans-serif, system-ui, sans-serif; color: var(--orange-dark); }
pre { white-space: pre-wrap; overflow-wrap: anywhere; font: 1.04rem/1.65 ui-monospace, SFMono-Regular, Menlo, monospace; background: rgba(255,255,255,0.62); border: 1px solid var(--line); border-radius: 20px; padding: 22px; }
.notice { max-width: 680px; padding: 40px; }
.notice h1 { font-size: clamp(3rem, 7vw, 6rem); }
.notice p { font: 1.1rem/1.6 ui-sans-serif, system-ui, sans-serif; color: var(--muted); }

@media (max-width: 860px) {
  .hero-grid, .stage-grid { grid-template-columns: 1fr; }
  .hero-grid { padding: 36px 0; }
  .stage { padding: 14px; }
  .stage-links { display: none; }
  .sentence-rail { padding: 20vh 2vw; }
  .sentence { max-width: 11ch; font-size: clamp(4.6rem, 18vw, 9rem); }
  .prompt-row { align-items: flex-start; flex-direction: column; }
}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] ?? char);
}

function escapeAttribute(value: string): string {
  return escapeHtml(value).replace(/'/g, "&#39;");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
