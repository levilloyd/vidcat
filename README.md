# vidcat — home video archive manager

Scan a folder of home videos into a catalog, remove duplicate files, fix uninformative file names,
tag videos, and browse everything in a local web UI.

## Setup

```sh
brew install ffmpeg uv          # ffmpeg/ffprobe read metadata and make thumbnails
uv sync                         # creates .venv and installs dependencies
uv run vidcat --help
```

Optional, for AI-suggested names: [Ollama](https://ollama.com) running with a vision-capable model
(default `gemma4:e4b`; override with `--model` or `VIDCAT_VISION_MODEL`).

The catalog lives in `~/.vidcat/catalog.db` (thumbnails alongside it). Use `--db PATH` or `VIDCAT_DB` to change it.
Your video files are never modified except by the rename and remove actions you confirm.

## Usage

```sh
vidcat scan ~/Movies /Volumes/Archive/Videos   # add new/changed files; re-runs skip unchanged ones
vidcat dupes [--dry-run]                       # interactively pick the one copy to keep; the rest are removed (Trash, or see below)
vidcat names [--ai]                            # find poorly named videos and rename them with suggestions
vidcat names --ai --accept-all                 # ...or accept every suggestion without asking (see below)
vidcat undo-rename [--count N]                 # revert the most recent rename (or the last N)
vidcat transcode [--dry-run]                   # convert old .mpg/.wmv/.avi/.mov/.m4v/.3gp files (and old-codec .mp4s) to MP4 (H.264 + AAC)
vidcat tag add 12 family "2019 trip"           # tag by id (see `vidcat ls`), path, or file name
vidcat tag remove 12 family
vidcat tag list                                # all tags with counts
vidcat places [--dry-run]                      # look up place names for every filming spot ahead of time
vidcat archive add ~/Movies/GoPro              # keep a folder as is: hide its copies, never remove from it (also: remove, list)
vidcat ls beach --tag family --bad-names       # search the catalog from the terminal
vidcat serve --open                            # web UI at http://127.0.0.1:8000
```

### Duplicates
Files are grouped by size, then a quick fingerprint (first/middle/last MiB), then a full SHA-256, so only
byte-identical files are ever offered. For each set you choose which copy to keep (the best-named, earliest
copy is pre-selected — press Enter to accept). The others are moved to the macOS Trash, and their tags are
merged onto the copy you kept. Hard links to the same file are not treated as duplicates.
See "Volumes without a Trash" below for network shares.

### Names
A name is flagged as not useful when it's a camera default (`IMG_1234`, `MVI_0042`, `PXL_2023…`), a bare date
or number, a UUID/hash, or generic words like "Video" or "Untitled". Suggestions look like
`2019-07-04 Lake Trip - Kids Building Sandcastles`, built from the capture date, a meaningful parent folder,
and (with `--ai`) a short description from sampled video frames. Folders that say nothing ("Home Videos",
"Movies", year and camera-card folders, drive or share names) are skipped in favor of a meaningful one further up, if any. Frames are sent only to your local Ollama.
At each prompt you can accept, edit, type your own, skip, open the video, or "keep name forever", or press
`a` to accept this suggestion and all the remaining ones.
Existing files are never overwritten (a ` (2)` suffix is added instead).

**Accepting everything at once.** `vidcat names --ai --accept-all` renames every poorly named video without asking
(about 5 seconds each with a local model; Ctrl+C is safe, and files renamed so far are kept). It's deliberately
cautious: names that are already fine are never touched (`--all` is refused), a video whose AI description fails
is skipped instead of being renamed without one, and if Ollama isn't reachable it stops before renaming anything.
Try `--dry-run` first to see the new names, or `--limit 10` to start small, and undo a whole batch with
`vidcat undo-rename --count N` (the run prints the number).

### Transcoding
`vidcat transcode` converts cataloged `.mpg`, `.mpeg`, `.mpe`, `.wmv`, `.asf`, `.avi`, `.mov`, `.m4v`, `.3gp` and `.mp4` files (change with `--ext`) to
`.mp4` next to the original: H.264 video + AAC audio, which plays everywhere, including the web UI. Use
`--codec hevc` for smaller files (less browser support), `--crf` to trade quality for size (default 20 for
H.264; lower is better), and `--preset slow` for smaller output at the cost of time.
- **Only when needed (QuickTime, M4V).** A `.mov` or `.m4v` is just a container, and many already play in browsers. Those
  (H.264 in 8-bit 4:2:0 with AAC or MP3 audio, or no audio) are skipped, since re-encoding them would only lose
  quality. Anything else (MJPEG from old digital cameras, ProRes, HEVC, PCM audio, 4:2:2 or 10-bit video) is
  converted. `--include-playable` converts them anyway; `--dry-run` shows which would be skipped. When the picture
  is already fine and only the audio isn't (PCM audio is common), the picture is copied bit-for-bit and only the
  audio is converted: lossless and fast. Interlaced footage is always deinterlaced instead, even if the file
  claims to be progressive (some editing apps mislabel it), because copying it would keep the combing.
  `.3gp` (old phone video, usually MPEG-4 with AMR audio) is always converted, since browsers can't play it.
- **MP4s with an old codec.** An `.mp4` can hold video browsers can't play, such as MPEG-4 Part 2 (DivX/Xvid-era
  cameras). Those become `name (h264).mp4` beside the original; an H.264 `.mp4` is never re-encoded, not even
  with `--include-playable`.
