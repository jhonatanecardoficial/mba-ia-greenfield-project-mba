import { Job, UnrecoverableError } from 'bullmq';
import { Repository } from 'typeorm';
import { StorageService } from '../../storage/storage.service';
import { Video } from '../entities/video.entity';
import { VideoStatus } from '../enums/video-status.enum';
import { FfmpegService, InvalidVideoMediaError } from './ffmpeg.service';
import { VideoProcessingJobData } from './video-processing.constants';
import { VideoProcessingProcessor } from './video-processing.processor';

describe('VideoProcessingProcessor (unit)', () => {
  let processor: VideoProcessingProcessor;
  let videoRepository: jest.Mocked<Repository<Video>>;
  let storageService: jest.Mocked<StorageService>;
  let ffmpegService: jest.Mocked<FfmpegService>;

  beforeEach(() => {
    videoRepository = {
      findOneBy: jest.fn(),
      update: jest.fn(),
    } as unknown as jest.Mocked<Repository<Video>>;

    storageService = {
      getPresignedInternalGetUrl: jest.fn(),
      putObjectBuffer: jest.fn(),
    } as unknown as jest.Mocked<StorageService>;

    ffmpegService = {
      extractMetadata: jest.fn(),
      generateThumbnail: jest.fn(),
    } as unknown as jest.Mocked<FfmpegService>;

    processor = new VideoProcessingProcessor(
      videoRepository,
      storageService,
      ffmpegService,
    );
  });

  function makeJob(
    overrides: Partial<Job<VideoProcessingJobData>> = {},
  ): Job<VideoProcessingJobData> {
    return {
      data: {
        videoId: 'vid-1',
        channelId: 'ch-1',
        storageKey: 'videos/ch-1/vid-1/source.mp4',
        mimeType: 'video/mp4',
      },
      attemptsMade: 1,
      opts: { attempts: 3 },
      ...overrides,
    } as unknown as Job<VideoProcessingJobData>;
  }

  it('skips idempotently when video is missing or not in processing status', async () => {
    videoRepository.findOneBy.mockResolvedValueOnce({
      id: 'vid-1',
      status: VideoStatus.READY,
    } as Video);

    await processor.process(makeJob());

    expect(storageService.getPresignedInternalGetUrl).not.toHaveBeenCalled();
    expect(videoRepository.update).not.toHaveBeenCalled();
  });

  it('extracts metadata, uploads thumbnail, and marks video ready', async () => {
    videoRepository.findOneBy.mockResolvedValueOnce({
      id: 'vid-1',
      channel_id: 'ch-1',
      storage_key: 'videos/ch-1/vid-1/source.mp4',
      status: VideoStatus.PROCESSING,
    } as Video);

    storageService.getPresignedInternalGetUrl.mockResolvedValueOnce(
      'http://minio:9000/signed',
    );
    ffmpegService.extractMetadata.mockResolvedValueOnce({
      durationSeconds: 5.5,
      metadata: {
        width: 640,
        height: 360,
        videoCodec: 'h264',
        audioCodec: 'aac',
        fps: 30,
        bitrate: 500000,
        formatName: 'mp4',
        hasAudio: true,
      },
    });
    const thumbBuf = Buffer.from([0xff, 0xd8, 0xff]);
    ffmpegService.generateThumbnail.mockResolvedValueOnce(thumbBuf);

    await processor.process(makeJob());

    expect(storageService.putObjectBuffer).toHaveBeenCalledWith(
      'thumbnails/ch-1/vid-1/thumb.jpg',
      thumbBuf,
      'image/jpeg',
    );
    expect(videoRepository.update).toHaveBeenCalledWith(
      { id: 'vid-1', status: VideoStatus.PROCESSING },
      expect.objectContaining({
        status: VideoStatus.READY,
        duration_seconds: 5.5,
        thumbnail_key: 'thumbnails/ch-1/vid-1/thumb.jpg',
        processing_error: null,
      }),
    );
  });

  it('wraps InvalidVideoMediaError as UnrecoverableError', async () => {
    videoRepository.findOneBy.mockResolvedValueOnce({
      id: 'vid-1',
      channel_id: 'ch-1',
      storage_key: 'videos/ch-1/vid-1/source.mp4',
      status: VideoStatus.PROCESSING,
    } as Video);
    storageService.getPresignedInternalGetUrl.mockResolvedValueOnce(
      'http://minio:9000/signed',
    );
    ffmpegService.extractMetadata.mockRejectedValueOnce(
      new InvalidVideoMediaError('Corrupt media stream'),
    );

    await expect(processor.process(makeJob())).rejects.toThrow(
      UnrecoverableError,
    );
  });

  it('marks video failed on UnrecoverableError or final exhausted attempt', async () => {
    await processor.onFailed(
      makeJob({ attemptsMade: 1 }),
      new UnrecoverableError('Invalid media'),
    );

    expect(videoRepository.update).toHaveBeenCalledWith(
      { id: 'vid-1', status: VideoStatus.PROCESSING },
      { status: VideoStatus.FAILED, processing_error: 'Invalid media' },
    );

    videoRepository.update.mockClear();

    await processor.onFailed(
      makeJob({ attemptsMade: 1 }),
      new Error('Transient timeout'),
    );
    expect(videoRepository.update).not.toHaveBeenCalled();

    await processor.onFailed(
      makeJob({ attemptsMade: 3 }),
      new Error('Transient timeout'),
    );
    expect(videoRepository.update).toHaveBeenCalledWith(
      { id: 'vid-1', status: VideoStatus.PROCESSING },
      { status: VideoStatus.FAILED, processing_error: 'Transient timeout' },
    );
  });
});
