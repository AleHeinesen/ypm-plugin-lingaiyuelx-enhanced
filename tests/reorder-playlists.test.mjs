import assert from "node:assert/strict";
import test from "node:test";

import { playlist as qqPlaylistModel } from "../providers/qq/models.js";

test("QQ playlists declare canReorder: false so host hides unsupported cloud reorder UI", () => {
  const created = qqPlaylistModel({ tid: 1001, dirid: 3, dirName: "My QQ List", song_cnt: 12 }, { mine: true });
  const collected = qqPlaylistModel({ dissid: 2002, dissname: "Saved QQ List", song_cnt: 20 }, { mine: false, saved: true });
  assert.equal(created.canReorder, false);
  assert.equal(collected.canReorder, false);
});