- **Safe by design.** Output is written to a hidden temp file and checked (readable, same length, audio
  present) before it's moved into place. An existing `.mp4` is never overwritten, and originals are never
  touched unless you say so.
- **Looks right.** Interlaced footage (common from camcorders, and the norm for DV tape captures in `.avi`) is
  detected and deinterlaced (`--deinterlace auto|always|never`), and widescreen (16:9) video keeps its shape. The capture date is written into the new file when it's trustworthy, and
  the file's modified time is preserved.
- **Catalog carries over.** New files are cataloged automatically and inherit the original's tags and
  description.
- **Originals.** `--originals ask` (default) offers to remove them when the run finishes (default answer:
  keep); `keep`, `trash`, `archive` and `delete` skip the question (`delete` still asks you to confirm).
  Re-running is cheap: files that already have a good `.mp4` are not re-encoded, so you can convert first, play
  a few results, and later run `vidcat transcode --originals trash` to clean up.

### Archive folders
Some folders are worth keeping exactly as they are even though they repeat videos found elsewhere: raw camera
footage, or a collection someone shared that overlaps your own. `vidcat archive add FOLDER` marks one (then `vidcat
scan` it as usual). Nothing in an archive folder is ever offered for removal by `vidcat dupes`, archive copies don't
count as "possible duplicates", and the web viewer's **Hide copies in archive folders** filter (on by default) shows
each video once: an archive video is hidden when the same video is shown elsewhere, either an identical file or the
same clip saved as a different file (same capture time and length, e.g. a re-export or conversion). The detail view
lists a video's other copies under "Also in". Untick the filter to see everything.

### Volumes without a Trash
Network shares (SMB, NFS, AFP) usually have no Trash, and macOS's trash call can hang forever on them, waiting on
a Finder dialog you can't see. vidcat detects this and never sends those files to the Trash. When something you
remove (a duplicate, or an original after transcoding) is on such a volume you're offered:
- **archive**: move it into a `Duplicates (vidcat)` / `Originals (vidcat)` folder beside the file. Instant and
  undoable, but frees no space until you delete that folder yourself. vidcat ignores these folders when scanning.
- **delete**: remove it permanently to reclaim space. You must type `delete` to confirm, and it's refused when
  there's no terminal to confirm on.
- **keep** (transcode) or **quit** (dupes).

Files on local disks still go to the Trash as before, and a Trash call that doesn't answer within a minute is
abandoned with an error instead of hanging.

### Web UI
Search names/paths/tags/descriptions/places; sort by date, name, size, length; filter by tag, format, folder, date range,
length, "needs a better name", and "possible duplicates". Click a video to play it, edit its tags, or rename it
(with the same suggestions, including AI). Browsers can't play every format (AVI, MTS, WMV…); for those use
"Show in Finder" or Download (or convert them with `vidcat transcode`). Videos whose file records where they were
filmed show the place name (most phones record this, as do GoPros with GPS on, in their telemetry track; only its
first minute is read, since reading all of it means reading the whole file), e.g. "Lighthouse Field, Santa Cruz, California, United
States", with the coordinates and a "Show on map" link. The name is looked up from OpenStreetMap
([Nominatim](https://nominatim.org)) the first time such a video is opened, which sends it the coordinates (nothing
else); answers are kept in the catalog, so each spot (to about 100 m) is looked up only once. Offline, just the
coordinates are shown. `vidcat places` looks up every spot in the catalog ahead of time (one a second, as
OpenStreetMap asks; Ctrl+C is safe), so opening a video never waits for one. Catalogs from before this feature pick up locations on the next `vidcat scan`, which
re-reads only MP4/MOV/M4V/3GP files once.

**Map.** The **Map** button (or `/#map`) shows a pin for every video in the current results that records where it
was filmed; the search and filters apply as in the grid, so e.g. a tag shows just that trip. Nearby pins are grouped
into numbered clusters (click to zoom in). A pin shows the video's thumbnail, date and place; click that to open the
video, where Previous/Next step through the videos in view on the map, oldest first. Map tiles come from
OpenStreetMap, which sees the area being viewed; nothing is fetched from it until the map is opened. The map
library ([Leaflet](https://leafletjs.com)) is bundled in `vidcat/web/static/vendor`.

The server only listens on localhost and
rejects foreign Host/Origin headers, because it can rename files and has no login.

**Saving a set of videos.** "Save all…" copies every video in the current results (all of them, not just the ones
loaded on the page) into a folder you pick in the macOS folder dialog, side by side. It shows progress and can be
cancelled. Nothing is ever overwritten (a clashing name gets ` (2)`), a file only gets its real name once it's
completely copied, it won't start without enough free space, modified dates are kept, and the originals are
only read.

**Rotating.** Videos shot sideways can be turned in the player with the ⟲ / ⟳ buttons, or the `Shift+R` / `R`
keys. It's a viewing setting saved in the catalog: it applies to the player and the thumbnail, survives rescans,
moves, transcoding and duplicate removal, and never modifies the video file. Turned videos use a simple built-in
control bar (play, seek, mute, full screen) because the browser's own controls would rotate with the picture.
`/#v12` in the address bar opens video 12 directly.

## Tests

```sh
uv run pytest
```
