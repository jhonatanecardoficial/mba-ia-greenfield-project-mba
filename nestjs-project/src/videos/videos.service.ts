import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Readable } from 'node:stream';
import { Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import {
  VideoAccessDeniedException,
  VideoNotFoundException,
  VideoThumbnailNotFoundException,
} from '../common/exceptions/domain.exception';
import storageConfig from '../config/storage.config';
import { StorageService } from '../storage/storage.service';
import type { VideoResponseDto } from './dto/video-response.dto';
import { Video } from './entities/video.entity';
import { VideoStatus } from './enums/video-status.enum';
import { parseByteRange } from './utils/range-parser.util';

const MIME_TO_EXTENSION: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
};

export interface VideoStreamPayload {
  stream: Readable;
  contentType: string;
  totalSize: number;
  range?: { start: number; end: number };
}

export interface VideoDownloadPayload {
  stream: Readable;
  contentType: string;
  totalSize: number;
  filename: string;
}

export interface VideoThumbnailPayload {
  stream: Readable;
  contentLength?: number;
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    @Inject(storageConfig.KEY)
    private readonly storageCfg: ConfigType<typeof storageConfig>,
  ) {}

  async findMyVideos(userId: string): Promise<VideoResponseDto[]> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      return [];
    }

    const videos = await this.videoRepository.find({
      where: { channel_id: channel.id },
      order: { created_at: 'DESC' },
    });

    return videos.map((video) => this.toResponseDto(video, false, true));
  }

  async findOwnerVideoStatus(
    userId: string,
    videoId: string,
  ): Promise<VideoResponseDto> {
    const video = await this.videoRepository.findOneBy({ id: videoId });
    if (!video) {
      throw new VideoNotFoundException();
    }

    const channel = await this.channelsService.findByUserId(userId);
    if (!channel || video.channel_id !== channel.id) {
      throw new VideoAccessDeniedException();
    }

    return this.toResponseDto(video, false, true);
  }

  async findPublicBySlug(slug: string): Promise<VideoResponseDto> {
    const video = await this.videoRepository.findOne({
      where: { slug, status: VideoStatus.READY },
      relations: ['channel'],
    });
    if (!video) {
      throw new VideoNotFoundException();
    }

    return this.toResponseDto(video, true, false);
  }

  async openVideoStream(
    slug: string,
    rangeHeader?: string,
  ): Promise<VideoStreamPayload> {
    const video = await this.findReadyVideoOrFail(slug);
    const totalSize = video.size_bytes;

    if (rangeHeader) {
      const range = parseByteRange(
        rangeHeader,
        totalSize,
        this.storageCfg.streamChunkBytes,
      );
      const result = await this.storageService.getObjectStream(
        video.storage_key,
        range,
      );
      return {
        stream: result.stream,
        contentType: video.mime_type,
        totalSize,
        range,
      };
    }

    const result = await this.storageService.getObjectStream(video.storage_key);
    return {
      stream: result.stream,
      contentType: video.mime_type,
      totalSize,
    };
  }

  async openVideoDownload(slug: string): Promise<VideoDownloadPayload> {
    const video = await this.findReadyVideoOrFail(slug);
    const ext = MIME_TO_EXTENSION[video.mime_type] ?? 'mp4';
    const result = await this.storageService.getObjectStream(video.storage_key);

    return {
      stream: result.stream,
      contentType: video.mime_type,
      totalSize: video.size_bytes,
      filename: `${video.slug}.${ext}`,
    };
  }

  async openThumbnailStream(slug: string): Promise<VideoThumbnailPayload> {
    const video = await this.findReadyVideoOrFail(slug);
    if (!video.thumbnail_key) {
      throw new VideoThumbnailNotFoundException();
    }

    const result = await this.storageService.getObjectStream(
      video.thumbnail_key,
    );
    return {
      stream: result.stream,
      contentLength: result.contentLength,
    };
  }

  private async findReadyVideoOrFail(slug: string): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { slug, status: VideoStatus.READY },
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  private toResponseDto(
    video: Video,
    includeChannel: boolean,
    includeProcessingError: boolean,
  ): VideoResponseDto {
    const dto: VideoResponseDto = {
      id: video.id,
      slug: video.slug,
      title: video.title,
      description: video.description,
      status: video.status,
      mimeType: video.mime_type,
      sizeBytes: video.size_bytes,
      durationSeconds: video.duration_seconds,
      metadata: video.metadata,
      thumbnailUrl: video.thumbnail_key
        ? `/videos/${video.slug}/thumbnail`
        : null,
      streamUrl: `/videos/${video.slug}/stream`,
      downloadUrl: `/videos/${video.slug}/download`,
      createdAt: video.created_at,
      updatedAt: video.updated_at,
    };

    if (includeProcessingError) {
      dto.processingError = video.processing_error;
    }

    if (includeChannel && video.channel) {
      dto.channel = {
        id: video.channel.id,
        name: video.channel.name,
        nickname: video.channel.nickname,
      };
    }

    return dto;
  }
}
