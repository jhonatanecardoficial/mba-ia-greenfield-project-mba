import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { VideoStatus } from '../enums/video-status.enum';
import type { VideoMetadata } from '../interfaces/video-metadata.interface';

export class InitiateUploadResponseDto {
  @ApiProperty({ format: 'uuid' })
  videoId: string;

  @ApiProperty({ example: 'xK9_mP2qL7a' })
  slug: string;

  @ApiProperty()
  uploadId: string;

  @ApiProperty({ enum: VideoStatus, example: VideoStatus.DRAFT })
  status: VideoStatus;

  @ApiProperty({ example: 'videos/<channelId>/<videoId>/source.mp4' })
  storageKey: string;

  @ApiProperty({ example: 10485760 })
  partSizeBytes: number;

  @ApiProperty({ example: 1 })
  totalParts: number;
}

export class PartUrlResponseDto {
  @ApiProperty()
  url: string;

  @ApiProperty({ example: 1 })
  partNumber: number;

  @ApiProperty({ example: 3600 })
  expiresInSeconds: number;
}

export class CompleteUploadResponseDto {
  @ApiProperty({ format: 'uuid' })
  videoId: string;

  @ApiProperty({ example: 'xK9_mP2qL7a' })
  slug: string;

  @ApiProperty({ enum: VideoStatus, example: VideoStatus.PROCESSING })
  status: VideoStatus;

  @ApiProperty({ example: 1048576 })
  sizeBytes: number;
}

export class RetryProcessingResponseDto {
  @ApiProperty({ format: 'uuid' })
  videoId: string;

  @ApiProperty({ enum: VideoStatus, example: VideoStatus.PROCESSING })
  status: VideoStatus;
}

export class VideoChannelSummaryDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  nickname: string;
}

export class VideoMetadataDto implements VideoMetadata {
  @ApiProperty()
  width: number;

  @ApiProperty()
  height: number;

  @ApiProperty()
  videoCodec: string;

  @ApiPropertyOptional({ nullable: true, type: String })
  audioCodec: string | null;

  @ApiPropertyOptional({ nullable: true, type: Number })
  fps: number | null;

  @ApiPropertyOptional({ nullable: true, type: Number })
  bitrate: number | null;

  @ApiProperty()
  formatName: string;

  @ApiProperty()
  hasAudio: boolean;
}

export class VideoResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'xK9_mP2qL7a' })
  slug: string;

  @ApiProperty()
  title: string;

  @ApiPropertyOptional({ nullable: true, type: String })
  description: string | null;

  @ApiProperty({ enum: VideoStatus })
  status: VideoStatus;

  @ApiProperty()
  mimeType: string;

  @ApiProperty()
  sizeBytes: number;

  @ApiPropertyOptional({ nullable: true, type: Number })
  durationSeconds: number | null;

  @ApiPropertyOptional({ nullable: true, type: VideoMetadataDto })
  metadata: VideoMetadata | null;

  @ApiPropertyOptional({ nullable: true, type: String })
  processingError?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String })
  thumbnailUrl: string | null;

  @ApiProperty()
  streamUrl: string;

  @ApiProperty()
  downloadUrl: string;

  @ApiPropertyOptional({ type: VideoChannelSummaryDto })
  channel?: VideoChannelSummaryDto;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}
