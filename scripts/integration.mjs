// Intentionally fixed loopback ports. This script mutates only the disposable dev cluster.
import http from 'node:http';
import https from 'node:https';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createHash } from 'node:crypto';
const secrets = JSON.parse(await readFile('.platform/dev-secrets.json', 'utf8'));
function request(service, path, method = 'GET', body, username = 'admin', tenant = 'operations') {
  const password = ({ admin: secrets.admin, report_owner: secrets.owner, report_other: secrets.other, betterreports_runner: secrets.runner })[username];
  return new Promise((resolve, reject) => {
    const client = service === 'os' ? https : http;
    const req = client.request({ hostname: '127.0.0.1', port: service === 'os' ? 19400 : service === 'osd2' ? 15602 : 15601, path: service === 'os' ? path : `/br${path}`, method, rejectUnauthorized: false, timeout: 30000,
      headers: { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`, securitytenant: tenant, 'osd-xsrf': 'integration', 'content-type': 'application/json' } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => { const text = Buffer.concat(chunks).toString(); let data; try { data = JSON.parse(text); } catch { data = text.slice(0, 1000); } if (res.statusCode >= 400) reject(Object.assign(new Error(`${service} ${method} ${path}: ${res.statusCode} ${JSON.stringify(data)}`), { status: res.statusCode })); else resolve(data); });
    }); req.on('error', reject); req.on('timeout', () => req.destroy(new Error('Request timeout'))); if (body !== undefined) req.write(JSON.stringify(body)); req.end();
  });
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(label, fn, seconds = 180) { let last; const deadline = Date.now() + seconds * 1000; while (Date.now() < deadline) { try { const result = await fn(); if (result) return result; } catch (error) { if (error.fatal) throw error; last = error; } await delay(2000); } throw new Error(`${label} timed out: ${last?.message ?? ''}`); }
await wait('OpenSearch', () => request('os', '/'));
const put = (path, body) => request('os', `/_plugins/_security/api/${path}`, 'PUT', body);
await put('tenants/operations', { description: 'BetterReports disposable fixture' });
await put('tenants/finance', { description: 'BetterReports second tenant fixture' });
await put('roles/betterreports_storage', { cluster_permissions: [], index_permissions: [{ index_patterns: ['.better-reports-v1-*'], allowed_actions: ['indices_all'] }], tenant_permissions: [] });
await put('rolesmapping/betterreports_storage', { users: ['kibanaserver'] });
await put('roles/betterreports_fixture', { cluster_permissions: ['cluster_composite_ops'], index_permissions: [{ index_patterns: ['br-fixture-*'], allowed_actions: ['read', 'indices:admin/mappings/get'], dls: JSON.stringify({ term: { environment: 'production' } }) }], tenant_permissions: [{ tenant_patterns: ['operations', 'finance'], allowed_actions: ['kibana_all_write'] }] });
for (const [name, password] of [['report_owner', secrets.owner], ['report_other', secrets.other], ['betterreports_runner', secrets.runner]]) await put(`internalusers/${name}`, { password, backend_roles: [] });
await put('rolesmapping/betterreports_fixture', { users: ['report_owner', 'report_other'] });
await put('roles/betterreports_user', JSON.parse(await readFile('companion/roles.json', 'utf8')).betterreports_user);
await put('rolesmapping/betterreports_user', { users: ['report_owner','report_other'] });
await put('roles/betterreports_worker', JSON.parse(await readFile('companion/roles.json', 'utf8')).betterreports_worker);
await put('rolesmapping/betterreports_worker', { users: ['betterreports_runner'] });
// Dashboards may have attempted storage initialization before roles existed.
const { spawnSync } = await import('node:child_process');
const restarted = spawnSync('docker', ['compose', '-f', 'dev/compose.yml', 'restart', 'dashboards', ...(process.argv.includes('--multi') ? ['dashboards-secondary'] : [])], { stdio: 'inherit', env: { ...process.env, BR_ADMIN_PASSWORD: secrets.admin, BR_RUNNER_PASSWORD: secrets.runner } });
assert.equal(restarted.status, 0);
await wait('Dashboards', () => request('osd', '/api/better_reports/health'), 240);
if (process.argv.includes('--multi')) await wait('Secondary Dashboards', () => request('osd2', '/api/better_reports/health'), 240);
await request('os', '/br-fixture-data', 'PUT', { mappings: { properties: { '@timestamp': { type: 'date' }, environment: { type: 'keyword' }, bytes: { type: 'long' } } } }).catch(error => { if (!error.message.includes('resource_already_exists_exception')) throw error; });
await request('os', '/br-fixture-data/_mapping', 'PUT', { properties: { country: { type: 'keyword' }, point: { type: 'geo_point' }, organization: { properties: { name: { type: 'keyword' } } } } });
for (const id of [100, 101, 102, 103, 104, 105]) await request('os', `/br-fixture-data/_doc/${id}?refresh=true`, 'DELETE').catch(error => { if (error.status !== 404) throw error; });
for (let i = 0; i < 20; i++) await request('os', `/br-fixture-data/_doc/${i}?refresh=true`, 'PUT', { '@timestamp': '2026-09-20T12:00:00Z', environment: i < 12 ? 'production' : 'development', bytes: i * 100, country: 'US', point: { lat: 40 + i / 10, lon: -74 }, organization: { name: 'operations' } });
const so = (type, id, body) => request('osd', `/api/saved_objects/${type}/${id}?overwrite=true`, 'POST', body, 'report_owner');
await so('index-pattern', 'br-fixture-index', { attributes: { title: 'br-fixture-*', timeFieldName: '@timestamp', fields: JSON.stringify([{ name: '@timestamp', type: 'date', searchable: true, aggregatable: true }, { name: 'bytes', type: 'number', searchable: true, aggregatable: true }, { name: 'environment', type: 'string', searchable: true, aggregatable: true }, { name: 'country', type: 'string', searchable: true, aggregatable: true }, { name: 'point', type: 'geo_point', searchable: true, aggregatable: true }, { name: 'organization.name', type: 'string', searchable: true, aggregatable: true }]) } });
await so('visualization', 'br-fixture-metric', { attributes: { title: 'Production requests', visState: JSON.stringify({ type: 'metric', params: {}, aggs: [{ id: '1', enabled: true, type: 'count', schema: 'metric', params: {} }] }), kibanaSavedObjectMeta: { searchSourceJSON: JSON.stringify({ indexRefName: 'kibanaSavedObjectMeta.searchSourceJSON.index', query: { language: 'kuery', query: '' }, filter: [] }) } }, references: [{ type: 'index-pattern', id: 'br-fixture-index', name: 'kibanaSavedObjectMeta.searchSourceJSON.index' }] });
const api = (path, method = 'GET', body, username = 'report_owner', tenant = 'operations') => request('osd', `/api/better_reports${path}`, method, body, username, tenant);
const dataCheck = await request('os', '/br-fixture-data/_search', 'POST', { size: 0, track_total_hits: true }, 'report_owner'); assert.equal(dataCheck.hits.total.value, 12, 'DLS must exclude development records');
const imported = await api('/sources/import', 'POST', { type: 'visualization', id: 'br-fixture-metric' }); assert.ok(imported[0].source, JSON.stringify(imported));
const source = imported[0].source;
const report = await api('/reports', 'POST', { title: 'Integration report', timezone: 'UTC', timeRange: { from: '2026-09-19T00:00:00Z', to: '2026-09-21T00:00:00Z' }, query: { language: 'kuery', query: '' }, filters: [], branding: { organization: 'BetterReports integration', header: 'Synthetic data', footer: 'Test fixture', color: '#2457a7', alignment: 'left', showPeriod: true, showGenerated: true, showPageNumbers: true }, sources: [source], sections: [{ id: 'metric', kind: 'panels', columns: 1, sources: [source.key] }] });
const peerList = await api('/reports', 'GET', undefined, 'report_other');
assert.ok(peerList.some(item => item.id === report.id && item.canEdit && item.canRun && item.canClone));
const peerReport = await api(`/reports/${report.id}`, 'GET', undefined, 'report_other');
assert.equal(peerReport.owner, 'report_owner');
assert.equal(peerReport.grant, undefined);
const clone = await api(`/reports/${report.id}/clone`, 'POST', { revision: report.revision }, 'report_other');
assert.equal(clone.owner, 'report_other'); assert.equal(clone.tenant, 'operations'); assert.equal(clone.title, 'Integration report (copy)'); assert.equal(clone.grant, undefined);
assert.deepEqual(clone.sources, report.sources); assert.deepEqual(clone.sections, report.sections); assert.deepEqual(clone.branding, report.branding);
assert.equal((await api(`/reports/${report.id}`)).owner, 'report_owner');
await assert.rejects(api(`/reports/${report.id}`, 'GET', undefined, 'report_owner', 'finance'), error => error.status === 404);
await assert.rejects(api(`/reports/${report.id}/clone`, 'POST', { revision: report.revision }, 'report_other', 'finance'), error => error.status === 404);
const ownerContext = await api('/context'); assert.deepEqual({ owner: ownerContext.owner, tenant: ownerContext.tenant, canWrite: ownerContext.canWrite, allTenants: ownerContext.allTenants }, { owner: 'report_owner', tenant: 'operations', canWrite: true, allTenants: false });
const globalContext = await api('/context', 'GET', undefined, 'admin', ''); assert.equal(globalContext.allTenants, true);
const globalInventory = await api('/reports', 'GET', undefined, 'admin', '');
assert.ok(globalInventory.some(item => item.id === report.id && item.tenant === 'operations' && item.requiresTenantSwitch && !item.canRun && !item.canEdit && !item.canClone));
await assert.rejects(api(`/reports/${report.id}`, 'GET', undefined, 'admin', ''), error => error.status === 404);
const privateReport = await api('/reports', 'POST', { ...report, title: 'Private fixture', organizationScope: undefined, sources: [], sections: [{ id: 'private-text', kind: 'text', text: 'Private', style: 'body', bold: false, alignment: 'left' }], id: undefined, owner: undefined, tenant: undefined, revision: undefined, schemaVersion: undefined, updatedAt: undefined }, 'report_owner', '__user__');
assert.equal(privateReport.tenant, '__user__');
assert.ok((await api('/reports', 'GET', undefined, 'report_owner', '__user__')).some(item => item.id === privateReport.id));
assert.ok(!(await api('/reports', 'GET', undefined, 'report_other', '__user__')).some(item => item.id === privateReport.id));
await assert.rejects(api(`/reports/${privateReport.id}`, 'GET', undefined, 'report_other', '__user__'), error => error.status === 404);
await assert.rejects(api(`/reports/${privateReport.id}/clone`, 'POST', { revision: privateReport.revision }, 'report_other', '__user__'), error => error.status === 404);
assert.ok((await api('/reports', 'GET', undefined, 'admin', '')).some(item => item.id === privateReport.id && item.requiresTenantSwitch && !item.canRun));
await put('roles/betterreports_fixture_peer', { cluster_permissions: ['cluster_composite_ops'], index_permissions: [{ index_patterns: ['br-fixture-*'], allowed_actions: ['read', 'indices:admin/mappings/get'], dls: JSON.stringify({ range: { bytes: { lt: 300 } } }) }], tenant_permissions: [{ tenant_patterns: ['operations', 'finance'], allowed_actions: ['kibana_all_write'] }] });
await put('rolesmapping/betterreports_fixture_peer', { users: ['report_other'] });
await put('rolesmapping/betterreports_fixture', { users: ['report_owner'] });
try {
  const peerQueued = await api(`/reports/${report.id}/runs`, 'POST', {}, 'report_other');
  const peerFinished = await wait('Peer rendered run', async () => { const run = await api(`/runs/${peerQueued.runId}`, 'GET', undefined, 'report_other'); if (run.status === 'failed') throw Object.assign(new Error(JSON.stringify(run.error)), { fatal: true }); return run.status === 'complete' ? run : false; }, 120);
  assert.equal(peerFinished.owner, 'report_other'); assert.equal(peerFinished.report, undefined);
  assert.ok(!(await api('/runs')).some(item => item.id === peerFinished.id));
  await assert.rejects(api(`/runs/${peerFinished.id}/pdf?encoding=base64`), error => error.status === 404);
  const peerPdf = await api(`/runs/${peerFinished.id}/pdf?encoding=base64`, 'GET', undefined, 'report_other');
  assert.match(await textOf(Buffer.from(peerPdf.pdf, 'base64')), /Count 3/);
} finally {
  await put('rolesmapping/betterreports_fixture', { users: ['report_owner', 'report_other'] });
  await put('rolesmapping/betterreports_fixture_peer', { users: [] });
}
await put('roles/betterreports_fixture_readonly', { cluster_permissions: ['cluster_composite_ops'], index_permissions: [{ index_patterns: ['br-fixture-*'], allowed_actions: ['read', 'indices:admin/mappings/get'], dls: JSON.stringify({ term: { environment: 'production' } }) }], tenant_permissions: [{ tenant_patterns: ['operations'], allowed_actions: ['kibana_all_read'] }] });
await put('rolesmapping/betterreports_fixture_readonly', { users: ['report_other'] });
await put('rolesmapping/betterreports_fixture', { users: ['report_owner'] });
// The standalone companion suite leaves its own write-capable fixture role mapped.
const previousCompanionMapping = await request('os', '/_plugins/_security/api/rolesmapping/companion_owner', 'GET', undefined, 'admin', '').then(result => result.companion_owner, error => { if (error.status === 404) return undefined; throw error; });
// On a fresh cluster the companion suite has not created its role yet.
const ignoreMissing = error => { if (error.status !== 404) throw error; };
const unmapCompanion = () => put('rolesmapping/companion_owner', { users: [] }).catch(ignoreMissing);
await unmapCompanion();
try {
  const readonly = await api('/context', 'GET', undefined, 'report_other'); assert.equal(readonly.canWrite, false);
  assert.ok((await api('/reports', 'GET', undefined, 'report_other')).some(item => item.id === report.id && !item.canEdit && item.canRun && !item.canClone));
  await assert.rejects(api('/reports', 'POST', { title: 'Denied' }, 'report_other'), error => error.status === 403);
  await assert.rejects(api(`/reports/${report.id}/clone`, 'POST', { revision: report.revision }, 'report_other'), error => error.status === 403);
  await assert.rejects(api(`/reports/${report.id}`, 'PUT', { revision: report.revision, report: {} }, 'report_other'), error => error.status === 403);
} finally {
  await put('rolesmapping/betterreports_fixture', { users: ['report_owner', 'report_other'] });
  await put('rolesmapping/betterreports_fixture_readonly', { users: [] });
  if (previousCompanionMapping) await put('rolesmapping/companion_owner', { users: previousCompanionMapping.users ?? [], backend_roles: previousCompanionMapping.backend_roles ?? [], hosts: previousCompanionMapping.hosts ?? [], and_backend_roles: previousCompanionMapping.and_backend_roles ?? [] });
  else await request('os', '/_plugins/_security/api/rolesmapping/companion_owner', 'DELETE', undefined, 'admin', '').catch(ignoreMissing);
}
const queued = await api(`/reports/${report.id}/runs`, 'POST', {});
const finished = await wait('Rendered run', async () => { const run = await api(`/runs/${queued.runId}`); if (run.status === 'failed') throw Object.assign(new Error(JSON.stringify(run.error)), { fatal: true }); return run.status === 'complete' ? run : false; }, 120);
await wait('Temporary permission cleanup', async () => (await api(`/runs/${finished.id}`)).grantReleased === true, 90);
const artifact = await api(`/runs/${finished.id}/pdf?encoding=base64`); const pdf = Buffer.from(artifact.pdf, 'base64'); assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
await mkdir('output/integration', { recursive: true }); await writeFile('output/integration/report.pdf', pdf);
assert.equal(createHash('sha256').update(pdf).digest('hex'), artifact.sha256);
async function textOf(bytes) { const doc = await getDocument({ data: new Uint8Array(bytes), isEvalSupported: false }).promise; let text = ''; for (let i = 1; i <= doc.numPages; i++) { const page = await doc.getPage(i); assert.deepEqual(page.view, [0, 0, 612, 792]); text += (await page.getTextContent()).items.map(item => item.str).join(' '); } await doc.destroy(); return text.replace(/\s+/g, ' '); }
assert.match(await textOf(pdf), /Count 12/);
await assert.rejects(api(`/runs/${finished.id}/pdf?encoding=base64`, 'GET', undefined, 'report_other'), error => error.status === 404);
// Exercise every supported visual type and aggregation through real 3.10.0 services.
const metric = (type, i) => ({ id: String(i), enabled: true, type, schema: 'metric', params: type === 'count' ? {} : type === 'cardinality' ? { field: 'environment' } : type === 'percentiles' ? { field: 'bytes', percents: [50, 95] } : { field: 'bytes' } });
const bucket = (type, params) => ({ id: 'b', enabled: true, type, schema: 'segment', params });
const cases = [
  ['table', [bucket('terms', { field: 'environment', size: 10, order: 'desc', orderBy: '1' }), ...['count', 'sum', 'avg', 'min', 'max', 'cardinality', 'percentiles'].map((type, i) => metric(type, i + 1))]],
  ['line', [bucket('date_histogram', { field: '@timestamp', interval: '1d', min_doc_count: 1 }), metric('count', 1)]],
  ['area', [bucket('histogram', { field: 'bytes', interval: 300, min_doc_count: 1 }), metric('sum', 1)]],
  ['histogram', [bucket('filters', { filters: [{ input: { query: 'environment: production', language: 'kuery' }, label: 'Production' }] }), metric('avg', 1)]],
  ['pie', [bucket('range', { field: 'bytes', ranges: [{ from: 0, to: 600 }, { from: 600, to: 1200 }] }), metric('count', 1)]],
  ['horizontal_bar', [bucket('terms', { field: 'environment', size: 10 }), metric('count', 1)]],
  ['gauge', [metric('count', 1)]],
  ['goal', [metric('sum', 1)]],
  ['heatmap', [bucket('terms', { field: 'environment', size: 10 }), { ...bucket('histogram', { field: 'bytes', interval: 300 }), id: 'c', schema: 'group' }, metric('count', 1)]],
  ['tagcloud', [bucket('terms', { field: 'environment', size: 10 }), metric('count', 1)]],
  ['tile_map', [bucket('geohash_grid', { field: 'point', precision: 2 }), metric('count', 1)]],
  ['region_map', [bucket('terms', { field: 'country', size: 10 }), metric('count', 1)]]
];
const visualRefs = [];
for (const [type, aggs] of cases) {
  const id = `br-fixture-${type}`; visualRefs.push({ type: 'visualization', id, name: `panel_${type}` });
  await so('visualization', id, { attributes: { title: `${type} fixture`, visState: JSON.stringify({ type, params: { addLegend: true, isDonut: type === 'pie' }, aggs }), kibanaSavedObjectMeta: { searchSourceJSON: JSON.stringify({ indexRefName: 'index', query: { language: 'kuery', query: '' }, filter: [] }) } }, references: [{ type: 'index-pattern', id: 'br-fixture-index', name: 'index' }] });
}
await so('dashboard', 'br-fixture-dashboard', { attributes: { title: 'BetterReports fixtures', panelsJSON: JSON.stringify(visualRefs.map((ref, i) => ({ panelIndex: String(i), panelRefName: ref.name, type: 'visualization', version: '3.10.0', gridData: { x: (i % 2) * 24, y: Math.floor(i / 2) * 15, w: 24, h: 15, i: String(i) }, embeddableConfig: {} }))), kibanaSavedObjectMeta: { searchSourceJSON: JSON.stringify({ query: { language: 'kuery', query: 'bytes >= 0' }, filter: [] }) } }, references: visualRefs });
const panels = await api('/sources/import', 'POST', { type: 'dashboard', id: 'br-fixture-dashboard' });
assert.ok(panels.every(panel => panel.source), JSON.stringify(panels));
const { id, owner, tenant, revision, schemaVersion, updatedAt, ...definition } = report;
const allTypes = { ...definition, title: 'All supported visualizations', sources: [source, ...panels.map(panel => panel.source)] };
allTypes.sections = allTypes.sources.map((source, i) => ({ id: String(i), kind: 'panels', columns: 1, sources: [source.key] }));
async function completeRun(queued, username = 'report_owner', tenant = 'operations') { return wait('Fixture run', async () => { const run = await api(`/runs/${queued.runId}`, 'GET', undefined, username, tenant); if (run.status === 'failed') throw Object.assign(new Error(JSON.stringify(run.error)), { fatal: true }); return run.status === 'complete' ? run : false; }, 180); }
const allRun = await completeRun(await api('/preview', 'POST', allTypes));
const allArtifact = await api(`/runs/${allRun.id}/pdf?encoding=base64`);
const allPdf = Buffer.from(allArtifact.pdf, 'base64'); await writeFile('output/integration/all-types.pdf', allPdf);
const allText = await textOf(allPdf); assert.ok(!allText.includes('1789862400000'), 'Dates must use field formatting'); for (const [type] of cases) assert.ok(allText.includes(`${type} fixture`), `Missing ${type}`);
// Saved searches render their matching documents as a table, in the saved sort order, capped by the row limit (at most 1,000).
await so('search', 'br-fixture-search', { attributes: { title: 'Large production requests', columns: ['@timestamp', 'environment', 'bytes'], sort: [['bytes', 'desc']], kibanaSavedObjectMeta: { searchSourceJSON: JSON.stringify({ indexRefName: 'kibanaSavedObjectMeta.searchSourceJSON.index', query: { language: 'kuery', query: 'bytes >= 300' }, filter: [] }) } }, references: [{ type: 'index-pattern', id: 'br-fixture-index', name: 'kibanaSavedObjectMeta.searchSourceJSON.index' }] });
assert.ok((await api('/sources?search=Large')).sources.some(item => item.type === 'search' && item.id === 'br-fixture-search'), 'Saved searches are discoverable');
const [savedSearch] = await api('/sources/import', 'POST', { type: 'search', id: 'br-fixture-search' }); assert.ok(savedSearch.source, JSON.stringify(savedSearch));
assert.deepEqual(savedSearch.source.vis.params, { columns: ['@timestamp', 'environment', 'bytes'], sort: [['bytes', 'desc']], rowLimit: 1000, includeTimestamp: true });
await so('dashboard', 'br-fixture-search-dashboard', { attributes: { title: 'Saved search dashboard', panelsJSON: JSON.stringify([{ panelIndex: 'search-panel', panelRefName: 'panel_0', type: 'search', version: '3.10.0', gridData: { x: 0, y: 0, w: 48, h: 15, i: 'search-panel' }, embeddableConfig: {} }]), kibanaSavedObjectMeta: { searchSourceJSON: JSON.stringify({ query: { language: 'kuery', query: '' }, filter: [] }) } }, references: [{ type: 'search', id: 'br-fixture-search', name: 'panel_0' }] });
const [dashboardSearch] = await api('/sources/import', 'POST', { type: 'dashboard', id: 'br-fixture-search-dashboard' }); assert.equal(dashboardSearch.source?.type, 'search', JSON.stringify(dashboardSearch));
const limitedSearch = { ...savedSearch.source, key: 'limited-search', title: 'Top five requests', vis: { ...savedSearch.source.vis, params: { ...savedSearch.source.vis.params, rowLimit: 5 } } };
const searchSections = (...keys) => keys.map(key => ({ id: `section-${key}`, kind: 'panels', columns: 1, sources: [key] }));
await assert.rejects(api('/preview', 'POST', { ...definition, title: 'Too many rows', sources: [{ ...limitedSearch, vis: { ...limitedSearch.vis, params: { ...limitedSearch.vis.params, rowLimit: 1001 } } }], sections: searchSections(limitedSearch.key) }), error => error.status === 400, 'Saved searches cannot exceed 1,000 rows');
const searchRun = await completeRun(await api('/preview', 'POST', { ...definition, title: 'Saved search report', sources: [savedSearch.source, limitedSearch], sections: searchSections(savedSearch.source.key, limitedSearch.key) }));
const searchPdf = Buffer.from((await api(`/runs/${searchRun.id}/pdf?encoding=base64`)).pdf, 'base64'); await writeFile('output/integration/saved-search.pdf', searchPdf);
const searchText = (await textOf(searchPdf)).replace(/\s+/g, ' ');
assert.match(searchText, /Large production requests 9 matching documents\./, 'Production documents with bytes >= 300 (DLS hides development)');
assert.match(searchText, /Top five requests Showing the first 5 of 9 matching documents\./, 'The row limit caps the table and the PDF states the total');
assert.ok(!searchText.includes('development'), 'DLS applies to saved search rows');
assert.ok(!searchText.includes('2026-09-20T12:00:00'), 'Saved search dates use field formatting');
assert.match(searchText, /Sep 20, 2026 @ 12:00:00\.000 production 1,100 .*production 1,000 .*production 900 /, 'Rows keep the saved sort order and number formatting');
assert.ok(allText.includes('6,600') || allText.includes('6600'), 'Sum must honor DLS');
// Change source configuration, then data; snapshots must stay pinned until refresh.
await so('visualization', 'br-fixture-metric', { attributes: { title: 'Changed sum', visState: JSON.stringify({ type: 'metric', params: {}, aggs: [metric('sum', 1)] }), kibanaSavedObjectMeta: { searchSourceJSON: JSON.stringify({ indexRefName: 'index', query: { language: 'kuery', query: '' }, filter: [] }) } }, references: [{ type: 'index-pattern', id: 'br-fixture-index', name: 'index' }] });
await request('os', '/br-fixture-data/_doc/12?refresh=true', 'PUT', { '@timestamp': '2026-09-20T12:00:00Z', environment: 'production', bytes: 1200, organization: { name: 'operations' } });
const pinned = await completeRun(await api(`/reports/${report.id}/runs`, 'POST', {}));
const pinnedPdf = await api(`/runs/${pinned.id}/pdf?encoding=base64`);
assert.match(await textOf(Buffer.from(pinnedPdf.pdf, 'base64')), /Count 13/);
await api(`/reports/${report.id}/refresh`, 'POST', { revision: report.revision });
const refreshed = await completeRun(await api(`/reports/${report.id}/runs`, 'POST', {}));
assert.match(await textOf(Buffer.from((await api(`/runs/${refreshed.id}/pdf?encoding=base64`)).pdf, 'base64')), /7,?800/);
let distributedWorkers = [];
if (process.argv.includes('--multi')) { const queued = await Promise.all(Array.from({ length: 8 }, () => api('/preview', 'POST', allTypes))); const complete = await Promise.all(queued.map(run => completeRun(run))); distributedWorkers = [...new Set(complete.map(run => run.worker))]; assert.equal(distributedWorkers.length, 2, 'Both instances should execute shared jobs'); }
const baselineMailCount = (await (await fetch('http://127.0.0.1:18081')).json()).count;
const latestForGrant = await api(`/reports/${report.id}`); await api(`/reports/${report.id}/authorize`, "POST", { revision: latestForGrant.revision });
const sender = await request('os', '/_plugins/_notifications/configs', 'POST', { config: { name: 'BetterReports fixture sender', config_type: 'smtp_account', is_enabled: true, smtp_account: { host: 'smtp', port: 2525, method: 'none', from_address: 'reports@example.test' } } }, 'report_owner');
const group = await request('os', '/_plugins/_notifications/configs', 'POST', { config: { name: 'BetterReports fixture recipients', config_type: 'email_group', is_enabled: true, email_group: { recipient_list: [{ recipient: 'fixture@example.test' }] } } }, 'report_owner');
assert.equal((await api(`/reports/${report.id}`, 'GET', undefined, 'report_other')).grant, undefined);
await assert.rejects(api('/schedules', 'POST', { reportId: report.id, cron: '* * * * *', timezone: 'UTC', enabled: true, senderId: sender.config_id, recipientGroupIds: [group.config_id], subject: 'Denied peer schedule', message: '' }, 'report_other'), error => error.status === 403 && error.message.includes('Authorize this report yourself'));
const notificationOptions = await api('/notification-options'); assert.ok(notificationOptions.senders.some(option => option.id === sender.config_id)); assert.ok(notificationOptions.groups.some(option => option.id === group.config_id));
const schedule = await api('/schedules', 'POST', { reportId: report.id, cron: '* * * * *', timezone: 'UTC', enabled: true, senderId: sender.config_id, recipientGroupIds: [group.config_id], subject: 'BetterReports integration', message: 'Synthetic test report' });
const mail = await wait('Browser-independent scheduled email', async () => {
  const response = await fetch('http://127.0.0.1:18081'); const data = await response.json(); return data.count > baselineMailCount ? data : false;
}, 180);
assert.match(mail.messages.at(-1), /application\/pdf/);
const messageIds = mail.messages.slice(baselineMailCount).map(message => message.replace(/\r?\n[ \t]+/g, ' ').match(/^Message-ID: (.+)$/mi)?.[1]); assert.equal(new Set(messageIds).size, messageIds.length, 'Scheduled occurrences must not send duplicate Message-IDs');
const authorizedReport = await api(`/reports/${report.id}`);
await api(`/grants/${authorizedReport.grant.id}/revoke`, 'POST', {});
assert.equal((await api('/schedules')).find(s => s.id === schedule.id).enabled, false, 'Revocation pauses dependent schedules');
await assert.rejects(api(`/schedules/${schedule.id}/run`, 'POST', {}), error => error.status === 403);
await api(`/reports/${report.id}/authorize`, 'POST', { revision: authorizedReport.revision });
const peerEditInput = { ...definition, title: 'Integration report shared edit' };
const latestBeforePeerEdit = await api(`/reports/${report.id}`);
const linkedGrantId = latestBeforePeerEdit.grant.id;
await api(`/reports/${report.id}`, 'PUT', { revision: latestBeforePeerEdit.revision, report: peerEditInput }, 'report_other');
assert.equal((await api(`/reports/${report.id}`)).grant, undefined);
assert.equal((await api('/schedules')).find(s => s.id === schedule.id).enabled, false);
await assert.rejects(request('os', '/_plugins/_better_reports/check', 'POST', { id: linkedGrantId, fingerprint: latestBeforePeerEdit.grant.fingerprint }, 'betterreports_runner'), error => error.status === 403);
await assert.rejects(request('os', '/.better-reports-v1-artifacts/_search', 'POST', { size: 1 }, 'report_owner'), error => error.status === 403);
await unmapCompanion();
await put('rolesmapping/betterreports_fixture', { users: ['report_other'] });
try { await assert.rejects(api(`/runs/${finished.id}/pdf?encoding=base64`), error => error.status === 403); }
finally {
  await put('rolesmapping/betterreports_fixture', { users: ['report_owner', 'report_other'] });
  if (previousCompanionMapping) await put('rolesmapping/companion_owner', { users: previousCompanionMapping.users ?? [], backend_roles: previousCompanionMapping.backend_roles ?? [], hosts: previousCompanionMapping.hosts ?? [], and_backend_roles: previousCompanionMapping.and_backend_roles ?? [] });
  else await request('os', '/_plugins/_security/api/rolesmapping/companion_owner', 'DELETE', undefined, 'admin', '').catch(ignoreMissing);
}
// Test the scope against real aggregations. The similar and missing names are deliberate:
// organization.name must use an exact keyword match, and filters in a saved source
// cannot widen the mandatory scope.
for (const [id, name] of [[100, 'operations'], [101, 'finance'], [102, 'finance'], [103, 'operations-extra'], [104, 'Operations'], [105, undefined]]) {
  await request('os', `/br-fixture-data/_doc/${id}?refresh=true`, 'PUT', { '@timestamp': '2026-09-20T12:00:00Z', environment: 'production', bytes: 1, ...(name ? { organization: { name } } : {}) });
}
await so('visualization', 'br-fixture-scope-metric', { attributes: { title: 'Scoped count', visState: JSON.stringify({ type: 'metric', params: {}, aggs: [{ id: '1', enabled: true, type: 'count', schema: 'metric', params: {} }] }), kibanaSavedObjectMeta: { searchSourceJSON: JSON.stringify({ indexRefName: 'index', query: { language: 'kuery', query: '' }, filter: [] }) } }, references: [{ type: 'index-pattern', id: 'br-fixture-index', name: 'index' }] });
const scopeSource = (await api('/sources/import', 'POST', { type: 'visualization', id: 'br-fixture-scope-metric' }))[0].source;
const scopeInput = { title: 'Organization scope fixture', timezone: 'UTC', timeRange: { from: '2026-09-19T00:00:00Z', to: '2026-09-21T00:00:00Z' }, query: { language: 'lucene', query: 'organization.name:finance OR organization.name:operations* OR organization.name:Operations' }, filters: [], branding: report.branding, sources: [scopeSource], sections: [{ id: 'scope-count', kind: 'panels', columns: 1, sources: [scopeSource.key] }] };
await assert.rejects(api('/reports', 'POST', { ...scopeInput, organizationScope: 'finance' }), error => error.status === 403);
const scopedTenantReport = await api('/reports', 'POST', scopeInput);
assert.equal(scopedTenantReport.organizationScope, 'operations');
const scopedTenantRun = await completeRun(await api(`/reports/${scopedTenantReport.id}/runs`, 'POST', {}));
assert.match(await textOf(Buffer.from((await api(`/runs/${scopedTenantRun.id}/pdf?encoding=base64`)).pdf, 'base64')), /Count 14\b/, 'Tenant queries must exclude other, prefixed, and case-variant organizations');
await assert.rejects(api(`/reports/${scopedTenantReport.id}`, 'PUT', { revision: scopedTenantReport.revision, report: { ...scopeInput, organizationScope: 'finance' } }), error => error.status === 403);
const globalSo = (type, id, body) => request('osd', `/api/saved_objects/${type}/${id}?overwrite=true`, 'POST', body, 'admin', '');
await globalSo('index-pattern', 'br-global-scope-index', { attributes: { title: 'br-fixture-*', timeFieldName: '@timestamp', fields: JSON.stringify([{ name: '@timestamp', type: 'date', searchable: true, aggregatable: true }, { name: 'organization.name', type: 'string', searchable: true, aggregatable: true }]) } });
await globalSo('visualization', 'br-global-scope-metric', { attributes: { title: 'Global scoped count', visState: JSON.stringify({ type: 'metric', params: {}, aggs: [{ id: '1', enabled: true, type: 'count', schema: 'metric', params: {} }] }), kibanaSavedObjectMeta: { searchSourceJSON: JSON.stringify({ indexRefName: 'index', query: { language: 'kuery', query: '' }, filter: [] }) } }, references: [{ type: 'index-pattern', id: 'br-global-scope-index', name: 'index' }] });
const globalSource = (await api('/sources/import', 'POST', { type: 'visualization', id: 'br-global-scope-metric' }, 'admin', ''))[0].source;
const globalInput = { ...scopeInput, title: 'Global organization scope fixture', query: { language: 'kuery', query: '' }, sources: [globalSource], sections: [{ id: 'global-count', kind: 'panels', columns: 1, sources: [globalSource.key] }] };
const globalContextForScope = await api('/context', 'GET', undefined, 'admin', '');
assert.equal(globalContextForScope.canSetOrganizationScope, true);
assert.ok(globalContextForScope.tenantNames.includes('finance'));
await assert.rejects(api('/reports', 'POST', { ...globalInput, organizationScope: 'unknown-tenant' }, 'admin', ''), error => error.status === 400);
const financeReport = await api('/reports', 'POST', { ...globalInput, organizationScope: 'finance' }, 'admin', '');
const financeRun = await completeRun(await api(`/reports/${financeReport.id}/runs`, 'POST', {}, 'admin', ''), 'admin', '');
assert.match(await textOf(Buffer.from((await api(`/runs/${financeRun.id}/pdf?encoding=base64`, 'GET', undefined, 'admin', '')).pdf, 'base64')), /Count 2\b/, 'Global reports with a selected organization must remain scoped');
await assert.rejects(api('/reports', 'POST', { ...globalInput, organizationScope: '' }, 'admin', ''), error => error.status === 400);
const unrestrictedReport = await api('/reports', 'POST', { ...globalInput, organizationScope: '', acknowledgeGlobalScope: true }, 'admin', '');
assert.equal(unrestrictedReport.organizationScope, '');
await assert.rejects(api(`/reports/${unrestrictedReport.id}/clone`, 'POST', { revision: unrestrictedReport.revision }, 'admin', ''), error => error.status === 400);
const unrestrictedRun = await completeRun(await api(`/reports/${unrestrictedReport.id}/runs`, 'POST', {}, 'admin', ''), 'admin', '');
assert.match(await textOf(Buffer.from((await api(`/runs/${unrestrictedRun.id}/pdf?encoding=base64`, 'GET', undefined, 'admin', '')).pdf, 'base64')), /Count 26\b/, 'Acknowledged Global reports include all organizations and documents with no organization');
await assert.rejects(api(`/reports/${financeReport.id}`, 'PUT', { revision: financeReport.revision, report: { ...globalInput, organizationScope: '' } }, 'admin', ''), error => error.status === 400);
const widenedReport = await api(`/reports/${financeReport.id}`, 'PUT', { revision: financeReport.revision, report: { ...globalInput, organizationScope: '' }, acknowledgeGlobalScope: true }, 'admin', '');
assert.equal(widenedReport.organizationScope, '');
// Records written before organization scopes existed remain readable for repair,
// but cannot execute or return an old PDF until a scoped revision is saved.
const legacyReportId = 'legacy-organization-scope-fixture', legacyRunId = 'legacy-organization-run-fixture';
await request('os', `/.better-reports-v1-reports/_doc/${legacyReportId}?refresh=true`, 'PUT', { ...scopedTenantReport, id: legacyReportId, organizationScope: undefined });
await request('os', `/.better-reports-v1-runs/_doc/${legacyRunId}?refresh=true`, 'PUT', { id: legacyRunId, owner: 'report_owner', tenant: 'operations', status: 'complete', artifactId: 'old-artifact', report: { ...scopedTenantReport, organizationScope: undefined } });
try {
  assert.equal((await api(`/reports/${legacyReportId}`)).organizationScope, undefined);
  await assert.rejects(api(`/reports/${legacyReportId}/runs`, 'POST', {}), error => error.status === 409);
  await assert.rejects(api(`/reports/${legacyReportId}/authorize`, 'POST', { revision: scopedTenantReport.revision }), error => error.status === 409);
  await assert.rejects(api(`/runs/${legacyRunId}/pdf?encoding=base64`), error => error.status === 409);
  const repaired = await api(`/reports/${legacyReportId}`, 'PUT', { revision: scopedTenantReport.revision, report: scopeInput });
  assert.equal(repaired.organizationScope, 'operations');
} finally {
  await request('os', `/.better-reports-v1-reports/_doc/${legacyReportId}?refresh=true`, 'DELETE');
  await request('os', `/.better-reports-v1-runs/_doc/${legacyRunId}?refresh=true`, 'DELETE');
}
// A Global-tenant writer still needs the exact companion admin action. Granting
// that action to a non-all_access role must independently enable the feature.
const scopeWriterRole = { cluster_permissions: [], index_permissions: [], tenant_permissions: [{ tenant_patterns: ['global_tenant'], allowed_actions: ['kibana_all_write'] }] };
await put('roles/betterreports_scope_writer_fixture', scopeWriterRole);
await put('rolesmapping/betterreports_scope_writer_fixture', { users: ['report_other'] });
try {
  const deniedContext = await api('/context', 'GET', undefined, 'report_other', '');
  assert.equal(deniedContext.canWrite, true);
  assert.equal(deniedContext.canSetOrganizationScope, false);
  await assert.rejects(api('/reports', 'POST', { ...globalInput, organizationScope: 'finance' }, 'report_other', ''), error => error.status === 403);
  await put('roles/betterreports_scope_writer_fixture', { ...scopeWriterRole, cluster_permissions: ['cluster:admin/betterreports/admin'] });
  const permittedContext = await api('/context', 'GET', undefined, 'report_other', '');
  assert.equal(permittedContext.canSetOrganizationScope, true);
  assert.ok(permittedContext.tenantNames.includes('finance'));
  // This synthetic role cannot read the Global saved objects created by admin.
  // Exercise the exact action through the companion's live grant and aggregation
  // path without broadening saved-object access for the fixture.
  const delegatedInput = { reportId: 'delegated-scope-fixture', revision: 1, fingerprint: 'delegated-scope-v1', organizationScope: 'finance', from: '2026-09-19T00:00:00Z', to: '2026-09-21T00:00:00Z',
    panels: [{ index: 'br-fixture-data', timeField: '@timestamp', body: { size: 0, aggs: { count: { value_count: { field: 'environment' } } } } }] };
  const delegatedGrant = await request('os', '/_plugins/_better_reports/authorize', 'POST', delegatedInput, 'report_other', '');
  const execution = { id: delegatedGrant.id, fingerprint: delegatedInput.fingerprint, from: delegatedInput.from, to: delegatedInput.to };
  const delegatedResult = await request('os', '/_plugins/_better_reports/execute', 'POST', execution, 'betterreports_runner', '');
  assert.equal(delegatedResult.results[0].hits.total.value, 2, 'Exact admin action permits a selected-organization Global grant outside all_access');
  await put('roles/betterreports_scope_writer_fixture', scopeWriterRole);
  await assert.rejects(request('os', '/_plugins/_better_reports/check', 'POST', { id: delegatedGrant.id, fingerprint: delegatedInput.fingerprint }, 'betterreports_runner', ''), error => error.status === 403);
  await assert.rejects(request('os', '/_plugins/_better_reports/execute', 'POST', execution, 'betterreports_runner', ''), error => error.status === 403);
  await request('os', '/_plugins/_better_reports/revoke', 'POST', { id: delegatedGrant.id }, 'report_other', '');
} finally {
  await put('rolesmapping/betterreports_scope_writer_fixture', { users: [] });
}
await writeFile('output/integration/results.json', JSON.stringify({ platform: '3.10.0', senderId: sender.config_id, recipientGroupIds: [group.config_id], distributedWorkers, reportId: report.id, runId: finished.id, pagesExpected: 1, sha256: artifact.sha256, scheduledEmails: mail.count - baselineMailCount, allTypesRunId: allRun.id, dlsCount: 12, pinnedFreshCount: 13, refreshedSum: 7800, checkedAt: new Date().toISOString() }, null, 2));
console.log('PASS: 3.10.0 installation, source import, PDF generation, owner/tenant isolation, artifact authorization, and scheduled Notifications PDF email. Evidence: output/integration/.');
