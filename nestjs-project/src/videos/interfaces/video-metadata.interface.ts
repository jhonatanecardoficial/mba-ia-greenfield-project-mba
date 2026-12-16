export interface VideoMetadata {
  width: number;
  height: number;
  videoCodec: string;
  audioCodec: string | null;
  fps: number | null;
  bitrate: number | null;
  formatName: string;
  hasAudio: boolean;
}
