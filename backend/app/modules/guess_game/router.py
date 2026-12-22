from __future__ import annotations

from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, File, HTTPException, Query, Response, UploadFile
from fastapi.responses import FileResponse, RedirectResponse
from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session, selectinload
from sqlalchemy.orm.attributes import set_committed_value

from app.core.cache import ANONYMOUS_BOOTSTRAP_CACHE_CONTROL, set_public_api_cache
from app.core.config import get_settings
from app.core.security import get_current_user, get_optional_user, public_user_payload, require_role, user_payload
from app.db.session import get_db
from app.models import (
    AdminGuessArchive,
    GuessAuthorCandidate,
    GuessAuthorGuess,
    GuessChart,
    GuessComment,
    ImportIssue,
    Song,
    Submission,
    User,
)
from app.modules.chart_storage import enqueue_chart_storage_deletion, store_prepared_chart
from app.modules.common import serialize_chart, serialize_charts
from app.modules.downloads import (
    DOWNLOAD_TOKEN_PATTERN,
    DownloadEntry,
    PreparedZip,
    file_download_response,
    parse_csv_ids,
    prepare_streaming_zip,
    safe_download_name,
)
from app.modules.events.phase_policy import (
    ALWAYS_PUBLIC_CHART_SOURCE_TYPES,
    apply_chart_visibility_filter,
    get_phase_status,
    is_chart_public,
)
from app.modules.events.service import get_current_event
from app.modules.guess_game.importer import (
    ArchiveParseError,
    delete_cover_paths,
    ensure_cover_thumbnail,
    prepare_archive,
    rebuild_event_charts,
    sync_parsed_source,
)
from app.modules.guess_game.service import (
    chart_group_identity,
    group_chart_ids,
    list_comments,
    put_vote,
    remove_vote,
    set_author_candidates,
    vote_state,
)
from app.modules.guess_game.stats import build_guess_details, build_guess_stats
from app.modules.guess_game.vote_quota import love_vote_quota
from app.modules.object_storage import get_object_store
from app.modules.preview.service import build_preview_bundle, commit_preview_nonfatal, delete_preview_bundle
from app.modules.submissions.service import absolute_storage_path, delete_stored_file, save_upload
from app.schemas import (
    AdminGuessChartRead,
    AuthorCandidatesUpdate,
    AuthorGuessRequest,
    BatchDeleteRequest,
    BatchDeleteResponse,
    CommentCreate,
    DownloadPreparation,
    GuessAvailabilityRead,
    GuessChartCreate,
    GuessCommentRead,
    LoveVoteQuotaRead,
    PublicGuessChartRead,
    VoteRequest,
)

router = APIRouter(prefix="/guess-game", tags=["guess-game"])
admin_router = APIRouter(prefix="/admin/guess-game", tags=["admin-guess-game"])

MAX_BATCH_FILES = 500
MAX_BATCH_SOURCE_BYTES = 10 * 1024 * 1024 * 1024


def _is_public_chart(chart: GuessChart, phase_status) -> bool:
    return is_chart_public(chart.source_submission_type, phase_status)


def _visible_chart(db: Session, event, chart_id: int) -> GuessChart:
    chart = db.scalar(select(GuessChart).where(GuessChart.id == chart_id, GuessChart.event_id == event.id))
    if not chart or not _is_public_chart(chart, get_phase_status(db, event)):
        # Deliberately use 404 so hidden normal submissions cannot be enumerated.
        raise HTTPException(status_code=404, detail="谱面不存在")
    return chart


def _require_quality_vote_phase(db: Session, event) -> None:
    if not get_phase_status(db, event).can("quality_vote"):
        raise HTTPException(status_code=409, detail="当前阶段不能投票")


def _require_quality_voteable_chart(chart: GuessChart) -> None:
    if chart.source_submission_type == "exhibition":
        raise HTTPException(status_code=403, detail="场外谱面不支持质量投票")


def _require_author_guess(db: Session, event, chart: GuessChart) -> None:
    if chart.source_submission_type not in {"normal", "j"}:
        raise HTTPException(status_code=403, detail="场外投稿不参与作者竞猜")
    if not get_phase_status(db, event).can("author_guess"):
        raise HTTPException(status_code=409, detail="当前阶段不能竞猜作者")


def _public_chart_payloads(
    db: Session,
    rows: list[GuessChart],
    user_id: int | None,
    phase_status,
) -> list[dict]:
    submission_ids = {
        int(chart.source_submission_id)
        for chart in rows
        if chart.source_submission_id is not None
        and chart.source_submission_type in {"normal", "j", "exhibition"}
    }
    from app.modules.chart_storage import is_extracted_storage

    downloadable_submission_ids = {
        submission_id
        for submission_id, storage_path, public_storage_path, status in db.execute(
            select(
                Submission.id,
                Submission.storage_path,
                Submission.public_storage_path,
                Submission.public_package_status,
            ).where(Submission.id.in_(submission_ids))
        ).all()
        if status == "ready" and (is_extracted_storage(storage_path) or public_storage_path)
    } if submission_ids else set()
    payloads = serialize_charts(
        db,
        rows,
        user_id,
        include_designer=True,
    )
    for payload, chart in zip(payloads, rows, strict=False):
        payload.update(
            {
                # Vote totals stay admin-only during the guess phase.
                "love_votes": 0,
                "funny_votes": 0,
                "designer_guess_group": chart_group_identity(chart),
                "can_download": (
                    chart.source_submission_type == "admin"
                    or (
                        chart.source_submission_id is not None
                        and int(chart.source_submission_id) in downloadable_submission_ids
                    )
                ),
                "can_vote": phase_status.can("quality_vote") and chart.source_submission_type != "exhibition",
                "can_comment": True,
                "can_author_guess": (
                    chart.source_submission_type in {"normal", "j"}
                    and phase_status.can("author_guess")
                ),
            }
        )
    return payloads


