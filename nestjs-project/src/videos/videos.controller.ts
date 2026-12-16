import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { PartUrlDto } from './dto/part-url.dto';
import {
  CompleteUploadResponseDto,
  InitiateUploadResponseDto,
  PartUrlResponseDto,
  RetryProcessingResponseDto,
} from './dto/video-response.dto';
import { VideosUploadService } from './videos-upload.service';

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosUploadService: VideosUploadService) {}

  @Post('uploads/initiate')
  @ApiBearerAuth()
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
  @ApiBearerAuth()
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
  @ApiBearerAuth()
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
  @ApiBearerAuth()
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
  @ApiBearerAuth()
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
}
