import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { QueryFailedError, Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import {
  UploadInvalidPartNumberException,
  UploadSessionNotFoundException,
  VideoAccessDeniedException,
  VideoFileTooLargeException,
  VideoInvalidStatusException,
  VideoNotFoundException,
  VideoUnsupportedMediaTypeException,
} from '../common/exceptions/domain.exception';
import storageConfig from '../config/storage.config';
import { StorageService } from '../storage/storage.service';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { PartUrlDto } from './dto/part-url.dto';
import type {
  CompleteUploadResponseDto,
  InitiateUploadResponseDto,
  PartUrlResponseDto,
  RetryProcessingResponseDto,
} from './dto/video-response.dto';
import { Video } from './entities/video.entity';
import { VideoStatus } from './enums/video-status.enum';
import { VideoProcessingProducer } from './queues/video-processing.producer';
import { generateVideoSlug } from './utils/slug.util';

const MIME_TO_EXTENSION: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
};

const MAX_SLUG_ATTEMPTS = 5;
const MAX_PART_NUMBER = 10000;

function isSlugUniqueViolation(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const e = err as QueryFailedError & { code?: string; detail?: string };
  return (
    e.code === '23505' &&
    typeof e.detail === 'string' &&
    e.detail.includes('slug')
  );
}

@Injectable()
export class VideosUploadService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    private readonly videoProcessingProducer: VideoProcessingProducer,
    @Inject(storageConfig.KEY)
    private readonly storageCfg: ConfigType<typeof storageConfig>,
  ) {}

  async initiateUpload(
    userId: string,
    dto: InitiateUploadDto,
  ): Promise<InitiateUploadResponseDto> {
    const extension = MIME_TO_EXTENSION[dto.mimeType];
    if (!extension) {
      throw new VideoUnsupportedMediaTypeException(dto.mimeType);
    }

    if (
      dto.fileSizeBytes <= 0 ||
      dto.fileSizeBytes > this.storageCfg.maxFileSizeBytes
    ) {
      throw new VideoFileTooLargeException();
    }

    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new VideoAccessDeniedException();
    }

    const videoId = randomUUID();
    const storageKey = `videos/${channel.id}/${videoId}/source.${extension}`;
    const uploadId = await this.storageService.createMultipartUpload(
      storageKey,
      dto.mimeType,
    );

    let saved: Video | undefined;
    for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt++) {
      const slug = generateVideoSlug();
      const exists = await this.videoRepository.exists({ where: { slug } });
      if (exists) continue;

      try {
        saved = await this.videoRepository.save(
          this.videoRepository.create({
            id: videoId,
            channel_id: channel.id,
            slug,
            title: dto.title,
            description: dto.description ?? null,
            status: VideoStatus.DRAFT,
            storage_key: storageKey,
            upload_id: uploadId,
            mime_type: dto.mimeType,
            size_bytes: dto.fileSizeBytes,
          }),
        );
        break;
      } catch (err) {
        if (!isSlugUniqueViolation(err) || attempt === MAX_SLUG_ATTEMPTS - 1) {
          await this.storageService
            .abortMultipartUpload(storageKey, uploadId)
            .catch(() => undefined);
          throw err;
        }
      }
    }

    if (!saved) {
      await this.storageService
        .abortMultipartUpload(storageKey, uploadId)
        .catch(() => undefined);
      throw new Error('Could not generate a unique video slug');
    }

    const partSizeBytes = this.storageCfg.uploadPartSizeBytes;
    const totalParts = Math.max(
      1,
      Math.ceil(dto.fileSizeBytes / partSizeBytes),
    );

    return {
      videoId: saved.id,
      slug: saved.slug,
      uploadId,
      status: saved.status,
      storageKey: saved.storage_key,
      partSizeBytes,
      totalParts,
    };
  }

  async getPartUploadUrl(
    userId: string,
    videoId: string,
    dto: PartUrlDto,
  ): Promise<PartUrlResponseDto> {
    if (dto.partNumber < 1 || dto.partNumber > MAX_PART_NUMBER) {
      throw new UploadInvalidPartNumberException();
    }

    const video = await this.findVideoForOwner(userId, videoId);
    if (video.status !== VideoStatus.DRAFT) {
      throw new VideoInvalidStatusException(
        'Part upload URLs can only be requested for draft videos',
      );
    }
    if (!video.upload_id) {
      throw new UploadSessionNotFoundException();
    }

    const url = await this.storageService.getPresignedUploadPartUrl(
      video.storage_key,
      video.upload_id,
      dto.partNumber,
    );

    return {
      url,
      partNumber: dto.partNumber,
      expiresInSeconds: this.storageCfg.presignedUrlExpiresSeconds,
    };
  }

  async completeUpload(
    userId: string,
    videoId: string,
    dto: CompleteUploadDto,
  ): Promise<CompleteUploadResponseDto> {
    const video = await this.findVideoForOwner(userId, videoId);
    if (video.status !== VideoStatus.DRAFT) {
      throw new VideoInvalidStatusException(
        'Upload completion is only allowed for draft videos',
      );
    }
    if (!video.upload_id) {
      throw new UploadSessionNotFoundException();
    }

    await this.storageService.completeMultipartUpload(
      video.storage_key,
      video.upload_id,
      dto.parts,
    );

    const head = await this.storageService.headObject(video.storage_key);
    if (
      head.contentLength <= 0 ||
      head.contentLength > this.storageCfg.maxFileSizeBytes
    ) {
      await this.storageService
        .deleteObject(video.storage_key)
        .catch(() => undefined);
      await this.videoRepository.update(
        { id: video.id, status: VideoStatus.DRAFT },
        {
          status: VideoStatus.FAILED,
          upload_id: null,
          processing_error:
            'Uploaded file size exceeds the maximum limit of 10GB',
        },
      );
      throw new VideoFileTooLargeException();
    }

    const updateResult = await this.videoRepository.update(
      { id: video.id, status: VideoStatus.DRAFT },
      {
        status: VideoStatus.PROCESSING,
        upload_id: null,
        size_bytes: head.contentLength,
        processing_error: null,
      },
    );

    if (updateResult.affected === 0) {
      throw new VideoInvalidStatusException(
        'Upload completion is only allowed for draft videos',
      );
    }

    await this.videoProcessingProducer.enqueueProcessing({
      videoId: video.id,
      channelId: video.channel_id,
      storageKey: video.storage_key,
      mimeType: video.mime_type,
    });

    return {
      videoId: video.id,
      slug: video.slug,
      status: VideoStatus.PROCESSING,
      sizeBytes: head.contentLength,
    };
  }

  async abortUpload(userId: string, videoId: string): Promise<void> {
    const video = await this.findVideoForOwner(userId, videoId);
    if (video.status !== VideoStatus.DRAFT) {
      throw new VideoInvalidStatusException(
        'Only draft uploads can be aborted',
      );
    }

    if (video.upload_id) {
      await this.storageService.abortMultipartUpload(
        video.storage_key,
        video.upload_id,
      );
    }

    await this.videoRepository.delete({
      id: video.id,
      status: VideoStatus.DRAFT,
    });
  }

  async retryProcessing(
    userId: string,
    videoId: string,
  ): Promise<RetryProcessingResponseDto> {
    const video = await this.findVideoForOwner(userId, videoId);
    if (video.status !== VideoStatus.FAILED) {
      throw new VideoInvalidStatusException(
        'Processing retry is only allowed for failed videos',
      );
    }

    const updateResult = await this.videoRepository.update(
      { id: video.id, status: VideoStatus.FAILED },
      {
        status: VideoStatus.PROCESSING,
        processing_error: null,
      },
    );

    if (updateResult.affected === 0) {
      throw new VideoInvalidStatusException(
        'Processing retry is only allowed for failed videos',
      );
    }

    await this.videoProcessingProducer.enqueueProcessing({
      videoId: video.id,
      channelId: video.channel_id,
      storageKey: video.storage_key,
      mimeType: video.mime_type,
    });

    return {
      videoId: video.id,
      status: VideoStatus.PROCESSING,
    };
  }

  private async findVideoForOwner(
    userId: string,
    videoId: string,
  ): Promise<Video> {
    const video = await this.videoRepository.findOneBy({ id: videoId });
    if (!video) {
      throw new VideoNotFoundException();
    }

    const channel = await this.channelsService.findByUserId(userId);
    if (!channel || video.channel_id !== channel.id) {
      throw new VideoAccessDeniedException();
    }

    return video;
  }
}
