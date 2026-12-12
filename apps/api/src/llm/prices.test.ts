import { describe, expect, it } from 'vitest';
import { PRICE_VERSION, PRICES, costOf, costOfEntry } from './prices.js';

describe('costOf', () => {
  it('按输入 / 输出分别计价', () => {
    // qwen3.8-flash：0.8 元 + 2.7 元 / 百万 token
    expect(costOf('qwen3.8-flash', 1_000_000, 1_000_000)).toBeCloseTo(3.5, 10);
  });

  it('不按输出计费的模型只算输入', () => {
    expect(costOf('text-embedding-v4', 1_000_000, 999_999)).toBeCloseTo(0.5, 10);
    expect(costOf('qwen3-rerank', 2_000_000, null)).toBeCloseTo(1.0, 10);
  });

  it('认不出的模型返回 null —— 不猜价', () => {
    expect(costOf('some-new-model', 1_000_000, 1_000_000)).toBeNull();
  });

  it('一侧缺数按 0 算（下限），由调用方标 incomplete', () => {
    expect(costOf('qwen3.8-flash', 1_000_000, null)).toBeCloseTo(0.8, 10);
    expect(costOf('qwen3.8-flash', null, 1_000_000)).toBeCloseTo(2.7, 10);
  });

  it('单价表与快照版本都在', () => {
    expect(PRICE_VERSION).toMatch(/^\d{4}-\d{2}$/);
    expect(Object.keys(PRICES)).toContain('qwen3.8-flash');
  });
});

describe('costOfEntry', () => {
  it('两侧 token 都缺 → null，不当成免费', () => {
    expect(costOfEntry('qwen3.8-flash', null, null)).toBeNull();
  });

  it('只缺一侧 → 给出已知部分的下限', () => {
    expect(costOfEntry('qwen3.8-flash', 1_000_000, null)).toBeCloseTo(0.8, 10);
  });

  it('未知模型 → null', () => {
    expect(costOfEntry('unknown', 100, 100)).toBeNull();
  });
});
