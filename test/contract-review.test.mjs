import assert from 'node:assert/strict';
import test from 'node:test';
import { diffApiContracts } from '../src/engine.mjs';

function spec(nameSchema = { type: 'string', maxLength: 40 }) {
  return {
    openapi: '3.1.0',
    info: { title: 'Orders', version: '1.0.0' },
    paths: {
      '/orders': {
        post: {
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { name: nameSchema },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Accepted',
              content: {
                'application/json': { schema: { type: 'object' } },
                'application/xml': { schema: { type: 'string' } },
              },
            },
          },
        },
      },
    },
  };
}

function response(document) {
  return document.paths['/orders'].post.responses['200'];
}

test('a shorter request maxLength breaks compatibility, while a greater cap does not', () => {
  const base = spec();
  const head = spec({ type: 'string', maxLength: 10 });
  const result = diffApiContracts(base, head);
  assert.equal(result.verdict, 'BLOCK_RELEASE');
  assert.equal(result.requiresManualReview, false);
  assert.equal(result.findings[0].ruleId, 'STRING_MAX_LENGTH_INCOMPATIBLE');
  assert.equal(result.findings[0].location, 'req.body.name');
  assert.match(result.findings[0].beforeSummary, /maxLength: 40/);
  assert.match(result.findings[0].afterSummary, /maxLength: 10/);
  assert.equal(diffApiContracts(head, base).verdict, 'READY_PATCH');
});

test('a tighter cap that still accepts every old enum string does not break compatibility', () => {
  const base = spec({ type: 'string', maxLength: 40, enum: ['é', '🙂'] });
  const head = spec({ type: 'string', maxLength: 1, enum: ['é', '🙂'] });
  assert.equal(diffApiContracts(base, head).verdict, 'READY_PATCH');
});

test('removed XML response is blocking even when the same JSON representation is available', () => {
  const base = spec();
  const head = spec();
  delete response(head).content['application/xml'];
  const diff = diffApiContracts(base, head);
  assert.equal(diff.verdict, 'BLOCK_RELEASE');
  assert.deepEqual(diff.findings.map(({ ruleId }) => ruleId), ['MEDIA_TYPE_REMOVED']);
  assert.equal(diff.findings[0].location, 'res[200].content[application/xml]');
  assert.equal(diffApiContracts(head, base).verdict, 'READY_PATCH');
});

test('changes to a retained non-JSON response representation are checked', () => {
  const base = spec();
  const head = spec();
  response(base).content['application/xml'].schema.maxLength = 10;
  response(head).content['application/xml'].schema.maxLength = 40;
  const diff = diffApiContracts(base, head);
  assert.equal(diff.verdict, 'BLOCK_RELEASE');
  assert.equal(diff.findings[0].location, 'res[200][application/xml]');
});

test('identical or changed external references require manual review with no compatibility score', () => {
  const base = spec({ $ref: './old.json#/components/schemas/Name' });
  for (const ref of ['./old.json#/components/schemas/Name', './new.json#/components/schemas/Name']) {
    const diff = diffApiContracts(base, spec({ $ref: ref }));
    assert.equal(diff.verdict, 'INCONCLUSIVE');
    assert.equal(diff.reviewStatus, 'MANUAL_REVIEW');
    assert.equal(diff.compatibilityScore, null);
    assert.equal(diff.counts.breaking, 0);
    assert.equal(diff.counts.manualReview, 2);
    assert.deepEqual(diff.reviewIssues.map((issue) => issue.side), ['base', 'head']);
    assert.match(diff.migrationGuide.en, /MANUAL_REVIEW/);
    assert.match(diff.changelogMarkdown.en, /MANUAL_REVIEW/);
    assert.doesNotMatch(diff.migrationGuide.en, /100%|Safe for direct/);
  }
});

test('a known removed representation still blocks when an unrelated reference is unresolved', () => {
  const base = spec({ $ref: './name.json' });
  const head = spec({ $ref: './name.json' });
  delete response(head).content['application/xml'];
  const diff = diffApiContracts(base, head);
  assert.equal(diff.verdict, 'BLOCK_RELEASE');
  assert.equal(diff.requiresManualReview, true);
  assert.equal(diff.compatibilityScore, null);
  assert.ok(diff.findings.some(({ ruleId }) => ruleId === 'MEDIA_TYPE_REMOVED'));
});

test('local references are resolved and examples or unused components do not trigger manual review', () => {
  const base = spec({ $ref: '#/components/schemas/Name' });
  base.components = {
    schemas: {
      Name: { type: 'string', maxLength: 40 },
      Unused: { $ref: './not-used.json' },
    },
  };
  response(base).content['application/json'].example = { $ref: 'example data' };
  const head = structuredClone(base);
  head.components.schemas.Name.maxLength = 10;
  const diff = diffApiContracts(base, head);
  assert.equal(diff.verdict, 'BLOCK_RELEASE');
  assert.equal(diff.requiresManualReview, false);
  assert.equal(diff.findings[0].ruleId, 'STRING_MAX_LENGTH_INCOMPATIBLE');
});

test('an unresolved path or response object is not reported as a known removal', () => {
  const base = spec();
  const head = spec();
  head.paths['/orders'] = { $ref: './orders.json' };
  const diff = diffApiContracts(base, head);
  assert.equal(diff.verdict, 'INCONCLUSIVE');
  assert.equal(diff.counts.breaking, 0);

  const headWithResponseRef = spec();
  headWithResponseRef.paths['/orders'].post.responses['200'] = { $ref: '#/components/responses/Missing' };
  const diffWithResponseRef = diffApiContracts(base, headWithResponseRef);
  assert.equal(diffWithResponseRef.verdict, 'INCONCLUSIVE');
  assert.equal(diffWithResponseRef.counts.breaking, 0);
});

test('the default response is an API declaration, while schema default values are example data', () => {
  const base = spec({ type: 'string', default: { $ref: 'a sample value' } });
  const head = structuredClone(base);
  head.paths['/orders'].post.responses.default = {
    description: 'Error',
    content: { 'application/json': { schema: { $ref: './errors.json' } } },
  };
  const diff = diffApiContracts(base, head);
  assert.equal(diff.verdict, 'INCONCLUSIVE');
  assert.deepEqual(diff.reviewIssues.map(({ reference }) => reference), ['./errors.json']);
});

test('manual-review output omits reference credentials and escapes Markdown diagnostics', () => {
  const base = spec({
    $ref: 'https://account:not-real-secret@example.test/schema.json?key=fake-query-value#/Name',
  });
  const head = spec({ $ref: './<svg>.json?key=another-fake-value#/Name' });
  const diff = diffApiContracts(base, head);
  assert.equal(diff.verdict, 'INCONCLUSIVE');
  assert.deepEqual(diff.reviewIssues.map(({ reference }) => reference), [
    'https://example.test/schema.json#/Name',
    './<svg>.json#/Name',
  ]);
  assert.doesNotMatch(JSON.stringify(diff), /not-real-secret|fake-query-value|another-fake-value/);
  assert.match(diff.changelogMarkdown.en, /&lt;svg&gt;/);
  assert.doesNotMatch(diff.changelogMarkdown.en, /<svg>/);
});
