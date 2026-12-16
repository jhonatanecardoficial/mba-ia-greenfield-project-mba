import { Readable } from 'node:stream';
import { Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import {
  VideoAccessDeniedException,
  VideoNotFoundException,
  VideoThumbnailNotFoundException,
} from '../common/exceptions/domain.exception';
import { StorageService } from '../storage/storage.service';
import { Video } from './entities/video.entity';
import { VideoStatus } from './enums/video-status.enum';
import { VideosService } from './videos.service';

describe('VideosService (unit)', () => {
  let service: VideosService;
  let videoRepository: jest.Mocked<Repository<Video>>;
  let channelsService: jest.Mocked<ChannelsService>;
  let storageService: jest.Mocked<StorageService>;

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
      find: jest.fn(),
      findOne: jest.fn(),
      findOneBy: jest.fn(),
    } as unknown as jest.Mocked<Repository<Video>>;

    channelsService = {
      findByUserId: jest.fn(),
    } as unknown as jest.Mocked<ChannelsService>;

    storageService = {
      getObjectStream: jest.fn(),
    } as unknown as jest.Mocked<StorageService>;

    service = new VideosService(
      videoRepository,
      channelsService,
      storageService,
      storageCfg,
    );
  });

  it('hides non-ready videos on public slug lookup', async () => {
    videoRepository.findOne.mockResolvedValueOnce(null);

    await expect(service.findPublicBySlug('DraftSlug12')).rejects.toThrow(
      VideoNotFoundException,
    );
    expect(videoRepository.findOne).toHaveBeenCalledWith({
      where: { slug: 'DraftSlug12', status: VideoStatus.READY },
      relations: ['channel'],
    });
  });

  it('enforces ownership on findOwnerVideoStatus', async () => {
    videoRepository.findOneBy.mockResolvedValueOnce({
      id: 'v-1',
      channel_id: 'ch-1',
    } as Video);
    channelsService.findByUserId.mockResolvedValueOnce({
      id: 'ch-other',
    } as any);

    await expect(
      service.findOwnerVideoStatus('u-other', 'v-1'),
    ).rejects.toThrow(VideoAccessDeniedException);
  });

  it('opens range stream, attachment download, and throws when thumbnail missing', async () => {
    const stream = Readable.from(['bytes']);
    videoRepository.findOne.mockResolvedValue({
      id: 'v-1',
      slug: 'ReadySlug11',
      status: VideoStatus.READY,
      storage_key: 'videos/ch-1/v-1/source.mp4',
      thumbnail_key: null,
      mime_type: 'video/mp4',
      size_bytes: 1024,
    } as Video);
    storageService.getObjectStream.mockResolvedValue({
      stream,
      contentLength: 512,
    });

    const partial = await service.openVideoStream('ReadySlug11', 'bytes=0-511');
    expect(partial.range).toEqual({ start: 0, end: 511 });
    expect(partial.totalSize).toBe(1024);

    const download = await service.openVideoDownload('ReadySlug11');
    expect(download.filename).toBe('ReadySlug11.mp4');

    await expect(service.openThumbnailStream('ReadySlug11')).rejects.toThrow(
      VideoThumbnailNotFoundException,
    );
  });
});
