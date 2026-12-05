import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Profile } from '../api/types';
import { ProfilePage } from './ProfilePage';

const emptyProfile: Profile = {
  height_cm: null,
  weight_kg: null,
  weight_date: null,
  goal: null,
  training_frequency: null,
  default_rpe: null,
  training_years: null,
  training_months: null,
  updated_at: '2026-10-26T00:00:00.000Z',
};

function stubFetch(put: { ok: boolean; body: unknown }) {
  const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      return Promise.resolve({ ok: put.ok, status: put.ok ? 200 : 500, json: async () => put.body });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => emptyProfile });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('个人信息页', () => {
  it('改完自动保存，并以回读值为准', async () => {
    // 回读按提交内容回显：并行负载下防抖可能先于最后一次选择触发；
    // 若固定回包带上未提交的字段，回读会把 savedKey 填成「已保存」，后续改动不再发请求。
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ ...emptyProfile, ...JSON.parse(String(init.body)) }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => emptyProfile });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<ProfilePage />);

    const height = (await screen.findByLabelText('身高（cm）')) as HTMLInputElement;
    fireEvent.change(height, { target: { value: '180' } });
    fireEvent.change(screen.getByLabelText('体重（kg）'), { target: { value: '75' } });
    fireEvent.click(screen.getByLabelText('目标'));
    fireEvent.click(await screen.findByRole('option', { name: '增肌' }));

    await waitFor(
      () =>
        expect(fetchMock).toHaveBeenCalledWith(
          '/api/profile',
          expect.objectContaining({
            method: 'PUT',
            body: JSON.stringify({
              height_cm: 180,
              weight_kg: 75,
              goal: '增肌',
              training_frequency: null,
              default_rpe: null,
              training_years: null,
              training_months: null,
            }),
          }),
        ),
      { timeout: 8000 },
    );
    expect(await screen.findByText('已自动保存')).toBeDefined();
    expect(height.value).toBe('180');
  });

  it('自动保存失败时不清空输入、不显示已保存', async () => {
    stubFetch({ ok: false, body: { error: '写库失败' } });
    render(<ProfilePage />);

    const weight = (await screen.findByLabelText('体重（kg）')) as HTMLInputElement;
    fireEvent.change(weight, { target: { value: '75' } });

    expect(await screen.findByText('写库失败', {}, { timeout: 3000 })).toBeDefined();
    expect(weight.value).toBe('75');
    expect(screen.queryByText('已自动保存')).toBeNull();
  });

  it('越界值本地拦下，边输边提示且不发请求', async () => {
    const fetchMock = stubFetch({ ok: true, body: emptyProfile });
    render(<ProfilePage />);

    const height = await screen.findByLabelText('身高（cm）');
    fireEvent.change(height, { target: { value: '99' } });

    expect(await screen.findByText(/身高需在 100–250 之间/)).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/api/profile',
      expect.objectContaining({ method: 'PUT' }),
    );
  });

  it('体重越界即时提示带单位，改回合法值后提示消失', async () => {
    stubFetch({ ok: true, body: emptyProfile });
    render(<ProfilePage />);

    const weight = await screen.findByLabelText('体重（kg）');
    fireEvent.change(weight, { target: { value: '301' } });
    expect(screen.getByText('体重需在 30–300kg 之间')).toBeDefined();

    fireEvent.change(weight, { target: { value: '75' } });
    expect(screen.queryByText('体重需在 30–300kg 之间')).toBeNull();
  });

  it('未开放的能力不再摆成点不动的入口', async () => {
    stubFetch({ ok: true, body: emptyProfile });
    render(<ProfilePage />);

    await screen.findByLabelText('身高（cm）');
    expect(screen.queryByRole('button', { name: /自动换算磅/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /导出我的数据/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /删除我的数据/ })).toBeNull();
    expect(screen.getByText(/导出与删除还没开放/)).toBeDefined();
  });

  it('体重保存后显示日期', async () => {
    stubFetch({
      ok: true,
      body: { ...emptyProfile, weight_kg: 75, weight_date: '2026-10-26' },
    });
    render(<ProfilePage />);

    fireEvent.change(await screen.findByLabelText('体重（kg）'), { target: { value: '75' } });

    expect(await screen.findByText('已自动保存', {}, { timeout: 3000 })).toBeDefined();
    expect(screen.getByText('· 10/26')).toBeDefined();
  });

  it('目标有「增肌+减脂」；选项显示在居中卡片，卡片外背景加模糊类', async () => {
    stubFetch({ ok: true, body: emptyProfile });
    render(<ProfilePage />);

    fireEvent.click(await screen.findByLabelText('目标'));
    expect(await screen.findByRole('option', { name: '增肌+减脂' })).toBeDefined();
    const layer = document.querySelector('.sheet-layer');
    expect(layer?.parentElement).toBe(document.body);
    expect(document.body.classList.contains('sheet-open')).toBe(true);
    expect(document.querySelector('.sheet-mask')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(document.body.classList.contains('sheet-open')).toBe(false));
  });

  it('训练年限用年 + 月滚轮，选完自动提交年月', async () => {
    const fetchMock = stubFetch({ ok: true, body: { ...emptyProfile, training_years: 2, training_months: 3 } });
    render(<ProfilePage />);

    fireEvent.click(await screen.findByLabelText('训练年限'));
    fireEvent.click(await screen.findByRole('option', { name: '2 年' }));
    fireEvent.click(screen.getByRole('option', { name: '3 个月' }));
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    expect(screen.getByText('2 年 3 个月')).toBeDefined();

    await waitFor(
      () =>
        expect(fetchMock).toHaveBeenCalledWith(
          '/api/profile',
          expect.objectContaining({
            method: 'PUT',
            body: JSON.stringify({
              height_cm: null,
              weight_kg: null,
              goal: null,
              training_frequency: null,
              default_rpe: null,
              training_years: 2,
              training_months: 3,
            }),
          }),
        ),
      { timeout: 3000 },
    );
  });

  it('训练频率可编辑，选完自动保存', async () => {
    const fetchMock = stubFetch({
      ok: true,
      body: { ...emptyProfile, training_frequency: '五分化' },
    });
    render(<ProfilePage />);

    fireEvent.click(await screen.findByLabelText('训练频率'));
    fireEvent.click(await screen.findByRole('option', { name: '五分化' }));

    await waitFor(
      () =>
        expect(fetchMock).toHaveBeenCalledWith(
          '/api/profile',
          expect.objectContaining({
            method: 'PUT',
            body: JSON.stringify({
              height_cm: null,
              weight_kg: null,
              goal: null,
              training_frequency: '五分化',
              default_rpe: null,
              training_years: null,
              training_months: null,
            }),
          }),
        ),
      { timeout: 3000 },
    );
    expect(await screen.findByText('五分化')).toBeDefined();
  });

  it('选「不足 3 个月」不再出现边界说明', async () => {
    stubFetch({ ok: true, body: emptyProfile });
    render(<ProfilePage />);

    fireEvent.click(await screen.findByLabelText('训练年限'));
    fireEvent.click(await screen.findByRole('option', { name: '2 个月' }));
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    expect(screen.queryByText(/只给通用建议，不出基于训练数据的评估/)).toBeNull();
  });

  it('打开训练年限不调用 scrollIntoView（不把整页带跑）', async () => {
    stubFetch({ ok: true, body: emptyProfile });
    render(<ProfilePage />);

    const spy = vi.spyOn(Element.prototype, 'scrollIntoView');
    fireEvent.click(await screen.findByLabelText('训练年限'));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('档案读失败时表单还在，给重试且不自动写库', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 502, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    render(<ProfilePage />);

    expect((await screen.findAllByText(/档案没读出来/)).length).toBeGreaterThan(0);
    expect(screen.getByLabelText('身高（cm）')).toBeDefined();
    expect(screen.getByLabelText('目标')).toBeDefined();
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(screen.getByRole('button', { name: '重试' })).toBeDefined();

    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/api/profile',
      expect.objectContaining({ method: 'PUT' }),
    );
  });

  it('RPE 偏好：选项主标签说明「还能多做几次」，选完自动保存', async () => {
    const fetchMock = stubFetch({ ok: true, body: { ...emptyProfile, default_rpe: 8 } });
    render(<ProfilePage />);

    fireEvent.click(await screen.findByLabelText('RPE 偏好'));
    expect(await screen.findByRole('option', { name: /RPE 8 · 通常还能多做 2 次/ })).toBeDefined();
    fireEvent.click(screen.getByRole('option', { name: /RPE 8 · 通常还能多做 2 次/ }));

    await waitFor(
      () =>
        expect(fetchMock).toHaveBeenCalledWith(
          '/api/profile',
          expect.objectContaining({
            method: 'PUT',
            body: JSON.stringify({
              height_cm: null,
              weight_kg: null,
              goal: null,
              training_frequency: null,
              default_rpe: 8,
              training_years: null,
              training_months: null,
            }),
          }),
        ),
      { timeout: 3000 },
    );
    expect(await screen.findByText(/RPE 8 · 通常还能多做 2 次/)).toBeDefined();
  });

  it('RPE 信息图标：键盘聚焦时显示解释', async () => {
    stubFetch({ ok: true, body: emptyProfile });
    render(<ProfilePage />);

    const info = await screen.findByRole('button', { name: 'RPE 偏好说明' });
    fireEvent.focus(info);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('10 就是力竭');
    expect(tooltip.textContent).toContain('还能多做 2 次');
  });
});
