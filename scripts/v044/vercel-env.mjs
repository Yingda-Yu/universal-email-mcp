/**
 * V0.4.4 — Vercel production environment inspection (names + targets only,
 * NEVER values). Confirms which send-related variables are actually present.
 * Also lists the latest production deployment aliased to the fixed domain.
 */
const token = process.env.VERCEL_TOKEN || '';
if (!token) { console.error('VERCEL_TOKEN missing'); process.exit(1); }
const project = 'spartina-tech';

const headers = { Authorization: `Bearer ${token}` };

const envResp = await fetch(`https://api.vercel.com/v9/projects/${project}/env`, { headers });
const envJson = await envResp.json().catch(() => ({}));
const vars = (envJson.envs ?? []).filter((v) => (v.target ?? []).includes('production'));
console.log('production env keys:');
for (const v of vars) {
  console.log(`  ${v.key}  targets=${JSON.stringify(v.target)} updatedAt=${v.updatedAt}`);
}
const sendKeys = vars.filter((v) => /EMAIL_ENABLE_SEND|ALLOWLIST|SUBMISSION_LIMIT|WINDOW_KEY|EXPIRES_AT/.test(v.key));
console.log(`\nsend-related keys present: ${sendKeys.map((v) => v.key).join(', ') || '(none)'}`);

const depResp = await fetch(`https://api.vercel.com/v6/deployments?projectId=${project}&target=production&limit=3&state=READY`, { headers });
const depJson = await depResp.json().catch(() => ({}));
console.log('\nlatest READY production deployments:');
for (const d of depJson.deployments ?? []) {
  console.log(`  ${d.uid} createdAt=${new Date(d.createdAt).toISOString()} url=${d.url}`);
}
