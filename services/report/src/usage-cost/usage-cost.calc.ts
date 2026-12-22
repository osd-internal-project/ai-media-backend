import {
  CreditCheck,
  CreditFormula,
  PriceRow,
  TokenCheck,
  UsageGroup,
  UsageLogRow,
  UsageRow,
  UsageTotals,
} from './usage-cost.types';

/**
 * ชุดคำนวณของรายงาน Usage & Cost — ย้ายมาจาก usage-by-org/_scripts/build_report.py
 * หน้าจอและ export เรียกชุดนี้ชุดเดียว ตัวเลขจึงต่างกันไม่ได้
 */

const FPS = 24;
/** ต่างเกิน 0.1% = ไม่ตรง (ที่เหลือเป็นการปัดเศษ token) */
const TOKEN_TOLERANCE = 0.001;
/** ต่างไม่เกิน 1 credit = ปัดเศษ */
const CREDIT_TOLERANCE = 1;
/** ก่อนวันนี้ระบบยังไม่เก็บ request จึงไม่รู้ว่ามีวิดีโอต้นแบบหรือไม่ */
const REQUEST_RECORDED_FROM = '2026-10-30';

/** งานสองประเภทนี้ log ไม่ได้เก็บชื่อโมเดล */
const MODEL_BY_TYPE: Record<string, string> = {
  omnihumen: 'realman_avatar_picture_omni15_cv',
  omnihuman: 'realman_avatar_picture_omni15_cv',
  dreamactor: 'dreamactor_m20_gen_video_cvtob',
};

/** ขนาดที่ provider render จริงต่างจากที่ระบบเก็บ (ตรวจย้อนจาก token จริง) */
const OUTPUT_DIMS: Record<string, [number, number]> = {
  'dreamina-seedance-2-5-260628|480p|864x496': [854, 480],
  'dreamina-seedance-2-5-260628|480p|496x864': [480, 854],
  '*|480p|752x564': [752, 560],
  '*|480p|564x752': [560, 752],
};

/** ใช้เมื่อ log ไม่มีกว้าง/สูง (ตารางของ Seedance 1.0) */
const FALLBACK_DIMS: Record<string, [number, number]> = {
  '480p|16:9': [864, 480],
  '480p|4:3': [736, 544],
  '480p|1:1': [640, 640],
  '480p|21:9': [960, 416],
  '720p|16:9': [1248, 704],
  '720p|4:3': [1120, 832],
  '720p|1:1': [960, 960],
  '720p|21:9': [1504, 640],
  '1080p|16:9': [1920, 1088],
  '1080p|4:3': [1664, 1248],
  '1080p|1:1': [1440, 1440],
  '1080p|21:9': [2176, 928],
};

const num = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const round = (value: number, digits: number): number => {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
};

export const modelKeyOf = (row: Pick<UsageLogRow, 'model' | 'type'>): string =>
  row.model || MODEL_BY_TYPE[row.type] || '';

/** วินาทีของวิดีโอต้นแบบแต่ละไฟล์; null = รู้ว่ามีแต่ไม่รู้ความยาว */
const inputVideos = (row: UsageLogRow): (number | null)[] => {
  if (row.type !== 'video') return [];
  if (row.audit_videos?.length) {
    return row.audit_videos.map((file) =>
      file.duration === null ||
      file.duration === undefined ||
      file.duration === ''
        ? null
        : num(file.duration),
    );
  }
  if (row.input_video_sec) {
    // ค่าที่ย้อนคำนวณจาก token ใช้ตรวจ token ตัวเดิมไม่ได้
    return [
      row.input_video_sec_source === 'inferred_from_token'
        ? null
        : num(row.input_video_sec),
    ];
  }
  return (row.reference_files ?? [])
    .filter((file) => file.type === 'video')
    .map((file) => (file.duration ? num(file.duration) : null));
};

const isAudioOn = (row: UsageLogRow): boolean =>
  ['true', 'yes'].includes(String(row.generate_audio ?? '').toLowerCase());

const outputImages = (row: UsageLogRow): number =>
  num(row.used_image) || num(row.image_count_cfg) || 1;

/** reference_images รวมไฟล์ทุกชนิด จึงหักวิดีโอและเสียงออก */
const inputImages = (row: UsageLogRow): number =>
  Math.max(
    0,
    num(row.ref_count) -
      (row.reference_files ?? []).filter(
        (file) => file.type && file.type !== 'image',
      ).length,
  );

