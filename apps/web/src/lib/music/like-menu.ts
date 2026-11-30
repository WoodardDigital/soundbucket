/**
 * The like entries every track menu and the album/selection menus share (Phase 8b.1), so the label,
 * icon and position stay the same everywhere. Read inside a `$derived` so the label follows the store.
 */
import { toast } from "../ui/toast.svelte";
import { likes } from "./likes.svelte";

export interface LikeMenuItem {
  label: string;
  icon: string;
  disabled: boolean;
  onselect: () => void;
}

/** "Like" / "Remove from Liked Songs" for one track. Place it right after "Add to playlist". */
export function likeMenuItem(trackId: string): LikeMenuItem {
  const liked = likes.has(trackId);
  return {
    label: liked ? "Remove from Liked Songs" : "Like",
    icon: liked ? "heart-filled" : "heart",
    disabled: !likes.canEdit,
    onselect: () => void likes.toggle(trackId),
  };
}

/** True when every id is already liked (and there is at least one). */
export function allLiked(trackIds: string[]): boolean {
  return trackIds.length > 0 && trackIds.every((id) => likes.has(id));
}

/** "Like all", or "Remove all from Liked Songs" when every track is already liked. */
export function likeAllMenuItem(trackIds: string[]): LikeMenuItem {
  const all = allLiked(trackIds);
  return {
    label: all ? "Remove all from Liked Songs" : "Like all",
    icon: all ? "heart-filled" : "heart",
    disabled: !likes.canEdit || trackIds.length === 0,
    onselect: () => void likeAll(trackIds),
  };
}

/** Like every id (or unlike them when all are liked) and say what happened. */
export async function likeAll(trackIds: string[]): Promise<void> {
  const liked = !allLiked(trackIds);
  const r = await likes.setMany(trackIds, liked);
  if (!r) return;
  const n = r.changed;
  const word = n === 1 ? "song" : "songs";
  toast.show(
    liked
      ? n === 0
        ? "Already in Liked Songs"
        : `Liked ${n} ${word}`
      : `Removed ${n} ${word} from Liked Songs`,
  );
}
