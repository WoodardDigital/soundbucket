import { youtubeApi } from "./api";

/** Whether YouTube sources are on for this server (`GET /api/youtube/config`). Off until proven on. */
class YoutubeConfigStore {
  enabled = $state(false);
  loaded = $state(false);

  async load(): Promise<void> {
    try {
      this.enabled = (await youtubeApi.config()).enabled === true;
    } catch {
      // an older server has no route; the option simply stays hidden
      this.enabled = false;
    }
    this.loaded = true;
  }
}

export const youtubeConfig = new YoutubeConfigStore();