const videoDims = (row: UsageLogRow): [number, number] | null => {
  const width = num(row.width);
  const height = num(row.height);
  const resolution = (row.resolution ?? '').toLowerCase();
  const size = `${resolution}|${width}x${height}`;
  const real = OUTPUT_DIMS[`${row.model}|${size}`] ?? OUTPUT_DIMS[`*|${size}`];
  if (real) return real;
  if (width > 0 && height > 0) return [width, height];
  const ratio = row.ratio ?? '';
  const table = FALLBACK_DIMS[`${resolution}|${ratio}`];
  if (table) return table;
  const [a, b] = ratio.split(':');
  const landscape = FALLBACK_DIMS[`${resolution}|${b}:${a}`];
  return landscape ? [landscape[1], landscape[0]] : null;
};

/* ---------------------------------- ราคา ---------------------------------- */

const conditionCount = (price: PriceRow): number =>
  [
    price.resolution,
    price.hasInputVideo,
    price.hasAudio,
    price.minPixels,
  ].filter((value) => value !== null && value !== undefined).length;

/**
 * แถวราคาที่ใช้กับงานนี้: เงื่อนไขต้องตรงทั้งหมด → เจาะจงที่สุดก่อน → ขั้นพิกเซลสูงสุด → วันเริ่มใช้ล่าสุด
 */
const findPrice = (
  prices: PriceRow[],
  item: string,
  job: {
    at: Date;
    resolution: string;
    hasInputVideo: boolean;
    hasAudio: boolean;
    pixels: number;
  },
): PriceRow | undefined =>
  prices
    .filter(
      (price) =>
        price.item === item &&
        price.effectiveFrom.getTime() <= job.at.getTime() &&
        (!price.resolution ||
          price.resolution.toLowerCase() === job.resolution) &&
        (price.hasInputVideo ?? job.hasInputVideo) === job.hasInputVideo &&
        (price.hasAudio ?? job.hasAudio) === job.hasAudio &&
        (price.minPixels ?? 0) <= job.pixels,
    )
    .sort(
      (a, b) =>
        conditionCount(b) - conditionCount(a) ||
        (b.minPixels ?? 0) - (a.minPixels ?? 0) ||
        b.effectiveFrom.getTime() - a.effectiveFrom.getTime(),
    )[0];

const UNIT_LABEL: Record<string, string> = {
  TOKEN_1M: '1M token',
  IMAGE: 'รูป',
  SECOND: 'วินาที',
  MINUTE: 'นาที',
};

const outputQuantity = (row: UsageLogRow, unit: string): number => {
  const duration = num(row.duration);
  switch (unit) {
    case 'TOKEN_1M':
      return num(row.token_used) / 1e6;
    case 'IMAGE':
      return outputImages(row);
    case 'MINUTE':
      return duration / 60;
    case 'SECOND':
      // วิดีโอที่คิดเป็นวินาที worker เก็บวินาทีที่ถูกคิดเงิน (output + input) ไว้ใน token_used
      if (row.type === 'video') {
        return (
          num(row.token_used) ||
          duration +
            inputVideos(row).reduce<number>((sum, sec) => sum + (sec ?? 0), 0)
        );
      }
      return Math.floor(duration); // บิล BytePlus นับวินาทีเต็ม
    default:
      return 0;
  }
};

interface CostResult {
  costUsd: number | null;
  note: string;
  unit: string;
}

export const costOf = (row: UsageLogRow, prices: PriceRow[]): CostResult => {
  const model = modelKeyOf(row);
  const candidates = prices.filter((price) => price.modelKey === model);
  const job = {
    at: new Date(`${row.created_bkk.replace(' ', 'T')}+07:00`),
    resolution: (row.resolution ?? '').toLowerCase(),
    hasInputVideo: inputVideos(row).length > 0,
    hasAudio: isAudioOn(row),
    pixels: num(row.width) * num(row.height),
  };
  const output = findPrice(candidates, 'output', job);
  const unit = output?.unit ?? '';
  if (row.status !== 'success') {
    return { costUsd: 0, note: 'ไม่คิดเงิน (งานไม่สำเร็จ)', unit };
  }
  if (!output) {
    return { costUsd: null, note: 'ยังไม่มีราคาของโมเดลนี้', unit };
  }
  let costUsd = outputQuantity(row, unit) * output.rateUsd;
  let note = `$${output.rateUsd}/${UNIT_LABEL[unit] ?? unit}`;
  const input = findPrice(candidates, 'input_image', job);
  if (input) {
    const billed = Math.max(0, inputImages(row) - input.freeQty);
    costUsd += billed * input.rateUsd;
    if (billed) note += ` + รูปต้นแบบ ${billed} × $${input.rateUsd}`;
  }
  return { costUsd, note, unit };
};

