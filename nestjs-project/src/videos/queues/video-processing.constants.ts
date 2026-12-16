export const VIDEO_PROCESSING_QUEUE = 'video-processing';
export const VIDEO_PROCESSING_JOB_NAME = 'process-video';

export interface VideoProcessingJobData {
  videoId: string;
  channelId: string;
  storageKey: string;
  mimeType: string;
}
