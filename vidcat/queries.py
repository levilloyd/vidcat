"""Catalog search shared by the web API and the CLI."""
import sqlite3
import time
from collections.abc import Sequence
from datetime import date, timedelta

from . import archive as archive_mod, config
from .places import PLACE_SQL
from .tags import tags_for

SORTS = {
    "name": "v.name COLLATE NOCASE",
    "date": "v.created_at",
    "size": "v.size",
    "duration": "v.duration",
    "added": "v.added_at",
    "path": "v.path COLLATE NOCASE",
}


def _dup_count_sql(archive: list[str]) -> str:
    """Other visible files that could be a copy of `v`: same size, and not proven different by hash. Copies in
    archive folders don't count, and archive videos get 0: `vidcat dupes` never removes anything from them."""
    count = ("(SELECT COUNT(*) FROM videos d WHERE d.size = v.size AND d.id != v.id AND d.missing = 0 "
             "AND v.size > 0 AND (v.sha256 IS NULL OR d.sha256 IS NULL OR d.sha256 = v.sha256) "
             f"AND NOT {archive_mod.in_archive_sql(archive, 'd')})")
    return f"(CASE WHEN {archive_mod.in_archive_sql(archive, 'v')} THEN 0 ELSE {count} END)" if archive else count


def _like(term: str) -> str:
    return "%" + term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def _local_epoch(d: str, end_of_day: bool = False) -> int:
    day = date.fromisoformat(d) + (timedelta(days=1) if end_of_day else timedelta())
    return int(time.mktime(day.timetuple()))


def _rev(row: sqlite3.Row) -> str:
    """Changes whenever the file behind an id does: new content, or a new file given a deleted row's id
    (SQLite reuses the highest id). The UI puts it in media/thumbnail URLs so browsers never show a cached
    copy of a different video."""
    return f"{row['added_at']}-{row['size']}-{int(row['mtime'])}"


def item_from_row(row: sqlite3.Row, tags: list[str]) -> dict:
    d = {k: row[k] for k in (
        "id", "path", "dir", "name", "ext", "size", "created_at", "date_source", "duration", "width", "height",
        "codec", "name_score", "caption", "rotation", "latitude", "longitude",
    )}
    d["rev"] = _rev(row)
    d["bad_name"] = row["name_score"] < config.BAD_NAME_THRESHOLD
    d["dup_count"] = row["dup_count"]
    # Name of where it was filmed, if already looked up: None = not yet (the UI asks /place), "" = nothing there.
    d["place"] = row["place"]
    d["tags"] = tags
    return d


def get_video(conn: sqlite3.Connection, video_id: int) -> dict | None:
    dup_count = _dup_count_sql(archive_mod.folders(conn))
    row = conn.execute(
        f"SELECT v.*, {dup_count} AS dup_count, {PLACE_SQL} AS place FROM videos v WHERE v.id = ? AND v.missing = 0",
        (video_id,),
    ).fetchone()
    return item_from_row(row, tags_for(conn, [video_id])[video_id]) if row else None


def _filter_clause(
    archive: Sequence[str] = (),
    *,
    q: str = "",
    tags: Sequence[str] = (),
    tag_mode: str = "all",
    exts: Sequence[str] = (),
    folder: str | None = None,
    min_dur: float | None = None,
    max_dur: float | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    bad_name: bool = False,
    duplicates: bool = False,
    hide_copies: bool = False,
) -> tuple[str, list]:
    """SQL WHERE clause (over `videos v`) and its parameters for the search filters.

    With several `tags`, `tag_mode` "all" keeps videos that have every one of them and "any" keeps videos
    that have at least one. `hide_copies` leaves out videos in `archive` folders that are copies of a video
    shown elsewhere.
    """
    if tag_mode not in ("all", "any"):
        raise ValueError(f"tag_mode must be 'all' or 'any', not {tag_mode!r}")
    where, params = ["v.missing = 0"], []

    for term in q.split():
        like = _like(term)
        where.append(
            "(v.name LIKE ? ESCAPE '\\' OR v.path LIKE ? ESCAPE '\\' OR v.caption LIKE ? ESCAPE '\\' "
            f"OR {PLACE_SQL} LIKE ? ESCAPE '\\' "
            "OR EXISTS (SELECT 1 FROM video_tags vt JOIN tags t ON t.id = vt.tag_id "
            "WHERE vt.video_id = v.id AND t.name LIKE ? ESCAPE '\\'))"
        )
        params += [like, like, like, like, like]
    tag_groups = [[t] for t in tags] if tag_mode == "all" else [list(tags)] if tags else []
    for group in tag_groups:
        where.append(
            "EXISTS (SELECT 1 FROM video_tags vt JOIN tags t ON t.id = vt.tag_id "
            f"WHERE vt.video_id = v.id AND t.name IN ({','.join('?' * len(group))}))"
        )
        params += group
    if exts:
        where.append(f"v.ext IN ({','.join('?' * len(exts))})")
        params += [e.lower().lstrip(".") for e in exts]
    if folder:
        where.append("(v.dir = ? OR substr(v.path, 1, ?) = ?)")
        prefix = folder.rstrip("/") + "/"
        params += [folder.rstrip("/"), len(prefix), prefix]
    if min_dur is not None:
        where.append("v.duration >= ?")
        params.append(min_dur)
    if max_dur is not None:
        where.append("v.duration <= ?")
        params.append(max_dur)
    if date_from:
        where.append("v.created_at >= ?")
        params.append(_local_epoch(date_from))
    if date_to:
        where.append("v.created_at < ?")
        params.append(_local_epoch(date_to, end_of_day=True))
    if bad_name:
        where.append("v.name_score < ?")
        params.append(config.BAD_NAME_THRESHOLD)
    if duplicates:
        where.append(f"{_dup_count_sql(list(archive))} > 0")
    if hide_copies and archive:
        where.append(f"NOT {archive_mod.hidden_copy_sql(list(archive))}")
    return " AND ".join(where), params


