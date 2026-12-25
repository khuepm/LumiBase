import { describe, expect, it, vi } from 'vitest';
import type { MeteredUsage } from '@lumibase/contracts';
import { meterLLM, type ConfiguredLLM, type LLMResponse } from '../llm-provider';

const configured = (chat: () => Promise<LLMResponse>): ConfiguredLLM => ({ name: 'stub', model: 'm', provider: { chat } });
const reply = (usage?: LLMResponse['usage']): LLMResponse => ({ content: 'ok', toolCalls: [], ...(usage ? { usage } : {}) });

describe('meterLLM (#1116)', () => {
  it('adds up what the provider reports and counts the calls it says nothing about', async () => {
    const chat = vi
      .fn<() => Promise<LLMResponse>>()
      .mockResolvedValueOnce(reply({ inputTokens: 10, outputTokens: 3 }))
      .mockResolvedValueOnce(reply())
      .mockResolvedValueOnce(reply({ inputTokens: null, outputTokens: null }))
      .mockResolvedValueOnce(reply({ inputTokens: 5, outputTokens: null }));
    const saved: MeteredUsage[] = [];
    const meter = meterLLM({ llm: configured(chat), save: async (usage) => void saved.push(usage) });
    for (let i = 0; i < 4; i += 1) expect((await meter.llm!.provider.chat([])).content).toBe('ok');
    expect(meter.read()).toEqual({ source: 'meter', modelCalls: 4, inputTokens: 15, outputTokens: 3, unreportedCalls: 2 });
    expect(saved).toHaveLength(4);
    expect(saved[3]).toEqual(meter.read());
    expect(meter.llm).toMatchObject({ name: 'stub', model: 'm' });
  });

  it('does not count a call that throws, and rethrows it', async () => {
    const save = vi.fn(async () => undefined);
    const meter = meterLLM({ llm: configured(async () => { throw new Error('provider down'); }), save });
    await expect(meter.llm!.provider.chat([])).rejects.toThrow('provider down');
    expect(meter.read().modelCalls).toBe(0);
    expect(save).not.toHaveBeenCalled();
  });

  it('saves the totals of parallel calls in order', async () => {
    const landed: number[] = [];
    const meter = meterLLM({ llm: configured(async () => reply({ inputTokens: 1, outputTokens: 0 })), save: async (usage) => {
      await new Promise((resolve) => setTimeout(resolve, landed.length === 0 ? 20 : 0));
      landed.push(usage.inputTokens);
    } });
    await Promise.all([1, 2, 3].map(() => meter.llm!.provider.chat([])));
    expect(landed).toEqual([...landed].sort((a, b) => a - b));
    expect(landed.at(-1)).toBe(3);
  });

  it('returns the response when saving fails', async () => {
    const meter = meterLLM({ llm: configured(async () => reply()), save: async () => { throw new Error('db down'); } });
    await expect(meter.llm!.provider.chat([])).resolves.toEqual(reply());
    await expect(meter.llm!.provider.chat([])).resolves.toEqual(reply());
  });

  it('is zero without a configured provider', () => {
    const meter = meterLLM({ llm: null, save: async () => undefined });
    expect(meter.llm).toBeNull();
    expect(meter.read()).toEqual({ source: 'meter', modelCalls: 0, inputTokens: 0, outputTokens: 0, unreportedCalls: 0 });
  });
});
