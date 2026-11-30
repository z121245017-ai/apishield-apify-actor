import { diffApiContracts } from './engine.mjs';

export const ENGINE_VERSION = '1.0.0';

export const PPE_EVENTS = {
  CONTRACT_DIFF_AUDITED: 'contract-diff-audited',
  MIGRATION_GUIDE_GENERATED: 'migration-guide-generated',
};

const DEMO_BASE_OPENAPI = JSON.stringify({
  openapi: '3.0.3',
  info: { title: 'Billing API', version: '1.4.0' },
  paths: {
    '/v1/invoices': {
      post: {
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['customerId', 'amountCents'],
                properties: {
                  customerId: { type: 'string' },
                  amountCents: { type: 'integer' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Created',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['invoiceId', 'status'],
                  properties: {
                    invoiceId: { type: 'string' },
                    status: { type: 'string', enum: ['open', 'paid'] },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
});

const DEMO_HEAD_OPENAPI = JSON.stringify({
  openapi: '3.0.3',
  info: { title: 'Billing API', version: '1.5.0' },
  paths: {
    '/v1/invoices': {
      post: {
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['customerId', 'amountCents', 'taxRegion'],
                properties: {
                  customerId: { type: 'string' },
                  amountCents: { type: 'string' },
                  taxRegion: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Created',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['invoiceId'],
                  properties: {
                    invoiceId: { type: 'integer' },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
});

export function sanitizeKvKey(rawKey) {
  return String(rawKey || 'pair')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120) || 'pair';
}

async function fetchSpecText(url, options = {}) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  const headers = { 'User-Agent': `apishield-apify-actor/${ENGINE_VERSION}` };
  if (options.githubToken && typeof options.githubToken === 'string' && options.githubToken.trim()) {
    headers.Authorization = `Bearer ${options.githubToken.trim()}`;
  }
  const res = await fetchFn(url, { headers });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return await res.text();
}

export async function runApiShieldActor(input = {}, runtime = {}, options = {}) {
  const mode = ['auto', 'openapi', 'payload'].includes(input.mode) ? input.mode : 'auto';
  const sunsetDate = typeof input.sunsetDate === 'string' && input.sunsetDate.trim() ? input.sunsetDate.trim() : '2027-03-01';
  const generateMigrationGuide = input.generateMigrationGuide !== false;

  const log = runtime.log || { info: () => {}, warning: () => {}, error: () => {} };
  const unavailableEvents = new Set();
  const canCharge = async (eventName) => !unavailableEvents.has(eventName) &&
    (await runtime.canCharge?.(eventName)) !== false;
  const charge = async (eventName) => {
    if (typeof runtime.charge !== 'function') return true;
    const result = await runtime.charge({ eventName, count: 1 });
    for (const [event, count] of Object.entries(result?.chargeableWithinLimit ?? {})) {
      if (count < 1) unavailableEvents.add(event);
    }
    const charged = result?.chargedCount === 1;
    if (!charged || result.eventChargeLimitReached) unavailableEvents.add(eventName);
    return charged;
  };
  const pushData = async (item) => {
    if (typeof runtime.pushData === 'function') await runtime.pushData(item);
  };
  const setValue = async (key, value, opts) => {
    if (typeof runtime.setValue === 'function') await runtime.setValue(key, value, opts);
  };

  const pairs = [];

  if (typeof input.baseSpec === 'string' && input.baseSpec.trim() && typeof input.headSpec === 'string' && input.headSpec.trim()) {
    pairs.push({
      name: 'inline-contract-diff',
      baseText: input.baseSpec,
      headText: input.headSpec,
      baseSource: 'inline',
      headSource: 'inline',
    });
  }

  if (typeof input.baseSpecUrl === 'string' && input.baseSpecUrl.trim() && typeof input.headSpecUrl === 'string' && input.headSpecUrl.trim()) {
    pairs.push({
      name: 'url-contract-diff',
      baseUrl: input.baseSpecUrl.trim(),
      headUrl: input.headSpecUrl.trim(),
    });
  }

  if (Array.isArray(input.contractPairs)) {
    for (let i = 0; i < input.contractPairs.length; i += 1) {
      const p = input.contractPairs[i];
      if (!p || typeof p !== 'object') continue;
      if (p.baseUrl && p.headUrl) {
        pairs.push({
          name: String(p.name || `pair-${i + 1}`),
          baseUrl: String(p.baseUrl).trim(),
          headUrl: String(p.headUrl).trim(),
        });
      } else if (p.baseSpec && p.headSpec) {
        pairs.push({
          name: String(p.name || `pair-${i + 1}`),
          baseText: String(p.baseSpec),
          headText: String(p.headSpec),
          baseSource: 'inline',
          headSource: 'inline',
        });
      }
    }
  }

  if (pairs.length === 0 && input.useDemoIfEmpty !== false) {
    pairs.push({
      name: 'demo-billing-openapi-diff',
      baseText: DEMO_BASE_OPENAPI,
      headText: DEMO_HEAD_OPENAPI,
      baseSource: 'demo-v1.4.0',
      headSource: 'demo-v1.5.0',
    });
  }

  const results = [];
  let stopDueToBudget = false;

  for (let i = 0; i < pairs.length; i += 1) {
    if (!await canCharge(PPE_EVENTS.CONTRACT_DIFF_AUDITED)) {
      stopDueToBudget = true;
      break;
    }
    const pair = pairs[i];

    let baseText = pair.baseText;
    let headText = pair.headText;
    let baseSource = pair.baseSource || pair.baseUrl;
    let headSource = pair.headSource || pair.headUrl;

    try {
      if (!baseText && pair.baseUrl) {
        baseText = await fetchSpecText(pair.baseUrl, { ...options, githubToken: input.githubToken });
      }
      if (!headText && pair.headUrl) {
        headText = await fetchSpecText(pair.headUrl, { ...options, githubToken: input.githubToken });
      }
    } catch (err) {
      log.warning(`Skipped contract pair ${pair.name}: ${err.message}`);
      await pushData({
        pairName: pair.name,
        baseSource,
        headSource,
        verdict: 'FETCH_ERROR',
        error: err.message,
      });
      continue;
    }

    const diff = diffApiContracts(baseText, headText, { mode });
    if (!await charge(PPE_EVENTS.CONTRACT_DIFF_AUDITED)) {
      stopDueToBudget = true;
      break;
    }

    let changelogKey = null;
    if (generateMigrationGuide) {
      if (await canCharge(PPE_EVENTS.MIGRATION_GUIDE_GENERATED) &&
          await charge(PPE_EVENTS.MIGRATION_GUIDE_GENERATED)) {
        const md = [
          String(diff.changelogMarkdown?.en || '').replace(/2027-03-01/g, sunsetDate),
          '',
          '---',
          '',
          String(diff.migrationGuide?.en || '').replace(/2027-03-01/g, sunsetDate),
        ].join('\n');
        changelogKey = `${sanitizeKvKey(`${i + 1}-${pair.name}`)}.migration.md`;
        await setValue(changelogKey, md, { contentType: 'text/markdown; charset=utf-8' });
      } else {
        stopDueToBudget = true;
      }
    }

    const row = {
      pairName: pair.name,
      baseSource,
      headSource,
      contractKind: diff.contractKind,
      verdict: diff.verdict,
      semverRecommendation: diff.semverRecommendation,
      compatibilityScore: diff.compatibilityScore,
      requiresManualReview: diff.requiresManualReview ?? false,
      reviewIssues: diff.reviewIssues ?? [],
      breakingCount: diff.counts.breaking,
      criticalCount: diff.counts.critical,
      highCount: diff.counts.high,
      nonBreakingCount: diff.counts.nonBreaking,
      changelogKey,
      baseMeta: diff.baseMeta,
      headMeta: diff.headMeta,
      findings: diff.findings.map((f) => ({
        ruleId: f.ruleId,
        severity: f.severity,
        endpoint: `${f.method} ${f.path}`,
        location: f.location,
        title: f.titleEn || f.title || f.ruleId,
        detail: f.detailEn || f.detail || '',
        remediation: f.shimAdviceEn || '',
      })),
    };

    await pushData(row);
    results.push(row);
  }

  const summary = {
    engineVersion: ENGINE_VERSION,
    auditedPairs: results.length,
    breakingPairs: results.filter((r) => r.breakingCount > 0).length,
    manualReviewPairs: results.filter((r) => r.requiresManualReview).length,
    stoppedDueToChargeLimit: stopDueToBudget,
  };
  await setValue('AUDIT_SUMMARY', summary);

  return { summary, results };
}
