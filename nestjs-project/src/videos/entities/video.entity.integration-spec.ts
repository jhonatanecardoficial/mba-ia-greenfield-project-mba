import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { User } from '../../users/entities/user.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { Video } from './video.entity';
import { VideoStatus } from '../enums/video-status.enum';

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let userRepo: Repository<User>;
  let channelRepo: Repository<Channel>;
  let videoRepo: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource([User, Channel, Video], {
      synchronize: false,
    });
    await dataSource.initialize();
    userRepo = dataSource.getRepository(User);
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = dataSource.getRepository(Video);
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  async function createOwnerChannel(suffix = '1'): Promise<Channel> {
    const user = await userRepo.save(
      userRepo.create({
        email: `owner${suffix}@example.com`,
        password: 'hashed-password',
        is_confirmed: true,
      }),
    );
    return channelRepo.save(
      channelRepo.create({
        name: `Channel ${suffix}`,
        nickname: `channel_${suffix}`,
        user_id: user.id,
      }),
    );
  }

  it('persists video with draft default status, 64-bit size, and JSONB metadata', async () => {
    const channel = await createOwnerChannel('a');
    const saved = await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        slug: 'AbcDef12345',
        title: 'Sample Video',
        description: null,
        storage_key: `videos/${channel.id}/vid-1/source.mp4`,
        mime_type: 'video/mp4',
        size_bytes: 5_368_709_120, // 5 GiB (> 32-bit integer)
        metadata: {
          width: 1920,
          height: 1080,
          videoCodec: 'h264',
          audioCodec: 'aac',
          fps: 30,
          bitrate: 2500000,
          formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
          hasAudio: true,
        },
      }),
    );

    const fetched = await videoRepo.findOneByOrFail({ id: saved.id });
    expect(fetched.status).toBe(VideoStatus.DRAFT);
    expect(fetched.size_bytes).toBe(5_368_709_120);
    expect(fetched.metadata?.width).toBe(1920);
    expect(fetched.created_at).toBeInstanceOf(Date);
  });

  it('enforces unique slug and unique storage_key constraints', async () => {
    const channel = await createOwnerChannel('b');
    await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        slug: 'UniqueSlug1',
        title: 'First',
        storage_key: 'videos/b/1/source.mp4',
        mime_type: 'video/mp4',
      }),
    );

    await expect(
      videoRepo.save(
        videoRepo.create({
          channel_id: channel.id,
          slug: 'UniqueSlug1',
          title: 'Dup Slug',
          storage_key: 'videos/b/2/source.mp4',
          mime_type: 'video/mp4',
        }),
      ),
    ).rejects.toThrow(QueryFailedError);

    await expect(
      videoRepo.save(
        videoRepo.create({
          channel_id: channel.id,
          slug: 'UniqueSlug2',
          title: 'Dup Key',
          storage_key: 'videos/b/1/source.mp4',
          mime_type: 'video/mp4',
        }),
      ),
    ).rejects.toThrow(QueryFailedError);
  });

  it('cascades deletion when owning channel is deleted', async () => {
    const channel = await createOwnerChannel('c');
    const video = await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        slug: 'Cascade1234',
        title: 'Cascade Check',
        storage_key: 'videos/c/1/source.mp4',
        mime_type: 'video/mp4',
      }),
    );

    await channelRepo.delete({ id: channel.id });
    const found = await videoRepo.findOneBy({ id: video.id });
    expect(found).toBeNull();
  });
});
