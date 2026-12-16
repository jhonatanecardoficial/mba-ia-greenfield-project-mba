import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { Readable } from 'node:stream';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { PartUrlDto } from './dto/part-url.dto';
import {
  CompleteUploadResponseDto,
  InitiateUploadResponseDto,
  PartUrlResponseDto,
  RetryProcessingResponseDto,
  VideoResponseDto,
} from './dto/video-response.dto';
import { VideosUploadService } from './videos-upload.service';
import { VideosService } from './videos.service';

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  constructor(
    private readonly videosUploadService: VideosUploadService,
    private readonly videosService: VideosService,
  ) {}

  @Post('uploads/initiate')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Initiate a direct-to-storage multipart video upload',
    description:
      'Pre-registers the video record in draft status and creates an S3 multipart upload session (up to 10GB).',
  })
  @ApiResponse({ status: 201, type: InitiateUploadResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorEnvelope })
  @ApiResponse({ status: 401, type: ApiErrorEnvelope })
  @ApiResponse({ status: 415, type: ApiErrorEnvelope })
  initiateUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ): Promise<InitiateUploadResponseDto> {
    return this.videosUploadService.initiateUpload(user.sub, dto);
  }

  @Post(':id/uploads/part-url')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Get a presigned PUT URL for an individual multipart chunk',
  })
  @ApiResponse({ status: 200, type: PartUrlResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorEnvelope })
  @ApiResponse({ status: 401, type: ApiErrorEnvelope })
  @ApiResponse({ status: 403, type: ApiErrorEnvelope })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  @ApiResponse({ status: 409, type: ApiErrorEnvelope })
  getPartUploadUrl(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PartUrlDto,
  ): Promise<PartUrlResponseDto> {
    return this.videosUploadService.getPartUploadUrl(user.sub, id, dto);
  }

  @Post(':id/uploads/complete')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Complete a multipart upload and enqueue background processing',
  })
  @ApiResponse({ status: 200, type: CompleteUploadResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorEnvelope })
  @ApiResponse({ status: 401, type: ApiErrorEnvelope })
  @ApiResponse({ status: 403, type: ApiErrorEnvelope })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  @ApiResponse({ status: 409, type: ApiErrorEnvelope })
  completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<CompleteUploadResponseDto> {
    return this.videosUploadService.completeUpload(user.sub, id, dto);
  }

  @Post(':id/uploads/abort')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Abort an active draft upload and clean up storage',
  })
  @ApiResponse({ status: 204, description: 'Upload aborted' })
  @ApiResponse({ status: 401, type: ApiErrorEnvelope })
  @ApiResponse({ status: 403, type: ApiErrorEnvelope })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  @ApiResponse({ status: 409, type: ApiErrorEnvelope })
  abortUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.videosUploadService.abortUpload(user.sub, id);
  }

  @Post(':id/retry-processing')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Retry background FFmpeg processing for a failed video',
  })
  @ApiResponse({ status: 202, type: RetryProcessingResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorEnvelope })
  @ApiResponse({ status: 403, type: ApiErrorEnvelope })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  @ApiResponse({ status: 409, type: ApiErrorEnvelope })
  retryProcessing(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<RetryProcessingResponseDto> {
    return this.videosUploadService.retryProcessing(user.sub, id);
  }

  // Declared before parameterized :slug route to avoid collision
  @Get('my')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'List all videos owned by the authenticated user channel',
  })
  @ApiResponse({ status: 200, type: [VideoResponseDto] })
  @ApiResponse({ status: 401, type: ApiErrorEnvelope })
  findMyVideos(@CurrentUser() user: JwtPayload): Promise<VideoResponseDto[]> {
    return this.videosService.findMyVideos(user.sub);
  }

  @Get(':id/status')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Inspect detailed processing status of an owned video',
  })
  @ApiResponse({ status: 200, type: VideoResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorEnvelope })
  @ApiResponse({ status: 403, type: ApiErrorEnvelope })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  findOwnerStatus(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<VideoResponseDto> {
    return this.videosService.findOwnerVideoStatus(user.sub, id);
  }

  @Public()
  @SkipThrottle()
  @Get(':slug')
  @ApiOperation({
    summary: 'Get public metadata and delivery URLs for a ready video by slug',
  })
  @ApiResponse({ status: 200, type: VideoResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  findPublicBySlug(@Param('slug') slug: string): Promise<VideoResponseDto> {
    return this.videosService.findPublicBySlug(slug);
  }

  @Public()
  @SkipThrottle()
  @Get(':slug/stream')
  @ApiOperation({
    summary: 'Stream a ready video with RFC 9110 HTTP Byte-Range support',
  })
  @ApiHeader({
    name: 'Range',
    required: false,
    description: 'Optional byte range (e.g. bytes=0-1048575)',
  })
  @ApiProduces('video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska')
  @ApiResponse({ status: 200, description: 'Full video stream' })
  @ApiResponse({ status: 206, description: 'Partial byte-range stream' })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  @ApiResponse({ status: 416, type: ApiErrorEnvelope })
  async streamVideo(
    @Param('slug') slug: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const payload = await this.videosService.openVideoStream(slug, rangeHeader);

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', payload.contentType);

    if (payload.range) {
      const chunkLength = payload.range.end - payload.range.start + 1;
      res.status(HttpStatus.PARTIAL_CONTENT);
      res.setHeader(
        'Content-Range',
        `bytes ${payload.range.start}-${payload.range.end}/${payload.totalSize}`,
      );
      res.setHeader('Content-Length', String(chunkLength));
    } else {
      res.status(HttpStatus.OK);
      res.setHeader('Content-Length', String(payload.totalSize));
    }

    this.pipeStorageStream(payload.stream, res);
  }

  @Public()
  @SkipThrottle()
  @Get(':slug/download')
  @ApiOperation({
    summary: 'Download a ready video file as an attachment',
  })
  @ApiProduces('application/octet-stream')
  @ApiResponse({ status: 200, description: 'Video binary download' })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  async downloadVideo(
    @Param('slug') slug: string,
    @Res() res: Response,
  ): Promise<void> {
    const payload = await this.videosService.openVideoDownload(slug);

    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', payload.contentType);
    res.setHeader('Content-Length', String(payload.totalSize));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${payload.filename}"`,
    );

    this.pipeStorageStream(payload.stream, res);
  }

  @Public()
  @SkipThrottle()
  @Get(':slug/thumbnail')
  @ApiOperation({
    summary: 'Retrieve generated JPEG thumbnail for a ready video',
  })
  @ApiProduces('image/jpeg')
  @ApiResponse({ status: 200, description: 'JPEG thumbnail image' })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  async getThumbnail(
    @Param('slug') slug: string,
    @Res() res: Response,
  ): Promise<void> {
    const payload = await this.videosService.openThumbnailStream(slug);

    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    if (payload.contentLength !== undefined) {
      res.setHeader('Content-Length', String(payload.contentLength));
    }

    this.pipeStorageStream(payload.stream, res);
  }

  private pipeStorageStream(stream: Readable, res: Response): void {
    res.on('close', () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    });
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(HttpStatus.BAD_GATEWAY).end();
      } else {
        res.end();
      }
    });
    stream.pipe(res);
  }
}
