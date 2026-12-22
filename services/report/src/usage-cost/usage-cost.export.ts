import * as ExcelJS from 'exceljs';
import type { UsageCostService } from './usage-cost.service';
import { UsageGroup, UsageRow } from './usage-cost.types';

type Views = ReturnType<UsageCostService['buildViews']>;

interface Column<T> {
  header: string;
  value: (row: T) => string | number | null;
  width?: number;
  format?: string;
}

const INT = '#,##0';
const MONEY = '#,##0.00';
const USD = '#,##0.0000';

const TOKEN_CHECK: Record<string, string> = {
  OK: 'ตรง',
  OK_WITH_REF: 'ตรง (มีวิดีโอต้นแบบ)',
  OK_MIN_TOKEN: 'ตรง (คิดขั้นต่ำ)',
  MISMATCH: 'ไม่ตรง',
  UNVERIFIABLE: 'ตรวจไม่ได้',
  NOT_BILLED: 'ไม่คิดเงิน',
  '': '',
};
const CREDIT_CHECK: Record<string, string> = {
  OK: 'ตรง',
  OVER: 'สูงกว่าสูตร',
  UNDER: 'ต่ำกว่าสูตร',
  NO_FORMULA: 'ไม่มีสูตร',
  NOT_BILLED: 'ไม่คิดเงิน',
};

const text = <T>(
  header: string,
  value: (row: T) => string | null | undefined,
  width = 20,
): Column<T> => ({ header, value: (row) => value(row) ?? '', width });

const number = <T>(
  header: string,
  value: (row: T) => number | null,
  format = INT,
  width = 14,
): Column<T> => ({ header, value, format, width });

/** คอลัมน์ตัวเลขชุดเดียวกับไฟล์ usage-by-org */
const totalColumns: Column<UsageGroup>[] = [
  number('จำนวนงานทั้งหมด', (r) => r.jobs),
  number('สำเร็จ', (r) => r.success),
  number('ล้มเหลว', (r) => r.failed),
  number('สถานะอื่น', (r) => r.other),
  number('อัตราล้มเหลว (%)', (r) => r.failRatePct, MONEY),
  number('จำนวนผู้ใช้', (r) => r.activeUsers),
  number('จำนวนวันที่ใช้งาน', (r) => r.activeDays),
  number('จำนวนรูป', (r) => r.images),
  number('จำนวนวิดีโอ', (r) => r.videos),
  number('ความยาววิดีโอรวม (วินาที)', (r) => r.videoSec),
  number('จำนวนเสียง', (r) => r.audios),
  number('token ที่ใช้', (r) => r.token),
  number('token วิดีโอตามสูตร', (r) => r.expectedVideoToken),
  number('ส่วนต่าง token (จริง - สูตร)', (r) => r.tokenDiff),
  number('credit ที่ใช้', (r) => r.credit, MONEY),
  number('credit ตามสูตรปัจจุบัน', (r) => r.expectedCredit, MONEY),
  number('ส่วนต่าง credit', (r) => r.creditDiff, MONEY),
  number('งานที่ credit สูงกว่าสูตร', (r) => r.creditOver),
  number('งานที่ credit ต่ำกว่าสูตร', (r) => r.creditUnder),
  number('งานที่ไม่มีสูตร', (r) => r.creditNoFormula),
  number('ต้นทุน (USD)', (r) => r.costUsd, USD),
  number('ต้นทุน (บาท)', (r) => r.costThb, MONEY),
  number('ต้นทุน USD ต่อ 1,000 credit', (r) => r.usdPer1000Credit, USD),
  number('งานที่ไม่มีราคา', (r) => r.unpriced),
  number('งานที่ใช้วิดีโอต้นแบบ', (r) => r.refVideoJobs),
  number('เงินที่เพิ่มจากขั้นต่ำ (USD)', (r) => r.minTokenExtraUsd, USD),
  number('งานที่ตรวจ token ไม่ได้', (r) => r.unverifiable),
  number('งานที่ token ไม่ตรง', (r) => r.tokenMismatch),
  text('ใช้ครั้งแรก', (r) => r.firstUse, 17),
  text('ใช้ล่าสุด', (r) => r.lastUse, 17),
];

