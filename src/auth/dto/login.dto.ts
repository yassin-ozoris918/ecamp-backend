import { IsEmail, IsNotEmpty, IsOptional, IsString, IsObject } from 'class-validator';
import { Transform } from 'class-transformer';
import { normalizeEmail } from '../../common/utils/email';

export class LoginDto {
  @IsNotEmpty()
  @IsEmail()
  @Transform(({ value }) => normalizeEmail(value))
  email: string;

  @IsNotEmpty()
  @IsString()
  password: string;

  @IsOptional()
  @IsString()
  deviceId?: string;

  /** Trusted-device details: hardware signals + a signature from this browser's private key. */
  @IsOptional()
  @IsObject()
  device?: Record<string, any>;
}
