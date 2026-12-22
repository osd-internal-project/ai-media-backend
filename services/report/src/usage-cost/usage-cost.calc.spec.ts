import {
  checkVideoToken,
  computeRow,
  costOf,
  creditEras,
  groupRows,
  totalsOf,
} from './usage-cost.calc';
import { PriceRow, UsageLogRow } from './usage-cost.types';

const log = (overrides: Partial<UsageLogRow> = {}): UsageLogRow => ({
  id: 'log-1',
  task_id: 'task-1',
  status: 'success',
  type: 'video',
  model: 'dreamina-seedance-2-0-260128',
  resolution: '720p',
  ratio: '16:9',
  width: '1280',
  height: '720',
  duration: '15',
  image_count_cfg: null,
  generate_audio: 'false',
  token_used: 324900,
  used_credit: 1807,
  used_image: 1,
  ref_count: 0,
  created_bkk: '2026-11-05 15:59:00',
  organization_id: 'org-1',
  organization: 'OSD',
  user_id: 'u-1',
  username: 'tk',
  fullname: null,
  email: null,
  input_video_sec: null,
  input_video_sec_source: null,
  reference_files: null,
  audit_videos: null,
  gallery_used_credit: null,
  ...overrides,
});

const price = (overrides: Partial<PriceRow> = {}): PriceRow => ({
  modelKey: 'dreamina-seedance-2-0-260128',
  item: 'output',
  unit: 'TOKEN_1M',
  rateUsd: 7,
  resolution: null,
  hasInputVideo: null,
  hasAudio: null,
  minPixels: null,
  freeQty: 0,
  effectiveFrom: new Date('2025-01-01T00:00:00+07:00'),
  ...overrides,
});

describe('costOf', () => {
  it('prices a video by token and uses the with-video rate when a reference video was sent', () => {
    const prices = [
      price({ resolution: '720p', hasInputVideo: false }),
      price({ resolution: '720p', hasInputVideo: true, rateUsd: 4.3 }),
    ];
    expect(costOf(log(), prices).costUsd).toBeCloseTo(2.2743, 6);
    expect(
      costOf(log({ audit_videos: [{ duration: 3 }] }), prices).costUsd,
    ).toBeCloseTo((324900 * 4.3) / 1e6, 6);
  });

  it('keeps past jobs on the old price when a new price starts later (Bangkok day)', () => {
    const prices = [
      price(),
      price({
        rateUsd: 5,
        effectiveFrom: new Date('2026-12-01T00:00:00+07:00'),
      }),
    ];
    const at = (created_bkk: string) =>
      costOf(log({ created_bkk, token_used: 1e6 }), prices).costUsd;
    expect(at('2026-11-30 23:59:59')).toBe(7);
    expect(at('2026-12-01 00:00:00')).toBe(5);
  });

  it('charges image tiers by pixels and input images after the free ones', () => {
    const model = 'dola-seedream-5-0-pro-260628';
    const prices = [
      price({ modelKey: model, unit: 'IMAGE', rateUsd: 0.045 }),
      price({
        modelKey: model,
        unit: 'IMAGE',
        rateUsd: 0.09,
        minPixels: 2610001,
      }),
      price({
        modelKey: model,
        unit: 'IMAGE',
        item: 'input_image',
        rateUsd: 0.003,
        freeQty: 1,
      }),
    ];
    const image = { type: 'image', model, used_image: 2, duration: null };
    expect(
      costOf(log({ ...image, width: '1024', height: '1024' }), prices).costUsd,
    ).toBeCloseTo(0.09, 6);
    expect(
      costOf(
        log({ ...image, width: '2048', height: '2048', ref_count: 3 }),
        prices,
      ).costUsd,
    ).toBeCloseTo(0.186, 6);
  });

  it('bills MiniMax-H3 per second and never counts its seconds as tokens', () => {
    const model = 'MiniMax-H3';
    const prices = [
      price({ modelKey: model, unit: 'SECOND', rateUsd: 0.08 }),
      price({
        modelKey: model,
        unit: 'IMAGE',
        item: 'input_image',
        rateUsd: 0.04,
        freeQty: 5,
      }),
    ];
    // ตัวอย่างในหน้าราคา Huawei: 6 รูป + วิดีโอ 3 วิ + output 5 วิ = $0.68
    const row = computeRow(
      log({
        model,
        duration: '5',
        token_used: 8,
        ref_count: 7,
        reference_files: [
          ...Array.from({ length: 6 }, () => ({ type: 'image' })),
          { type: 'video', duration: 3 },
        ],
      }),
      prices,
      [],
    );
    expect(row.costUsd).toBeCloseTo(0.68, 6);
    expect(row.token).toBe(0);
    expect(row.tokenCheck).toBe('');
  });

  it('finds OmniHuman by type because its log has no model name', () => {
    const prices = [
      price({
        modelKey: 'realman_avatar_picture_omni15_cv',
        unit: 'SECOND',
        rateUsd: 0.12,
      }),
    ];
    const omni = log({ type: 'omnihumen', model: '', duration: '8.45' });
    expect(costOf(omni, prices).costUsd).toBeCloseTo(0.96, 6);
  });

  it('reports a missing price as null, and a failed job as 0', () => {
    expect(costOf(log(), []).costUsd).toBeNull();
    expect(costOf(log({ status: 'failed' }), []).costUsd).toBe(0);
    const totals = totalsOf([computeRow(log(), [], [])], 33.88);
    expect(totals).toMatchObject({ costUsd: 0, unpriced: 1 });
  });
});

