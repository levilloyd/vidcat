"""FastAPI app: JSON API + media/thumbnail endpoints + the static frontend."""
import mimetypes
import subprocess
from contextlib import closing
from collections.abc import Callable
from pathlib import Path
from typing import Literal
from urllib.parse import urlparse

import anyio
from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .. import archive, config, export, media, names, places, queries, tags, vision
from ..db import connect
from ..scanner import thumb_path

STATIC = Path(__file__).parent / "static"
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]", "testserver"}


class UpdateBody(BaseModel):
    name: str | None = None
    caption: str | None = None
    rotation: Literal[0, 90, 180, 270] | None = None  # clockwise turn applied when viewing; the file isn't changed


class TagsBody(BaseModel):
    tags: list[str]


class ClientGone(Exception):
    pass


class MediaResponse(FileResponse):
    """A FileResponse that stops when the browser hangs up. The plain one never notices: it waits forever to send
    the rest of the file, holding it open. Browsers abandon video requests all the time (seeking, skipping to the
    next video), so the server soon ran out of open files. Here the stuck send fails instead, so the file is
    closed the usual way."""

    async def __call__(self, scope, receive, send):
        gone, sending = False, None

        async def until_disconnect():
            nonlocal gone
            while (await receive())["type"] != "http.disconnect":
                pass
            gone = True
            if sending:
                sending.cancel()

        async def send_unless_gone(message):
            nonlocal sending
            if message["type"] == "http.response.start":
                # Always sent, even after a hang-up: an app that returns without starting a response is an error
                # (the local_only middleware raises "No response returned"). Only the file's contents are cut off.
                await send(message)
                return
            with anyio.CancelScope() as sending:
                if not gone:
                    await send(message)
            if gone:
                raise ClientGone

        try:
            async with anyio.create_task_group() as group:
                group.start_soon(until_disconnect)
                await super().__call__(scope, receive, send_unless_gone)
                group.cancel_scope.cancel()
        except* ClientGone:
            pass


class FrontendFiles(StaticFiles):
    """The page's own files, which browsers must check for a newer version before each use. Without a
    Cache-Control header they guess how long a file stays fresh, so after an update they kept running the
    old app.js against the new page."""

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers.setdefault("Cache-Control", "no-cache")  # reuse only after a 304 Not Modified
        return response


def search_filters(
    q: str = "",
    tag: list[str] = Query(default=[]),
    tag_mode: Literal["all", "any"] = "all",  # with several tags: videos with every one, or with at least one
    ext: list[str] = Query(default=[]),
    folder: str | None = None,
    min_dur: float | None = None,
    max_dur: float | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    bad_name: bool = False,
    duplicates: bool = False,
    hide_copies: bool = False,  # leave out archive-folder copies of videos shown elsewhere
    sort: str = "date",
    order: str = "desc",
) -> dict:
    """The grid's search and filter query parameters, shared by the listing and "Save all"."""
    return dict(q=q, tags=tag, tag_mode=tag_mode, exts=ext, folder=folder, min_dur=min_dur, max_dur=max_dur,
                date_from=date_from, date_to=date_to, bad_name=bad_name, duplicates=duplicates,
                hide_copies=hide_copies, sort=sort, order=order)


