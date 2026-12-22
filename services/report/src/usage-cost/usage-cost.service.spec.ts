import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { SystemAdminGuard } from '@ai-media/share';
import { UsageCostController } from './usage-cost.controller';
import { UsageCostService } from './usage-cost.service';

const setup = (price: Record<string, unknown> | null = null) => {
  const prisma = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn((items) => Promise.all(items)),
    providerPrice: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(price),
      findUnique: jest.fn().mockResolvedValue(price),
      create: jest.fn(({ data }) => Promise.resolve(data)),
      delete: jest.fn().mockResolvedValue({}),
    },
    masterModelType: { findMany: jest.fn().mockResolvedValue([]) },
    appSetting: { findUnique: jest.fn().mockResolvedValue(null) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  return { prisma, service: new UsageCostService(prisma as never) };
};

const newPrice = {
  provider: 'byteplus',
  modelKey: 'm',
  item: 'output',
  unit: 'IMAGE',
  rateUsd: 0.03,
  effectiveFrom: '2027-01-01',
};

describe('UsageCostService', () => {
  it('turns Bangkok days into a half-open UTC range and leaves Load test out', async () => {
    const { prisma, service } = setup();
    await service.summary({ from: '2026-11-01', to: '2026-11-30' });
    const { values, text } = prisma.$queryRaw.mock.calls[0][0];
    expect(values.slice(0, 2)).toEqual([
      '2026-10-31 17:00:00',
      '2026-11-30 17:00:00',
    ]);
    expect(text).toContain('p.organization_id <>');
  });

  it.each([
    ['2026-02-31', '2026-03-01'],
    ['2026-11-30', '2026-11-01'],
    ['2025-01-01', '2026-11-01'],
  ])('rejects the range %s – %s', async (from, to) => {
    await expect(setup().service.summary({ from, to })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('records who added a price, and refuses a duplicate', async () => {
    const { prisma, service } = setup();
    await service.createPrice({ userId: 'u-1' } as never, newPrice);
    expect(prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
      userId: 'u-1',
      action: 'CREATE',
      entityName: 'ProviderPrice',
    });
    await expect(
      setup({ id: 'x' }).service.createPrice(undefined, newPrice),
    ).rejects.toThrow(BadRequestException);
  });

  it('never deletes a seeded price', async () => {
    const { prisma, service } = setup({ id: 'x', createdBy: 'migration' });
    await expect(service.deletePrice(undefined, 'x')).rejects.toThrow(
      ForbiddenException,
    );
    expect(prisma.providerPrice.delete).not.toHaveBeenCalled();
  });
});

it('every usage-cost route is behind SystemAdminGuard', () => {
  expect(Reflect.getMetadata(GUARDS_METADATA, UsageCostController)).toContain(
    SystemAdminGuard,
  );
});
