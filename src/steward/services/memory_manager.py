"""Markdown 记忆管理器——管理 ~/.steward_brain/ 目录下的规则与记忆文件。"""

from __future__ import annotations

import os
import re
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import structlog

from steward.core.storage import atomic_write, storage_lock

logger = structlog.get_logger("memory_manager")

# 子目录定义
SUBDIRS = ("rules", "projects", "people", "journal")


class MemoryManager:
    """管理 ~/.steward_brain/ 目录下的 Markdown 记忆文件。

    设计原则：
    - 不使用 RAG / 向量检索；大模型通过 bash 命令（ls/cat/grep）主动查找
    - 严格的文件夹结构与命名契约
    - 对用户完全透明，可随时手工编辑
    """

    def __init__(
        self, brain_dir: str = "~/.steward_brain", timezone: str = "Asia/Shanghai"
    ) -> None:
        self._tz = ZoneInfo(timezone)
        self._brain_dir = Path(brain_dir).expanduser().resolve()

    @property
    def brain_dir(self) -> Path:
        """返回记忆根目录。"""
        return self._brain_dir

    def _path(self, relative: str) -> Path:
        path = Path(relative)
        if path.anchor or ".." in path.parts or "\x00" in relative:
            raise ValueError("invalid memory path")
        target = self._brain_dir / path
        if target.resolve() != target or target.is_symlink():
            raise ValueError("invalid memory path")
        return target

    def _directory(self, subdir: str | None) -> Path:
        if subdir and subdir not in SUBDIRS:
            raise ValueError("invalid memory directory")
        return self._path(subdir or "")

    @staticmethod
    def _append(path: Path, header: str, content: str) -> None:
        with storage_lock:
            path.parent.mkdir(parents=True, exist_ok=True)
            if path.exists() and not path.is_file():
                raise ValueError("invalid memory file")
            flags = os.O_APPEND | os.O_CREAT | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0)
            with os.fdopen(os.open(path, flags, 0o600), "a", encoding="utf-8") as stream:
                prefix = "\n---\n" if stream.tell() else header
                stream.write(f"{prefix}\n{content}\n")

    # ── 初始化 ──────────────────────────────────────────

    def ensure_structure(self) -> None:
        """首次启动时创建目录结构。"""
        for sub in SUBDIRS:
            self._path(sub).mkdir(parents=True, exist_ok=True)

        readme = self._path("README.md")
        if not readme.exists():
            atomic_write(
                readme,
                "# Steward Brain\n\n"
                "此目录由 Steward Agent 自动管理。\n"
                "你可以随时手动编辑任何 `.md` 文件，Agent 下次读取时会自动对齐。\n\n"
                "## 目录结构\n\n"
                "- `rules/` — 持久规则（偏好、分类策略等）\n"
                "- `projects/` — 按项目维度的记忆\n"
                "- `people/` — 按人物维度的记忆\n"
                "- `journal/` — 按日期的事件日志\n",
            )
        logger.info("brain_structure_ensured", path=str(self._brain_dir))

    # ── 写入 ──────────────────────────────────────────

    def write_journal(self, content: str, date: str | None = None) -> Path:
        """追加当日日志。"""
        now = datetime.now(self._tz)
        date = now.strftime("%Y%m%d") if date is None else date
        if not re.fullmatch("[0-9]{8}", date):
            raise ValueError("invalid journal date")
        filepath = self._path(f"journal/{date}.md")
        self._append(filepath, f"# 日志 {date}\n", f"### {now:%H:%M:%S}\n\n{content}")
        logger.info("journal_written", date=date)
        return filepath

    def write_rule(self, name: str, content: str) -> Path:
        """创建或覆盖规则文件。"""
        safe_name = self._sanitize_name(name)
        filepath = self._path(f"rules/rule_{safe_name}.md")
        atomic_write(filepath, f"# 规则: {name}\n\n{content}\n")
        logger.info("rule_written", name=safe_name)
        return filepath

    def write_project_memo(self, project: str, content: str, month: str | None = None) -> Path:
        """创建或追加项目记忆。"""
        month = datetime.now(self._tz).strftime("%Y%m") if month is None else month
        if not re.fullmatch("[0-9]{6}", month):
            raise ValueError("invalid project month")
        safe_name = self._sanitize_name(project)
        filepath = self._path(f"projects/proj_{safe_name}_{month}.md")
        self._append(filepath, f"# 项目: {project} ({month})\n", content)
        logger.info("project_memo_written", project=safe_name, month=month)
        return filepath

    def write_person_memo(self, person: str, content: str) -> Path:
        """创建或追加人物记忆。"""
        safe_name = self._sanitize_name(person)
        filepath = self._path(f"people/person_{safe_name}.md")
        self._append(filepath, f"# 人物: {person}\n", content)
        logger.info("person_memo_written", person=safe_name)
        return filepath

    # ── 读取 ──────────────────────────────────────────

    def list_files(self, subdir: str = "", pattern: str = "*.md") -> list[dict[str, str]]:
        """列出指定子目录下的文件。"""
        base = self._directory(subdir)
        if not base.exists():
            return []

        if Path(pattern).name != pattern:
            raise ValueError("invalid pattern")
        files = sorted(base.glob(pattern))
        return [
            {
                "name": f.name,
                "path": str(f.relative_to(self._brain_dir)),
                "size": str(f.stat().st_size),
            }
            for f in files
            if not f.is_symlink() and f.is_file()
        ]

    def read_file(self, relative_path: str) -> str | None:
        """读取文件内容（相对于 brain_dir）。"""
        try:
            filepath = self._path(relative_path)
            if filepath.suffix == ".md" and filepath.is_file():
                return filepath.read_text(encoding="utf-8")
        except OSError, ValueError:
            return None
        return None

    def search(self, keyword: str, subdir: str | None = None) -> list[dict[str, str]]:
        """在指定范围内搜索关键词，返回匹配结果。"""
        base = self._directory(subdir)
        if not base.exists():
            return []

        results: list[dict[str, str]] = []
        for md_file in sorted(base.rglob("*.md")):
            if md_file.is_symlink() or not md_file.is_file():
                continue
            try:
                content = md_file.read_text(encoding="utf-8")
            except OSError, UnicodeError:
                continue
            for i, line in enumerate(content.splitlines(), 1):
                if keyword.lower() in line.lower():
                    results.append(
                        {
                            "file": str(md_file.relative_to(self._brain_dir)),
                            "line": str(i),
                            "content": line.strip()[:120],
                        }
                    )
                    if len(results) >= 50:
                        return results

        return results

    # ── 工具 ──────────────────────────────────────────

    @staticmethod
    def _sanitize_name(name: str) -> str:
        """将名称转为安全的文件名片段。"""
        safe = re.sub(r"[^\w\u4e00-\u9fff-]", "_", name.strip().lower())
        return safe[:60] or "unnamed"