const addSheet = <T>(
  workbook: ExcelJS.Workbook,
  name: string,
  columns: Column<T>[],
  rows: T[],
) => {
  const sheet = workbook.addWorksheet(name, {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  sheet.columns = columns.map(({ width, format }) => ({
    width,
    style: format ? { numFmt: format } : {},
  }));
  const header = sheet.addRow(columns.map((column) => column.header));
  header.font = { bold: true };
  header.alignment = { wrapText: true, vertical: 'middle' };
  header.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFE6E3F5' },
  };
  rows.forEach((row) =>
    sheet.addRow(columns.map((column) => column.value(row))),
  );
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: columns.length },
  };
};

const logColumns = (fxThb: number): Column<UsageRow>[] => [
  text('เวลาที่สร้าง (เวลาไทย)', (r) => r.createdAt),
  text('องค์กร', (r) => r.organization, 28),
  text('ชื่อผู้ใช้', (r) => r.username),
  text('อีเมล', (r) => r.email, 28),
  text('ประเภท', (r) => r.type, 12),
  text('โมเดล', (r) => r.model, 32),
  text('สถานะ', (r) => r.status, 10),
  text('ความละเอียด', (r) => r.resolution, 12),
  text('สัดส่วนภาพ', (r) => r.ratio, 10),
  text('ขนาดภาพจริง', (r) => r.dims, 12),
  number('ความยาว (วินาที)', (r) => r.durationSec || null, MONEY),
  number('จำนวนรูป', (r) => r.images || null),
  number('token', (r) => r.token),
  number('credit ที่ใช้', (r) => r.credit, MONEY),
  number('ต้นทุน (USD)', (r) => r.costUsd, '#,##0.000000'),
  number(
    'ต้นทุน (บาท)',
    (r) => (r.costUsd === null ? null : r.costUsd * fxThb),
    USD,
  ),
  text('ที่มาของราคา', (r) => r.priceNote, 34),
  number('token ตามสูตร', (r) => r.expectedToken),
  number('ส่วนต่าง token', (r) => r.tokenDiff),
  text('ผลตรวจ token', (r) => TOKEN_CHECK[r.tokenCheck]),
  text('หมายเหตุ token', (r) => r.tokenNote, 30),
  number('credit ตามสูตรปัจจุบัน', (r) => r.expectedCredit, MONEY),
  number('ส่วนต่าง credit', (r) => r.creditDiff, MONEY),
  text('ผลตรวจ credit', (r) => CREDIT_CHECK[r.creditCheck]),
  number(
    'log สูงกว่า gallery (credit)',
    (r) => r.logMinusGallery || null,
    MONEY,
  ),
  text('log id', (r) => r.id, 38),
  text('task id', (r) => r.taskId, 38),
];

