import { Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import {
  VideoAccessDeniedException,
  VideoFileTooLargeException,
  VideoInvalidStatusException,
  VideoNotFoundException,
  VideoUnsupportedMediaTypeException,
} from '../common/exceptions/domain.exception';
import { StorageService } from '../storage/storage.service';
import { Video } from './entities/video.entity';
import { VideoStatus } from './enums/video-status.enum';
import { VideoProcessingProducer } from './queues/video-processing.producer';
import { VideosUploadService } from './videos-upload.service';

describe('VideosUploadService (unit)', () => {
  let service: VideosUploadService;
  let videoRepository: jest.Mocked<Repository<Video>>;
  let channelsService: jest.Mocked<ChannelsService>;
  let storageService: jest.Mocked<StorageService>;
  let producer: jest.Mocked<VideoProcessingProducer>;

  const storageCfg = {
    endpoint: 'http://minio:9000',
    publicEndpoint: 'http://localhost:9000',
    region: 'us-east-1',
    accessKeyId: 'k',
    secretAccessKey: 's',
    bucket: 'streamtube-videos',
    presignedUrlExpiresSeconds: 3600,
    maxFileSizeBytes: 10_737_418_240,
    uploadPartSizeBytes: 10_485_760,
    streamChunkBytes: 2_097_152,
  };

  beforeEach(() => {
    videoRepository = {
      exists: jest.fn(),
      create: jest.fn((v) => v as Video),
      save: jest.fn((v) => Promise.resolve(v as Video)),
      findOneBy: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as unknown as jest.Mocked<Repository<Video>>;

    channelsService = {
      findByUserId: jest.fn(),
    } as unknown as jest.Mocked<ChannelsService>;

    storageService = {
      createMultipartUpload: jest.fn(),
      abortMultipartUpload: jest.fn(),
      getPresignedUploadPartUrl: jest.fn(),
      completeMultipartUpload: jest.fn(),
      headObject: jest.fn(),
      deleteObject: jest.fn(),
    } as unknown as jest.Mocked<StorageService>;

    producer = {
      enqueueProcessing: jest.fn(),
    } as unknown as jest.Mocked<VideoProcessingProducer>;

    service = new VideosUploadService(
      videoRepository,
      channelsService,
      storageService,
      producer,
      storageCfg,
    );
  });

  it('rejects unsupported MIME types with VideoUnsupportedMediaTypeException', async () => {
    await expect(
      service.initiateUpload('u-1', {
        title: 'Bad',
        filename: 'bad.exe',
        mimeType: 'application/octet-stream',
        fileSizeBytes: 1024,
      }),
    ).rejects.toThrow(VideoUnsupportedMediaTypeException);
  });

  it('rejects files larger than 10 GiB with VideoFileTooLargeException', async () => {
    await expect(
      service.initiateUpload('u-1', {
        title: 'Huge',
        filename: 'huge.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: 10_737_418_241,
      }),
    ).rejects.toThrow(VideoFileTooLargeException);
  });

  it('pre-registers a draft video and calculates multipart totalParts', async () => {
    channelsService.findByUserId.mockResolvedValueOnce({
      id: 'ch-1',
      user_id: 'u-1',
    } as any);
    storageService.createMultipartUpload.mockResolvedValueOnce('up-123');
    videoRepository.exists.mockResolvedValueOnce(false);

    const res = await service.initiateUpload('u-1', {
      title: 'My 10GB Video',
      filename: 'movie.mp4',
      mimeType: 'video/mp4',
      fileSizeBytes: 10_737_418_240,
    });

    expect(res.status).toBe(VideoStatus.DRAFT);
    expect(res.uploadId).toBe('up-123');
    expect(res.totalParts).toBe(1024);
    expect(res.slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
  });

  it('aborts MinIO upload session if persisting the draft fails', async () => {
    channelsService.findByUserId.mockResolvedValueOnce({
      id: 'ch-1',
      user_id: 'u-1',
    } as any);
    storageService.createMultipartUpload.mockResolvedValueOnce('up-fail');
    storageService.abortMultipartUpload.mockResolvedValueOnce(undefined);
    videoRepository.exists.mockResolvedValueOnce(false);
    videoRepository.save.mockRejectedValueOnce(new Error('DB down'));

    await expect(
      service.initiateUpload('u-1', {
        title: 'Fail Save',
        filename: 'video.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: 2048,
      }),
    ).rejects.toThrow('DB down');

    expect(storageService.abortMultipartUpload).toHaveBeenCalledWith(
      expect.stringContaining('videos/ch-1/'),
      'up-fail',
    );
  });

  it('enforces ownership and draft status on part-url and completeUpload', async () => {
    videoRepository.findOneBy.mockResolvedValueOnce(null);
    await expect(
      service.getPartUploadUrl('u-1', 'v-1', { partNumber: 1 }),
    ).rejects.toThrow(VideoNotFoundException);

    videoRepository.findOneBy.mockResolvedValueOnce({
      id: 'v-1',
      channel_id: 'ch-owner',
      status: VideoStatus.DRAFT,
    } as Video);
    channelsService.findByUserId.mockResolvedValueOnce({
      id: 'ch-other',
    } as any);
    await expect(
      service.getPartUploadUrl('u-2', 'v-1', { partNumber: 1 }),
    ).rejects.toThrow(VideoAccessDeniedException);

    videoRepository.findOneBy.mockResolvedValueOnce({
      id: 'v-1',
      channel_id: 'ch-owner',
      status: VideoStatus.READY,
      upload_id: null,
    } as Video);
    channelsService.findByUserId.mockResolvedValueOnce({
      id: 'ch-owner',
    } as any);
    await expect(
      service.completeUpload('u-1', 'v-1', {
        parts: [{ partNumber: 1, eTag: '"e"' }],
      }),
    ).rejects.toThrow(VideoInvalidStatusException);
  });

  it('deletes spoofed oversized object and rejects completeUpload when headObject exceeds limit', async () => {
    videoRepository.findOneBy.mockResolvedValueOnce({
      id: 'v-1',
      channel_id: 'ch-1',
      slug: 'Slug1234567',
      status: VideoStatus.DRAFT,
      upload_id: 'up-1',
      storage_key: 'videos/ch-1/v-1/source.mp4',
      mime_type: 'video/mp4',
    } as Video);
    channelsService.findByUserId.mockResolvedValueOnce({ id: 'ch-1' } as any);
    storageService.headObject.mockResolvedValueOnce({
      contentLength: 10_737_418_241,
    });
    storageService.deleteObject.mockResolvedValueOnce(undefined);

    await expect(
      service.completeUpload('u-1', 'v-1', {
        parts: [{ partNumber: 1, eTag: '"e"' }],
      }),
    ).rejects.toThrow(VideoFileTooLargeException);

    expect(storageService.deleteObject).toHaveBeenCalledWith(
      'videos/ch-1/v-1/source.mp4',
    );
    expect(videoRepository.update).toHaveBeenCalledWith(
      { id: 'v-1', status: VideoStatus.DRAFT },
      expect.objectContaining({
        status: VideoStatus.FAILED,
        upload_id: null,
      }),
    );
    expect(producer.enqueueProcessing).not.toHaveBeenCalled();
  });
});
