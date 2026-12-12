import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class DeviceChangeRequestDto {
  @IsString() @MaxLength(2000) changeToken!: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class ReviewDeviceRequestDto {
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class DeviceRequestsQueryDto {
  @IsOptional() @IsIn(['PENDING', 'APPROVED', 'REJECTED']) status?: 'PENDING' | 'APPROVED' | 'REJECTED';
}

/** At most this many students in one exported report (each brings its full device record). */
export const DEVICE_REPORT_MAX_STUDENTS = 50;

/** Students and/or change requests to put in a PDF report. */
export class DeviceReportDto {
  @IsOptional() @IsArray() @ArrayMaxSize(DEVICE_REPORT_MAX_STUDENTS) @IsUUID('all', { each: true }) studentIds?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(DEVICE_REPORT_MAX_STUDENTS) @IsUUID('all', { each: true }) requestIds?: string[];
}
