import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { AuthUser, PrismaService } from '@ai-media/share';
import {
  computeRow,
  creditEras,
  groupRows,
  modelKeyOf,
  totalsOf,
} from './usage-cost.calc';
import {
  CreateProviderPriceDto,
  UsageCostFilterDto,
  UsageCostLogsDto,
} from './dto/usage-cost.dto';
import {
  UsageQueryFilter,
  usageLogsQuery,
  usageOptionsQuery,
} from './usage-cost.query';
import {
  CreditFormula,
  PriceRow,
  UsageLogRow,
  UsageRow,
} from './usage-cost.types';
import { buildUsageCostWorkbook } from './usage-cost.export';

const FX_KEY = 'usage_cost.fx_thb';
/** BOT 2026-11-13 — อัตราเดียวกับรายงาน usage-by-org */
const DEFAULT_FX_THB = 33.88;
const MAX_RANGE_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PAGE_SIZE = 200;
/** ราคาตั้งต้นจาก migration ลบไม่ได้ ไม่งั้นงานเก่ากลายเป็นไม่มีราคา */
const SEEDED_BY = 'migration';

const splitList = (value?: string): string[] | undefined => {
  const items = value
    ?.split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items?.length ? items : undefined;
};

const bangkokMidnight = (day: string): Date => {
  const date = new Date(`${day}T00:00:00+07:00`);
  // 2026-02-31 ผ่าน regex ได้แต่ไม่มีจริง
  const roundTrip = Number.isNaN(date.getTime())
    ? ''
    : new Date(date.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (roundTrip !== day) {
    throw new BadRequestException(`ไม่มีวันที่ ${day}`);
  }
  return date;
};

const toNaiveUtc = (date: Date): string =>
  date.toISOString().slice(0, 19).replace('T', ' ');

export interface UsageReport {
  rows: UsageRow[];
  fxThb: number;
}

@Injectable()
export class UsageCostService {
  constructor(private readonly prisma: PrismaService) {}

  private toQueryFilter(filter: UsageCostFilterDto): UsageQueryFilter {
    const from = bangkokMidnight(filter.from);
    const to = new Date(bangkokMidnight(filter.to).getTime() + DAY_MS);
    const days = (to.getTime() - from.getTime()) / DAY_MS;
    if (days <= 0)
      throw new BadRequestException('วันเริ่มต้องไม่อยู่หลังวันสิ้นสุด');
    if (days > MAX_RANGE_DAYS) {
      throw new BadRequestException(
        `เลือกช่วงวันที่ได้ไม่เกิน ${MAX_RANGE_DAYS} วัน`,
      );
    }
    return {
      fromUtc: toNaiveUtc(from),
      toUtc: toNaiveUtc(to),
      organizationIds: splitList(filter.organizationIds),
      userIds: splitList(filter.userIds),
      types: splitList(filter.types),
      statuses: splitList(filter.statuses),
      includeLoadTest: filter.includeLoadTest === 'true',
    };
  }

  /**
   * ทุกหน้าจอและ export เริ่มจากแถวชุดนี้
   * ponytail: คำนวณใหม่ทุกครั้งจาก log ในช่วง (พ.ย. 2026 ทั้งเดือน 4,218 แถว) —
   * ถ้าเกินหลักแสนแถวต่อช่วง ค่อยเก็บต้นทุนลง log ตอนงานจบ
   */
  async load(filter: UsageCostFilterDto): Promise<UsageReport> {
    const [logs, prices, formulas, fxThb] = await Promise.all([
      this.prisma.$queryRaw<UsageLogRow[]>(
        usageLogsQuery(this.toQueryFilter(filter)),
      ),
      this.loadPrices(),
      this.loadFormulas(),
      this.getFxThb(),
    ]);
    const models = splitList(filter.models);
    const rows = logs
      .filter((log) => !models || models.includes(modelKeyOf(log)))
      .map((log) => computeRow(log, prices, formulas));
    return { rows, fxThb };
  }

  async summary(filter: UsageCostFilterDto) {
    const { rows, fxThb } = await this.load(filter);
    return { fxThb, ...this.buildViews(rows, fxThb) };
  }

  buildViews(rows: UsageRow[], fxThb: number) {
    const byTime = <T extends { key: string }>(items: T[]): T[] =>
      items.sort((a, b) => a.key.localeCompare(b.key));
    return {
      totals: totalsOf(rows, fxThb),
      organizations: groupRows(rows, ['organizationId'], fxThb),
      users: groupRows(rows, ['organizationId', 'userId'], fxThb),
      userModels: groupRows(
        rows,
        ['organizationId', 'userId', 'model', 'type'],
        fxThb,
      ),
      models: groupRows(rows, ['model', 'type'], fxThb),
      organizationModels: groupRows(
        rows,
        ['organizationId', 'model', 'type'],
        fxThb,
      ),
      days: byTime(groupRows(rows, ['day'], fxThb)),
      organizationDays: byTime(
        groupRows(rows, ['day', 'organizationId'], fxThb),
      ),
      months: byTime(groupRows(rows, ['month'], fxThb)),
      organizationMonths: byTime(
        groupRows(rows, ['month', 'organizationId'], fxThb),
      ),
      creditEras: creditEras(rows),
    };
  }

  async logs(filter: UsageCostLogsDto) {
    const { rows, fxThb } = await this.load(filter);
    const matches = (row: UsageRow): boolean => {
      switch (filter.issue) {
        case 'token':
          return ['MISMATCH', 'UNVERIFIABLE'].includes(row.tokenCheck);
        case 'credit':
          return (
            ['OVER', 'UNDER', 'NO_FORMULA'].includes(row.creditCheck) ||
            row.logMinusGallery !== 0
          );
        case 'unpriced':
          return row.costUsd === null;
        default:
          return true;
      }
    };
    const matched = rows.filter(matches).reverse(); // ใหม่สุดก่อน
    const page = Math.max(1, Number(filter.page) || 1);
    const pageSize = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, Number(filter.pageSize) || 50),
    );
    return {
      fxThb,
      total: matched.length,
      page,
      pageSize,
      data: matched.slice((page - 1) * pageSize, page * pageSize),
    };
  }

  async options(filter: UsageCostFilterDto) {
    const { fromUtc, toUtc, includeLoadTest } = this.toQueryFilter(filter);
    const rows = await this.prisma.$queryRaw<
      Pick<
        UsageLogRow,
        | 'organization_id'
        | 'organization'
        | 'user_id'
        | 'username'
        | 'fullname'
        | 'type'
        | 'model'
      >[]
    >(usageOptionsQuery({ fromUtc, toUtc, includeLoadTest }));
    const unique = (entries: [string, string][]) =>
      [...new Map(entries.filter(([value]) => value)).entries()]
        .map(([value, label]) => ({ value, label }))
        .sort((a, b) => a.label.localeCompare(b.label, 'th'));
    return {
      organizations: unique(
        rows.map((row) => [row.organization_id, row.organization]),
      ),
      users: unique(
        rows.map((row) => [
          row.user_id,
          [row.username, row.fullname].filter(Boolean).join(' · ') ||
            row.user_id,
        ]),
      ),
      types: unique(rows.map((row) => [row.type, row.type])),
      models: unique(rows.map((row) => [modelKeyOf(row), modelKeyOf(row)])),
    };
  }

  async exportExcel(filter: UsageCostFilterDto) {
    const [{ rows, fxThb }, options] = await Promise.all([
      this.load(filter),
      this.options(filter),
    ]);
    const names = (
      value: string | undefined,
      list: { value: string; label: string }[],
    ) =>
      splitList(value)
        ?.map((id) => list.find((item) => item.value === id)?.label ?? id)
        .join(', ') ?? 'ทั้งหมด';
    return buildUsageCostWorkbook({
      rows,
      fxThb,
      views: this.buildViews(rows, fxThb),
      filters: [
        ['ช่วงวันที่ (เวลาไทย)', `${filter.from} ถึง ${filter.to}`],
        ['องค์กร', names(filter.organizationIds, options.organizations)],
        ['ผู้ใช้', names(filter.userIds, options.users)],
        ['ประเภท', names(filter.types, options.types)],
        ['โมเดล', names(filter.models, options.models)],
        ['สถานะ', names(filter.statuses, [])],
        [
          'องค์กร Load test',
          filter.includeLoadTest === 'true' ? 'รวม' : 'ไม่รวม',
        ],
      ],
    });
  }

  /* ----------------------------- ราคาและค่าเงิน ----------------------------- */

  private async loadPrices(): Promise<PriceRow[]> {
    const prices = await this.prisma.providerPrice.findMany();
    return prices.map((price) => ({
      ...price,
      rateUsd: Number(price.rateUsd),
    }));
  }

  private async loadFormulas(): Promise<CreditFormula[]> {
    const models = await this.prisma.masterModelType.findMany({
      select: {
        id: true,
        modelType: true,
        type: true,
        isActive: true,
        modelDetails: true,
      },
    });
    return models.map((model) => ({
      id: model.id,
      model: model.modelType,
      type: model.type,
      isActive: model.isActive,
      details: model.modelDetails as CreditFormula['details'],
    }));
  }

  async getFxThb(): Promise<number> {
    const row = await this.prisma.appSetting.findUnique({
      where: { key: FX_KEY },
    });
    const value = Number(row?.value);
    return value > 0 ? value : DEFAULT_FX_THB;
  }

  async setFxThb(user: AuthUser | undefined, fxThb: number) {
    const before = await this.getFxThb();
    const updatedBy = user?.userId ?? 'system';
    await this.prisma.$transaction([
      this.prisma.appSetting.upsert({
        where: { key: FX_KEY },
        create: { key: FX_KEY, value: fxThb, updatedBy },
        update: { value: fxThb, updatedBy },
      }),
      this.audit(user, 'UPDATE', 'AppSetting', FX_KEY, before, fxThb),
    ]);
    return { fxThb };
  }

  async listPrices() {
    const prices = await this.prisma.providerPrice.findMany({
      orderBy: [
        { modelKey: 'asc' },
        { item: 'desc' },
        { resolution: 'asc' },
        { hasInputVideo: 'asc' },
        { effectiveFrom: 'desc' },
      ],
    });
    return prices.map((price) => ({
      ...price,
      rateUsd: Number(price.rateUsd),
      canDelete: price.createdBy !== SEEDED_BY,
    }));
  }

  async createPrice(user: AuthUser | undefined, dto: CreateProviderPriceDto) {
    const data = {
      provider: dto.provider.trim(),
      modelKey: dto.modelKey.trim(),
      item: dto.item,
      unit: dto.unit,
      rateUsd: new Prisma.Decimal(dto.rateUsd),
      resolution: dto.resolution?.trim().toLowerCase() || null,
      hasInputVideo: dto.hasInputVideo ?? null,
      hasAudio: dto.hasAudio ?? null,
      minPixels: dto.minPixels ?? null,
      freeQty: dto.freeQty ?? 0,
      effectiveFrom: bangkokMidnight(dto.effectiveFrom),
      note: dto.note?.trim() || null,
    };
    const { provider, unit, rateUsd, freeQty, note, ...identity } = data;
    const duplicate = await this.prisma.providerPrice.findFirst({
      where: identity,
    });
    if (duplicate) {
      throw new BadRequestException(
        'มีราคาของเงื่อนไขนี้ในวันเริ่มใช้เดียวกันอยู่แล้ว',
      );
    }
    const id = randomUUID();
    const [price] = await this.prisma.$transaction([
      this.prisma.providerPrice.create({
        data: { id, ...data, createdBy: user?.userId ?? 'system' },
      }),
      this.audit(user, 'CREATE', 'ProviderPrice', id, null, dto),
    ]);
    return { ...price, rateUsd: Number(price.rateUsd), canDelete: true };
  }

  async deletePrice(user: AuthUser | undefined, id: string) {
    const price = await this.prisma.providerPrice.findUnique({ where: { id } });
    if (!price) throw new NotFoundException('ไม่พบราคานี้');
    if (price.createdBy === SEEDED_BY) {
      throw new ForbiddenException(
        'ราคาตั้งต้นลบไม่ได้ — เพิ่มราคาใหม่พร้อมวันเริ่มใช้แทน',
      );
    }
    await this.prisma.$transaction([
      this.prisma.providerPrice.delete({ where: { id } }),
      this.audit(
        user,
        'DELETE',
        'ProviderPrice',
        id,
        { ...price, rateUsd: Number(price.rateUsd) },
        null,
      ),
    ]);
    return { id };
  }

  private audit(
    user: AuthUser | undefined,
    action: 'CREATE' | 'UPDATE' | 'DELETE',
    entityName: string,
    entityId: string,
    before: unknown,
    after: unknown,
  ) {
    const json = (value: unknown) =>
      value === null
        ? undefined
        : (JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue);
    return this.prisma.auditLog.create({
      data: {
        userId: user?.userId ?? 'system',
        action,
        entityName,
        entityId,
        oldValues: json(before),
        newValues: json(after),
      },
    });
  }
}
