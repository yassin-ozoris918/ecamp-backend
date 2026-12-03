import { Module } from '@nestjs/common';
import { SessionsService } from './sessions.service';
import { SessionsController } from './sessions.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { CloudflareModule } from '../cloudflare/cloudflare.module';
import { AmaanModule } from '../amaan/amaan.module';

@Module({
  imports: [PrismaModule, CloudflareModule, AmaanModule],
  controllers: [SessionsController],
  providers: [SessionsService],
})
export class SessionsModule {}
