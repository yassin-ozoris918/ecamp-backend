import { IsBoolean, IsOptional, IsUUID } from 'class-validator';

export class PublishLectureDto {
  @IsBoolean()
  published!: boolean;

  /** When publishing: tell the students who can open it, like a newly released lecture. Default true. */
  @IsOptional()
  @IsBoolean()
  notify?: boolean;
}

/** Publish / unpublish every lecture of a course, or of one chapter of it. */
export class PublishManyLecturesDto extends PublishLectureDto {
  @IsUUID()
  courseId!: string;

  @IsOptional()
  @IsUUID()
  chapterId?: string;
}