describe('checkVideoToken', () => {
  // งานจริงจาก production ที่ใช้เป็น self-check ของรายงานเดิม
  it.each([
    ['OK', 196425, '4', '1920', '1080', '1080p', null],
    ['OK_MIN_TOKEN', 972900, '27', '1280', '720', '720p', 2.041667],
    ['OK_WITH_REF', 1217025, '15', '1920', '1080', '1080p', 10.026667],
  ])('%s', (check, token_used, duration, width, height, resolution, ref) => {
    expect(
      checkVideoToken(
        log({
          model: 'dreamina-seedance-2-5-260628',
          token_used,
          duration,
          width,
          height,
          resolution,
          audit_videos: ref ? [{ duration: ref }] : null,
        }),
      ).check,
    ).toBe(check);
  });

  it('flags a wrong token and an unknown reference duration', () => {
    expect(checkVideoToken(log({ token_used: 400000 })).check).toBe('MISMATCH');
    expect(
      checkVideoToken(log({ audit_videos: [{ duration: null }] })).check,
    ).toBe('UNVERIFIABLE');
  });
});

describe('credit check and grouping', () => {
  const formula = {
    id: 13,
    model: 'dreamina-seedance-2-0-260128',
    type: 'video',
    isActive: true,
    details: {
      calculationType: 'USE_TOKEN',
      creditFormula: 'round(token * 7 / 1.2 / 720 + 1)',
    },
  };

  it('compares the charged credit with the formula in force', () => {
    const row = computeRow(log(), [price()], [formula]);
    expect(row).toMatchObject({ expectedCredit: 2633, creditCheck: 'UNDER' });
    expect(creditEras([row])).toMatchObject([{ success: 1, ratio: 0.69 }]);
  });

  it('does not fail the report when a stored formula is broken', () => {
    const broken = {
      ...formula,
      details: { ...formula.details, creditFormula: 'token *' },
    };
    expect(computeRow(log(), [price()], [broken]).creditCheck).toBe(
      'NO_FORMULA',
    );
  });

  it('groups add up to the total', () => {
    const rows = [
      log(),
      log({ id: '2', organization_id: 'org-2', organization: 'B' }),
      log({ id: '3', status: 'failed' }),
    ].map((row) => computeRow(row, [price()], [formula]));
    const total = totalsOf(rows, 33.88);
    const groups = groupRows(rows, ['organizationId'], 33.88);
    expect(groups).toHaveLength(2);
    expect(groups.reduce((sum, group) => sum + group.jobs, 0)).toBe(total.jobs);
    expect(groups.reduce((sum, group) => sum + group.costUsd, 0)).toBeCloseTo(
      total.costUsd,
      4,
    );
  });
});