@router.get("/availability", response_model=GuessAvailabilityRead)
def guess_availability(response: Response, db: Session = Depends(get_db)) -> dict:
    set_public_api_cache(response)
    event = get_current_event(db)
    phase_status = get_phase_status(db, event)
    stmt = select(GuessChart.id).where(GuessChart.event_id == event.id)
    if not phase_status.can("normal_submission_public"):
        stmt = stmt.where(GuessChart.source_submission_type.in_(ALWAYS_PUBLIC_CHART_SOURCE_TYPES))
    return {"available": db.scalar(stmt.limit(1)) is not None}


@router.get("/charts/download.zip")
def download_charts_zip(
    ids: str = Query(...),
    download_token: str | None = Query(
        None,
        min_length=32,
        max_length=32,
        pattern=DOWNLOAD_TOKEN_PATTERN,
    ),
    db: Session = Depends(get_db),
):
    event = get_current_event(db)
    charts, missing_ids, _ = _select_chart_downloads(db, event.id, ids)
    return _prepare_chart_zip(db, charts, missing_ids).response(download_token)


@router.get("/charts/download-metadata", response_model=DownloadPreparation)
def download_charts_metadata(
    ids: str = Query(...),
    db: Session = Depends(get_db),
) -> dict:
    event = get_current_event(db)
    charts, missing_ids, chart_ids = _select_chart_downloads(db, event.id, ids)
    store = get_object_store()
    if store.backend == "r2" and not any(_extracted_source(db, chart) for chart in charts):
        files = _chart_r2_downloads(db, charts, missing_ids)
        return {
            "download_url": "",
            "file_name": "guess-charts.zip",
            "file_size": sum(item["file_size"] for item in files),
            "files": files,
        }
    prepared = _prepare_chart_zip(db, charts, missing_ids)
    file_size = prepared.file_size
    if prepared.cleanup is not None:
        prepared.cleanup()
    query = urlencode({"ids": ",".join(str(item) for item in chart_ids)})
    return {
        "download_url": f"{get_settings().api_prefix}/guess-game/charts/download.zip?{query}",
        "file_name": prepared.file_name,
        "file_size": file_size,
    }


def _select_chart_downloads(
    db: Session,
    event_id: int,
    ids: str,
) -> tuple[list[GuessChart], list[int], list[int]]:
    chart_ids = parse_csv_ids(
        ids,
        required=True,
        max_items=MAX_BATCH_FILES,
        empty_detail="请至少选择一张谱面",
        limit_detail=f"一次最多选择 {MAX_BATCH_FILES} 张谱面",
    )
    assert chart_ids is not None
    phase_status = get_phase_status(db)
    stmt = apply_chart_visibility_filter(
        select(GuessChart).where(GuessChart.event_id == event_id, GuessChart.id.in_(chart_ids)),
        phase_status,
    )
    rows = list(db.scalars(stmt).all())
    by_id = {row.id: row for row in rows}
    ordered = [by_id[chart_id] for chart_id in chart_ids if chart_id in by_id]
    missing_ids = [chart_id for chart_id in chart_ids if chart_id not in by_id]
    return ordered, missing_ids, chart_ids


@router.get("/charts/{chart_id}/download")
def download_chart(chart_id: int, db: Session = Depends(get_db)):
    event = get_current_event(db)
    chart = _visible_chart(db, event, chart_id)
    if not chart:
        raise HTTPException(status_code=404, detail="谱面不存在")
    generated = _generated_chart_download(db, chart, style="public")
    if generated is not None:
        return generated
    source = _resolve_archive(db, chart)
    if not source:
        raise HTTPException(status_code=404, detail="该谱面没有可下载的投稿文件")
    location, file_name, _, _, remote = source
    download_name = _chart_download_name(chart, file_name)
    if remote:
        url = get_object_store().create_download_url(str(location), download_name)
        return RedirectResponse(url, status_code=307, headers={"Cache-Control": "private, no-store"})
    path = Path(location)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="投稿文件不存在")
    return file_download_response(path, download_name)


@router.get("/charts/{chart_id}/download-metadata", response_model=DownloadPreparation)
def download_chart_metadata(chart_id: int, db: Session = Depends(get_db)) -> dict:
    event = get_current_event(db)
    chart = _visible_chart(db, event, chart_id)
    if not chart:
        raise HTTPException(status_code=404, detail="谱面不存在")
    generated = _generated_chart_metadata(db, chart, style="public", download_path=f"/guess-game/charts/{chart_id}/download")
    if generated is not None:
        return generated
    source = _resolve_archive(db, chart)
    if not source:
        raise HTTPException(status_code=404, detail="该谱面没有可下载的投稿文件")
    location, file_name, _, file_size, remote = source
    download_name = _chart_download_name(chart, file_name)
    return {
        "download_url": (
            get_object_store().create_download_url(str(location), download_name)
            if remote
            else f"{get_settings().api_prefix}/guess-game/charts/{chart_id}/download"
        ),
        "file_name": download_name,
        "file_size": file_size,
    }


