import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { GoogleDirectApiClient, enrichQuotaGroupsWithModels } from '../src/quota/googleDirectApiClient';
import { QuotaApiClient } from '../src/quota/quotaApiClient';
import { determineAccountTier } from '../src/quota/quotaClassifier';
import { QuotaParser } from '../src/quota/quotaParser';
import { formatModelDisplayName } from '../src/quota/quotaFormatters';
import { getAccountTierWeight } from '../src/quota/quotaCalculator';
import { TIER_WEIGHTS } from '../src/constants';
import { MOCK_PRO_HEALTHY } from './mocks/mockAccounts';

describe('Google Direct API & Quota Engine Tests', () => {
  it('GoogleDirectApiClient invalidates project cache cleanly', () => {
    const directClient = new GoogleDirectApiClient();
    (directClient as any).projectCache.set('test@example.com', {
      projectId: 'proj-test',
      tierData: { tier: 'pro' },
      timestamp: Date.now()
    });

    assert.ok((directClient as any).projectCache.has('test@example.com'));
    directClient.invalidateCache('test@example.com');
    assert.strictEqual((directClient as any).projectCache.has('test@example.com'), false);

    (directClient as any).projectCache.set('all@example.com', { projectId: 'proj-all', tierData: {}, timestamp: Date.now() });
    directClient.invalidateCache();
    assert.strictEqual((directClient as any).projectCache.size, 0);
    directClient.dispose();
  });

  it('QuotaApiClient routes quota queries through GoogleDirectApiClient', async () => {
    const mockDirectClient = new GoogleDirectApiClient();
    (mockDirectClient as any).fetchStandbyQuota = async (token: string, email?: string) => {
      return {
        paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
        currentTier: { id: 'pro', name: 'Google AI Pro' },
        cloudaicompanionProject: 'aicode-consumers',
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.95, resetTime: '2026-10-25T11:00:51Z' },
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.8, resetTime: '2026-10-20T19:00:36Z' }
            ]
          },
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: 'claude-weekly', window: 'weekly', remainingFraction: 0.7, resetTime: '2026-10-25T11:00:51Z' }
            ]
          }
        ],
        models: {
          'gemini-2.5-pro': { displayName: 'Gemini 2.5 Pro', quotaInfo: { remainingFraction: 0.8 } }
        }
      };
    };

    const apiClient = new QuotaApiClient(mockDirectClient);
    const result = await apiClient.fetchLiveQuotaData('mock-token', false, 'active.pro@gmail.com');

    assert.strictEqual(result.paidTier.id, 'g1-pro-tier');
    assert.strictEqual(result.groups.length, 2);
    assert.strictEqual(result.groups[0].buckets[0].remainingFraction, 0.95);
    assert.strictEqual(result.groups[0].buckets[1].remainingFraction, 0.8);

    const tier = determineAccountTier(result);
    assert.strictEqual(tier.tierBadge, 'PRO');
    assert.strictEqual(tier.accountType, 'Google AI Pro');
    apiClient.dispose();
  });

  it('Strictly classifies Free tier accounts as STANDARD FREE without 5h rolling window', async () => {
    const freeTierPayload = {
      paidTier: {
        id: 'free-tier',
        name: 'Antigravity Starter Quota',
        description: 'Antigravity Starter Quota'
      },
      currentTier: {
        id: 'free-tier',
        name: 'Antigravity'
      },
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 1.0, resetTime: '2026-10-27T10:00:00Z' }
          ]
        }
      ]
    };

    const tier = determineAccountTier(freeTierPayload);
    assert.strictEqual(tier.tierBadge, 'STANDARD FREE');
    assert.strictEqual(tier.accountType, 'Standard Free');
  });

  it('Strictly classifies Pro accounts as PRO when paidTier is g1-pro-tier', async () => {
    const proTierPayload = {
      paidTier: {
        id: 'g1-pro-tier',
        name: 'Google AI Pro',
        description: 'Google AI Pro'
      },
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.9, resetTime: '2026-10-27T10:00:00Z' },
            { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.6, resetTime: '2026-10-20T22:00:00Z' }
          ]
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: 'claude-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.05, resetTime: '2026-10-27T10:00:00Z' }
          ]
        }
      ]
    };

    const tier = determineAccountTier(proTierPayload);
    assert.strictEqual(tier.tierBadge, 'PRO');
    assert.strictEqual(tier.accountType, 'Google AI Pro');
  });

  it('probeJitCandidate flags depleted accounts when quota is exhausted', async () => {
    const directClient = new GoogleDirectApiClient();
    (directClient as any).fetchStandbyQuota = async () => ({
      groups: [
        {
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.02, resetTime: '2026-10-20T21:00:00Z' }
          ]
        }
      ]
    });

    const probe = await directClient.probeJitCandidate('mock-token');
    assert.strictEqual(probe.ok, true);
    assert.strictEqual(probe.isDepleted, true);
    assert.strictEqual(probe.fiveHourPercentage, 2);
    directClient.dispose();
  });

  it('Drops disabled Claude/GPT group & excluded models on Trial Pro without carrying over stale prevClaude', () => {
    const future5h = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const futureWeekly = new Date(Date.now() + 6 * 24 * 3600 * 1000).toISOString();

    const groups = [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.94, resetTime: futureWeekly },
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.79, resetTime: future5h }
        ]
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.07, resetTime: futureWeekly },
          { bucketId: '3p-5h', window: '5h', remainingFraction: 1.0, resetTime: future5h }
        ]
      }
    ];

    const modelsData = {
      'gemini-4-hydrogen-sonar': {
        displayName: 'Gemini 4 Hydrogen',
        quotaInfo: { remainingFraction: 0.79, resetTime: future5h }
      },
      'claude-opus-5-5-disabled': {
        displayName: 'Claude Opus 5.5',
        disabled: true,
        tagTitle: 'Paid Pro',
        tagDescription: 'Available on paid Google AI Pro and Ultra plans. Not included with your current plan.'
      },
      'claude-sonnet-5-5-disabled': {
        displayName: 'Claude Sonnet 5.5',
        disabled: true,
        tagTitle: 'Paid Pro',
        tagDescription: 'Available on paid Google AI Pro and Ultra plans. Not included with your current plan.'
      }
    };

    const enriched = enrichQuotaGroupsWithModels(groups, modelsData, false, false);
    assert.strictEqual(enriched.length, 1);
    assert.strictEqual(enriched[0].displayName, 'Gemini Models');

    const parser = new QuotaParser();
    const parsed = parser.processQuotaData(
      {
        paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
        groups: enriched,
        models: modelsData
      },
      MOCK_PRO_HEALTHY // Previously had claudeGptGroup — must NOT be carried over
    );

    assert.strictEqual(parsed.tierBadge, 'PRO');
    assert.strictEqual(parsed.claudeGptGroup, undefined);
    assert.strictEqual(parsed.weeklyPercentage, 94);
    assert.strictEqual(parsed.fiveHourPercentage, 79);
    assert.strictEqual(parsed.quotas.some((q) => q.id.includes('claude')), false);
  });

  it('Classifies Google AI Plus tier properly, avoids fake 5h bucket when weekly-only, and preserves Claude version names', () => {
    const plusTier = determineAccountTier({
      paidTier: { id: 'g1-plus-tier', name: 'Google AI Plus' }
    });
    assert.strictEqual(plusTier.tierBadge, 'PLUS');
    assert.strictEqual(plusTier.accountType, 'Google AI Plus');
    assert.strictEqual(
      getAccountTierWeight({ tierBadge: 'PLUS', accountType: 'Google AI Plus' }),
      TIER_WEIGHTS.PLUS
    );
    assert.ok(TIER_WEIGHTS.PLUS > TIER_WEIGHTS.FREE && TIER_WEIGHTS.PLUS < TIER_WEIGHTS.PRO);

    const parser = new QuotaParser();
    const futureWeekly = new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString();
    const parsedPlus = parser.processQuotaData(
      {
        paidTier: { id: 'g1-plus-tier', name: 'Google AI Plus' },
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.82, resetTime: futureWeekly }]
          }
        ],
        models: {
          'gemini-4-hydrogen-sonar': {
            quotaInfo: { remainingFraction: 0.82, resetTime: futureWeekly }
          }
        }
      },
      { ...MOCK_PRO_HEALTHY, email: 'plus.user@example.com', tierBadge: 'PLUS', accountType: 'Google AI Plus', geminiGroup: undefined, claudeGptGroup: undefined }
    );
    assert.strictEqual(parsedPlus.tierBadge, 'PLUS');
    assert.strictEqual(parsedPlus.has5HourQuota, false);
    assert.strictEqual(parsedPlus.geminiGroup?.fiveHour, undefined);
    assert.strictEqual(parsedPlus.weeklyPercentage, 82);

    assert.strictEqual(formatModelDisplayName('claude-opus-5-5', 'Claude Opus 5.5'), 'Claude Opus 5.5');
    assert.strictEqual(formatModelDisplayName('claude-sonnet-5-5-disabled'), 'Claude Sonnet 5.5');
    assert.strictEqual(formatModelDisplayName('claude-sonnet-4-6'), 'Claude Sonnet 4.6');
  });

  it('Sends { project: "aicode-consumers" } instead of {} for Free tier so Google API does not 403 or report fake 100%', async () => {
    const client = new GoogleDirectApiClient();
    const sentBodies: Record<string, any> = {};

    (client as any).postJson = async (_host: string, path: string, _token: string, body: any) => {
      sentBodies[path] = body;
      if (path === '/v1internal:loadCodeAssist') {
        return {
          cloudaicompanionProject: 'aicode-consumers',
          paidTier: { id: 'free-tier', name: 'Antigravity Starter Quota' },
          currentTier: { id: 'free-tier', name: 'Antigravity' }
        };
      }
      if (!body || body.project !== 'aicode-consumers') {
        throw new Error(`[GoogleDirectApiClient] Authentication failed (403) on daily-cloudcode-pa.googleapis.com${path}`);
      }
      if (path === '/v1internal:retrieveUserQuota') {
        return {
          buckets: [
            { modelId: 'gemini-4-hydrogen-sonar', remainingFraction: 0.43, resetTime: '2026-12-08T12:39:16Z' }
          ]
        };
      }
      if (path === '/v1internal:retrieveUserQuotaSummary') {
        return {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.43, resetTime: '2026-12-08T12:39:16Z' }]
            }
          ]
        };
      }
      if (path === '/v1internal:fetchAvailableModels') {
        return {
          models: {
            'gemini-4-hydrogen-sonar': { quotaInfo: { remainingFraction: 0.43, resetTime: '2026-12-08T12:39:16Z' } },
            'claude-opus-5-5-disabled': { disabled: true, displayName: 'Claude Opus 5.5' }
          }
        };
      }
      return {};
    };

    const res = await client.fetchViaDirectApi('mock-token', 'free.test@example.com');
    assert.deepStrictEqual(sentBodies['/v1internal:retrieveUserQuota'], { project: 'aicode-consumers' });
    assert.deepStrictEqual(sentBodies['/v1internal:retrieveUserQuotaSummary'], { project: 'aicode-consumers' });
    assert.deepStrictEqual(sentBodies['/v1internal:fetchAvailableModels'], { project: 'aicode-consumers' });
    assert.strictEqual(res.groups.length, 1);
    assert.strictEqual(Math.round(res.groups[0].buckets[0].remainingFraction * 100), 43);
    client.dispose();
  });
});
