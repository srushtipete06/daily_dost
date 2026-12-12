import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { TeamsService } from './teams.service';
import { Mailer } from '../common/mailer';
import { LifecycleService } from '../users/lifecycle.service';
import { UsersController } from '../users/users.controller';

@Global()
@Module({
  controllers: [AuthController, UsersController],
  providers: [AuthService, TeamsService, Mailer, LifecycleService, { provide: APP_GUARD, useClass: AuthGuard }],
  exports: [AuthService, TeamsService, Mailer],
})
export class AuthModule {}