COVER_CACHE_HEADERS = {"Cache-Control": "public, max-age=31536000, immutable", "Content-Encoding": "identity"}


def _chart_cover_file(chart: GuessChart) -> Path:
    file_name = Path(chart.cover_path).name
    return get_settings().assets_dir / "guess-covers" / file_name


def _require_cover_file(chart: GuessChart) -> Path:
    file = _chart_cover_file(chart)
    if not file.name or not file.is_file() or file.suffix.lower() not in {".png", ".jpg", ".jpeg", ".webp"}:
        raise HTTPException(status_code=404, detail="谱面封面不存在")
    return file


@router.get("/charts/{chart_id}/cover")
def chart_cover(chart_id: int, db: Session = Depends(get_db)):
    event = get_current_event(db)
    chart = _visible_chart(db, event, chart_id)
    # Cover URLs are uuid-content-addressed and versioned with ?v=<uuid-stem>, so a
    # replacement chart cover gets a brand-new URL and this response can be cached
    # indefinitely by the browser and any shared edge cache (e.g. Cloudflare).
    return FileResponse(_require_cover_file(chart), headers=COVER_CACHE_HEADERS)


@router.get("/charts/{chart_id}/cover-thumb")
def chart_cover_thumb(chart_id: int, db: Session = Depends(get_db)):
    event = get_current_event(db)
    chart = _visible_chart(db, event, chart_id)
    cover_file = _require_cover_file(chart)
    thumb = ensure_cover_thumbnail(cover_file)
    return FileResponse(thumb or cover_file, headers=COVER_CACHE_HEADERS)


@router.get("/charts", response_model=list[PublicGuessChartRead])
def charts(response: Response, user: User | None = Depends(get_optional_user), db: Session = Depends(get_db)) -> list[dict]:
    # Anonymous viewers all see the same phase-consistent payload (my_votes stays empty),
    # so a shared edge cache (Cloudflare) can serve it briefly. Logged-in payloads embed
    # the caller's own votes, so they must never be shared.
    response.headers["Vary"] = "Cookie"
    response.headers["Cache-Control"] = "private, no-store" if user else ANONYMOUS_BOOTSTRAP_CACHE_CONTROL
    event = get_current_event(db)
    phase_status = get_phase_status(db, event)
    stmt = apply_chart_visibility_filter(
        select(GuessChart).where(GuessChart.event_id == event.id).order_by(GuessChart.created_at.desc()),
        phase_status,
    )
    rows = list(db.scalars(stmt).all())
    return _public_chart_payloads(db, rows, user.id if user else None, phase_status)


@router.get("/charts/{chart_id}", response_model=PublicGuessChartRead)
def chart_detail(chart_id: int, response: Response, user: User | None = Depends(get_optional_user), db: Session = Depends(get_db)) -> dict:
    # This GET mutates the play counter, so it must never be cached or replayed.
    response.headers["Cache-Control"] = "private, no-store"
    event = get_current_event(db)
    chart = _visible_chart(db, event, chart_id)
    if not chart:
        raise HTTPException(status_code=404, detail="谱面不存在")
    plays = db.execute(
        update(GuessChart)
        .where(GuessChart.id == chart.id)
        .values(plays=GuessChart.plays + 1)
        .returning(GuessChart.plays)
        .execution_options(synchronize_session=False)
    ).scalar_one()
    set_committed_value(chart, "plays", int(plays))
    db.commit()
    return _public_chart_payloads(
        db,
        [chart],
        user.id if user else None,
        get_phase_status(db, event),
    )[0]


