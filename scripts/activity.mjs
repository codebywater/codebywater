import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = 'https://api.github.com';
const DAY_MS = 86_400_000;
export const WINDOW_DAYS = 90;
export const RECENT_DAYS = 30;

const dateKey = date => date.toISOString().slice(0, 10);
const isoSeconds = date => date.toISOString().replace(/\.\d{3}Z$/, 'Z');
const lower = value => String(value ?? '').toLowerCase();
const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&apos;' })[char]);
const fmtCount = value => value.toLocaleString('en-US');
const fmtDay = date => new Intl.DateTimeFormat('en-US', { month: 'short', day: '2-digit', timeZone: 'UTC' }).format(date);
const dateFrom = value => {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.valueOf())) throw new Error('Invalid timestamp in activity data');
  return parsed;
};

export function activityWindow(now = new Date()) {
  const clock = dateFrom(now);
  const today = Date.UTC(clock.getUTCFullYear(), clock.getUTCMonth(), clock.getUTCDate());
  const end = new Date(today); // exclusive cutoff: last complete UTC day
  const start = new Date(today - WINDOW_DAYS * DAY_MS);
  const recent = new Date(today - RECENT_DAYS * DAY_MS);
  const keys = Array.from({ length: WINDOW_DAYS }, (_, i) => dateKey(new Date(start.valueOf() + i * DAY_MS)));
  return { start, recent, end, keys };
}

export function isProjectRepository(repo, owner) {
  const login = lower(owner);
  return Boolean(repo &&
    lower(repo.owner?.login) === login &&
    repo.private === false &&
    (repo.visibility === undefined || repo.visibility === 'public') &&
    repo.fork === false &&
    repo.archived === false &&
    repo.disabled !== true &&
    typeof repo.name === 'string' &&
    lower(repo.name) !== login &&
    lower(repo.name) !== '.github' &&
    typeof repo.default_branch === 'string' && repo.default_branch.length > 0);
}

export function buildStats(owner, entries, now = new Date()) {
  const window = activityWindow(now);
  const dayCounts = new Map(window.keys.map(key => [key, 0]));
  const names = new Set();
  let activeProjects = 0;
  let commits90 = 0;
  let commits30 = 0;
  for (const { repo, commits } of entries) {
    if (!isProjectRepository(repo, owner)) continue;
    const name = lower(repo.name);
    if (names.has(name)) throw new Error('Duplicate repository in activity data');
    names.add(name);
    if (!Array.isArray(commits)) throw new Error('Incomplete commit data');
    const seen = new Set();
    let repoCount = 0;
    for (const item of commits) {
      if (!item || typeof item.sha !== 'string' || !item.sha) throw new Error('Missing commit SHA');
      if (seen.has(item.sha)) continue;
      seen.add(item.sha);
      const commitAt = dateFrom(item.commit?.committer?.date ?? item.date);
      if (commitAt < window.start || commitAt >= window.end) continue;
      const key = dateKey(commitAt);
      if (!dayCounts.has(key)) continue;
      dayCounts.set(key, dayCounts.get(key) + 1);
      commits90++;
      repoCount++;
      if (commitAt >= window.recent) commits30++;
    }
    if (repoCount > 0) activeProjects++;
  }
  return {
    owner, projects: names.size, activeProjects, commits90, commits30,
    days: [...dayCounts].map(([date, count]) => ({ date, count })),
    start: dateKey(window.start), end: dateKey(new Date(window.end.valueOf() - DAY_MS))
  };
}

async function githubPage(path, { query = {}, token = '', fetchImpl = globalThis.fetch, allowEmptyRepo = false } = {}) {
  const url = new URL(path, API);
  if (url.origin !== API) throw new Error('Unexpected GitHub API origin');
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'waterline-activity' };
  const request = async auth => fetchImpl(url, {
    headers: auth ? { ...headers, Authorization: `Bearer ${auth}` } : headers,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000)
  });
  let response = await request(token);
  // Public endpoints work without a token. An installation token may be scoped
  // to the profile repository, so retry public reads anonymously only if denied.
  if (token && [401, 403, 404].includes(response.status)) response = await request('');
  if (response.status === 409 && allowEmptyRepo) {
    const payload = await response.json();
    if (/repository is empty/i.test(payload?.message ?? '')) return [];
    throw new Error('Unexpected conflict in public commit history');
  }
  if (!response.ok) throw new Error(`GitHub public API returned HTTP ${response.status} for ${url.pathname}`);
  const payload = await response.json();
  if (!Array.isArray(payload)) throw new Error('Expected paginated GitHub API response');
  return payload;
}

