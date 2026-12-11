"""异步 SQLAlchemy 引擎与会话。"""
from __future__ import annotations

from collections.abc import AsyncGenerator

from sqlalchemy.ext.asyncio import (
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase

from config import get_settings

settings = get_settings()

engine = create_async_engine(settings.database_url, echo=False, future=True)
SessionLocal = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)


class Base(DeclarativeBase):
    pass


async def init_db() -> None:
    # 确保数据目录存在（SQLite 文件路径）
    import os

    db_path = settings.database_url.split("///", 1)[-1]
    data_dir = os.path.dirname(db_path)
    os.makedirs(data_dir, exist_ok=True)

    import models  # noqa: F401  确保模型已注册

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    # v5.7.1：建库后立即收紧权限，防止删卷重建后新库回到默认 644。
    # 目录 700 兜住运行时新建的 -wal/-shm（默认按 umask 可能 644）。
    harden_data_perms(data_dir)


def harden_data_perms(data_dir: str) -> None:
    """数据目录 700、其中所有 db/备份/密钥文件 600。失败不阻断启动。"""
    import glob
    import os

    try:
        os.chmod(data_dir, 0o700)
        patterns = ("*.db", "*.db-wal", "*.db-shm", "*.json", "*.json.bak*")
        for pat in patterns:
            for fp in glob.glob(os.path.join(data_dir, pat)):
                if os.path.isfile(fp):
                    os.chmod(fp, 0o600)
    except OSError:
        # 非 root 运行或文件系统不支持时静默降级，不影响应用本身
        pass


async def get_session() -> AsyncGenerator[AsyncSession, None]:
    async with SessionLocal() as session:
        yield session