def create_app(
    db: Path | str | None = None,
    allow_any_host: bool = False,
    choose_folder: Callable[[str], str | None] = export.choose_folder,
) -> FastAPI:
    db = Path(db) if db else config.db_path()
    connect(db).close()  # create schema once
    thumbs = config.thumbs_dir(db)
    exports: dict[str, export.ExportJob | None] = {"last": None}  # one save at a time

    app = FastAPI(title="vidcat", docs_url="/api/docs", openapi_url="/api/openapi.json")

    @app.middleware("http")
    async def local_only(request: Request, call_next):
        """Defend against DNS-rebinding and cross-site requests: this API can rename files."""
        if not allow_any_host:
            host = request.headers.get("host", "")
            hostname = host.rsplit(":", 1)[0] if not host.endswith("]") else host
            if hostname not in LOCAL_HOSTS:
                return JSONResponse({"detail": "Forbidden host"}, status_code=403)
            origin = request.headers.get("origin")
            if origin and request.method not in ("GET", "HEAD") and urlparse(origin).hostname not in LOCAL_HOSTS:
                return JSONResponse({"detail": "Forbidden origin"}, status_code=403)
        return await call_next(request)

    def get_conn():
        conn = connect(db, init=False, cross_thread=True)
        try:
            yield conn
        finally:
            conn.close()

    def video_or_404(conn, video_id: int):
        item = queries.get_video(conn, video_id)
        if item is None:
            raise HTTPException(404, "Video not found")
        return item

    @app.get("/api/videos")
    def list_videos(
        filters: dict = Depends(search_filters), page: int = 1, page_size: int = 60, conn=Depends(get_conn),
    ):
        try:
            return queries.search_videos(conn, page=page, page_size=page_size, **filters)
        except ValueError as e:  # bad date format
            raise HTTPException(422, str(e)) from e

    @app.get("/api/random")
    def random_videos(filters: dict = Depends(search_filters), count: int = 20, conn=Depends(get_conn)):
        """A random pick of the matching videos; a new one every time, so never cached."""
        try:
            data = queries.random_videos(conn, count=count, **filters)
        except ValueError as e:  # bad date format
            raise HTTPException(422, str(e)) from e
        return JSONResponse(data, headers={"Cache-Control": "no-store"})

    @app.get("/api/locations")
    def list_locations(filters: dict = Depends(search_filters), conn=Depends(get_conn)):
        """Where each matching video was filmed, for the map."""
        try:
            return queries.located_videos(conn, **filters)
        except ValueError as e:  # bad date format
            raise HTTPException(422, str(e)) from e

    @app.post("/api/export")
    def start_export(filters: dict = Depends(search_filters), conn=Depends(get_conn)):
        """Ask where to save, then copy every video matching the filters there (not just the loaded page)."""
        last = exports["last"]
        if last and last.state == "running":
            raise HTTPException(409, "A save is already in progress.")
        try:
            rows = queries.all_matches(conn, **filters)
        except ValueError as e:  # bad date format
            raise HTTPException(422, str(e)) from e
        if not rows:
            raise HTTPException(400, "No videos to save.")
        files = [(r["path"], r["name"], r["size"]) for r in rows]
        size = export.human_size(sum(f[2] for f in files))
        try:
            dest = choose_folder(f"Save {len(files)} video{'' if len(files) == 1 else 's'} ({size}) to:")
            if not dest:
                return {"state": "not started"}
            exports["last"] = export.start(dest, files)
        except export.ExportError as e:
            raise HTTPException(409, str(e)) from e
        return exports["last"].snapshot()

    @app.get("/api/export")
    def export_status():
        last = exports["last"]
        return last.snapshot() if last else {"state": "none"}

    @app.post("/api/export/cancel")
    def cancel_export():
        last = exports["last"]
        if last and last.state == "running":
            last.cancel_event.set()
        return export_status()

    @app.post("/api/export/reveal")
    def reveal_export():
        last = exports["last"]
        if not last:
            raise HTTPException(404, "Nothing has been saved yet.")
        subprocess.run(["open", str(last.dest)], check=False)
        return {"ok": True}

    @app.get("/api/videos/{video_id}")
    def get_video(video_id: int, conn=Depends(get_conn)):
        return video_or_404(conn, video_id)

    @app.patch("/api/videos/{video_id}")
    def update_video(video_id: int, body: UpdateBody, conn=Depends(get_conn)):
        video_or_404(conn, video_id)
        if body.caption is not None:
            with conn:
                conn.execute("UPDATE videos SET caption = ? WHERE id = ?", (body.caption.strip() or None, video_id))
        if body.rotation is not None:
            with conn:
                conn.execute("UPDATE videos SET rotation = ? WHERE id = ?", (body.rotation, video_id))
        if body.name is not None:
            try:
                names.rename_video(conn, video_id, body.name)
            except (ValueError, OSError) as e:
                raise HTTPException(409, str(e)) from e
        return video_or_404(conn, video_id)

    @app.post("/api/videos/{video_id}/tags")
    def add_video_tags(video_id: int, body: TagsBody, conn=Depends(get_conn)):
        video_or_404(conn, video_id)
        tags.add_tags(conn, video_id, body.tags)
        return video_or_404(conn, video_id)

    @app.delete("/api/videos/{video_id}/tags")
    def remove_video_tag(video_id: int, tag: str, conn=Depends(get_conn)):
        video_or_404(conn, video_id)
        tags.remove_tags(conn, video_id, [tag])
        return video_or_404(conn, video_id)

    @app.post("/api/videos/{video_id}/suggest-name")
    def suggest_name(video_id: int, ai: bool = False, conn=Depends(get_conn)):
        item = video_or_404(conn, video_id)
        caption, warning = item["caption"], None
        if ai and not caption:
            try:
                caption = vision.caption_video(item["path"], item["duration"])
                with conn:
                    conn.execute("UPDATE videos SET caption = ? WHERE id = ?", (caption, video_id))
            except (vision.VisionUnavailable, media.MediaToolError) as e:
                warning = str(e)
        return {"suggestion": names.suggest_name(item, caption), "caption": caption, "warning": warning}

    @app.get("/api/videos/{video_id}/place")
    def get_place(video_id: int, request: Request, conn=Depends(get_conn)):
        """Name of the place where the video was filmed, from its GPS position (looked up online once, then cached)."""
        item = video_or_404(conn, video_id)
        if item["latitude"] is None:
            return {"place": None}
        try:
            name = places.place_name(conn, item["latitude"], item["longitude"], request.headers.get("accept-language"))
        except places.PlaceUnavailable as e:
            raise HTTPException(503, str(e)) from e
        return {"place": name}

    @app.get("/api/videos/{video_id}/copies")
    def get_copies(video_id: int, conn=Depends(get_conn)):
        """Other cataloged copies of this video (identical files, or the same clip as a different file)."""
        video_or_404(conn, video_id)
        return archive.copies(conn, video_id)

    @app.post("/api/videos/{video_id}/reveal")
    def reveal(video_id: int, conn=Depends(get_conn)):
        item = video_or_404(conn, video_id)
        subprocess.run(["open", "-R", item["path"]], check=False)
        return {"ok": True}

    @app.get("/api/tags")
    def get_tags(conn=Depends(get_conn)):
        return tags.all_tags(conn)

    @app.get("/api/folders")
    def get_folders(conn=Depends(get_conn)):
        return queries.list_folders(conn)

    @app.get("/api/exts")
    def get_exts(conn=Depends(get_conn)):
        return queries.list_exts(conn)

    @app.get("/media/{video_id}")
    def stream(video_id: int):
        # Its own connection, closed before streaming starts: a request can last as long as the video plays.
        with closing(connect(db, init=False)) as conn:
            item = video_or_404(conn, video_id)
        if not Path(item["path"]).exists():
            raise HTTPException(404, "File is missing from disk")
        mime = mimetypes.guess_type(item["path"])[0] or "application/octet-stream"
        return MediaResponse(item["path"], media_type=mime)  # Starlette serves HTTP Range requests

    @app.get("/thumb/{video_id}")
    def thumbnail(video_id: int, conn=Depends(get_conn)):
        item = video_or_404(conn, video_id)
        dest = thumb_path(thumbs, video_id)
        if not dest.exists():
            try:
                ok = media.make_thumbnail(item["path"], dest, item["duration"])
            except media.MediaToolError:
                ok = False
            if not ok:
                raise HTTPException(404, "No thumbnail")
        return FileResponse(dest, media_type="image/jpeg", headers={"Cache-Control": "max-age=86400"})

    @app.api_route("/random", methods=["GET", "HEAD"], include_in_schema=False)
    def random_page():
        """The same page as /, showing a random pick of videos instead of the library."""
        return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-store"})

    app.mount("/", FrontendFiles(directory=STATIC, html=True), name="static")
    return app