/* ------------------------------- ตรวจ token ------------------------------- */

interface TokenResult {
  expected: number | null;
  diff: number | null;
  check: TokenCheck;
  note: string;
  dims: string;
  minExtraToken: number;
}

/** token วิดีโอเทียบสูตร BytePlus: ((output + input ที่คิดเงิน) × 24 + 1) × กว้าง × สูง / 1024 */
export const checkVideoToken = (row: UsageLogRow): TokenResult => {
  const result: TokenResult = {
    expected: null,
    diff: null,
    check: '',
    note: '',
    dims: '',
    minExtraToken: 0,
  };
  if (row.status !== 'success') return { ...result, check: 'NOT_BILLED' };
  const actual = num(row.token_used);
  const duration = num(row.duration);
  const dims = videoDims(row);
  if (!dims || duration <= 0) {
    return {
      ...result,
      check: 'UNVERIFIABLE',
      note: 'ไม่มีขนาดภาพหรือความยาว',
    };
  }
  result.dims = `${dims[0]}x${dims[1]}`;
  const tokenPerFrame = (dims[0] * dims[1]) / 1024;
  const minInputSec = Math.ceil((duration * 2) / 3 - 1e-9);
  const refs = inputVideos(row);
  let inputSec = 0;
  if (refs.length) {
    if (refs.some((sec) => sec === null)) {
      return {
        ...result,
        check: 'UNVERIFIABLE',
        note: 'มีวิดีโอต้นแบบแต่ไม่รู้ความยาว',
      };
    }
    // คิดวินาทีเต็มของวิดีโอต้นแบบ ขั้นต่ำ 2/3 ของ output
    const wholeSec = Math.floor(
      refs.reduce<number>((sum, sec) => sum + (sec ?? 0), 0),
    );
    inputSec = Math.max(wholeSec, minInputSec);
    result.minExtraToken = (inputSec - wholeSec) * FPS * tokenPerFrame;
  }
  const expected = ((duration + inputSec) * FPS + 1) * tokenPerFrame;
  const diff = actual - expected;
  result.expected = Math.round(expected);
  result.diff = Math.round(diff);
  if (actual > 0 && Math.abs(diff) <= expected * TOKEN_TOLERANCE) {
    if (!refs.length) return { ...result, check: 'OK' };
    return {
      ...result,
      check: result.minExtraToken > 0 ? 'OK_MIN_TOKEN' : 'OK_WITH_REF',
    };
  }
  const impliedSec = (actual / tokenPerFrame - 1) / FPS - duration;
  const looksLikeInputVideo =
    Math.abs(impliedSec - Math.round(impliedSec)) < 0.02 &&
    Math.round(impliedSec) >= minInputSec;
  if (
    !refs.length &&
    row.created_bkk < REQUEST_RECORDED_FROM &&
    looksLikeInputVideo
  ) {
    return {
      ...result,
      expected: null,
      diff: null,
      check: 'UNVERIFIABLE',
      note: 'token เกินเป็นวินาทีเต็ม แต่ช่วงนั้นระบบยังไม่บันทึกคำขอ',
    };
  }
  return { ...result, check: 'MISMATCH' };
};

/* ------------------------------- ตรวจ credit ------------------------------ */

type Evaluator = (token: number, body: unknown) => number;
const compiled = new Map<string, Evaluator>();