def _order_by(sort: str, order: str) -> str:
    direction = "ASC" if order.lower() == "asc" else "DESC"
    return f"ORDER BY {SORTS.get(sort, SORTS['date'])} {direction}, v.id {direction}"


def search_videos(
    conn: sqlite3.Connection,
    *,
    sort: str = "date",
    order: str = "desc",
    page: int = 1,
    page_size: int = 60,
    **filters,
) -> dict:
    """One page of the videos matching `filters` (the keyword arguments of `_filter_clause`)."""
    archive = archive_mod.folders(conn)
    clause, params = _filter_clause(archive, **filters)
    page = max(1, page)
    page_size = max(1, min(page_size, 200))

    total = conn.execute(f"SELECT COUNT(*) FROM videos v WHERE {clause}", params).fetchone()[0]
    rows = conn.execute(
        f"SELECT v.*, {_dup_count_sql(archive)} AS dup_count, {PLACE_SQL} AS place FROM videos v WHERE {clause} "
        f"{_order_by(sort, order)} "
        "LIMIT ? OFFSET ?",
        params + [page_size, (page - 1) * page_size],
    ).fetchall()
    tag_map = tags_for(conn, [r["id"] for r in rows])
    return {
        "items": [item_from_row(r, tag_map[r["id"]]) for r in rows],
        "total": total,
        "page": page,
        "page_size": page_size,
    }


def random_videos(conn: sqlite3.Connection, *, count: int = 20, sort: str = "date", order: str = "desc",
                  **filters) -> dict:
    """`count` videos picked at random from those matching `filters`, a different pick on every call."""
    archive = archive_mod.folders(conn)
    clause, params = _filter_clause(archive, **filters)
    count = max(1, min(count, 200))
    total = conn.execute(f"SELECT COUNT(*) FROM videos v WHERE {clause}", params).fetchone()[0]
    rows = conn.execute(
        f"SELECT v.*, {_dup_count_sql(archive)} AS dup_count, {PLACE_SQL} AS place FROM videos v "
        f"WHERE v.id IN (SELECT v.id FROM videos v WHERE {clause} ORDER BY RANDOM() LIMIT ?) ORDER BY RANDOM()",
        params + [count],
    ).fetchall()
    tag_map = tags_for(conn, [r["id"] for r in rows])
    return {"items": [item_from_row(r, tag_map[r["id"]]) for r in rows], "total": total}


def all_matches(conn: sqlite3.Connection, *, sort: str = "date", order: str = "desc", **filters) -> list[sqlite3.Row]:
    """Every video matching `filters`, in display order (not just one page), for bulk actions."""
    clause, params = _filter_clause(archive_mod.folders(conn), **filters)
    return conn.execute(f"SELECT v.* FROM videos v WHERE {clause} {_order_by(sort, order)}", params).fetchall()


def located_videos(conn: sqlite3.Connection, *, sort: str = "date", order: str = "desc", **filters) -> dict:
    """Map pins: every video matching `filters` that records where it was filmed, oldest first, with just
    enough to label a pin. `total` counts all matches, with or without a location."""
    clause, params = _filter_clause(archive_mod.folders(conn), **filters)
    total = conn.execute(f"SELECT COUNT(*) FROM videos v WHERE {clause}", params).fetchone()[0]
    rows = conn.execute(
        f"SELECT v.*, {PLACE_SQL} AS place FROM videos v WHERE {clause} AND v.latitude IS NOT NULL "
        "ORDER BY v.created_at, v.id",
        params,
    ).fetchall()
    items = [{"id": r["id"], "name": r["name"], "created_at": r["created_at"], "latitude": r["latitude"],
              "longitude": r["longitude"], "rotation": r["rotation"], "place": r["place"], "rev": _rev(r)}
             for r in rows]
    return {"items": items, "total": total}


def list_folders(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute("SELECT dir AS path, COUNT(*) AS count FROM videos WHERE missing = 0 GROUP BY dir ORDER BY dir")
    return [dict(r) for r in rows]


def list_exts(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute("SELECT ext, COUNT(*) AS count FROM videos WHERE missing = 0 GROUP BY ext ORDER BY count DESC")
    return [dict(r) for r in rows]
