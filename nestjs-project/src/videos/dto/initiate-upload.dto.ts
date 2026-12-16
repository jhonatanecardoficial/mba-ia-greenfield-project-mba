import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const MAX_VIDEO_FILE_SIZE_BYTES = 10_737_418_240; // 10 GiB

export class InitiateUploadDto {
  @ApiProperty({ example: 'Intro to Distributed Queues', maxLength: 150 })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  title: string;

  @ApiPropertyOptional({
    example: 'Deep dive into BullMQ and FFmpeg.',
    maxLength: 5000,
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MaxLength(5000)
  description?: string;

  @ApiProperty({ example: 'lecture-01.mp4', maxLength: 255 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  filename: string;

  @ApiProperty({
    example: 'video/mp4',
    enum: ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska'],
  })
  @IsString()
  @IsNotEmpty()
  mimeType: string;

  @ApiProperty({
    example: 52428800,
    minimum: 1,
    maximum: MAX_VIDEO_FILE_SIZE_BYTES,
  })
  @IsInt()
  @Min(1)
  @Max(MAX_VIDEO_FILE_SIZE_BYTES)
  fileSizeBytes: number;
}