/** ประเมินสูตรแบบเดียวกับ getUsedCredit ใน worker — สูตรมาจาก master_model_type ที่ system admin แก้ได้เท่านั้น */
const evaluate = (expr: string | undefined, token: number, body: unknown) => {
  if (!expr) return 0;
  let run = compiled.get(expr);
  if (!run) {
    const isExpression = !expr.includes(';') && !expr.includes('return ');
    const fn = new Function(
      'token',
      'body',
      'pow',
      'abs',
      'min',
      'max',
      'round',
      'ceil',
      'floor',
      'ternary',
      `"use strict"; ${isExpression ? `return ${expr};` : expr}`,
    );
    run = (t, b) =>
      fn(
        t,
        b,
        Math.pow,
        Math.abs,
        Math.min,
        Math.max,
        Math.round,
        Math.ceil,
        Math.floor,
        (condition: boolean, a: unknown, z: unknown) => (condition ? a : z),
      );
    compiled.set(expr, run);
  }
  return run(token, body);
};

const expectedCreditOf = (
  row: UsageLogRow,
  formulas: CreditFormula[],
): number | null => {
  const matching = formulas.filter((formula) =>
    row.model ? formula.model === row.model : formula.type === row.type,
  );
  const active = matching.filter((formula) => formula.isActive);
  const formula = (active.length ? active : matching).sort(
    (a, b) => b.id - a.id,
  )[0];
  const details = formula?.details;
  if (!details) return null;

  const videos = inputVideos(row);
  const body = {
    resolution: row.resolution,
    width: num(row.width),
    height: num(row.height),
    generateAudio: isAudioOn(row),
    maxImages: num(row.image_count_cfg) || num(row.used_image) || 1,
    files: [
      ...videos.map((sec) => ({ type: 'video', duration: sec ?? 0 })),
      ...(row.type === 'video'
        ? Array.from({ length: inputImages(row) }, () => ({ type: 'image' }))
        : []),
    ],
    image: [],
    ...(row.duration && { duration: num(row.duration) }),
  };
  const token = num(row.token_used);
  const creditFormula = details.creditFormula || details.formula;
  try {
    let value: number;
    if (details.calculationType === 'NOT_USE_TOKEN') {
      value = evaluate(creditFormula, 0, body);
    } else if (details.calculationType === 'USE_TOKEN') {
      value = evaluate(
        creditFormula,
        token > 0 ? token : evaluate(details.tokenFormula, token, body),
        body,
      );
    } else if (details.calculationType === 'FORMULA') {
      value = evaluate(details.formula, token, body);
    } else {
      return null;
    }
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    return null; // สูตรเสีย = ตรวจไม่ได้ แสดงเป็น "ไม่มีสูตร" ไม่ทำให้รายงานล้ม
  }
};

const rateOf = (
  row: UsageLogRow,
  credit: number | null,
): { rate: number | null; unit: string } => {
  const perUnit = (quantity: number, unit: string, value = credit) => ({
    rate: value === null || !quantity ? null : round(value / quantity, 2),
    unit,
  });
  if (row.type === 'video') {
    return perUnit(
      num(row.token_used) / 720,
      'credit ต่อ 720 token',
      credit === null ? null : credit - 1,
    );
  }
  if (row.type === 'image') {
    return perUnit(
      num(row.image_count_cfg) || num(row.used_image) || 1,
      'credit ต่อรูป',
    );
  }
  return perUnit(num(row.duration), 'credit ต่อวินาที');
};

/* ------------------------------- รวมทุกอย่าง ------------------------------ */

