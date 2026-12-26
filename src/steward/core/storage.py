"""运行时配置和 Markdown 文件的本地持久化。"""

import json
import logging
import os
from collections.abc import Callable
from functools import wraps
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import RLock
from typing import Any
from uuid import uuid4

storage_lock = RLock()
logger = logging.getLogger(__name__)


def synchronized[**P, T](method: Callable[P, T]) -> Callable[P, T]:
    """将一次同步配置更新及持久化串行化。"""

    @wraps(method)
    def locked(*args: P.args, **kwargs: P.kwargs) -> T:
        with storage_lock:
            return method(*args, **kwargs)

    return locked


def atomic_write(path: Path, text: str) -> None:
    """同目录写入私有临时文件，成功后一次替换。"""
    with storage_lock:
        path.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            temp = Path(stream.name)
            try:
                stream.write(text.encode("utf-8"))
                stream.flush()
                os.fsync(stream.fileno())
                stream.close()
                temp.replace(path)
            finally:
                temp.unlink(missing_ok=True)


def load_object(path: Path) -> dict[str, Any]:
    """保留损坏文件以便恢复，其他读取错误交给调用方处理。"""
    with storage_lock:
        try:
            raw = path.read_bytes()
            if path.stat().st_mode & 0o077:
                path.chmod(0o600)
        except FileNotFoundError:
            return {}
        try:
            payload = json.loads(raw.decode("utf-8"))
            if isinstance(payload, dict):
                return payload
        except ValueError, RecursionError:
            pass
        backup = path.with_name(f"{path.name}.corrupt.{uuid4().hex}")
        path.replace(backup)
        logger.error("Invalid runtime configuration saved to %s", backup)
        return {}