@router.get("/vote-quota", response_model=LoveVoteQuotaRead)
def vote_quota(user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    event = get_current_event(db)
    return love_vote_quota(db, user.id, event)


@router.post("/vote")
def vote(payload: VoteRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    event = get_current_event(db)
    _require_quality_vote_phase(db, event)
    chart = _visible_chart(db, event, payload.chart_id)
    _require_quality_voteable_chart(chart)
    put_vote(db, user.id, payload.chart_id, payload.vote_type)
    state = vote_state(db, user.id, payload.chart_id)
    # Hide totals from participants; my_votes / quota remain for UI state.
    state["vote_counts"] = {"love": 0, "funny": 0}
    return {"message": "已投票", **state}


@router.delete("/vote")
def unvote(payload: VoteRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    event = get_current_event(db)
    _require_quality_vote_phase(db, event)
    chart = _visible_chart(db, event, payload.chart_id)
    _require_quality_voteable_chart(chart)
    remove_vote(db, user.id, payload.chart_id, payload.vote_type)
    state = vote_state(db, user.id, payload.chart_id)
    state["vote_counts"] = {"love": 0, "funny": 0}
    return {"message": "已取消投票", **state}


@router.get("/charts/{chart_id}/comments", response_model=list[GuessCommentRead])
def comments(chart_id: int, db: Session = Depends(get_db)) -> list[dict]:
    event = get_current_event(db)
    _visible_chart(db, event, chart_id)
    return [
        {"id": item.id, "content": item.content, "user": public_user_payload(item.user), "created_at": item.created_at}
        for item in list_comments(db, chart_id)
    ]


@router.post("/charts/{chart_id}/comments", response_model=GuessCommentRead)
def create_comment(chart_id: int, payload: CommentCreate, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    event = get_current_event(db)
    _visible_chart(db, event, chart_id)
    item = GuessComment(chart_id=chart_id, user_id=user.id, content=payload.content)
    db.add(item)
    db.commit()
    db.refresh(item)
    item.user = user
    return {"id": item.id, "content": item.content, "user": public_user_payload(user), "created_at": item.created_at}


@router.get("/designer-guesses")
def designer_guess_overview(
    user: User | None = Depends(get_optional_user),
    db: Session = Depends(get_db),
) -> dict:
    event = get_current_event(db)
    phase_status = get_phase_status(db, event)
    can_view = bool(user and phase_status.can("normal_submission_public"))
    can_guess = bool(user and phase_status.can("author_guess"))
    if not can_view:
        # Hidden normal chart IDs are part of the embargo boundary too.
        return {"can_guess": False, "candidates": [], "states": []}
    charts = list(
        db.scalars(
            select(GuessChart)
            .where(GuessChart.event_id == event.id, GuessChart.source_submission_type.in_(("normal", "j")))
            .order_by(GuessChart.id.asc())
        ).all()
    )
    candidates = _selected_author_candidates(db, event.id)
    guessed_by_group: dict[str, int] = {}
    if user and charts:
        charts_by_id = {chart.id: chart for chart in charts}
        rows = list(
            db.scalars(
                select(GuessAuthorGuess)
                .where(
                    GuessAuthorGuess.chart_id.in_(charts_by_id),
                    GuessAuthorGuess.user_id == user.id,
                )
                .order_by(GuessAuthorGuess.updated_at.asc())
            ).all()
        )
        for row in rows:
            chart = charts_by_id.get(row.chart_id)
            if chart:
                guessed_by_group[chart_group_identity(chart)] = row.guessed_user_id
    return {
        "can_guess": can_guess,
        "candidates": [{"user_id": row[0], "display_id": row[1]} for row in candidates],
        "states": [
            {
                "chart_id": chart.id,
                "guessed_user_id": guessed_by_group.get(chart_group_identity(chart)),
            }
            for chart in charts
        ],
    }


@router.get("/charts/{chart_id}/designer-guess")
@router.get("/charts/{chart_id}/author-guess")
def author_guess_state(
    chart_id: int,
    user: User | None = Depends(get_optional_user),
    db: Session = Depends(get_db),
) -> dict:
    event = get_current_event(db)
    chart = _visible_chart(db, event, chart_id)
    if not chart:
        raise HTTPException(status_code=404, detail="谱面不存在")
    phase_status = get_phase_status(db, event)
    can_view = bool(
        user
        and chart.source_submission_type in {"normal", "j"}
        and phase_status.can("normal_submission_public")
    )
    can_guess = bool(can_view and phase_status.can("author_guess"))
    candidates = _selected_author_candidates(db, event.id) if can_view else []
    group_ids = group_chart_ids(db, chart)
    current = None
    if user:
        current = db.scalar(
            select(GuessAuthorGuess)
            .where(GuessAuthorGuess.chart_id.in_(group_ids), GuessAuthorGuess.user_id == user.id)
            .order_by(GuessAuthorGuess.updated_at.desc())
        )
    return {
        "can_guess": can_guess,
        "candidates": [{"user_id": row[0], "display_id": row[1]} for row in candidates],
        "my_guess_user_id": current.guessed_user_id if current else None,
    }


@router.put("/charts/{chart_id}/designer-guess")
@router.put("/charts/{chart_id}/author-guess")
def put_author_guess(chart_id: int, payload: AuthorGuessRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    event = get_current_event(db)
    chart = _visible_chart(db, event, chart_id)
    _require_author_guess(db, event, chart)
    if not chart:
        raise HTTPException(status_code=404, detail="谱面不存在")
    candidate_ids = {row[0] for row in _selected_author_candidates(db, event.id)}
    if payload.guessed_user_id not in candidate_ids:
        raise HTTPException(status_code=400, detail="目标账号不在可猜作者名单中")
    group_ids = group_chart_ids(db, chart)
    anchor_id = min(group_ids)
    rows = list(
        db.scalars(
            select(GuessAuthorGuess)
            .where(GuessAuthorGuess.chart_id.in_(group_ids), GuessAuthorGuess.user_id == user.id)
            .order_by(GuessAuthorGuess.updated_at.desc())
        ).all()
    )
    if rows:
        rows[0].chart_id = anchor_id
        rows[0].guessed_user_id = payload.guessed_user_id
        for extra in rows[1:]:
            db.delete(extra)
    else:
        db.add(GuessAuthorGuess(chart_id=anchor_id, user_id=user.id, guessed_user_id=payload.guessed_user_id))
    db.commit()
    return {"message": "已保存谱师猜测"}


@router.delete("/charts/{chart_id}/designer-guess")
@router.delete("/charts/{chart_id}/author-guess")
def delete_author_guess(chart_id: int, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    event = get_current_event(db)
    chart = _visible_chart(db, event, chart_id)
    _require_author_guess(db, event, chart)
    if not chart:
        raise HTTPException(status_code=404, detail="谱面不存在")
    group_ids = group_chart_ids(db, chart)
    db.execute(
        delete(GuessAuthorGuess).where(
            GuessAuthorGuess.chart_id.in_(group_ids),
            GuessAuthorGuess.user_id == user.id,
        )
    )
    db.commit()
    return {"message": "已清除谱师猜测"}


@admin_router.get("/charts", response_model=list[AdminGuessChartRead])
def admin_charts(_: User = Depends(require_role("admin", "pool_editor")), db: Session = Depends(get_db)) -> list[dict]:
    event = get_current_event(db)
    rows = db.scalars(select(GuessChart).where(GuessChart.event_id == event.id).order_by(GuessChart.created_at.desc())).all()
    return serialize_charts(db, rows, include_private=True)


@admin_router.post("/charts/import")
def admin_import_charts(
    file: UploadFile = File(...),
    user: User = Depends(require_role("admin", "pool_editor")),
    db: Session = Depends(get_db),
) -> dict:
    event = get_current_event(db)
    storage_path, size = save_upload(file, f"events/{event.id}/admin-guess")
    extracted_path = ""
    result = None
    try:
        with TemporaryDirectory(prefix="zppz-admin-import-") as directory:
            prepared = prepare_archive(absolute_storage_path(storage_path), Path(directory) / "assets")
            parsed = prepared.parsed
            archive = AdminGuessArchive(
                event_id=event.id,
                uploaded_by_id=user.id,
                file_name=file.filename or "upload",
                storage_path=storage_path,
                file_size=size,
            )
            db.add(archive)
            db.flush()
            extracted_path = store_prepared_chart(
                event_id=event.id,
                source_kind="admin",
                source_id=archive.id,
                original_file_name=archive.file_name,
                prepared=prepared,
            )
            archive.storage_path = extracted_path
            result = sync_parsed_source(
                db,
                event_id=event.id,
                source_type="admin",
                source_id=archive.id,
                file_name=archive.file_name,
                storage_path=archive.storage_path,
                parsed=parsed,
                is_self_selected=False,
            )
            db.commit()
            if get_settings().preview_enabled:
                preview_bundle = build_preview_bundle(
                    db,
                    event_id=event.id,
                    source_type="admin_archive",
                    source_id=archive.id,
                    source_storage_path=archive.storage_path,
                    parsed=parsed,
                )
                commit_preview_nonfatal(db, preview_bundle)
    except ArchiveParseError as exc:
        delete_stored_file(storage_path)
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception:
        db.rollback()
        delete_stored_file(storage_path)
        if extracted_path:
            enqueue_chart_storage_deletion(db, extracted_path)
            db.commit()
        if result and result.new_cover_path and result.new_cover_path not in result.previous_cover_paths:
            delete_cover_paths({result.new_cover_path})
        raise
    delete_stored_file(storage_path)
    charts = list(
        db.scalars(
            select(GuessChart)
            .where(
                GuessChart.event_id == event.id,
                GuessChart.source_submission_type == "admin",
                GuessChart.source_submission_id == archive.id,
            )
            .order_by(GuessChart.source_level_slot.asc())
        ).all()
    )
    return {"archive_id": archive.id, "charts": serialize_charts(db, charts, include_private=True)}


@admin_router.post("/charts/batch-delete", response_model=BatchDeleteResponse)
def admin_batch_delete_charts(
    payload: BatchDeleteRequest,
    _: User = Depends(require_role("admin", "pool_editor")),
    db: Session = Depends(get_db),
) -> dict:
    event = get_current_event(db)
    chart_ids = list(dict.fromkeys(payload.ids))
    charts = list(
        db.scalars(
            select(GuessChart)
            .where(GuessChart.event_id == event.id, GuessChart.id.in_(chart_ids))
            .order_by(GuessChart.id.asc())
        ).all()
    )
    found_ids = {chart.id for chart in charts}
    missing_ids = [chart_id for chart_id in chart_ids if chart_id not in found_ids]
    if missing_ids:
        raise HTTPException(status_code=404, detail=f"谱面不存在：{', '.join(map(str, missing_ids))}")
    try:
        cover_paths, storage_paths = _stage_delete_admin_charts(db, event.id, charts)
        db.commit()
    except Exception:
        db.rollback()
        raise
    delete_cover_paths(cover_paths)
    _delete_admin_chart_storage(db, storage_paths)
    return {"deleted": len(charts), "message": f"已删除 {len(charts)} 张谱面"}


@admin_router.put("/charts/{chart_id}", response_model=AdminGuessChartRead)
def admin_update_chart(chart_id: int, payload: GuessChartCreate, _: User = Depends(require_role("admin", "pool_editor")), db: Session = Depends(get_db)) -> dict:
    event = get_current_event(db)
    chart = db.scalar(select(GuessChart).where(GuessChart.id == chart_id, GuessChart.event_id == event.id))
    if not chart:
        raise HTTPException(status_code=404, detail="谱面不存在")
    updates = payload.model_dump(exclude={"love_vote_bucket_override"})
    if "love_vote_bucket_override" in payload.model_fields_set:
        updates["love_vote_bucket_override"] = payload.love_vote_bucket_override
    for key, value in updates.items():
        setattr(chart, key, value)
    db.commit()
    db.refresh(chart)
    return serialize_chart(db, chart, include_private=True)


@admin_router.delete("/charts/{chart_id}")
def admin_delete_chart(chart_id: int, _: User = Depends(require_role("admin", "pool_editor")), db: Session = Depends(get_db)) -> dict:
    event = get_current_event(db)
    chart = db.scalar(select(GuessChart).where(GuessChart.id == chart_id, GuessChart.event_id == event.id))
    if not chart:
        raise HTTPException(status_code=404, detail="谱面不存在")
    try:
        cover_paths, storage_paths = _stage_delete_admin_charts(db, event.id, [chart])
        db.commit()
    except Exception:
        db.rollback()
        raise
    delete_cover_paths(cover_paths)
    _delete_admin_chart_storage(db, storage_paths)
    return {"message": "谱面已删除"}


def _stage_delete_admin_charts(
    db: Session,
    event_id: int,
    charts: list[GuessChart],
) -> tuple[set[str], set[str]]:
    candidate_covers = {chart.cover_path for chart in charts if chart.cover_path}
    manual_storage_paths = {
        chart.storage_path
        for chart in charts
        if chart.source_submission_id is None and chart.storage_path
    }
    admin_source_storage: dict[int, str] = {
        int(chart.source_submission_id): chart.storage_path
        for chart in charts
        if chart.source_submission_type == "admin" and chart.source_submission_id is not None
    }
    for chart in charts:
        db.delete(chart)
    db.flush()

    cover_paths = {
        cover_path
        for cover_path in candidate_covers
        if not db.scalar(
            select(func.count()).select_from(GuessChart).where(GuessChart.cover_path == cover_path)
        )
    }
    storage_paths = {
        storage_path
        for storage_path in manual_storage_paths
        if not db.scalar(
            select(func.count()).select_from(GuessChart).where(GuessChart.storage_path == storage_path)
        )
    }
    for source_id, fallback_storage_path in admin_source_storage.items():
        remaining_source = db.scalar(
            select(func.count()).select_from(GuessChart).where(
                GuessChart.source_submission_type == "admin",
                GuessChart.source_submission_id == source_id,
            )
        ) or 0
        if remaining_source:
            continue
        archive = db.get(AdminGuessArchive, source_id)
        delete_preview_bundle(db, event_id, "admin_archive", source_id)
        if archive:
            storage_paths.add(archive.storage_path)
            db.delete(archive)
        elif fallback_storage_path:
            storage_paths.add(fallback_storage_path)
        db.execute(
            delete(ImportIssue).where(
                ImportIssue.event_id == event_id,
                ImportIssue.source_type == "admin",
                ImportIssue.source_id == source_id,
            )
        )
    return cover_paths, storage_paths


def _delete_admin_chart_storage(db: Session, storage_paths: set[str]) -> None:
    from app.modules.chart_storage import enqueue_chart_storage_deletion
    from app.modules.submissions.service import drain_storage_deletions

    for storage_path in storage_paths:
        enqueue_chart_storage_deletion(db, storage_path)
    db.commit()
    drain_storage_deletions(db)


@admin_router.post("/parse-submissions")
def admin_parse_submissions(_: User = Depends(require_role("admin", "pool_editor")), db: Session = Depends(get_db)) -> dict:
    event = get_current_event(db)
    return rebuild_event_charts(db, event.id).as_dict()


@admin_router.get("/import-issues")
def admin_import_issues(_: User = Depends(require_role("admin", "pool_editor")), db: Session = Depends(get_db)) -> list[dict]:
    event = get_current_event(db)
    rows = db.scalars(select(ImportIssue).where(ImportIssue.event_id == event.id).order_by(ImportIssue.created_at.desc())).all()
    return [
        {
            "id": row.id,
            "source_type": row.source_type,
            "file_name": row.file_name,
            "issue_type": row.issue_type,
            "message": row.message,
            "created_at": row.created_at,
        }
        for row in rows
    ]


@admin_router.get("/author-candidates")
def admin_author_candidates(_: User = Depends(require_role("admin", "pool_editor")), db: Session = Depends(get_db)) -> list[dict]:
    event = get_current_event(db)
    eligible = _eligible_author_users(db, event.id)
    selected = {
        row.user_id: row
        for row in db.scalars(select(GuessAuthorCandidate).where(GuessAuthorCandidate.event_id == event.id)).all()
    }
    return [
        {
            "user": user_payload(user),
            "song_count": song_count,
            "selected": user.id in selected,
            "display_id": (selected[user.id].display_id.strip() or user.user_code)
            if user.id in selected
            else user.user_code,
        }
        for user, song_count in eligible
    ]


@admin_router.put("/author-candidates")
def admin_update_author_candidates(
    payload: AuthorCandidatesUpdate,
    _: User = Depends(require_role("admin", "pool_editor")),
    db: Session = Depends(get_db),
) -> dict:
    event = get_current_event(db)
    eligible = _eligible_author_users(db, event.id)
    eligible_ids = {user.id for user, _ in eligible}
    rows = [row.model_dump() for row in payload.rows]
    user_ids = [row["user_id"] for row in rows]
    if len(user_ids) != len(set(user_ids)):
        raise HTTPException(status_code=400, detail="谱师展示 ID 配置不能重复")
    if not set(user_ids).issubset(eligible_ids):
        raise HTTPException(status_code=400, detail="账号不在当前启用的观众或参赛者中")
    display_by_user_id = {
        int(row["user_id"]): str(row.get("display_id") or "").strip()
        for row in rows
    }
    resolved_display_ids = [
        display_by_user_id.get(user.id) or user.user_code
        for user, _ in eligible
    ]
    if len(resolved_display_ids) != len(set(resolved_display_ids)):
        raise HTTPException(status_code=400, detail="谱师展示 ID 不能重复")
    count = set_author_candidates(db, rows)
    return {"message": f"已保存 {count} 位谱师的展示 ID", "count": count}


@admin_router.get("/stats")
def admin_stats(
    scope: str = Query("all"),
    include_details: bool = Query(False),
    _: User = Depends(require_role("admin", "pool_editor")),
    db: Session = Depends(get_db),
) -> dict:
    return build_guess_stats(db, scope, include_details=include_details)


@admin_router.get("/stats/details")
def admin_stats_details(
    scope: str = Query("all"),
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    _: User = Depends(require_role("admin", "pool_editor")),
    db: Session = Depends(get_db),
) -> dict:
    return build_guess_details(db, scope, limit=limit, offset=offset)


def _eligible_author_users(db: Session, event_id: int) -> list[tuple[User, int]]:
    users = list(
        db.scalars(
            select(User)
            .options(selectinload(User.roles))
            .where(
                User.identity == "participant",
                User.is_active.is_(True),
            )
            .order_by(User.user_code.asc())
        ).all()
    )
    song_counts = Counter(
        dict(
            db.execute(
                select(Song.submitted_by_id, func.count(Song.id))
                .where(Song.event_id == event_id)
                .group_by(Song.submitted_by_id)
            ).all()
        )
    )
    return [(user, int(song_counts[user.id])) for user in users]


def _selected_author_candidates(db: Session, event_id: int) -> list[tuple[int, str]]:
    eligible = _eligible_author_users(db, event_id)
    selected_rows = list(db.scalars(
        select(GuessAuthorCandidate).where(GuessAuthorCandidate.event_id == event_id)
    ).all())
    display_overrides = {row.user_id: row.display_id.strip() for row in selected_rows}
    selected_ids = set(display_overrides)
    return [
        (user.id, display_overrides.get(user.id) or user.user_code)
        for user, _ in eligible
        if user.id in selected_ids
    ]


def _extracted_source(db: Session, chart: GuessChart):
    from app.modules.chart_storage import is_extracted_storage

    source_id = chart.source_submission_id
    if source_id is None:
        return None
    if chart.source_submission_type in {"normal", "j", "exhibition"}:
        submission = db.get(Submission, source_id)
        if submission and submission.event_id == chart.event_id and is_extracted_storage(submission.storage_path):
            return submission.storage_path, "chart-package.zip", ("submission", submission.id)
        return None
    if chart.source_submission_type == "admin":
        archive = db.get(AdminGuessArchive, source_id)
        if archive and archive.event_id == chart.event_id and is_extracted_storage(archive.storage_path):
            return archive.storage_path, archive.file_name, ("admin", archive.id)
    return None


def _generated_chart_download(db: Session, chart: GuessChart, *, style: str):
    from app.modules.chart_storage import chart_zip_response, zip_download_name

    source = _extracted_source(db, chart)
    if source is None:
        return None
    storage_path, file_name, _ = source
    download_name = _chart_download_name(
        chart,
        "chart-package.zip" if style == "public" else zip_download_name(file_name),
    )
    return chart_zip_response(storage_path, download_name, style=style)


def _generated_chart_metadata(db: Session, chart: GuessChart, *, style: str, download_path: str) -> dict | None:
    from app.modules.chart_storage import chart_zip_size, zip_download_name

    source = _extracted_source(db, chart)
    if source is None:
        return None
    storage_path, file_name, _ = source
    download_name = _chart_download_name(
        chart,
        "chart-package.zip" if style == "public" else zip_download_name(file_name),
    )
    try:
        size = chart_zip_size(storage_path, style=style)
    except Exception as exc:
        raise HTTPException(status_code=404, detail="该谱面没有可下载的投稿文件") from exc
    return {
        "download_url": f"{get_settings().api_prefix}{download_path}",
        "file_name": download_name,
        "file_size": size,
    }


def _resolve_archive(
    db: Session,
    chart: GuessChart,
) -> tuple[Path | str, str, tuple[str, int | str], int, bool] | None:
    source_id = chart.source_submission_id
    if source_id is not None and chart.source_submission_type in {"normal", "j", "exhibition"}:
        submission = db.get(Submission, source_id)
        if submission and submission.event_id == chart.event_id and submission.public_storage_path:
            store = get_object_store()
            if store.backend == "r2":
                try:
                    size = submission.public_file_size or store.head(submission.public_storage_path).size
                except Exception:
                    return None
                return submission.public_storage_path, "chart-package.zip", ("submission", submission.id), size, True
            path = absolute_storage_path(submission.public_storage_path)
            return path, "chart-package.zip", ("submission", submission.id), path.stat().st_size if path.is_file() else 0, False
        # Never fall back to the original upload: it can disclose account or file names.
        return None
    if source_id is not None and chart.source_submission_type == "admin":
        archive = db.get(AdminGuessArchive, source_id)
        if archive and archive.event_id == chart.event_id:
            path = absolute_storage_path(archive.storage_path)
            return path, archive.file_name, ("admin", archive.id), archive.file_size, False
    if chart.storage_path:
        path = absolute_storage_path(chart.storage_path)
        return path, Path(chart.storage_path).name, ("path", chart.storage_path), path.stat().st_size if path.is_file() else 0, False
    return None


def _chart_download_name(
    chart: GuessChart,
    file_name: str,
    *,
    include_id: bool = False,
) -> str:
    source_label = "自选" if chart.is_self_selected else "非自选"
    prefix = f"{chart.id}_" if include_id else ""
    return safe_download_name(
        f"{prefix}{chart.title}_{chart.level}_{source_label}_{file_name}",
        f"chart_{chart.id}_{source_label}{Path(file_name).suffix}",
    )


def _named_chart_downloads(
    db: Session,
    charts: list[GuessChart],
    missing_ids: list[int],
) -> tuple[list[tuple[GuessChart, Path | str, str, int, bool, str]], list[str]]:
    selected: list[tuple[GuessChart, Path | str, str, int, bool]] = []
    seen_sources: set[tuple[str, int | str]] = set()
    skipped: list[str] = [f"谱面 ID {chart_id} 不存在" for chart_id in missing_ids]
    total_size = 0
    for chart in charts:
        extracted = _extracted_source(db, chart)
        if extracted is not None:
            from app.modules.chart_storage import extracted_source_size

            location, file_name, source_key = extracted
            source = (location, "chart-package.zip", source_key, extracted_source_size(location), False)
        else:
            source = _resolve_archive(db, chart)
        if not source:
            skipped.append(f"ID {chart.id}《{chart.title}》没有投稿来源")
            continue
        location, file_name, source_key, file_size, remote = source
        if source_key in seen_sources:
            skipped.append(f"ID {chart.id}《{chart.title}》与已选谱面共用投稿文件，已去重")
            continue
        extracted = _extracted_source(db, chart)
        if extracted is None and not remote and not Path(location).is_file():
            skipped.append(f"ID {chart.id}《{chart.title}》投稿文件不存在")
            continue
        seen_sources.add(source_key)
        total_size += file_size
        if total_size > MAX_BATCH_SOURCE_BYTES:
            raise HTTPException(status_code=413, detail="所选投稿原文件总量不能超过 10 GiB")
        selected.append((chart, location, file_name, file_size, remote))
    if not selected:
        raise HTTPException(status_code=404, detail="所选谱面均无可下载文件")

    named: list[tuple[GuessChart, Path | str, str, int, bool, str]] = []
    used_names: set[str] = set()
    for chart, location, file_name, file_size, remote in selected:
        base = _chart_download_name(chart, file_name, include_id=True)
        name = base
        counter = 2
        while name.casefold() in used_names:
            name = f"{Path(base).stem}_{counter}{Path(base).suffix}"
            counter += 1
        used_names.add(name.casefold())
        named.append((chart, location, file_name, file_size, remote, name))
    return named, skipped


def _chart_r2_downloads(
    db: Session,
    charts: list[GuessChart],
    missing_ids: list[int],
) -> list[dict]:
    store = get_object_store()
    files: list[dict] = []
    named, _skipped = _named_chart_downloads(db, charts, missing_ids)
    for _chart, location, _file_name, file_size, remote, name in named:
        if not remote:
            raise HTTPException(status_code=409, detail="批量下载文件不在对象存储中")
        files.append(
            {
                "download_url": store.create_download_url(str(location), name),
                "file_name": name,
                "file_size": file_size,
            }
        )
    return files


def _prepare_chart_zip(
    db: Session,
    charts: list[GuessChart],
    missing_ids: list[int],
) -> PreparedZip:
    from tempfile import TemporaryDirectory

    from app.modules.chart_storage import is_extracted_storage, write_chart_zip

    named, skipped = _named_chart_downloads(db, charts, missing_ids)
    entries: list[DownloadEntry] = []
    generated = TemporaryDirectory(prefix="zppz-guess-batch-")
    try:
        for index, (_chart, location, _file_name, file_size, remote, name) in enumerate(named):
            if is_extracted_storage(str(location)):
                target = Path(generated.name) / f"{index}.zip"
                write_chart_zip(target, str(location), style="public")
                entries.append(DownloadEntry(path=target, archive_name=name))
            elif remote:
                entries.append(
                    DownloadEntry(
                        path=None,
                        archive_name=name,
                        data=get_object_store().chunks(str(location), file_size),
                        data_size=file_size,
                    )
                )
            else:
                entries.append(DownloadEntry(path=Path(location), archive_name=name))
        prepared = prepare_streaming_zip(entries, file_name="guess-charts.zip", report="\n".join(skipped))
        prepared.cleanup = generated.cleanup
        return prepared
    except Exception:
        generated.cleanup()
        raise
