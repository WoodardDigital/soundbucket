import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  HomeResponse,
  ItemDetail,
  SermonDetail,
  SermonProgress,
  SermonsResponse,
  StreamResponse,
} from "@soundbucket/api";
import { describe, expect, it } from "vitest";
import { cardHref, cardPin } from "./home/layout";
import { itemAsSermon, sermonAsItem } from "./sermons";

/**
 * Pre-ship review: the web types against what the server really sends. The JSON is verbatim server
 * output written by apps/server/test/unit/sermons-review.test.ts (SB_SERMON_CAPTURE_DIR), kept once
 * next to the Android contract test that reads the same files.
 */
// vitest runs from apps/web.
const dir = resolve(process.cwd(), "../android/core/data/src/test/resources/sermons-contract");
const fixture = (name: string): unknown => JSON.parse(readFileSync(`${dir}/${name}.json`, "utf8"));

describe("sermons contract (real server responses)", () => {
  // zod drops keys a schema does not name, so equality means every field the server sent is typed.
  it("the list, detail and played answers parse without losing a field", () => {
    for (const name of ["sermons-list", "sermons-list-progress", "sermons-list-filtered"]) {
      expect(SermonsResponse.parse(fixture(name)), name).toEqual(fixture(name));
    }
    expect(SermonDetail.parse(fixture("sermon-detail"))).toEqual(fixture("sermon-detail"));
    expect(SermonProgress.parse(fixture("sermon-played"))).toEqual(fixture("sermon-played"));
    expect(SermonProgress.parse(fixture("sermon-unplayed"))).toEqual(fixture("sermon-unplayed"));
    expect(StreamResponse.parse(fixture("sermon-stream"))).toEqual(fixture("sermon-stream"));
  });

  it("Home parses the sermon as a sermon card in Continue Listening and in a customized row", () => {
    for (const name of ["home-default", "home-custom"]) {
      const raw = fixture(name) as {
        continueListening: { kind: string; id: string }[];
        rows: { id: string; kind: string; items: { type: string; id: string }[] }[];
      };
      const home = HomeResponse.parse(raw);
      const sent = raw.continueListening.find((c) => c.kind === "sermon");
      const got = home.continueListening.find((c) => c.kind === "sermon");
      expect(got, name).toEqual(sent);
      const card = home.rows
        ?.find((r) => r.kind === "continue")
        ?.items.find((c) => c.type === "sermon");
      expect(card?.id).toBe(sent?.id);
      if (!card) throw new Error("no sermon card");
      expect(cardHref(card)).toBe(`/sermons/${sent?.id}`);
      // A sermon card offers no pin (there is no sermon pin type).
      expect(cardPin(card)).toBeNull();
      // Every card the server put in a row survives parsing.
      expect(home.rows?.map((r) => r.items.length)).toEqual(raw.rows.map((r) => r.items.length));
    }
  });

  it("a real sermon detail becomes a valid book-shaped item for the player and back", () => {
    const d = SermonDetail.parse(fixture("sermon-detail"));
    const item = sermonAsItem(d);
    expect(ItemDetail.parse(item)).toEqual(item);
    expect(item.files).toEqual(d.files);
    expect(item.authors).toEqual([d.preacher]);
    expect(item.progress).toEqual({
      positionMs: 123_000,
      durationMs: 600_000,
      isFinished: false,
      updatedAt: d.progress?.updatedAt,
    });
    const back = itemAsSermon(item);
    expect(SermonDetail.parse(back)).toEqual(back);
    expect(back).toMatchObject({ id: d.id, title: d.title, preacher: d.preacher, files: d.files });
  });
});