export const buildUsageCostWorkbook = async ({
  rows,
  fxThb,
  views,
  filters,
}: {
  rows: UsageRow[];
  fxThb: number;
  views: Views;
  filters: [string, string][];
}): Promise<ExcelJS.Buffer> => {
  const workbook = new ExcelJS.Workbook();
  const { totals } = views;

  const summary = workbook.addWorksheet('สรุป');
  summary.columns = [{ width: 32 }, { width: 70 }];
  const issuedAt = new Date(Date.now() + 7 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ');
  const line = (label: string, value: string | number, format?: string) => {
    const row = summary.addRow([label, value]);
    row.getCell(2).alignment = { horizontal: 'left', wrapText: true };
    if (format) row.getCell(2).numFmt = format;
  };
  summary.addRow(['รายงาน Usage & Cost — AI Cave']).font = {
    bold: true,
    size: 14,
  };
  line('ออกรายงานเมื่อ (เวลาไทย)', issuedAt);
  filters.forEach(([label, value]) => line(label, value));
  summary.addRow([]);
  line('ต้นทุน (USD)', totals.costUsd, USD);
  line('ต้นทุน (บาท)', totals.costThb, MONEY);
  line('อัตราแลกเปลี่ยน (บาท/USD)', fxThb, USD);
  line('credit ที่ใช้', totals.credit, MONEY);
  line('จำนวนงานทั้งหมด', totals.jobs, INT);
  line('สำเร็จ', totals.success, INT);
  line('ล้มเหลว', totals.failed, INT);
  line('งานที่ไม่มีราคา (ไม่รวมในต้นทุน)', totals.unpriced, INT);
  summary.addRow([]);
  line(
    'วิธีคิดต้นทุน',
    'ราคาตั้งของ provider × usage ใน log เฉพาะงานที่สำเร็จ — ไม่ใช่ยอดบิล ไม่รวมส่วนลด โควตาฟรี แพ็กเกจรายเดือน งานล้มเหลวที่ provider ยังเก็บเงิน และการใช้งานนอกระบบ',
  );

  const organization = text<UsageGroup>(
    'องค์กร',
    (r) => r.organization ?? '(ทุกองค์กร)',
    30,
  );
  const person = [
    text<UsageGroup>('ชื่อผู้ใช้', (r) => r.username),
    text<UsageGroup>('ชื่อ-นามสกุล', (r) => r.fullname, 26),
    text<UsageGroup>('อีเมล', (r) => r.email, 28),
  ];
  const model = [
    text<UsageGroup>('โมเดล', (r) => r.model, 32),
    text<UsageGroup>('ประเภท', (r) => r.type, 12),
  ];

  addSheet(
    workbook,
    'องค์กร',
    [organization, ...totalColumns],
    views.organizations,
  );
  addSheet(
    workbook,
    'ผู้ใช้',
    [organization, ...person, ...totalColumns],
    views.users,
  );
  addSheet(
    workbook,
    'ผู้ใช้-โมเดล',
    [organization, ...person, ...model, ...totalColumns],
    views.userModels,
  );
  addSheet(workbook, 'โมเดล', [...model, ...totalColumns], views.models);
  addSheet(
    workbook,
    'องค์กร-โมเดล',
    [organization, ...model, ...totalColumns],
    views.organizationModels,
  );
  addSheet(
    workbook,
    'รายวัน',
    [
      text<UsageGroup>('วันที่', (r) => r.day, 12),
      organization,
      ...totalColumns,
    ],
    views.organizationDays,
  );
  addSheet(
    workbook,
    'รายเดือน',
    [
      text<UsageGroup>('เดือน', (r) => r.month, 10),
      organization,
      ...totalColumns,
    ],
    [...views.months, ...views.organizationMonths].sort((a, b) =>
      (a.month ?? '').localeCompare(b.month ?? ''),
    ),
  );
  addSheet(
    workbook,
    'อัตรา credit',
    [
      ...model,
      text('ความละเอียด', (r) => r.resolution, 12),
      text('ใช้วิดีโอต้นแบบ', (r) => (r.hasInputVideo ? 'ใช่' : ''), 12),
      text('มีเสียง', (r) => (r.generateAudio ? 'ใช่' : ''), 10),
      number('ที่คิดจริง ÷ สูตรปัจจุบัน', (r) => r.ratio, MONEY),
      number('อัตราที่ถูกคิด', (r) => r.chargedRate, MONEY),
      number('อัตราตามสูตรปัจจุบัน', (r) => r.expectedRate, MONEY),
      text('หน่วยของอัตรา', (r) => r.rateUnit),
      number('สำเร็จ', (r) => r.success),
      number('credit ที่ใช้', (r) => r.credit, MONEY),
      number('credit ตามสูตรปัจจุบัน', (r) => r.expectedCredit, MONEY),
      number('ส่วนต่าง credit', (r) => r.creditDiff, MONEY),
      text('ใช้ครั้งแรก', (r) => r.firstUse, 17),
      text('ใช้ล่าสุด', (r) => r.lastUse, 17),
    ] as Column<Views['creditEras'][number]>[],
    views.creditEras,
  );
  addSheet(workbook, 'ราย log', logColumns(fxThb), rows);

  return workbook.xlsx.writeBuffer();
};
