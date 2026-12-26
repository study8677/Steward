"""日志初始化模块，负责结构化日志配置。"""

from __future__ import annotations

import base64
import logging
import re
import sys
from typing import Any

import structlog

_SENSITIVE_KEY = re.compile(r"password|secret|token|authorization|api[_-]?key", re.I)
_TOKEN_COUNT = re.compile(
    r"(?:total|prompt|completion|input|output|cached|reasoning|max)_tokens|token_count", re.I
)
# 只在协议名开头尝试匹配，避免在长连字符、点分或加号串上重复扫描。
_URL_USERINFO = re.compile(
    r"""(?<![\w+.-])([a-z][a-z0-9+.-]*://)[^:/?#@\s"',;<>()\[\]{}]*:[^/?#\s"',;<>()\[\]{}]*@""",
    re.I,
)
_BASIC = re.compile(r"""\bBasic[ \t]+([a-z0-9+/]+={0,2})(?=$|[\s,;."'!?)}\]>])""", re.I)
_BEARER = re.compile(r"""\bBearer\s+(?:\[REDACTED\]|[^\s,;"')\]}>]+)""", re.I)
_CREDENTIAL = re.compile(
    rf"""
    (?<![\w-])(?<!://)
    (?P<prefix>
        (?P<quote>["'])?
        (?=[\w-]*(?:{_SENSITIVE_KEY.pattern}))(?P<key>[\w-]+)
        (?(quote)(?P=quote))
        [ \t]*(?:=|:(?!//))[ \t]*
    )
    (?P<value>
        "(?:\\.|[^"\\])*" | '(?:\\.|[^'\\])*'
        | (?:(?:Bearer|Basic)\s+)?
          (?(quote)[^\s,;&}}\]]+|[^\s,;&]+)  # 仅在引号键之后保留 JSON 结束符
    )
    """,
    re.I | re.X,
)


def _is_token_count(key: str, value: Any) -> bool:
    return bool(_TOKEN_COUNT.fullmatch(key)) and str(value).isdecimal()


def _redact_credential(match: re.Match[str]) -> str:
    if _is_token_count(match["key"], match["value"]):
        return match[0]
    quote = match["quote"] or ""
    return f"{match['prefix']}{quote}[REDACTED]{quote}"


def _redact_basic(match: re.Match[str]) -> str:
    # 没有 Authorization 键时，只处理编码了 user:password 的 Basic 凭据。
    token = match[1]
    padded = token + "=" * (-len(token) % 4)
    try:
        credentials = base64.b64decode(padded, validate=True).decode("utf-8")
    except ValueError:
        return match[0]
    return "Basic [REDACTED]" if ":" in credentials and credentials.isprintable() else match[0]


def _redact(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            key: "[REDACTED]"
            if _SENSITIVE_KEY.search(str(key)) and not _is_token_count(str(key), item)
            else _redact(item)
            for key, item in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [_redact(item) for item in value]
    if isinstance(value, str):
        value = _URL_USERINFO.sub(r"\1[REDACTED]@", value)
        value = _CREDENTIAL.sub(_redact_credential, value)
        value = _BASIC.sub(_redact_basic, value)
        return _BEARER.sub("Bearer [REDACTED]", value)
    return value


def configure_logging(log_level: str) -> None:
    """初始化标准日志和 structlog。"""
    level = getattr(logging, log_level.upper(), logging.INFO)
    logging.basicConfig(
        level=level,
        format="%(message)s",
        stream=sys.stdout,
    )

    structlog.configure(
        processors=[
            structlog.contextvars.merge_contextvars,
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso"),
            structlog.processors.dict_tracebacks,
            lambda _logger, _method, event: _redact(event),
            structlog.processors.JSONRenderer(),
        ],
        wrapper_class=structlog.make_filtering_bound_logger(level),
        cache_logger_on_first_use=True,
    )


def get_logger(**kwargs: Any) -> Any:
    """返回绑定上下文后的 logger。"""
    return structlog.get_logger().bind(**kwargs)
