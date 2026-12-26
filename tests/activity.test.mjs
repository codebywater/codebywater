import assert from 'node:assert/strict';
import test from 'node:test';
import { activityWindow, buildStats, collectActivity, isProjectRepository, listPages, renderActivity } from '../scripts/activity.mjs';

const NOW = new Date('2026-12-27T13:45:00Z');
const owner = 'codebywater';
const repo = (name = 'example', patch = {}) => ({ name, owner: { login: owner }, private: false, visibility: 'public', fork: false, archived: false, disabled: false, default_branch: 'main', ...patch });
const commit = (sha, date) => ({ sha, commit: { committer: { date } } });
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('90 completed UTC days exclude current partial day', () => {
  const w = activityWindow(NOW);
  assert.equal(w.keys.length, 90);
  assert.equal(w.keys[0], '2026-09-28');
  assert.equal(w.keys.at(-1), '2026-12-26');
  assert.equal(w.end.toISOString(), '2026-12-27T00:00:00.000Z');
  assert.equal(w.recent.toISOString(), '2026-11-27T00:00:00.000Z');
  assert.equal(new Set(w.keys).size, 90);
  assert.throws(() => activityWindow('oops'), /Invalid timestamp/);
});

test('filter strictly excludes private, foreign, fork, archived, disabled and admin profile repositories', () => {
  assert.ok(isProjectRepository(repo('a'), owner));
  for (const item of [
    repo('private', { private:true }), repo('untrusted', { private:undefined }), repo('visibility', { visibility:'private' }),
    repo('foreign', { owner:{login:'someone'} }), repo('fork', { fork:true }), repo('archive', { archived:true }),
    repo('disabled', { disabled:true }), repo('CODEBYWATER'), repo('.github'), repo('no-branch', { default_branch:'' })
  ]) assert.equal(isProjectRepository(item, owner), false);
});

test('snapshot counts distinct repository commits, respects dates and filters', () => {
  const entries = [
    { repo:repo('alpha'), commits:[commit('before','2026-09-27T23:59:59Z'),commit('start','2026-09-28T00:00:00Z'),
      commit('old','2026-11-26T23:59:59Z'),commit('recent','2026-11-27T00:00:00Z'),commit('recent','2026-11-27T00:00:00Z'),
      commit('last','2026-12-26T23:59:59Z'),commit('cutoff','2026-12-27T00:00:00Z'),commit('today','2026-12-27T01:00:00Z')] },
    { repo:repo('empty'), commits:[] },
    { repo:repo('secret', { private:true }), commits:[commit('s','2026-12-26T21:59:00Z')] }
  ];
  const stats = buildStats(owner, entries, NOW);
  assert.equal(stats.projects, 2);
  assert.equal(stats.activeProjects, 1);
  assert.equal(stats.commits90, 4);
  assert.equal(stats.commits30, 2);
  assert.equal(stats.days.reduce((sum, day) => sum + day.count, 0), 4);
  assert.equal(stats.days[0].count, 1);
  assert.equal(stats.days.at(-1).count, 1);
  assert.throws(() => buildStats(owner,[{ repo:repo(), commits:null }],NOW),/Incomplete/);
  assert.throws(() => buildStats(owner,[{ repo:repo(), commits:[commit('a','bad date')] }],NOW),/Invalid timestamp/);
});

test('paginated public API reads and refuses truncated data', async () => {
  const pages = [];
  const fetchImpl = async url => {
    const page = Number(url.searchParams.get('page'));
    pages.push(page);
    return response(page === 1 ? [1,2] : [3]);
  };
  assert.deepEqual(await listPages('/example',{ perPage:2, maxPages:2, fetchImpl }),[1,2,3]);
  assert.deepEqual(pages,[1,2]);
  await assert.rejects(() => listPages('/example',{ perPage:2,maxPages:1,fetchImpl }),/safety limit/);
});

test('collect reads only eligible public repos and handles an empty repository', async () => {
  const visited = [];
  const fetchImpl = async (url, opts) => {
    visited.push({ url, opts });
    if (url.pathname === '/users/codebywater/repos') return response([repo('alpha',{default_branch:'stable'}),repo('empty'),repo('private',{private:true}),repo('fork',{fork:true}),repo(owner)]);
    if (url.pathname.endsWith('/alpha/commits')) {
      assert.equal(url.searchParams.get('sha'),'stable');
      assert.equal(url.searchParams.get('since'),'2026-09-27T23:59:59Z');
      assert.equal(url.searchParams.get('until'),'2026-12-26T23:59:59Z');
      return response([commit('ok','2026-12-25T10:00:00Z')]);
    }
    if (url.pathname.endsWith('/empty/commits')) return response({message:'Git Repository is empty.'},409);
    throw new Error('Unexpected request');
  };
  const stats = await collectActivity(owner,NOW,{fetchImpl});
  assert.equal(stats.projects,2); assert.equal(stats.commits90,1);
  assert.equal(visited.length,3);
  assert.ok(visited.every(({url}) => !url.pathname.includes('/private/')&&!url.pathname.includes('/fork/')));
});

test('scoped token fallback uses anonymous public API, other failures are fatal', async () => {
  const authorization = [];
  const fetchImpl = async (_url,opts) => {
    authorization.push(opts.headers.Authorization);
    return opts.headers.Authorization ? response({message:'Resource not accessible'},403) : response([1]);
  };
  assert.deepEqual(await listPages('/public',{token:'test-token',fetchImpl}),[1]);
  assert.deepEqual(authorization,['Bearer test-token',undefined]);
  await assert.rejects(() => listPages('/public',{ fetchImpl:async()=>response({},503) }), /HTTP 503/);
});

test('both themes render zero and escape XML; no remote URLs or scripts', () => {
  const stats = buildStats(owner,[],NOW);
  stats.owner = '<script>&"';
  for (const theme of ['dark','light']) {
    const svg = renderActivity(stats,theme);
    assert.ok(svg.includes('&lt;script&gt;&amp;&quot;'));
    assert.ok(svg.includes('0 default branch commits'));
    assert.ok(svg.includes('Peak 0'));
    assert.equal((svg.match(/<title>\d{4}-\d{2}-\d{2}:/g)||[]).length,90);
    assert.ok(!svg.includes('<script>') && !svg.includes('NaN'));
    assert.ok(!/https?:\/\/(?!www\.w3\.org\/2000\/svg)/.test(svg));
  }
  assert.notEqual(renderActivity(stats,'dark'),renderActivity(stats,'light'));
});
