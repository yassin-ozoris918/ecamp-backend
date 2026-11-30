import { IsBoolean, IsEnum, IsOptional, IsString, IsEmail } from 'class-validator';
import { Transform } from 'class-transformer';
import { normalizeEmail } from '../../common/utils/email';
import { Role, EducationLevel } from '@prisma/client';

export class UpdateUserDto {
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsEnum(Role)
  role?: Role;

  @IsOptional()
  @IsString()
  fullName?: string;

  @IsOptional()
  @IsEmail()
  @Transform(({ value }) => normalizeEmail(value))
  email?: string;

  @IsOptional()
  @IsEnum(EducationLevel)
  educationLevel?: EducationLevel;

  @IsOptional()
  @IsString()
  deviceId?: string | null;
}
