import { Module } from '@nestjs/common';
import { PrismaModule } from '@ai-media/share';
import { UsageCostController } from './usage-cost.controller';
import { UsageCostService } from './usage-cost.service';

@Module({
  imports: [PrismaModule],
  controllers: [UsageCostController],
  providers: [UsageCostService],
})
export class UsageCostModule {}
