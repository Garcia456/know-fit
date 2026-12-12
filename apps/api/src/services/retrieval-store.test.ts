import { describe, expect, it } from 'vitest';
import { hashQuery, summarizeCandidates, type RetrievalCandidateInput } from './retrieval-store.js';

function candidate(selected: boolean): Pick<RetrievalCandidateInput, 'selected'> {
  return { selected };
}

describe('hashQuery', () => {
  it('稳定、64 位十六进制', () => {
    const hash = hashQuery('深蹲怎么练才标准');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashQuery('深蹲怎么练才标准')).toBe(hash);
  });

  it('前后空白不影响分组', () => {
    expect(hashQuery('  硬拉背弓  ')).toBe(hashQuery('硬拉背弓'));
  });

  it('不同问题得到不同哈希', () => {
    expect(hashQuery('深蹲')).not.toBe(hashQuery('硬拉'));
  });
});

describe('summarizeCandidates', () => {
  it('召回数 = 全部候选，入选数 = selected', () => {
    expect(summarizeCandidates([candidate(true), candidate(false), candidate(true)])).toEqual({
      recalled: 3,
      selected: 2,
    });
  });

  it('空候选是合法的零结果检索', () => {
    expect(summarizeCandidates([])).toEqual({ recalled: 0, selected: 0 });
  });
});
