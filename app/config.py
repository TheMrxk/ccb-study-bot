"""环境配置：账号密码只从环境读取，不打印不落库明文。"""
from __future__ import annotations

from functools import lru_cache
import os

from pydantic_settings import BaseSettings, SettingsConfigDict

ENV_FILE = os.environ.get("ENV_FILE", ".env")


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=ENV_FILE, extra="ignore")

    ccb_username: str = ""
    ccb_password: str = ""

    web_port: int = 8090

    heartbeat_min: int = 30
    heartbeat_max: int = 60
    # 并发上限：0=无限制。防风控建议保守 2-3
    concurrency: int = 0
    jitter: bool = True
    token_refresh_on_401: bool = True

    database_url: str = "sqlite+aiosqlite:////data/ccb_course.db"

    # v5.0：中心化登录与会员授权（控制中心公网地址 + HMAC 密钥）。
    # 两者配齐走完整会员闸门；缺任一 = 私有/自部署，恒放行（沿用 license_client 分流）。
    license_server_url: str = ""
    license_secret: str = ""

    # v5.7 请求级会话签名密钥；留空则回退 license_secret，再缺则启动随机
    session_secret: str = ""

    api_base: str = "https://api.u.ccb.com"
    component_base: str = "https://component.u.ccb.com"

    request_timeout: float = 20.0


@lru_cache
def get_settings() -> Settings:
    return Settings()