export async function listPages(path, { perPage = 100, maxPages = 100, query = {}, ...options } = {}) {
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100 || !Number.isInteger(maxPages) || maxPages < 1) {
    throw new Error('Invalid pagination limits');
  }
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await githubPage(path, { ...options, query: { ...query, per_page: perPage, page } });
    all.push(...batch);
    if (batch.length < perPage) return all;
  }
  // Failing loudly is better than publishing a partial activity count.
  throw new Error('GitHub API pagination safety limit reached; snapshot not updated');
}

export async function collectActivity(owner, now = new Date(), options = {}) {
  const window = activityWindow(now);
  const repos = await listPages(`/users/${encodeURIComponent(owner)}/repos`, {
    ...options, query: { type: 'owner', sort: 'full_name', direction: 'asc' }
  });
  const entries = [];
  for (const repo of repos.filter(repo => isProjectRepository(repo, owner))) {
    const commits = await listPages(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo.name)}/commits`, {
      ...options, allowEmptyRepo: true,
      query: {
        sha: repo.default_branch,
        // The API's 'since' is exclusive; include the midnight boundary.
        since: isoSeconds(new Date(window.start.valueOf() - 1000)),
        until: isoSeconds(new Date(window.end.valueOf() - 1000))
      }
    });
    entries.push({ repo, commits });
  }
  return buildStats(owner, entries, now);
}

const PALETTES = {
  dark: { bg1:'#0c1925', bg2:'#112e39', ink:'#eaf7f7', mute:'#a6c1ca', bars:'#8bdfd3', zero:'#35515f', edge:'#345765', grid:'#294653', accent:'#8bdfd3', chartBg:'#101f2a' },
  light: { bg1:'#f8fbfb', bg2:'#e7f3f2', ink:'#17323d', mute:'#4b676f', bars:'#247e80', zero:'#bfd4d5', edge:'#b9d1d1', grid:'#d7e5e5', accent:'#226f72', chartBg:'#f9fcfc' }
};

export function renderActivity(stats, theme = 'dark') {
  const p = PALETTES[theme];
  if (!p) throw new Error('Unknown activity theme');
  if (stats.days.length !== WINDOW_DAYS || stats.days.some(day => !Number.isFinite(day.count) || day.count < 0)) throw new Error('Invalid activity chart data');
  const width = 900, height = 228;
  const chartX = 315, chartY = 76, chartWidth = 555, chartHeight = 91;
  const barW = 3.8, stride = chartWidth / WINDOW_DAYS;
  const max = Math.max(1, ...stats.days.map(day => day.count));
  const chart = stats.days.map((day, i) => {
    const x = chartX + i * stride + (stride-barW)/2;
    const h = day.count === 0 ? 2 : Math.max(7, chartHeight * day.count / max);
    const y = chartY + chartHeight - h;
    return `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${barW}" height="${h.toFixed(2)}" rx="1.5" fill="${day.count ? 'url(#bar)' : p.zero}"><title>${escape(day.date)}: ${day.count} commits</title></rect>`;
  }).join('\n    ');
  const start = fmtDay(new Date(stats.start + 'T00:00:00Z'));
  const end = fmtDay(new Date(stats.end + 'T00:00:00Z'));
  const title = `Waterline Activity — ${stats.owner}`;
  const desc = `${stats.commits90} default branch commits in 90 complete UTC days across ${stats.projects} public, non-fork, non-archived project repositories; ${stats.commits30} commits in 30 days. All authors. ${stats.start} to ${stats.end}.`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="wl-title wl-desc">
  <title id="wl-title">${escape(title)}</title>
  <desc id="wl-desc">${escape(desc)}</desc>
  <defs>
    <linearGradient id="bg" x1="0" x2="1" y1="0.08" y2="1"><stop stop-color="${p.bg1}"/><stop offset="1" stop-color="${p.bg2}"/></linearGradient>
    <linearGradient id="bar" x1="0" x2="0" y1="0" y2="1"><stop stop-color="${p.bars}"/><stop offset="1" stop-color="${p.bars}" stop-opacity="0.55"/></linearGradient>
  </defs>
  <rect x="0.5" y="0.5" width="899" height="227" rx="12" fill="url(#bg)" stroke="${p.edge}"/>
  <g font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif">
    <g fill="none" stroke="${p.accent}" stroke-width="2.4" stroke-linecap="round">
      <path d="M25 29c4-5 8-5 12 0s8 5 12 0 8-5 12 0"/>
    </g>
    <text x="74" y="32" fill="${p.ink}" font-size="12.5" font-weight="650" letter-spacing="2.1">WATERLINE ACTIVITY</text>
    <text x="875" y="32" text-anchor="end" fill="${p.mute}" font-size="11.5" font-family="ui-monospace,SFMono-Regular,Consolas,monospace" letter-spacing="0.8">90 DAYS / UTC</text>
    <path d="M25 46H875" fill="none" stroke="${p.edge}" stroke-opacity="0.7"/>
    <text x="26" y="103" font-size="48" font-weight="620" letter-spacing="-2.2" fill="${p.ink}">${fmtCount(stats.commits90)}</text>
    <text x="28" y="123" font-size="12.8" font-weight="520" fill="${p.mute}">COMMITS · 90 DAYS</text>
    <text x="28" y="153" fill="${p.ink}" font-size="15" font-weight="650">${fmtCount(stats.projects)}</text>
    <text x="80" y="153" fill="${p.mute}" font-size="12.5">public projects</text>
    <text x="28" y="174" fill="${p.ink}" font-size="15" font-weight="650">${fmtCount(stats.commits30)}</text>
    <text x="80" y="174" fill="${p.mute}" font-size="12.5">commits · last 30 days</text>
    <path d="M292 59V188" stroke="${p.edge}"/>
    <text x="${chartX}" y="66" fill="${p.mute}" font-family="ui-monospace,SFMono-Regular,Consolas,monospace" font-size="10.5" letter-spacing="1.1">DAILY COMMITS</text>
    <text x="870" y="66" text-anchor="end" fill="${p.mute}" font-size="10.5">Peak ${Math.max(...stats.days.map(day => day.count))}</text>
    <rect x="${chartX}" y="${chartY}" width="${chartWidth}" height="${chartHeight}" fill="${p.chartBg}" opacity=".28" rx="3"/>
    <path d="M${chartX} ${chartY+chartHeight/2}H870 M${chartX} ${chartY+chartHeight}H870" fill="none" stroke="${p.grid}" stroke-width="1" stroke-dasharray="3 4"/>
    ${chart}
    <text x="${chartX}" y="184" fill="${p.mute}" font-size="11.5">${escape(start)}</text>
    <text x="870" y="184" text-anchor="end" fill="${p.mute}" font-size="11.5">${escape(end)}</text>
    <path d="M25 196H875" fill="none" stroke="${p.edge}" stroke-opacity="0.7"/>
    <text x="26" y="214" font-size="11.5" fill="${p.mute}">Default branches · all authors · public non-fork, non-archived projects</text>
    <text x="875" y="214" text-anchor="end" fill="${p.mute}" font-size="11.5">As of ${escape(stats.end)}</text>
  </g>
</svg>\n`;
}

export async function writeActivity(stats, outputDirectory = 'assets') {
  const files = ['dark', 'light'].map(theme => [join(outputDirectory, `activity-${theme}.svg`), renderActivity(stats, theme)]);
  await mkdir(outputDirectory, { recursive: true });
  for (const [path, content] of files) await writeFile(path, content, 'utf8');
}

async function main() {
  const [flag, file] = process.argv.slice(2);
  if (flag && (flag !== '--snapshot' || !file || process.argv.length !== 4)) throw new Error('Usage: node scripts/activity.mjs [--snapshot file.json]');
  const owner = process.env.WATERLINE_OWNER || 'codebywater';
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(owner)) throw new Error('Invalid GitHub username');
  const now = new Date();
  const stats = file
    ? buildStats(owner, JSON.parse(await readFile(file, 'utf8')), now)
    : await collectActivity(owner, now, { token: process.env.GITHUB_TOKEN || '' });
  await writeActivity(stats);
  console.log(`Waterline: ${stats.commits90} commits / 90 days; ${stats.projects} public projects; ${stats.commits30} commits / 30 days (through ${stats.end} UTC)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
