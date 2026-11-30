import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PPE_EVENTS, runApiShieldActor } from '../src/runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function createMockRuntime(chargeLimit = Infinity) {
  const charges = [];
  const dataset = [];
  const kvStore = new Map();
  let total = 0;
  return {
    charges,
    dataset,
    kvStore,
    runtime: {
      log: { info: () => {}, warning: () => {}, error: () => {} },
      async charge({ eventName, count = 1 }) {
        charges.push({ eventName, count });
        total += count;
        return { chargedCount: count, chargeLimitReached: total >= chargeLimit };
      },
      async pushData(item) {
        dataset.push(item);
      },
      async setValue(key, val) {
        kvStore.set(key, val);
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

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(req.url === '/base.json' ? baseSpec : headSpec);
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
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
