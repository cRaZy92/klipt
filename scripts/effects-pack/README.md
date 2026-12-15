# Effects pack

Builds `effects-pack.zip`, the meme effects pack an admin uploads in Admin → Effects (in the app)
or on the website's admin page.

```sh
node scripts/effects-pack/build.mjs [effects-src] [effects-pack.zip]
```

**The effects are copyrighted. `effects-src/` and `effects-pack.zip` are git-ignored: never commit
them, and keep them out of releases and CI.** They live only on the owner's server.

`effects-src/` holds the source files and `effects.config.json` (start from
`example.config.json`). The config has `loudness` (LUFS for every sound, default -16) and one entry
per effect:

| Field | Meaning |
| --- | --- |
| `id` | Stable slug (`a-z`, `0-9`, `-`). Clips store it, so don't rename it. |
| `name` | Shown in the picker. |
| `clip` | `play` (the clip keeps going), `freeze` (it stops on its frame), `replace` (the effect's video plays instead). |
| `source` | The source file in `effects-src/`. |
| `start`, `end` | Trim in seconds (optional). |
| `overlay` | `play`/`freeze`: `true` keys out pure green; or `{ color, similarity, blend }`; `{ key: false }` keeps the picture as it is; `false`/missing = no overlay. |
| `sound` | `false` leaves out the source's sound. `soundSource` takes it from another file. |
| `tint` | `sepia` (freeze only). |
| `durationMs` | Set length (needed for a freeze with no overlay or sound). |
| `thumb`, `thumbAt` | Picker image file, or the second of the source to take it from. |

Needs ffmpeg and ffprobe with libvpx (VP9 with alpha) and libwebp. The pack can be at most 1 GiB.
