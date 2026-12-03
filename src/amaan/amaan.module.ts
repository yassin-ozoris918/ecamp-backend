import { Module } from '@nestjs/common';
import { AmaanService } from './amaan.service';
import { AmaanController } from './amaan.controller';

@Module({
  controllers: [AmaanController],
  providers: [AmaanService],
  exports: [AmaanService],
})
export class AmaanModule {}
