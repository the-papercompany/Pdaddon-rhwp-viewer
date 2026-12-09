"""한글문서 뷰어 — 상태 훅."""

from pathlib import Path


def status(sdk):
    wasm_path = Path(__file__).resolve().parent / "static" / "rhwp_bg.wasm"
    if not wasm_path.is_file():
        return {"state": "error", "message": "WASM 파일 누락"}
    return {"state": "ready"}