export const computeRow = (
  row: UsageLogRow,
  prices: PriceRow[],
  formulas: CreditFormula[],
): UsageRow => {
  const { costUsd, note, unit } = costOf(row, prices);
  const isSuccess = row.status === 'success';
  const billedByToken = unit !== 'SECOND' && unit !== 'MINUTE';
  const credit = num(row.used_credit);
  const emptyToken: TokenResult = {
    expected: null,
    diff: null,
    check: '',
    note: '',
    dims: '',
    minExtraToken: 0,
  };
  const token =
    row.type === 'video' && billedByToken ? checkVideoToken(row) : emptyToken;

  const expectedCredit = isSuccess ? expectedCreditOf(row, formulas) : null;
  const creditDiff = expectedCredit === null ? null : credit - expectedCredit;
  let creditCheck: CreditCheck = 'OK';
  if (!isSuccess) creditCheck = 'NOT_BILLED';
  else if (creditDiff === null) creditCheck = 'NO_FORMULA';
  else if (creditDiff > CREDIT_TOLERANCE) creditCheck = 'OVER';
  else if (creditDiff < -CREDIT_TOLERANCE) creditCheck = 'UNDER';

  const charged =
    row.type === 'video' && !billedByToken
      ? {
          rate: num(row.token_used)
            ? round(credit / num(row.token_used), 2)
            : null,
          unit: 'credit ต่อวินาที',
        }
      : rateOf(row, credit);
  const galleryGap =
    isSuccess && row.gallery_used_credit !== null
      ? credit - num(row.gallery_used_credit)
      : 0;

  return {
    id: row.id,
    taskId: row.task_id,
    createdAt: row.created_bkk,
    day: row.created_bkk.slice(0, 10),
    month: row.created_bkk.slice(0, 7),
    organizationId: row.organization_id,
    organization: row.organization,
    userId: row.user_id,
    username: row.username ?? '',
    fullname: row.fullname ?? '',
    email: row.email ?? '',
    type: row.type,
    model: modelKeyOf(row),
    status: row.status ?? '',
    resolution: row.resolution ?? '',
    ratio: row.ratio ?? '',
    dims:
      token.dims ||
      (num(row.width) && num(row.height) ? `${row.width}x${row.height}` : ''),
    durationSec: num(row.duration),
    images: row.type === 'image' && isSuccess ? outputImages(row) : 0,
    hasInputVideo: inputVideos(row).length > 0,
    generateAudio: isAudioOn(row),
    token: billedByToken ? num(row.token_used) : 0,
    credit,
    costUsd,
    priceNote: note,
    expectedToken: token.expected,
    tokenDiff: token.diff,
    tokenCheck: token.check,
    tokenNote: token.note,
    minTokenExtraUsd:
      costUsd && token.minExtraToken
        ? (costUsd * token.minExtraToken) / num(row.token_used)
        : 0,
    expectedCredit: expectedCredit === null ? null : round(expectedCredit, 2),
    creditDiff: creditDiff === null ? null : round(creditDiff, 2),
    creditCheck,
    chargedRate: charged.rate,
    expectedRate:
      row.type === 'video' && !billedByToken
        ? null
        : rateOf(row, expectedCredit).rate,
    rateUnit: charged.unit,
    logMinusGallery:
      Math.abs(galleryGap) > CREDIT_TOLERANCE ? round(galleryGap, 2) : 0,
  };
};

const sum = <T>(items: T[], pick: (item: T) => number | null): number =>
  items.reduce((total, item) => total + (pick(item) ?? 0), 0);

export const totalsOf = (rows: UsageRow[], fxThb: number): UsageTotals => {
  const ok = rows.filter((row) => row.status === 'success');
  const failed = rows.filter((row) => row.status === 'failed').length;
  const videos = ok.filter((row) => row.type === 'video');
  const costUsd = sum(ok, (row) => row.costUsd);
  const credit = sum(ok, (row) => row.credit);
  const times = rows.map((row) => row.createdAt).sort();
  return {
    jobs: rows.length,
    success: ok.length,
    failed,
    other: rows.length - ok.length - failed,
    failRatePct: rows.length ? round((100 * failed) / rows.length, 2) : 0,
    activeUsers: new Set(rows.map((row) => row.userId)).size,
    activeDays: new Set(rows.map((row) => row.day)).size,
    images: sum(ok, (row) => row.images),
    videos: videos.length,
    videoSec: round(
      sum(videos, (row) => row.durationSec),
      2,
    ),
    audios: ok.filter((row) => row.type === 'audio').length,
    token: Math.round(sum(ok, (row) => row.token)),
    expectedVideoToken: sum(ok, (row) => row.expectedToken),
    tokenDiff: sum(ok, (row) => row.tokenDiff),
    credit: round(credit, 2),
    expectedCredit: round(
      sum(ok, (row) => row.expectedCredit),
      2,
    ),
    creditDiff: round(
      sum(ok, (row) => row.creditDiff),
      2,
    ),
    creditOver: ok.filter((row) => row.creditCheck === 'OVER').length,
    creditUnder: ok.filter((row) => row.creditCheck === 'UNDER').length,
    creditNoFormula: ok.filter((row) => row.creditCheck === 'NO_FORMULA')
      .length,
    costUsd: round(costUsd, 4),
    costThb: round(costUsd * fxThb, 2),
    usdPer1000Credit: credit ? round((1000 * costUsd) / credit, 4) : null,
    unpriced: ok.filter((row) => row.costUsd === null).length,
    refVideoJobs: ok.filter((row) => row.hasInputVideo).length,
    minTokenExtraUsd: round(
      sum(ok, (row) => row.minTokenExtraUsd),
      4,
    ),
    unverifiable: ok.filter((row) => row.tokenCheck === 'UNVERIFIABLE').length,
    tokenMismatch: ok.filter((row) => row.tokenCheck === 'MISMATCH').length,
    firstUse: (times[0] ?? '').slice(0, 16),
    lastUse: (times[times.length - 1] ?? '').slice(0, 16),
  };
};

