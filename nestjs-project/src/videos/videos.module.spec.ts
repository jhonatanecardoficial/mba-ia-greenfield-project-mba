import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { createTestDataSource } from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video } from './entities/video.entity';
import { VideosController } from './videos.controller';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('VideosModule', () => {
  it('compiles cleanly with StorageModule, ChannelsModule, TypeORM, and BullMQ queue', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, queueConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        BullModule.forRootAsync({
          imports: [ConfigModule],
          inject: [queueConfig.KEY],
          useFactory: (qConfig: ConfigType<typeof queueConfig>) => ({
            connection: {
              host: qConfig.redisHost,
              port: qConfig.redisPort,
              password: qConfig.redisPassword,
              maxRetriesPerRequest: null,
            },
          }),
        }),
        VideosModule,
      ],
    }).compile();

    expect(moduleRef.get(VideosController)).toBeDefined();
    expect(moduleRef.get(VideosService)).toBeDefined();
    await moduleRef.close();
  }, 30000);
});
