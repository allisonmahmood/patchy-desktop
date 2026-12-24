import { AudioPlayer, type AudioPlayerStatus } from "app-patchydesktopuikit";

export type { AudioPlayerStatus };

export function createAudioPlayer(): AudioPlayer {
  return new AudioPlayer();
}
