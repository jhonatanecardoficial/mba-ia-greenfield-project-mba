import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Job, UnrecoverableError } from 'bullmq';
import { Repository } from 'typeorm';
import { VideoNotFoundException } from '../../common/exceptions/domain.exception';
import { StorageService } from '../../storage/storage.service';
import { Video } from '../entities/video.entity';
import { VideoStatus } from '../enums/video-status.enum';
import { FfmpegService, InvalidVideoMediaError } from './ffmpeg.service';
import {
  VIDEO_PROCESSING_QUEUE,
  type VideoProcessingJobData,
} from './video-processing.constants';

@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 2 })
export class VideoProcessingProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly ffmpegService: FfmpegService,
  ) {
    super();
  }

  async process(job: Job<VideoProcessingJobData>): Promise<void> {
    const { videoId } = job.data;
    const video = await this.videoRepository.findOneBy({ id: videoId });

    if (!video || video.status !== VideoStatus.PROCESSING) {
      this.logger.debug(
        `Skipping job for video ${videoId} (status: ${video?.status ?? 'missing'})`,
      );
      return;
    }

    const internalUrl = await this.storageService.getPresignedInternalGetUrl(
      video.storage_key,
    );

    let durationSeconds: number;
    let metadata: NonNullable<Video['metadata']>;
    let thumbnailBuffer: Buffer;

    try {
      const extracted = await this.ffmpegService.extractMetadata(internalUrl);
      durationSeconds = extracted.durationSeconds;
      metadata = extracted.metadata;
      thumbnailBuffer = await this.ffmpegService.generateThumbnail(
        internalUrl,
        durationSeconds,
      );
    } catch (err) {
      if (
        err instanceof InvalidVideoMediaError ||
        err instanceof VideoNotFoundException
      ) {
        throw new UnrecoverableError(err.message);
      }
      throw err;
    }

    const thumbnailKey = `thumbnails/${video.channel_id}/${video.id}/thumb.jpg`;
    await this.storageService.putObjectBuffer(
      thumbnailKey,
      thumbnailBuffer,
      'image/jpeg',
    );

    await this.videoRepository.update(
      { id: video.id, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.READY,
        duration_seconds: durationSeconds,
        metadata,
        thumbnail_key: thumbnailKey,
        processing_error: null,
      },
    );
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<VideoProcessingJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) return;

    const isUnrecoverable = error instanceof UnrecoverableError;
    const maxAttempts = job.opts.attempts ?? 1;

    if (isUnrecoverable || job.attemptsMade >= maxAttempts) {
      await this.videoRepository.update(
        { id: job.data.videoId, status: VideoStatus.PROCESSING },
        {
          status: VideoStatus.FAILED,
          processing_error: error.message.slice(0, 1000),
        },
      );
    }
  }
}
