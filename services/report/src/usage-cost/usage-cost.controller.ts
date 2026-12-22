import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { AuthUser, CurrentUser, SystemAdminGuard } from '@ai-media/share';
import {
  CreateProviderPriceDto,
  UpdateFxRateDto,
  UsageCostFilterDto,
  UsageCostLogsDto,
} from './dto/usage-cost.dto';
import { UsageCostService } from './usage-cost.service';

/** รายงานการใช้งานและต้นทุนทุกองค์กร — system admin เท่านั้น */
@Controller('usage-cost')
@UseGuards(SystemAdminGuard)
export class UsageCostController {
  constructor(private readonly service: UsageCostService) {}

  @Get('summary')
  summary(@Query() filter: UsageCostFilterDto) {
    return this.service.summary(filter);
  }

  @Get('logs')
  logs(@Query() filter: UsageCostLogsDto) {
    return this.service.logs(filter);
  }

  @Get('options')
  options(@Query() filter: UsageCostFilterDto) {
    return this.service.options(filter);
  }

  @Get('export')
  async export(
    @Query() filter: UsageCostFilterDto,
    @Res() res: Response,
  ): Promise<void> {
    const buffer = await this.service.exportExcel(filter);
    res
      .setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      )
      .setHeader(
        'Content-Disposition',
        `attachment; filename="usage-cost_${filter.from}_${filter.to}.xlsx"`,
      )
      .send(Buffer.from(buffer as ArrayBuffer));
  }

  @Get('fx-rate')
  async fxRate() {
    return { fxThb: await this.service.getFxThb() };
  }

  @Patch('fx-rate')
  setFxRate(
    @CurrentUser() user: AuthUser | undefined,
    @Body() dto: UpdateFxRateDto,
  ) {
    return this.service.setFxThb(user, dto.fxThb);
  }

  @Get('prices')
  prices() {
    return this.service.listPrices();
  }

  @Post('prices')
  createPrice(
    @CurrentUser() user: AuthUser | undefined,
    @Body() dto: CreateProviderPriceDto,
  ) {
    return this.service.createPrice(user, dto);
  }

  @Delete('prices/:id')
  deletePrice(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.deletePrice(user, id);
  }
}
