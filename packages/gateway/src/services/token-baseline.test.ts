import { describe, it, expect } from 'vitest';
import { buildTokenBaseline } from './token-baseline.js';

const breakdown = {
  systemPromptTokens: 1000,
  messageHistoryTokens: 500,
  messageCount: 4,
  maxContextTokens: 200000,
  modelName: 'gpt-4',
  providerName: 'openai',
  sections: [
    { name: 'Base Prompt', tokens: 800 },
    { name: 'Memories', tokens: 200 },
  ],
};

describe('buildTokenBaseline (Fase 0)', () => {
  it('returns the fase0 marker with toolCalls defaulting to 0', () => {
    expect(buildTokenBaseline({})).toEqual({ baseline: 'fase0', toolCalls: 0 });
  });

  it('includes cachedTokens, toolCalls and modelCalls when provided', () => {
    expect(buildTokenBaseline({ cachedTokens: 50, toolCalls: 2, modelCalls: 3 })).toEqual({
      baseline: 'fase0',
      cachedTokens: 50,
      toolCalls: 2,
      modelCalls: 3,
    });
  });

  it('omits absent values instead of reporting them as zero', () => {
    // "Não medido" é diferente de zero: sem cachedTokens/modelCalls no
    // input, o metadata não deve inventar esses campos.
    const metadata = buildTokenBaseline({ toolCalls: 1 });
    expect(metadata).toEqual({ baseline: 'fase0', toolCalls: 1 });
    expect('cachedTokens' in metadata).toBe(false);
    expect('modelCalls' in metadata).toBe(false);
    expect('context' in metadata).toBe(false);
  });

  it('maps the context breakdown to system/history/sections', () => {
    const metadata = buildTokenBaseline({ toolCalls: 0, contextBreakdown: breakdown });
    expect(metadata.context).toEqual({
      systemPromptTokens: 1000,
      messageHistoryTokens: 500,
      messageCount: 4,
      maxContextTokens: 200000,
      sections: [
        { name: 'Base Prompt', tokens: 800 },
        { name: 'Memories', tokens: 200 },
      ],
    });
  });

  it('ignores a null context breakdown', () => {
    expect(buildTokenBaseline({ contextBreakdown: null }).context).toBeUndefined();
  });
});
