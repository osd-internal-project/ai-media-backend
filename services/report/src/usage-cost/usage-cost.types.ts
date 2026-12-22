/** หนึ่งงานจาก SQL ของรายงาน (usage-cost.query.ts) — เวลาเป็นเวลาไทยแล้ว */
export interface UsageLogRow {
  id: string;
  task_id: string | null;
  status: string | null;
  type: string;
  model: string;
  resolution: string | null;
  ratio: string | null;
  width: string | null;
  height: string | null;
  duration: string | null;
  image_count_cfg: string | null;
  generate_audio: string | null;
  token_used: number | null;
  used_credit: number | null;
  used_image: number | null;
  ref_count: number;
  created_bkk: string;
  organization_id: string;
  organization: string;
  user_id: string;
  username: string | null;
  fullname: string | null;
  email: string | null;
  input_video_sec: string | null;
  input_video_sec_source: string | null;
  reference_files: { type?: string; duration?: number }[] | null;
  /** วิดีโอต้นแบบจาก audit log ของคำขอ */
  audit_videos: { duration?: number | string | null }[] | null;
  gallery_used_credit: number | null;
}

export type PriceUnit = 'TOKEN_1M' | 'IMAGE' | 'SECOND' | 'MINUTE';

export interface PriceRow {
  modelKey: string;
  item: string;
  unit: string;
  rateUsd: number;
  resolution: string | null;
  hasInputVideo: boolean | null;
  hasAudio: boolean | null;
  minPixels: number | null;
  freeQty: number;
  effectiveFrom: Date;
}

export interface CreditFormula {
  id: number;
  model: string | null;
  type: string | null;
  isActive: boolean;
  details: {
    calculationType?: string;
    tokenFormula?: string;
    creditFormula?: string;
    formula?: string;
  } | null;
}

export type TokenCheck =
  | 'OK'
  | 'OK_WITH_REF'
  | 'OK_MIN_TOKEN'
  | 'MISMATCH'
  | 'UNVERIFIABLE'
  | 'NOT_BILLED'
  | '';

export type CreditCheck = 'OK' | 'OVER' | 'UNDER' | 'NO_FORMULA' | 'NOT_BILLED';

export interface UsageRow {
  id: string;
  taskId: string | null;
  createdAt: string;
  day: string;
  month: string;
  organizationId: string;
  organization: string;
  userId: string;
  username: string;
  fullname: string;
  email: string;
  type: string;
  model: string;
  status: string;
  resolution: string;
  ratio: string;
  dims: string;
  durationSec: number;
  images: number;
  hasInputVideo: boolean;
  generateAudio: boolean;
  /** 0 เมื่อ provider คิดเป็นวินาที — ช่อง token_used ของงานนั้นเก็บวินาที ไม่ใช่ token */
  token: number;
  credit: number;
  /** null = งานสำเร็จแต่ยังไม่มีราคาในระบบ */
  costUsd: number | null;
  priceNote: string;
  expectedToken: number | null;
  tokenDiff: number | null;
  tokenCheck: TokenCheck;
  tokenNote: string;
  minTokenExtraUsd: number;
  expectedCredit: number | null;
  creditDiff: number | null;
  creditCheck: CreditCheck;
  chargedRate: number | null;
  expectedRate: number | null;
  rateUnit: string;
  /** log ถูกแก้ credit หลังงานจบ (ต่างจากสำเนาใน gallery) */
  logMinusGallery: number;
}

export interface UsageTotals {
  jobs: number;
  success: number;
  failed: number;
  other: number;
  failRatePct: number;
  activeUsers: number;
  activeDays: number;
  images: number;
  videos: number;
  videoSec: number;
  audios: number;
  token: number;
  expectedVideoToken: number;
  tokenDiff: number;
  credit: number;
  expectedCredit: number;
  creditDiff: number;
  creditOver: number;
  creditUnder: number;
  creditNoFormula: number;
  costUsd: number;
  costThb: number;
  usdPer1000Credit: number | null;
  unpriced: number;
  refVideoJobs: number;
  minTokenExtraUsd: number;
  unverifiable: number;
  tokenMismatch: number;
  firstUse: string;
  lastUse: string;
}

export type UsageGroup = UsageTotals & { key: string } & Partial<
    Pick<
      UsageRow,
      | 'organizationId'
      | 'organization'
      | 'userId'
      | 'username'
      | 'fullname'
      | 'email'
      | 'model'
      | 'type'
      | 'day'
      | 'month'
    >
  >;
