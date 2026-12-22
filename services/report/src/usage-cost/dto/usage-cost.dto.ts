import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/**
 * ValidationPipe ของ report service ไม่ได้เปิด transform — ทุก field จึงเป็น string ดิบ
 * รายการหลายค่าคั่นด้วย comma; ชื่อ `userIds` ตั้งใจไม่ใช้ `userId` เพราะ KeycloakAuthGuard
 * ตีความ `userId` ว่าเป็นตัวผู้เรียก
 */
export class UsageCostFilterDto {
  /** วันแรก เวลาไทย YYYY-MM-DD */
  @Matches(DAY, { message: 'from must be YYYY-MM-DD' })
  from: string;

  /** วันสุดท้าย (รวมทั้งวัน) เวลาไทย YYYY-MM-DD */
  @Matches(DAY, { message: 'to must be YYYY-MM-DD' })
  to: string;

  @IsOptional()
  @IsString()
  organizationIds?: string;

  @IsOptional()
  @IsString()
  userIds?: string;

  @IsOptional()
  @IsString()
  types?: string;

  @IsOptional()
  @IsString()
  models?: string;

  @IsOptional()
  @IsString()
  statuses?: string;

  /** 'true' = รวมองค์กร Load test */
  @IsOptional()
  @IsIn(['true', 'false'])
  includeLoadTest?: string;
}

export class UsageCostLogsDto extends UsageCostFilterDto {
  @IsOptional()
  @Matches(/^\d+$/)
  page?: string;

  @IsOptional()
  @Matches(/^\d+$/)
  pageSize?: string;

  /** เฉพาะงานที่ token หรือ credit ไม่ตรง / ตรวจไม่ได้ */
  @IsOptional()
  @IsIn(['token', 'credit', 'unpriced'])
  issue?: 'token' | 'credit' | 'unpriced';
}

const present = (_object: unknown, value: unknown) =>
  value !== undefined && value !== null;

export class CreateProviderPriceDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  provider: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  modelKey: string;

  @IsIn(['output', 'input_image'])
  item: string;

  @IsIn(['TOKEN_1M', 'IMAGE', 'SECOND', 'MINUTE'])
  unit: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0)
  @Max(99999999)
  rateUsd: number;

  @ValidateIf(present)
  @IsString()
  @MaxLength(20)
  resolution?: string | null;

  @ValidateIf(present)
  @IsBoolean()
  hasInputVideo?: boolean | null;

  @ValidateIf(present)
  @IsBoolean()
  hasAudio?: boolean | null;

  @ValidateIf(present)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  minPixels?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  freeQty?: number;

  /** วันเริ่มใช้ เวลาไทย YYYY-MM-DD */
  @Matches(DAY, { message: 'effectiveFrom must be YYYY-MM-DD' })
  effectiveFrom: string;

  @ValidateIf(present)
  @IsString()
  @MaxLength(500)
  note?: string | null;
}

export class UpdateFxRateDto {
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(1)
  @Max(1000)
  fxThb: number;
}