type GroupField =
  | 'organizationId'
  | 'userId'
  | 'model'
  | 'type'
  | 'day'
  | 'month';

/** field ที่พ่วงไปกับ id เพื่อแสดงชื่อ */
const LABEL_FIELDS: Partial<Record<GroupField, (keyof UsageRow)[]>> = {
  organizationId: ['organization'],
  userId: ['username', 'fullname', 'email'],
};

export const groupRows = (
  rows: UsageRow[],
  fields: GroupField[],
  fxThb: number,
): UsageGroup[] => {
  const groups = new Map<string, UsageRow[]>();
  rows.forEach((row) => {
    const key = fields.map((field) => row[field]).join('|');
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  });
  return [...groups.entries()]
    .map(([key, group]) => {
      const labels = Object.fromEntries(
        fields
          .flatMap((field) => [field, ...(LABEL_FIELDS[field] ?? [])])
          .map((field) => [field, group[0][field]]),
      );
      return { key, ...labels, ...totalsOf(group, fxThb) };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.jobs - a.jobs);
};

export interface CreditEra {
  key: string;
  type: string;
  model: string;
  resolution: string;
  hasInputVideo: boolean;
  generateAudio: boolean;
  ratio: number | null;
  chargedRate: number | null;
  expectedRate: number | null;
  rateUnit: string;
  success: number;
  credit: number;
  expectedCredit: number;
  creditDiff: number;
  firstUse: string;
  lastUse: string;
}

const mostCommon = <T>(values: T[]): T => {
  const counts = new Map<T, number>();
  values.forEach((value) => counts.set(value, (counts.get(value) ?? 0) + 1));
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
};

/** งานที่ถูกคิด credit ด้วยอัตราเดียวกัน → 1 แถว ใช้ดูว่าสูตรเปลี่ยนเมื่อไร */
export const creditEras = (rows: UsageRow[]): CreditEra[] => {
  const groups = new Map<string, { ratio: number | null; rows: UsageRow[] }>();
  rows
    .filter((row) => row.status === 'success')
    .forEach((row) => {
      const ratio = row.expectedCredit
        ? round(row.credit / row.expectedCredit, 2)
        : null;
      const key = [
        row.type,
        row.model,
        row.resolution,
        row.hasInputVideo,
        row.type === 'video' && row.generateAudio,
        ratio,
      ].join('|');
      const group = groups.get(key);
      if (group) group.rows.push(row);
      else groups.set(key, { ratio, rows: [row] });
    });
  return [...groups.entries()]
    .map(([key, { ratio, rows: group }]) => {
      const times = group.map((row) => row.createdAt).sort();
      const first = group[0];
      return {
        key,
        type: first.type,
        model: first.model,
        resolution: first.resolution,
        hasInputVideo: first.hasInputVideo,
        generateAudio: first.generateAudio,
        ratio,
        chargedRate: mostCommon(group.map((row) => row.chargedRate)),
        expectedRate: mostCommon(group.map((row) => row.expectedRate)),
        rateUnit: first.rateUnit,
        success: group.length,
        credit: round(
          sum(group, (row) => row.credit),
          2,
        ),
        expectedCredit: round(
          sum(group, (row) => row.expectedCredit),
          2,
        ),
        creditDiff: round(
          sum(group, (row) => row.creditDiff),
          2,
        ),
        firstUse: times[0].slice(0, 16),
        lastUse: times[times.length - 1].slice(0, 16),
      };
    })
    .sort(
      (a, b) =>
        a.model.localeCompare(b.model) || a.firstUse.localeCompare(b.firstUse),
    );
};
