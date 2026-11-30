import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PPE_EVENTS, runApiShieldActor } from '../src/runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function createMockRuntime(budget = Infinity, prices = {}) {
  const charges = [];
  const dataset = [];
  const kvStore = new Map();
  const operations = [];
  const remaining = (event) => Math.floor(budget / (prices[event] ?? 1));

  return {
    charges,
    dataset,
    kvStore,
    operations,
    runtime: {
      log: { info: () => {}, warning: () => {}, error: () => {} },
      canCharge: (event) => remaining(event) > 0,
      async charge({ eventName, count }) {
        const chargedCount = Math.min(count, remaining(eventName));
        charges.push({ eventName, count, chargedCount });
        operations.push([eventName, chargedCount]);
        budget -= chargedCount * (prices[eventName] ?? 1);
        return {
          chargedCount,
          eventChargeLimitReached: remaining(eventName) === 0,
          chargeableWithinLimit: Object.fromEntries(Object.values(PPE_EVENTS).map((event) => [event, remaining(event)])),
        };
      },
      async pushData(item) {
        operations.push(['dataset']);
        dataset.push(item);
      },
      async setValue(key, value) {
        operations.push(['kv', key]);
        kvStore.set(key, value);
      },
    },
  };
}

test('Apify metadata, input schema, and output schema are valid and <=63 char title', () => {
  const actorJson = JSON.parse(fs.readFileSync(path.join(ROOT, '.actor/actor.json'), 'utf8'));
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, '.actor/input_schema.json'), 'utf8'));
  const outputSchema = JSON.parse(fs.readFileSync(path.join(ROOT, '.actor/output_schema.json'), 'utf8'));
  assert.equal(actorJson.actorSpecification, 1);
  assert.ok(actorJson.title.length <= 63);
  assert.equal(actorJson.output, './output_schema.json');
  assert.equal(schema.schemaVersion, 1);
  assert.equal(outputSchema.actorOutputSchemaVersion, 1);
  assert.equal(outputSchema.type, 'object');
  assert.ok(outputSchema.properties.fullDataset?.template);
  assert.ok(outputSchema.properties.auditSummary?.template);
  assert.ok(schema.properties.baseSpecUrl);
  assert.ok(schema.properties.headSpecUrl);
  assert.ok(schema.properties.contractPairs);
});

test('Default demo OpenAPI diff catches breaking request/response regressions, charges PPE, and writes Markdown guide', async () => {
  const mock = createMockRuntime();
  const { summary, results } = await runApiShieldActor({}, mock.runtime);
  assert.equal(summary.auditedPairs, 1);
  assert.equal(summary.breakingPairs, 1);
  assert.equal(results[0].semverRecommendation, 'MAJOR');
  assert.ok(results[0].breakingCount >= 2);
  assert.ok(results[0].changelogKey && mock.kvStore.has(results[0].changelogKey));
  assert.deepEqual(
    mock.charges.map((c) => c.eventName),
    [PPE_EVENTS.CONTRACT_DIFF_AUDITED, PPE_EVENTS.MIGRATION_GUIDE_GENERATED]
  );
  assert.ok(mock.kvStore.has('AUDIT_SUMMARY'));
});

test('Remote URL contract diff works against local mock HTTP server', async () => {
  const baseSpec = JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'Catalog', version: '1.0.0' },
    paths: {
      '/items': {
        get: {
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
                },
              },
            },
          },
        },
      },
    },
  });
  const headSpec = JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'Catalog', version: '1.1.0' },
    paths: {
      '/items': {
        get: {
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['id'],
                    properties: { id: { type: 'string' }, tag: { type: 'string' } },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(/base/.test(req.url) ? baseSpec : headSpec);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const mock = createMockRuntime();
    const { summary, results } = await runApiShieldActor(
      {
        baseSpecUrl: `http://127.0.0.1:${port}/base.json`,
        headSpecUrl: `http://127.0.0.1:${port}/head.json`,
        generateMigrationGuide: false,
      },
      mock.runtime
    );
    assert.equal(summary.auditedPairs, 1);
    assert.equal(summary.breakingPairs, 0);
    assert.equal(results[0].breakingCount, 0);

    requests.length = 0;
    const capped = createMockRuntime(2);
    const origin = `http://127.0.0.1:${port}`;
    const limited = await runApiShieldActor({
      contractPairs: [
        { baseUrl: `${origin}/base.json`, headUrl: `${origin}/head.json` },
        { baseUrl: `${origin}/base2.json`, headUrl: `${origin}/head2.json` },
      ],
    }, capped.runtime);
    assert.deepEqual(requests, ['/base.json', '/head.json']);
    assert.equal(limited.summary.auditedPairs, 1);
    assert.equal(limited.summary.stoppedDueToChargeLimit, true);
    assert.deepEqual(capped.operations, [
      [PPE_EVENTS.CONTRACT_DIFF_AUDITED, 1],
      [PPE_EVENTS.MIGRATION_GUIDE_GENERATED, 1],
      ['kv', limited.results[0].changelogKey],
      ['dataset'],
      ['kv', 'AUDIT_SUMMARY'],
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('A charge declined after preflight writes no audit or migration guide', async () => {
  const mock = createMockRuntime();
  mock.runtime.charge = async () => ({ chargedCount: 0, eventChargeLimitReached: true });
  const { summary } = await runApiShieldActor({}, mock.runtime);
  assert.equal(summary.auditedPairs, 0);
  assert.equal(summary.stoppedDueToChargeLimit, true);
  assert.deepEqual(mock.operations, [['kv', 'AUDIT_SUMMARY']]);
});

test('An audit limit still permits a more affordable guide for the last audit', async () => {
  const mock = createMockRuntime(3, { [PPE_EVENTS.CONTRACT_DIFF_AUDITED]: 2 });
  const { results } = await runApiShieldActor({}, mock.runtime);
  assert.equal(results.length, 1);
  assert.ok(mock.kvStore.has(results[0].changelogKey));
  assert.deepEqual(mock.operations, [
    [PPE_EVENTS.CONTRACT_DIFF_AUDITED, 1],
    [PPE_EVENTS.MIGRATION_GUIDE_GENERATED, 1],
    ['kv', results[0].changelogKey],
    ['dataset'],
    ['kv', 'AUDIT_SUMMARY'],
  ]);
});
