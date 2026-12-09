"""한글 문서 보기 (RHWP) — 서버 API (/api/x/rhwp_viewer/...)."""

from pathlib import Path
from typing import Any, Dict, List

from fastapi import HTTPException
from fastapi.responses import FileResponse

from backend.addons.sdk import Sdk
from backend.config import ATTACHMENTS_DIR
from backend.db.connection import db_session
from backend.routers.common import resolve_safe_attachment_path

sdk = Sdk("rhwp_viewer")
router = sdk.router()

_HWP_EXTS = ("hwp", "hwpx", "hml")


def _normalize_ext(raw_ext: str, filename: str) -> str:
    ext = str(raw_ext or "").strip().lower().lstrip(".")
    if not ext and filename and "." in filename:
        ext = filename.rsplit(".", 1)[-1].lower()
    return ext


@router.get("/attachments", level=2)
def list_hwp_attachments():
    """현재 활성 서재의 논문·컬렉션 첨부문서 중 HWP/HWPX/HML 목록을 반환한다."""
    items: List[Dict[str, Any]] = []
    with db_session() as conn:
        cur = conn.cursor()
        tables = {
            r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if "paper_attachments" in tables and "papers" in tables:
            cur.execute(
                """
                SELECT a.id, a.paper_id, a.filename, a.original_name, a.file_size, a.file_ext, a.updated_at,
                       p.title AS paper_title, p.authors AS paper_authors, p.year AS paper_year
                FROM paper_attachments a
                JOIN papers p ON p.id = a.paper_id
                WHERE COALESCE(p.is_deleted, 0) = 0
                ORDER BY a.updated_at DESC, a.id DESC
                """
            )
            for row in cur.fetchall():
                d = dict(row)
                ext = _normalize_ext(d.get("file_ext", ""), d.get("original_name") or d.get("filename") or "")
                if ext not in _HWP_EXTS:
                    continue
                items.append({
                    "kind": "paper",
                    "id": d["id"],
                    "paper_id": d["paper_id"],
                    "collection_id": None,
                    "name": d.get("original_name") or d.get("filename") or f"document.{ext}",
                    "ext": ext,
                    "file_size": int(d.get("file_size") or 0),
                    "updated_at": d.get("updated_at") or "",
                    "owner_title": d.get("paper_title") or f"논문 #{d['paper_id']}",
                    "owner_meta": " · ".join(
                        p for p in (str(d.get("paper_authors") or "").strip(), str(d.get("paper_year") or "").strip()) if p
                    ),
                })

        if "collection_attachments" in tables and "collections" in tables:
            cur.execute(
                """
                SELECT a.id, a.collection_id, a.filename, a.original_name, a.file_size, a.file_ext, a.updated_at,
                       c.name AS collection_name
                FROM collection_attachments a
                JOIN collections c ON c.id = a.collection_id
                ORDER BY a.updated_at DESC, a.id DESC
                """
            )
            for row in cur.fetchall():
                d = dict(row)
                ext = _normalize_ext(d.get("file_ext", ""), d.get("original_name") or d.get("filename") or "")
                if ext not in _HWP_EXTS:
                    continue
                items.append({
                    "kind": "collection",
                    "id": d["id"],
                    "paper_id": None,
                    "collection_id": d["collection_id"],
                    "name": d.get("original_name") or d.get("filename") or f"document.{ext}",
                    "ext": ext,
                    "file_size": int(d.get("file_size") or 0),
                    "updated_at": d.get("updated_at") or "",
                    "owner_title": d.get("collection_name") or f"컬렉션 #{d['collection_id']}",
                    "owner_meta": "컬렉션 첨부",
                })

    items.sort(key=lambda x: (str(x.get("updated_at") or ""), int(x.get("id") or 0)), reverse=True)
    return {"items": items, "count": len(items)}


@router.get("/attachments/{kind}/{att_id}/raw", level=2)
def download_hwp_attachment_raw(kind: str, att_id: int):
    """활성 서재 컨텍스트에서 지정한 HWP/HWPX/HML 첨부문서 바이트를 반환한다."""
    if kind not in ("paper", "collection"):
        raise HTTPException(status_code=400, detail="지원하지 않는 첨부 종류입니다.")

    with db_session() as conn:
        cur = conn.cursor()
        tables = {
            r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if kind == "paper":
            if "paper_attachments" not in tables or "papers" not in tables:
                raise HTTPException(status_code=404, detail="첨부문서를 찾을 수 없습니다.")
            cur.execute(
                """
                SELECT a.id, a.filename, a.original_name, a.file_ext
                FROM paper_attachments a
                JOIN papers p ON p.id = a.paper_id
                WHERE a.id = ? AND COALESCE(p.is_deleted, 0) = 0
                """,
                (int(att_id),),
            )
        else:
            if "collection_attachments" not in tables:
                raise HTTPException(status_code=404, detail="첨부문서를 찾을 수 없습니다.")
            cur.execute(
                "SELECT id, filename, original_name, file_ext FROM collection_attachments WHERE id = ?",
                (int(att_id),),
            )
        row = cur.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="첨부문서를 찾을 수 없습니다.")

    d = dict(row)
    ext = _normalize_ext(d.get("file_ext", ""), d.get("original_name") or d.get("filename") or "")
    if ext not in _HWP_EXTS:
        raise HTTPException(status_code=400, detail="한글 문서(HWP/HWPX/HML)가 아닙니다.")

    path = resolve_safe_attachment_path(Path(str(ATTACHMENTS_DIR)), d["filename"])

    return FileResponse(
        str(path),
        media_type="application/octet-stream",
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )
