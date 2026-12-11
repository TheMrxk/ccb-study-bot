"""FastAPI 入口：API 路由 + Web 页面。

身份：建行用户名即唯一身份；不设面板账号。
v5.7 起当前登录身份改为请求级会话（签名 Cookie + contextvars，
见 services/session.py），不再用进程全局 get_current_ccb()，杜绝多请求串号。
课程/视频按 owner_ccb 隔离。
"""
from __future__ import annotations

import json
import asyncio
import hashlib
import hmac
import logging
import random
import re
import time
from datetime import datetime
from zoneinfo import ZoneInfo

from pydantic import BaseModel
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Form, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from sqlalchemy import func, select

from database import SessionLocal, init_db
from models import Announcement, Course, StudyItem, Video
from announcements import ANNOUNCEMENTS
from services.runner import runner
from services.scanner import scan_all
from services.sync import sync_course, sync_workshop
from services import qr_client, qr_history
from services import license_client
from services import camp as camp_svc
from services import session as session_svc
from services.session import (
    COOKIE_NAME as SESSION_COOKIE,
    get_current_ccb,
    set_current_ccb,
    reset_current_ccb,
    make_session_cookie,
    parse_session_cookie,
    login_rate_limited,
    record_login_failure,
    record_login_success,
    client_ip,
)

# ---- AI 接入层（vendored aikit）----
# 配置落 /data/aikit.json（持久化卷，密钥 0600）；只做配置与连接测试，暂不接业务。
from aikit import AI, ConfigStore, StoredChannel  # noqa: E402
from aikit.presets import ALL_PRESETS as AI_PRESETS  # noqa: E402

AI_CONFIG_PATH = "/data/aikit.json"
_ai_store: ConfigStore | None = None


def ai_store() -> ConfigStore:
    """单例配置仓库（每次读盘以拿到最新；前台保存后立即可见）。"""
    global _ai_store
    if _ai_store is None:
        _ai_store = ConfigStore(path=AI_CONFIG_PATH, use_env=False)
    else:
        _ai_store.load()
    return _ai_store

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)

WEB_DIR = Path(__file__).parent / "web"
UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)
NO_STORE = "no-store, no-cache, must-revalidate, max-age=0"


@asynccontextmanager
async def lifespan(app: FastAPI):
    # v5.0：初始化会员授权客户端（中心地址/密钥来自 settings；缺省=私有恒放行）
    from config import get_settings as _get_settings
    license_client.init_from_settings(_get_settings())
    await init_db()
    # v5.7：身份改由每请求的签名 Cookie 决定（contextvars），启动不再设置全局身份。
    # 仍调 load_cached_account 仅用于触发断点续刷的账户可用性判断。
    await runner.load_cached_account()
    # 断点续刷：重建容器/重启后自动把刷到一半的 running 视频续上
    try:
        await runner.resume_interrupted()
    except Exception:  # noqa: BLE001
        logger.warning("启动断点续刷失败（不影响启动）", exc_info=True)
    yield


app = FastAPI(title="CCB Course Bot", lifespan=lifespan)

from services.login import LoginError  # noqa: E402


@app.exception_handler(LoginError)
async def login_error_handler(request: Request, exc: LoginError):
    """未登录/会话失效统一返回 401 JSON，前端据此跳登录页，不再裸 500。"""
    return JSONResponse(
        {"ok": False, "error": str(exc) or "未登录", "code": "not_authenticated"},
        status_code=401,
    )
templates = Jinja2Templates(directory=str(WEB_DIR / "templates"))
app.mount("/static", StaticFiles(directory=str(WEB_DIR / "static")), name="static")

STATIC_DIR = WEB_DIR / "static"


@app.get("/manifest.webmanifest", include_in_schema=False)
async def root_manifest():
    data = (STATIC_DIR / "manifest.webmanifest").read_bytes()
    return Response(content=data, media_type="application/manifest+json")


@app.get("/sw.js", include_in_schema=False)
async def root_sw():
    data = (STATIC_DIR / "sw.js").read_bytes()
    return Response(
        content=data, media_type="application/javascript",
        headers={"Service-Worker-Allowed": "/"},
    )


@app.middleware("http")
async def session_context(request: Request, call_next):
    """v5.7：每个请求从签名 Cookie 解析身份，写入 contextvars，请求结束复位。

    contextvars 在本请求的 await 链路内隔离；后台 create_task 会在创建点
    复制当前上下文，身份随任务带走，不依赖任何进程全局变量。
    """
    ccb = parse_session_cookie(request.cookies.get(SESSION_COOKIE))
    token = set_current_ccb(ccb)
    try:
        return await call_next(request)
    finally:
        reset_current_ccb(token)


@app.middleware("http")
async def no_html_cache(request: Request, call_next):
    # v5.0 会员闸门：启用模式下对动作类 POST 做 member_token 三道校验
    # （验签→验 exp→完整路径查 features）；私有/自部署未配中心则恒放行。
    # 只读 GET、登录/登出/公告不拦；非会员可浏览/加课/单节刷课，会员功能 403 三态。
    # v5.7：身份取自请求级 contextvars（不再用进程全局 current_ccb）。
    if license_client.license_enabled() and request.method == "POST" \
            and _is_action_request(request.url.path):
        ccb = get_current_ccb()
        try:
            await asyncio.to_thread(
                license_client.guard, ccb, request.url.path, APP_VERSION)
        except license_client.GuardDenied as denied:
            return JSONResponse(
                {"ok": False, "error": denied.message,
                 "code": denied.code, "need_membership": True},
                status_code=403)
    resp: Response = await call_next(request)
    if "text/html" in resp.headers.get("content-type", ""):
        resp.headers["Cache-Control"] = NO_STORE
        resp.headers["Pragma"] = "no-cache"
    return resp


def _is_action_request(path: str) -> bool:
    """是否进入会员闸门。登录/登出/公告绝不拦；其余 POST 交 guard 分级。"""
    # 登录/登出/公告已读：未登录也要能用
    if path in ("/api/login", "/api/logout", "/api/announcement/read"):
        return False
    # 其余 POST 都进 guard；基础级（capture/courses 入库/videos 单节）在 guard 内判 None 放行
    return True


def _video_dict(v: Video) -> dict:
    pct = round(v.learned_seconds / v.duration * 100, 1) if v.duration else 0.0
    return {
        "id": v.id, "knowledge_id": v.knowledge_id, "title": v.title,
        "duration": round(v.duration, 1), "learned": round(v.learned_seconds, 1),
        "pct": min(100.0, pct), "status": v.status,
        "is_must": bool(v.is_must), "error": v.error,
        "running": runner.is_active(v.id),
    }


def _require_login() -> str:
    ccb = get_current_ccb()
    if not ccb:
        from services import login as login_svc
        raise login_svc.LoginError("未登录建行")
    return ccb


def _require_ai_login(request: Request) -> JSONResponse | None:
    """AI 设置 JSON 接口的登录校验：未登录直接 401 JSON（前端好识别）。"""
    if not get_current_ccb():
        return JSONResponse({"ok": False, "error": "未登录"}, status_code=401)
    return None


def extract_course_id(text: str) -> str:
    s = (text or "").strip()
    m = UUID_RE.search(s)
    return m.group(0) if m else s


# ==================== 建行登录 ====================

@app.get("/login", response_class=HTMLResponse)
async def login_page(request: Request):
    if get_current_ccb() and await runner.is_user_logged_in(get_current_ccb()):
        return HTMLResponse('<script>location.href="/";</script>')
    return templates.TemplateResponse(
        "login.html", {"request": request, "error": ""}
    )


@app.post("/api/login")
async def api_login(request: Request, username: str = Form(""), password: str = Form("")):
    ip = client_ip(request)
    if login_rate_limited(ip):
        return JSONResponse(
            {"ok": False, "error": "失败次数过多，请 1 分钟后再试"},
            status_code=429)
    try:
        data = await runner.login(username.strip(), password)
        ccb = data.get("username") or username.strip()
    except Exception as exc:  # noqa: BLE001
        record_login_failure(ip)
        logger.warning("login failed from %s: %s", ip, exc)
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    record_login_success(ip)
    # v5.7：下发签名会话 Cookie（HttpOnly + SameSite=Lax，天然挡跨站 POST）
    resp = JSONResponse({"ok": True, "username": ccb})
    resp.set_cookie(
        SESSION_COOKIE,
        make_session_cookie(ccb),
        max_age=7 * 24 * 3600,
        httponly=True,
        samesite="lax",
        path="/",
    )
    return resp


@app.post("/api/logout")
async def api_logout():
    ccb = get_current_ccb()
    if ccb:
        await runner.logout(ccb)
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(SESSION_COOKIE, path="/")
    return resp


@app.get("/api/status")
async def api_status():
    ccb = get_current_ccb()
    logged = bool(ccb and await runner.is_user_logged_in(ccb))
    cn_name = ""
    if ccb:
        try:
            cn_name = await runner.get_cn_name(ccb)
        except Exception:  # noqa: BLE001
            cn_name = ccb
    return {"logged_in": logged, "concurrency": runner.concurrency,
            "speed": runner.speed, "ccb_user": ccb or "",
            "cn_name": cn_name,
            "membership": _membership_snapshot(ccb) if ccb else None}


def _membership_snapshot(ccb: str) -> dict:
    """从本地缓存的 member_token 取会员态；私有模式/无令牌返回恒会员态占位。"""
    if not license_client.license_enabled():
        return {"active": True, "plan": "member", "features": [],
                "expires_at": None, "private": True}
    try:
        payload = license_client.get_payload(ccb, APP_VERSION)
        return {
            "active": payload.get("plan") == "member",
            "plan": payload.get("plan", "free"),
            "features": payload.get("features", []),
            # 真实会员到期（grant 维度，永久为 None），不是令牌 2h 的 exp
            "expires_at": license_client.membership_expires_at(ccb),
            "private": False,
        }
    except Exception:  # noqa: BLE001  令牌缺失/中心不可达：按 free 兜底，不阻断首页
        return {"active": False, "plan": "free", "features": [],
                "expires_at": None, "private": False}


class RedeemBody(BaseModel):
    card_code: str


@app.post("/api/redeem")
async def redeem_card(body: RedeemBody):
    """代理中心卡密兑换：用当前登录账号，成功后刷新本地 member_token。"""
    ccb = _require_login()
    if not license_client.license_enabled():
        return JSONResponse(
            {"ok": False, "error": "私有部署无需兑换"}, status_code=400)
    import httpx as _httpx
    from config import get_settings as _gs
    s = _gs()
    ts = str(int(time.time()))
    sign = hmac.new(
        s.license_secret.encode(), f"{ccb.lower()}\n{ts}".encode(),
        hashlib.sha256).hexdigest()
    try:
        # CF 隧道偶发 ConnectError，加一次重试（幂等查询型兑换，重复提交中心会判卡已用）
        data = None
        r = None
        last_exc: Exception | None = None
        for _attempt in range(2):
            try:
                async with _httpx.AsyncClient(timeout=15.0) as http:
                    r = await http.post(
                        f"{s.license_server_url.rstrip('/')}/api/redeem",
                        json={"ccb": ccb, "card_code": body.card_code},
                        headers={"Content-Type": "application/json",
                                 "X-Lic-Ts": ts, "X-Lic-Sign": sign})
                data = r.json()
                break
            except _httpx.HTTPError as exc:
                last_exc = exc
                import asyncio as _aio
                await _aio.sleep(1.0)
        if data is None or r is None:
            raise RuntimeError("redeem center unreachable") from last_exc
    except Exception as exc:  # noqa: BLE001
        logger.warning("redeem proxy failed: %s", type(exc).__name__)
        return JSONResponse(
            {"ok": False, "error": "授权服务器连接失败，请稍后重试"},
            status_code=502)
    if r.status_code != 200 or not data.get("ok"):
        return JSONResponse(
            {"ok": False, "error": data.get("error", "兑换失败")},
            status_code=400)
    # 兑换成功：缓存中心回的新令牌，立即生效
    mt = data.get("member_token") or ""
    new_mem = data.get("membership") or {}
    if mt:
        license_client.store_member_token(
            ccb, mt, new_mem.get("expires_at"))
    return {"ok": True, "membership": new_mem}


@app.post("/api/concurrency")
async def set_concurrency(value: int = Form(...)):
    if value != 0 and not (1 <= value <= 20):
        return JSONResponse(
            {"ok": False, "error": "并发数需为 0(无限制) 或 1-20"}, status_code=400
        )
    # v5.0：非会员并发上限 3（服务端强制，前端绕不过）；会员/私有模式不限
    if license_client.license_enabled() and (value == 0 or value > 3):
        ccb = get_current_ccb()
        if ccb:
            try:
                payload = license_client.get_payload(ccb, APP_VERSION)
                if payload.get("plan") != "member":
                    return JSONResponse(
                        {"ok": False,
                         "error": "非会员同时最多刷 3 个视频，开通会员可解锁更高并发",
                         "code": "free_concurrency_limit"}, status_code=403)
            except RuntimeError:
                # 令牌拿不到不在这里硬拦，交给动作闸门统一处理
                pass
    return {"ok": True, "concurrency": runner.set_concurrency(value)}


@app.post("/api/speed")
async def set_speed(value: float = Form(...)):
    try:
        speed = runner.set_speed(value)
    except ValueError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    return {"ok": True, "speed": speed}


# ==================== 专题班广场 ====================

@app.get("/workshops", response_class=HTMLResponse)
async def workshops_page(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""}
        )
    return templates.TemplateResponse(
        "workshops.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb())}
    )


@app.get("/redeem", response_class=HTMLResponse)
async def redeem_page(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""}
        )
    return templates.TemplateResponse(
        "redeem.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb())}
    )


# 网络自学「链接学习页」（绕开签名广场，粘贴链接直接学）
LEARN_PAGES = {
    "wk": {"name": "微课", "hint": "粘贴微课链接，或微课 ID"},
    "course": {"name": "课程", "hint": "粘贴课程链接，或课程 ID"},
    "case": {"name": "案例", "hint": "粘贴案例链接，或案例 ID"},
}


@app.get("/learn/{kind}", response_class=HTMLResponse)
async def learn_page(kind: str, request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""}
        )
    meta = LEARN_PAGES.get(kind)
    if meta is None:
        return JSONResponse({"error": "未知分类"}, status_code=404)
    return templates.TemplateResponse(
        "learn.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb()),
         "kind": kind,
         "page_name": meta["name"], "hint": meta["hint"]},
    )


# ==================== 网络自学封面广场 ====================
SQUARE_PAGES = {
    "wk": "微课广场",
    "course": "课程广场",
}


@app.get("/square/{kind}", response_class=HTMLResponse)
async def square_page(kind: str, request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""}
        )
    page_name = SQUARE_PAGES.get(kind)
    if page_name is None:
        return JSONResponse({"error": "未知分类"}, status_code=404)
    return templates.TemplateResponse(
        "square.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb()),
         "kind": kind, "page_name": page_name},
    )


# ==================== 全站搜索（课程/微课/专题班，复用 esSearch） ====================

SEARCH_KINDS = {"course": "课程", "wk": "微课", "workshop": "专题班"}


@app.get("/search", response_class=HTMLResponse)
async def search_page(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""}
        )
    return templates.TemplateResponse(
        "search.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb()),
         "kinds": SEARCH_KINDS},
    )


@app.get("/api/search")
async def api_search(request: Request, q: str = "", kind: str = "course",
                     page: int = 1, page_size: int = 20):
    """全站搜索代理：建行 esSearch 同源 token，本接口只做转发与字段规整。"""
    ccb = _require_login()
    q = (q or "").strip()
    if not q:
        return {"ok": True, "kind": kind, "total": 0, "items": [],
                "page": page, "keyword": ""}
    if kind not in SEARCH_KINDS:
        return JSONResponse({"ok": False, "error": "未知搜索分类"}, status_code=400)
    from services import es_search as es_svc
    from services.ccb_api import ApiError
    client = await runner.client_for_user(ccb)
    try:
        return await es_svc.es_search(client, q, kind, page, page_size)
    except ApiError as exc:
        return JSONResponse(
            {"ok": False, "error": str(exc)},
            status_code=exc.status_code if exc.status_code in (400, 401) else 502)
    except Exception as exc:  # noqa: BLE001
        logger.exception("es search failed")
        return JSONResponse({"ok": False, "error": f"搜索失败：{exc}"}, status_code=502)


# ==================== 一键抓取（Bookmarklet 回跳自动学习） ====================

@app.get("/capture", response_class=HTMLResponse)
async def capture(request: Request, url: str = "", text: str = "", title: str = ""):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""}
        )
    # 分享可能把链接放在 url 或 text（有的系统 text 含标题+URL）
    target = url.strip()
    if not target:
        t = text.strip()
        # 从 text 里抠 http 链接
        import re as _re
        m = _re.search(r'https?://\S+', t)
        target = m.group(0) if m else t
    return templates.TemplateResponse(
        "capture.html",
        {"request": request, "url": target,
         "cn_name": await runner.get_cn_name(get_current_ccb())},
    )


# ==================== 二维码浏览量 ====================

async def _require_login_page(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""}
        )
    return None


@app.get("/my-history", response_class=HTMLResponse)
async def my_history_page(request: Request):
    """学习足迹页（hf「学习足迹 · 全部」实时数据）。"""
    denied = await _require_login_page(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "my_history.html",
        {"request": request, "cn_name": ""},
    )


@app.get("/qr-visit", response_class=HTMLResponse)
async def qr_visit_page(request: Request):
    # v4.4.1: 不再 await runner.get_cn_name，避免登录态查询阻塞模板渲染；
    # v5.0 登录已收口到授权中心，cn_name 由中心登录返回，避免首屏被同步查询拖慢。
    # 改用前端 JS 在 DOMContentLoaded 后从 /api/status 异步补全侧边栏用户名。
    denied = await _require_login_page(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "qr_visit.html",
        {"request": request, "cn_name": ""},
    )


# ==================== AI 设置（aikit，仅配置与连接测试）====================

@app.get("/ai-settings", response_class=HTMLResponse)
async def ai_settings_page(request: Request):
    denied = await _require_login_page(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "ai_settings.html",
        {"request": request, "cn_name": ""},
    )


@app.get("/play-settings", response_class=HTMLResponse)
async def play_settings_page(request: Request):
    """播放设置：倍速 + 并发（v5.0 从首页顶栏迁入系统设置）。"""
    denied = await _require_login_page(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "play_settings.html",
        {"request": request, "cn_name": ""},
    )


@app.get("/api/ai/presets")
async def ai_presets(request: Request):
    denied = _require_ai_login(request)
    if denied:
        return JSONResponse({"ok": False, "error": "未登录"}, status_code=401)
    return {"ok": True, "presets": AI_PRESETS}


@app.get("/api/ai/config")
async def ai_get_config(request: Request):
    """返回脱敏配置（不回明文 key）。"""
    denied = _require_ai_login(request)
    if denied:
        return JSONResponse({"ok": False, "error": "未登录"}, status_code=401)
    view = ai_store().public_view()
    return {"ok": True, **view}


@app.post("/api/ai/channels")
async def ai_upsert_channel(request: Request):
    denied = _require_ai_login(request)
    if denied:
        return JSONResponse({"ok": False, "error": "未登录"}, status_code=401)
    b = await request.json()
    name = str(b.get("name") or "").strip()
    if not name:
        return JSONResponse({"ok": False, "error": "通道名必填"}, status_code=400)
    api_key = str(b.get("api_key") or "").strip()
    existing = ai_store().channels.get(name)
    if not api_key:
        if existing:                     # 编辑留空 = 保留原 key
            api_key = existing.api_key
    if not api_key:
        return JSONResponse({"ok": False, "error": "API Key 必填"}, status_code=400)
    store = ai_store()
    store.upsert_channel(
        name,
        StoredChannel(
            api_key=api_key,
            provider=str(b.get("provider") or "custom"),
            model=str(b.get("model") or ""),
            base_url=str(b.get("base_url") or ""),
            label=str(b.get("label") or "") or name,
            enabled=bool(b.get("enabled", True)),
        ),
        make_default=bool(b.get("make_default", True)),
    )
    store.save(AI_CONFIG_PATH)
    _invalidate_ai_health()
    return {"ok": True, "config": store.public_view()}


@app.post("/api/ai/channels/{name}/default")
async def ai_set_default(name: str, request: Request):
    denied = _require_ai_login(request)
    if denied:
        return JSONResponse({"ok": False, "error": "未登录"}, status_code=401)
    store = ai_store()
    try:
        store.set_default(name)
        store.save(AI_CONFIG_PATH)
        _invalidate_ai_health()
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    return {"ok": True}


@app.post("/api/ai/channels/{name}/toggle")
async def ai_toggle_channel(name: str, request: Request):
    denied = _require_ai_login(request)
    if denied:
        return JSONResponse({"ok": False, "error": "未登录"}, status_code=401)
    store = ai_store()
    ch = store.channels.get(name)
    if not ch:
        return JSONResponse({"ok": False, "error": "通道不存在"}, status_code=404)
    ch.enabled = not ch.enabled
    store.save(AI_CONFIG_PATH)
    _invalidate_ai_health()
    return {"ok": True, "enabled": ch.enabled}


@app.delete("/api/ai/channels/{name}")
async def ai_delete_channel(name: str, request: Request):
    denied = _require_ai_login(request)
    if denied:
        return JSONResponse({"ok": False, "error": "未登录"}, status_code=401)
    store = ai_store()
    store.remove_channel(name)
    store.save(AI_CONFIG_PATH)
    _invalidate_ai_health()
    return {"ok": True}


@app.post("/api/ai/test")
async def ai_test_connection(request: Request):
    """连接测试：已存通道名 或 内联配置（不落盘）。"""
    denied = _require_ai_login(request)
    if denied:
        return JSONResponse({"ok": False, "error": "未登录"}, status_code=401)
    b = await request.json()
    try:
        if b.get("channel"):
            store = ai_store()
            result = await AI(config=store, auto_failover=False).ping(b["channel"])
            if result.get("ok"):
                _invalidate_ai_health()  # 刚验证可用，顺手刷新健康缓存
        else:
            import tempfile
            fd, tmp = tempfile.mkstemp(prefix="aikit_", suffix=".json")
            Path(tmp).unlink(missing_ok=True)
            tmp_store = ConfigStore(path=tmp, use_env=False)
            tmp_store.upsert_channel(
                "_test",
                StoredChannel(
                    api_key=str(b.get("api_key") or ""),
                    provider=str(b.get("provider") or "custom"),
                    model=str(b.get("model") or ""),
                    base_url=str(b.get("base_url") or ""),
                ),
            )
            result = await AI(config=tmp_store, auto_failover=False).ping("_test")
        return {"ok": result.get("ok", False), "result": result}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "result": {"ok": False, "error": str(exc)}}


def _ai_ready() -> tuple[bool, str]:
    """是否存在已启用 AI 通道（静态配置判断，不发网络请求）。返回 (ready, 原因/默认通道名)。"""
    try:
        store = ai_store()
        channels = store.resolve_all_enabled()
        if channels:
            return True, store.default or channels[0][0]
    except Exception as exc:  # noqa: BLE001
        return False, str(exc)
    return False, ""


# AI 真实可用性健康缓存：静态配置只代表「部署过」，不代表模型现在能用
# （换 API / key 失效 / 欠费后配置仍在但请求必失败）。所有 AI 入口以真实 ping 为准。
_AI_HEALTH_TTL = 60.0
_ai_health_cache: dict = {"ts": 0.0, "ok": False, "name": "", "error": ""}
_ai_health_lock = asyncio.Lock()


def _invalidate_ai_health() -> None:
    _ai_health_cache.update(ts=0.0)


async def _ai_health(force: bool = False) -> dict:
    """真实探测 AI 通道可用性（走 aikit 多通道故障转移，任一通则可用）。

    返回 {ok, channel, error}。结果缓存 60s，避免页面轮询反复打模型厂商。
    """
    now = time.time()
    if not force and now - _ai_health_cache["ts"] < _AI_HEALTH_TTL:
        return dict(_ai_health_cache)
    async with _ai_health_lock:
        # 双检：等锁期间可能别的请求刚刷新过
        if not force and time.time() - _ai_health_cache["ts"] < _AI_HEALTH_TTL:
            return dict(_ai_health_cache)
        configured, name = _ai_ready()
        if not configured:
            result = {"ok": False, "channel": "", "error": "尚未配置 AI 模型通道"}
        else:
            try:
                pr = await AI(config=ai_store(), auto_failover=True).ping()
            except Exception as exc:  # noqa: BLE001
                pr = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
            if pr.get("ok"):
                result = {"ok": True, "channel": pr.get("model") or name, "error": ""}
            else:
                err = str(pr.get("error") or "模型连接失败")
                # 压缩常见错误，前端直接展示给用户
                result = {"ok": False, "channel": name,
                          "error": f"已配置的模型不可用（{err[:120]}），请到「AI 设置」重新测试或更换通道"}
        result["ts"] = time.time()
        _ai_health_cache.update(result)
        return {k: result[k] for k in ("ok", "channel", "error")}


@app.get("/api/ai/status")
async def ai_status(request: Request):
    """前端 AI 按钮统一调用：真实探测模型可用性，不可用引导去 /ai-settings。"""
    denied = _require_ai_login(request)
    if denied:
        return denied
    h = await _ai_health()
    return {"ok": True, "enabled": h["ok"], "channel": h["channel"], "error": h["error"]}


@app.post("/api/qr/resolve")
async def api_qr_resolve(request: Request):
    denied = await _require_login_page(request)
    if denied:
        return JSONResponse({"error": "未登录"}, status_code=401)
    body = await request.json()
    entries = [str(x).strip() for x in (body.get("entries") or []) if str(x).strip()]
    if not entries:
        return JSONResponse({"error": "没有二维码"}, status_code=400)
    try:
        items = await qr_client.resolve_entries(entries)
    except qr_client.QrWorkerError as e:
        return JSONResponse({"error": str(e)}, status_code=502)
    return {"items": items}


@app.post("/api/qr/start")
async def api_qr_start(request: Request):
    denied = await _require_login_page(request)
    if denied:
        return JSONResponse({"error": "未登录"}, status_code=401)
    body = await request.json()
    entries = [str(x).strip() for x in (body.get("entries") or []) if str(x).strip()]
    count = int(body.get("count", 10))
    gap_min = float(body.get("gap_min", 10))
    gap_max = float(body.get("gap_max", 20))
    if not entries:
        return JSONResponse({"error": "没有二维码"}, status_code=400)
    try:
        res = await qr_client.start_job(entries, count, gap_min, gap_max)
    except qr_client.QrWorkerError as e:
        return JSONResponse({"error": str(e)}, status_code=502)
    if res.get("error"):
        return JSONResponse({"error": res["error"]}, status_code=409)
    # v4.5：按码各落一行 running 流水（owner_ccb 隔离）；终态由 reconcile 回填
    ccb = get_current_ccb() or ""
    await qr_history.record_start(
        ccb, res.get("job_id", ""), count, res.get("resolved") or []
    )
    return res


@app.get("/api/qr/status/{job_id}")
async def api_qr_status(job_id: str):
    try:
        st = await qr_client.job_status(job_id)
    except qr_client.QrWorkerError as e:
        return JSONResponse({"error": str(e)}, status_code=502)
    if st.get("status") in ("done", "error", "cancelled"):
        await qr_history.reconcile_job(job_id)
    return st


@app.get("/api/qr/current")
async def api_qr_current():
    try:
        out = await qr_client.current_job()
    except qr_client.QrWorkerError as e:
        return JSONResponse({"error": str(e)}, status_code=502)
    job = out.get("job")
    if job and job.get("status") in ("done", "error", "cancelled"):
        await qr_history.reconcile_job(job.get("job_id", ""))
    return out


@app.get("/api/qr/history")
async def api_qr_history(request: Request):
    """当前登录账号的刷码流水，按码一行，新→旧。先兜底回填再返回。"""
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return JSONResponse({"error": "未登录"}, status_code=401)
    try:
        limit = int(request.query_params.get("limit", 20))
    except (TypeError, ValueError):
        limit = 20
    await qr_history.reconcile_running()
    items = await qr_history.list_recent(get_current_ccb(), limit)
    return {"items": items}


@app.post("/api/qr/cancel/{job_id}")
async def api_qr_cancel(job_id: str):
    try:
        return await qr_client.cancel_job(job_id)
    except qr_client.QrWorkerError as e:
        return JSONResponse({"error": str(e)}, status_code=502)


async def _capture_one(client, ccb: str, raw: str, kind: str = "") -> dict:
    """单条链接学习：专题班走 learn_workshop，课程/微课同步入库并整课开刷。

    幂等：sync 为 upsert，重复提交同一课程不会产生重复记录。
    返回 {"kind": ..., "videos": n}。

    v5.0 会员分级：专题班整班学习、课程整课一键开刷属会员能力，非会员拦截；
    非会员仅可加课入库与单节刷课（单节走 /api/videos/{id}/start，不在此函数）。
    私有/自部署未配中心时 is_active_member 恒 True，不影响自用。
    """
    from services import sync as sync_svc
    is_workshop = "workshop" in raw or "myworkshop" in raw
    is_case = "case" in raw
    # 会员闸门：整班/整课仅会员；fail-closed（拿不到会员态按非会员处理）
    if not license_client.is_active_member(ccb, APP_VERSION):
        if is_workshop:
            # 专题班整班学习（报名+同步+开刷）是会员专属，直接拒绝
            raise license_client.GuardDenied(license_client.NEED_MEMBERSHIP)
        # 课程/微课：非会员允许同步入库（加课），但不整课开刷
        ck = kind if kind in ("wk", "course") else ("case" if is_case else "course")
        pid, n = await sync_svc.sync_course(
            client, extract_course_id(raw), "", owner_ccb=ccb, kind=ck)
        return {"kind": ck, "videos": n, "member_only_start": True}
    if is_workshop:
        wid = extract_course_id(raw)
        await runner.learn_workshop(wid, ccb)
        return {"kind": "workshop", "videos": 0}
    ck = kind if kind in ("wk", "course") else ("case" if is_case else "course")
    pid, n = await sync_svc.sync_course(
        client, extract_course_id(raw), "", owner_ccb=ccb, kind=ck)
    async with SessionLocal() as session:
        course_pk = (await session.execute(
            select(Course.id).where(
                Course.package_id == pid, Course.owner_ccb == ccb)
        )).scalar_one_or_none()
    if course_pk is not None:
        await runner.start_course(course_pk, owner_ccb=ccb)
    return {"kind": ck, "videos": n}


@app.post("/api/capture")
async def api_capture(request: Request):
    ccb = _require_login()
    form = await request.form()
    raw = str(form.get("url") or "").strip()
    kind = str(form.get("kind") or "")
    client = await runner.client_for_user(ccb)
    try:
        try:
            result = await _capture_one(client, ccb, raw, kind)
        except license_client.GuardDenied as denied:
            # 非会员触碰整班/整课会员能力：明确 403 三态，不混进通用 400
            return JSONResponse(
                {"ok": False, "code": denied.code, "error": denied.message,
                 "need_membership": True}, status_code=403)
        except Exception as exc:  # noqa: BLE001
            logger.exception("capture failed")
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    finally:
        await client.aclose()
    _invalidate_home_payload(ccb)
    return {"ok": True, **result}


# 专题班广场短缓存：逐班查进度易触发建行 429，60s 内切走切回直接复用。
_ws_cache: dict[tuple, tuple] = {}
WS_CACHE_TTL = 60


# ==================== 基本培训（240 学时，v5.3.0） ====================
# 口径（开哥真机确认）：只有「党的创新理论教育和党性教育资源库」的课程计入
# 240 学时基本培训，即 getTrainList type=9 专题班。集中库(6)/岗位库(1) 走的是
# 年度集中培训账，不计入基本培训，本模块不呈现。
BASIC_TRAIN_TYPE = 9
_BT_LIST_CACHE: dict[tuple, tuple] = {}
BT_LIST_TTL = 60


@app.get("/basic-train", response_class=HTMLResponse)
async def basic_train_page(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""})
    return templates.TemplateResponse(
        "basic_train.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb())},
    )


# v5.5 基本培训 v2 子页面：返回键外壳 + 玻璃 tab，无侧边栏（数据接口与旧页完全共用）
@app.get("/v2/basic-train", response_class=HTMLResponse)
async def basic_train_v2_page(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""})
    return templates.TemplateResponse(
        "basic_train_v2.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb())},
    )


@app.get("/api/basic-train/hours")
async def basic_train_hours():
    """240 学时任务权威口径（PersonCenter）。失败降级空数据不阻断页面。"""
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    try:
        d = await client.fetch_basic_train_hours()
    except Exception as exc:  # noqa: BLE001
        logger.warning("basic-train 学时读取失败：%s", exc)
        return {"ok": False, "error": str(exc)[:200], "data": None}
    finally:
        await client.aclose()

    # 折算（见 ccb_api.compute_basic_train_hours）：已完成=总学时×完成率，
    # 普通四舍五入；+1 兜底只在补齐选课时用，本接口仍按官网真实标准给缺口。
    from services.ccb_api import compute_basic_train_hours
    calc = compute_basic_train_hours(
        d.get("standardStudyScore"), d.get("actualStudyScoreRate"))
    return {"ok": True, "data": {
        "standard": calc["standard"],
        "actual": calc["actual"],
        "gap": calc["gap"],
        "rate_pct": calc["rate_pct"],
        "complete": calc["complete"],
        "date_value": d.get("dateValue") or d.get("dateRange") or "",
        "is_show": d.get("isShow"),
        "raw_name": d.get("cnName") or "",
    }}


@app.get("/api/basic-train/list")
async def basic_train_list(flag: int = 2):
    """党性教育资源库专题班列表（type 固定 9，唯一计入基本培训的来源）。

    flag=2 稳定推荐榜（60s 缓存）；flag=1 换一换（不缓存，每次随机新批）。
    服务端固定 20 条无分页，去重由前端跨轮换一换累积。
    """
    ccb = _require_login()
    flag = 1 if int(flag) == 1 else 2
    type_ = BASIC_TRAIN_TYPE

    cache_key = (ccb, type_, flag)
    if flag == 2:
        hit = _BT_LIST_CACHE.get(cache_key)
        if hit and hit[0] > time.time():
            return {"ok": True, "items": [dict(x) for x in hit[1]],
                    "cached": True, "flag": flag}

    client = await runner.client_for_user(ccb)
    try:
        rows = await client.fetch_train_list(type_, flag)
    except Exception as exc:  # noqa: BLE001
        logger.exception("basic-train 列表拉取失败")
        return JSONResponse({"ok": False, "error": str(exc)[:200]},
                            status_code=502)
    finally:
        await client.aclose()

    local_map = await _local_workshop_map(ccb)
    items = []
    for r in rows:
        wid = str(r.get("knowledgeId") or "")
        # 只呈现专题班（moduleType=6）；训练营二期
        if r.get("moduleType") not in (6, "6"):
            continue
        items.append({
            "id": wid,
            "title": str(r.get("title") or ""),
            "hours": r.get("knowledgeHours"),
            "study_num": r.get("studyNum"),
            "cover": r.get("photoUrl") or "",
            "pc_url": r.get("pcUrl") or "",
            "module_type": r.get("moduleType"),
            "local_state": local_map.get(wid, ""),
        })

    if flag == 2:
        _BT_LIST_CACHE[cache_key] = (time.time() + BT_LIST_TTL,
                                     [dict(x) for x in items])
    return {"ok": True, "items": items, "cached": False, "flag": flag}


@app.post("/api/basic-train/fill-gap")
async def basic_train_fill_gap():
    """一键补齐 240 学时缺口（后台任务，秒回 job_id，前端轮询）。会员功能。"""
    import uuid as _uuid
    from services import basic_train as bt_svc
    ccb = _require_login()
    existing = bt_svc.find_running(ccb)
    if existing:
        return {"ok": True, "job_id": existing["job_id"], "reuse": True}
    job_id = str(_uuid.uuid4())
    bt_svc.create_job(job_id, ccb)
    asyncio.create_task(bt_svc.run_fill_gap(job_id, ccb, runner))
    return {"ok": True, "job_id": job_id}


@app.get("/api/basic-train/fill-gap/{job_id}/status")
async def basic_train_fill_gap_status(job_id: str):
    from services import basic_train as bt_svc
    ccb = _require_login()
    job = bt_svc.get_job(job_id)
    if not job or job.get("owner") != ccb:
        return JSONResponse({"ok": False, "error": "任务不存在"}, status_code=404)
    return {"ok": True, **job}


# ==================== 集中培训（年度学时，v5.4.0） ====================
# 口径：getTrainList type=6 集中培训资源库专题班计入年度集中培训账
# （首页卡 yearTrDrtn/foucusUpToHours）；缺口直读、无需折算。
CENTRAL_TRAIN_TYPE = 6
_CT_LIST_CACHE: dict[tuple, tuple] = {}
CT_LIST_TTL = 60


@app.get("/central-train", response_class=HTMLResponse)
async def central_train_page(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""})
    return templates.TemplateResponse(
        "central_train.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb())},
    )


@app.get("/api/central-train/hours")
async def central_train_hours():
    """年度集中培训学时（HomeV2 直读字段，失败降级空数据不阻断页面）。"""
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    try:
        h = await client.fetch_study_hours_home()
    except Exception as exc:  # noqa: BLE001
        logger.warning("central-train 学时读取失败：%s", exc)
        return {"ok": False, "error": str(exc)[:200], "data": None}
    finally:
        await client.aclose()

    def _f(v) -> float:
        try:
            return float(v or 0)
        except (TypeError, ValueError):
            return 0.0

    target = _f(h.get("foucusUpToHours"))
    actual = _f(h.get("yearTrDrtn"))
    gap = round(max(0.0, target - actual), 2)
    pct = round(actual / target * 100, 2) if target else 0.0
    return {"ok": True, "data": {
        "target": round(target, 2),
        "actual": round(actual, 2),
        "gap": gap,
        "pct": min(100.0, pct),
        "complete": gap <= 0,
        "raw_name": h.get("cnName") or "",
    }}


@app.get("/api/central-train/list")
async def central_train_list(flag: int = 2):
    """集中培训资源库专题班列表（type 固定 6）。

    flag=2 稳定推荐榜（60s 缓存）；flag=1 换一换（不缓存，每次随机新批）。
    服务端固定 20 条无分页，去重由前端跨轮换一换累积。
    """
    ccb = _require_login()
    flag = 1 if int(flag) == 1 else 2

    cache_key = (ccb, CENTRAL_TRAIN_TYPE, flag)
    if flag == 2:
        hit = _CT_LIST_CACHE.get(cache_key)
        if hit and hit[0] > time.time():
            return {"ok": True, "items": [dict(x) for x in hit[1]],
                    "cached": True, "flag": flag}

    client = await runner.client_for_user(ccb)
    try:
        rows = await client.fetch_train_list(CENTRAL_TRAIN_TYPE, flag)
    except Exception as exc:  # noqa: BLE001
        logger.exception("central-train 列表拉取失败")
        return JSONResponse({"ok": False, "error": str(exc)[:200]},
                            status_code=502)
    finally:
        await client.aclose()

    local_map = await _local_workshop_map(ccb)
    items = []
    for r in rows:
        wid = str(r.get("knowledgeId") or "")
        # 只呈现专题班（moduleType=6）；训练营二期
        if r.get("moduleType") not in (6, "6"):
            continue
        items.append({
            "id": wid,
            "title": str(r.get("title") or ""),
            "hours": r.get("knowledgeHours"),
            "study_num": r.get("studyNum"),
            "cover": r.get("photoUrl") or "",
            "pc_url": r.get("pcUrl") or "",
            "module_type": r.get("moduleType"),
            "local_state": local_map.get(wid, ""),
        })

    if flag == 2:
        _CT_LIST_CACHE[cache_key] = (time.time() + CT_LIST_TTL,
                                     [dict(x) for x in items])
    return {"ok": True, "items": items, "cached": False, "flag": flag}


@app.post("/api/central-train/fill-gap")
async def central_train_fill_gap():
    """一键刷满年度集中培训学时（后台任务，秒回 job_id，前端轮询）。会员功能。"""
    import uuid as _uuid
    from services import central_train as ct_svc
    ccb = _require_login()
    existing = ct_svc.find_running(ccb)
    if existing:
        return {"ok": True, "job_id": existing["job_id"], "reuse": True}
    job_id = str(_uuid.uuid4())
    ct_svc.create_job(job_id, ccb)
    asyncio.create_task(ct_svc.run_fill_gap(job_id, ccb, runner))
    return {"ok": True, "job_id": job_id}


@app.get("/api/central-train/fill-gap/{job_id}/status")
async def central_train_fill_gap_status(job_id: str):
    from services import central_train as ct_svc
    ccb = _require_login()
    job = ct_svc.get_job(job_id)
    if not job or job.get("owner") != ccb:
        return JSONResponse({"ok": False, "error": "任务不存在"}, status_code=404)
    return {"ok": True, **job}


# ==================== 网络自学独立页（年度学时，v5.4.1） ====================
# 与集中培训页同构，但数据源是 knowledge/centre/list 分页广场（课程 mt1/微课 mt4），
# capture 同步入库（非报名制）；本页只呈现微课（极速刷满主力），列表复用
# /api/square/wk，刷满复用 /api/auto-fill-online-fast，此处仅加页面与学时口径。
@app.get("/online-train", response_class=HTMLResponse)
async def online_train_page(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""})
    return templates.TemplateResponse(
        "online_train.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb())},
    )


@app.get("/api/online-train/hours")
async def online_train_hours():
    """网络自学年度学时（HomeV2 直读，失败降级空数据不阻断页面）。"""
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    try:
        h = await client.fetch_study_hours_home()
    except Exception as exc:  # noqa: BLE001
        logger.warning("online-train 学时读取失败：%s", exc)
        return {"ok": False, "error": str(exc)[:200], "data": None}
    finally:
        await client.aclose()

    def _f(v) -> float:
        try:
            return float(v or 0)
        except (TypeError, ValueError):
            return 0.0

    # 目标优先取官网 selfStudyUpToHours；缺失/为 0 时回退保守目标 51
    target = _f(h.get("selfStudyUpToHours")) or ONLINE_TARGET_HOURS
    actual = _f(h.get("yearOnlDrtn"))
    gap = round(max(0.0, target - actual), 2)
    pct = round(actual / target * 100, 2) if target else 0.0
    return {"ok": True, "data": {
        "target": round(target, 2),
        "actual": round(actual, 2),
        "gap": gap,
        "pct": min(100.0, pct),
        "complete": gap <= 0,
        "raw_name": h.get("cnName") or "",
    }}


@app.get("/api/workshops")
async def list_workshops(show: str = "unlearned"):
    """实时拉取专题班广场（不依赖扫描）。

    关键：home 列表自带 studying（是否已报名）。只有已报名的班才去查详情拿
    个人真实进度——未报名的班查详情会 400，且建行对未学/已下架的班还会返回
    假 progress=100（误当已完成过滤）；对全站 100 个班都查还会触发 429 限流，
    导致列表条数随机缩水（曾表现为只剩 2 个）。未报名班一律视为可学、进度为空。

    show=unlearned（默认）：已报名且 progress>=100 的班隐藏；未报名班始终显示。
    show=all：全部返回。
    """
    ccb = _require_login()
    ckey = (ccb, show)
    now = time.time()
    hit = _ws_cache.get(ckey)
    if hit and hit[0] > now:
        return {"ok": True, "items": [dict(x) for x in hit[1]], "show": show,
                "cached": True}

    client = await runner.client_for_user(ccb)
    try:
        rows = await client.fetch_workshop_home(limit=100)
    finally:
        await client.aclose()

    raw_items = []
    joined_ids = set()
    for r in rows:
        wid = str(r.get("id") or "")
        joined = bool(r.get("studying"))
        if joined:
            joined_ids.add(wid)
        raw_items.append({
            "id": wid,
            "title": str(r.get("name") or r.get("title") or ""),
            "total_hours": r.get("totalHours"),
            "course_count": r.get("courseCount"),
            "progress": r.get("progress"),
            "praise": r.get("praiseCount") or r.get("praise"),
            "tag": (r.get("tagName") or r.get("tags") or ""),
            "cover": r.get("logoUrl") or "",
            "joined": joined,
            "my_progress": None,
        })

    # 只对已报名的班查真实进度；并发压低到 6，逐条小间隔退避防 429。
    if joined_ids:
        client = await runner.client_for_user(ccb)
        sem = asyncio.Semaphore(6)

        async def _prog(it):
            if it["id"] not in joined_ids:
                return
            async with sem:
                for attempt in range(2):
                    try:
                        p = await client.fetch_workshop_progress(it["id"])
                    except Exception:  # noqa: BLE001
                        p = None
                    if p is not None:
                        it["my_progress"] = p
                        return
                    # None 可能是 400(无权限) 或 429(限流)，限流则退避重试一次
                    await asyncio.sleep(0.4 * (attempt + 1))

        try:
            await asyncio.gather(*[_prog(it) for it in raw_items])
        finally:
            await client.aclose()

    ws_local = await _local_workshop_map(ccb)
    items = []
    for it in raw_items:
        it["local_state"] = ws_local.get(str(it["id"]), "")
        # 只有"已报名且真完成"才在 unlearned 下隐藏；未报名班 my_progress=None 永远显示
        done = it["id"] in joined_ids and it["my_progress"] is not None \
            and it["my_progress"] >= 100
        if show == "all" or not done:
            items.append(it)

    _ws_cache[ckey] = (now + WS_CACHE_TTL, [dict(x) for x in items])
    return {"ok": True, "items": items, "show": show}


@app.post("/api/workshops/learn")
async def learn_workshop(workshop_id: str = Form(...)):
    ccb = _require_login()
    try:
        result = await runner.learn_workshop(workshop_id.strip(), ccb)
    except Exception as exc:  # noqa: BLE001
        logger.exception("learn workshop failed")
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    return {"ok": True, **result}


async def _local_workshop_map(ccb: str) -> dict[str, str]:
    """返回本账号本地专题班 {workshopId(父Course.package_id): 状态}。

    专题班父记录不直挂视频，需递归所有子孙课程，看子孙视频：
    任一在播(running/queued 且任务存活)->playing；
    全部 done->done；其余（有未完成）->added。
    """
    from collections import defaultdict
    async with SessionLocal() as session:
        courses = list((await session.execute(
            select(Course).where(Course.owner_ccb == ccb)
        )).scalars())
        videos = list((await session.execute(
            select(Video).where(Video.owner_ccb == ccb)
        )).scalars())

    children: dict[int, list[int]] = defaultdict(list)
    by_id: dict[int, Course] = {}
    for c in courses:
        by_id[c.id] = c
        if c.parent_course_id is not None:
            children[c.parent_course_id].append(c.id)

    vids_by_course: dict[int, list] = defaultdict(list)
    for v in videos:
        vids_by_course[v.course_id].append(v)

    def descendants(root: int) -> list[int]:
        out: list[int] = []
        stack = list(children.get(root, []))
        while stack:
            cur = stack.pop()
            out.append(cur)
            stack.extend(children.get(cur, []))
        return out

    result: dict[str, str] = {}
    for c in courses:
        if c.kind != "workshop" or c.parent_course_id is not None:
            continue  # 只处理顶层专题班
        all_ids = [c.id] + descendants(c.id)
        has_playing = False
        has_unfinished = False
        any_video = False
        for cid in all_ids:
            for v in vids_by_course.get(cid, []):
                any_video = True
                if v.status in ("running", "queued") and runner.is_active(v.id):
                    has_playing = True
                if v.status != "done":
                    has_unfinished = True
        if has_playing:
            st = "playing"
        elif any_video and not has_unfinished:
            st = "done"
        elif any_video:
            st = "added"
        else:
            st = "added"
        result[c.package_id] = st
    return result


async def _local_video_map(ccb: str) -> dict[str, str]:
    """返回本账号本地视频 {parent_id(广场课程UUID): 本地状态}。

    running/queued 且任务存活 -> playing（锁定）；
    done -> done；其余（pending/paused/failed）-> added（可继续，不锁）。
    """
    out: dict[str, str] = {}
    async with SessionLocal() as session:
        rows = (await session.execute(
            select(Video).where(Video.owner_ccb == ccb)
        )).scalars()
        for v in rows:
            if v.status in ("running", "queued") and runner.is_active(v.id):
                st = "playing"
            elif v.status == "done":
                st = "done"
            else:
                st = "added"
            if v.parent_id:
                # playing 优先（一个课程可能多条视频记录）
                if out.get(v.parent_id) != "playing":
                    out[v.parent_id] = st
    return out


async def _fetch_unlearned(client, module_type: int, need: int,
                           title: str = "") -> list[dict]:
    """从广场扫描「未完成」课程，最多取到 need 条。

    复用建行 centre/list 接口 + 逐条真实进度过滤（同 square unlearned 逻辑）。
    返回 _map_item 结构（含 hours 真实学时、knowledge_url）。
    """
    import asyncio as _aio
    module_map_inv = {1: "course", 4: "wk"}
    kind = module_map_inv.get(module_type, "course")
    MAX_SCAN = 300
    page = 20
    raw_off = 0
    out: list[dict] = []
    sem = _aio.Semaphore(10)
    while raw_off < MAX_SCAN and len(out) < need:
        url = ("https://api.u.ccb.com/v1/userSide/knowledge/centre/list"
               f"?offset={raw_off}&limit={page}")
        body = {"title": title, "moduleType": module_type, "orderType": 1,
                "displayEBookFlag": 0, "authTagIds": "[]", "theDeptFlag": 0,
                "lastMonth": 0, "orderTypeBy": 1}
        r = await client._client.post(url, json=body, timeout=30)
        if r.status_code != 200:
            break
        rows = r.json().get("datas") or r.json().get("data") or []
        if not rows:
            break

        async def _check(x):
            async with sem:
                p = await client.fetch_knowledge_progress(str(x.get("id")))
            return x, p

        checked = await _aio.gather(*[_check(x) for x in rows])
        for x, p in checked:
            if not (p is not None and p >= 100):
                it = {
                    "id": x.get("id"), "title": x.get("title"),
                    "hours": x.get("knowledgeHours"),
                    "knowledge_url": x.get("knowledgeUrl"),
                    "kind": kind,
                }
                out.append(it)
                if len(out) >= need:
                    break
        raw_off += len(rows)
        if len(rows) < page:
            break
    return out


ONLINE_TARGET_HOURS = 51.0


async def _fetch_unlearned_wks_shortest(client, gap_hours: float,
                                        title: str = "") -> list[dict]:
    """扫描未学微课，按学时「从小到大」选取，累计学时覆盖 gap_hours。

    优先刷最短的课以最快刷满。收集后排序、从最短开始累加。
    """
    import asyncio as _aio
    module_type = 4
    kind = "wk"
    MAX_SCAN = 400
    page = 20
    raw_off = 0
    pool: list[dict] = []
    sem = _aio.Semaphore(10)
    while raw_off < MAX_SCAN:
        url = ("https://api.u.ccb.com/v1/userSide/knowledge/centre/list"
               f"?offset={raw_off}&limit={page}")
        body = {"title": title, "moduleType": module_type, "orderType": 1,
                "displayEBookFlag": 0, "authTagIds": "[]", "theDeptFlag": 0,
                "lastMonth": 0, "orderTypeBy": 1}
        r = await client._client.post(url, json=body, timeout=30)
        if r.status_code != 200:
            break
        rows = r.json().get("datas") or r.json().get("data") or []
        if not rows:
            break

        async def _check(x):
            async with sem:
                p = await client.fetch_knowledge_progress(str(x.get("id")))
            return x, p

        checked = await _aio.gather(*[_check(x) for x in rows])
        for x, p in checked:
            if not (p is not None and p >= 100):
                pool.append({
                    "id": x.get("id"), "title": x.get("title"),
                    "hours": float(x.get("knowledgeHours") or 0),
                    "knowledge_url": x.get("knowledgeUrl"),
                    "kind": kind,
                })
        raw_off += len(rows)
        if len(rows) < page:
            break

    # 学时升序：最短的先刷；加 0.5 学时冗余保证够
    pool.sort(key=lambda it: it["hours"])
    out: list[dict] = []
    acc = 0.0
    for it in pool:
        out.append(it)
        acc += it["hours"]
        if acc >= gap_hours + 0.5:
            break
    return out


async def _capture_list(client, ccb: str, selected: list[dict], conc: int = 5):
    """并发 capture 一批课程，返回统计 dict。"""
    import asyncio as _aio
    cap_sem = _aio.Semaphore(conc)
    results = {"ok": 0, "fail": 0, "errors": []}
    n_course = n_wk = 0
    got_hours = 0.0

    async def _run(it):
        nonlocal n_course, n_wk, got_hours
        url = "https://u.ccb.com" + str(it.get("knowledge_url") or "")
        async with cap_sem:
            try:
                await _capture_one(client, ccb, url, it["kind"])
                results["ok"] += 1
                got_hours += float(it.get("hours") or 0)
                if it["kind"] == "wk":
                    n_wk += 1
                else:
                    n_course += 1
            except Exception as exc:  # noqa: BLE001
                results["fail"] += 1
                if len(results["errors"]) < 5:
                    results["errors"].append(str(exc)[:120])

    await _aio.gather(*[_run(it) for it in selected])
    results.update(n_course=n_course, n_wk=n_wk, got_hours=round(got_hours, 2))
    return results


@app.post("/api/auto-fill-online")
async def auto_fill_online():
    """一键补齐网络自学学时（固定目标51学时）。

    选课：先取课程广场前30节未学课按真实学时累加；不足部分用微课补齐。
    选中课程逐条 capture 入库并自动开刷，单条失败不阻塞。
    """
    import asyncio as _aio
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    try:
        try:
            h = await client.fetch_study_hours_home()
            done_hours = float(h.get("yearOnlDrtn") or 0)
        except Exception as exc:  # noqa: BLE001
            return JSONResponse(
                {"ok": False, "error": f"读取当前学时失败：{exc}"}, status_code=400)

        gap = round(ONLINE_TARGET_HOURS - done_hours, 2)
        if gap <= 0:
            return {"ok": True, "already_done": True, "done_hours": done_hours,
                    "message": f"网络自学已完成 {done_hours} 学时，无需补齐"}

        # 1) 课程前30节未学
        courses = await _fetch_unlearned(client, 1, 30)
        selected: list[dict] = []
        acc = 0.0
        for it in courses:
            selected.append(it)
            acc += float(it.get("hours") or 0)
            if acc >= gap:
                break
        # 2) 不足则用微课补（上限200节兜底）
        if acc < gap:
            wks = await _fetch_unlearned(client, 4, 200)
            for it in wks:
                selected.append(it)
                acc += float(it.get("hours") or 0)
                if acc >= gap:
                    break

        if not selected:
            return JSONResponse(
                {"ok": False, "error": "广场未找到可学的未完成课程"}, status_code=400)

        # 逐条 capture，并发5（加速但不过度请求）
        cap_sem = _aio.Semaphore(5)
        results = {"ok": 0, "fail": 0, "errors": []}
        n_course = n_wk = 0
        got_hours = 0.0

        async def _run(it):
            nonlocal n_course, n_wk, got_hours
            url = "https://u.ccb.com" + str(it.get("knowledge_url") or "")
            async with cap_sem:
                try:
                    await _capture_one(client, ccb, url, it["kind"])
                    results["ok"] += 1
                    got_hours += float(it.get("hours") or 0)
                    if it["kind"] == "wk":
                        n_wk += 1
                    else:
                        n_course += 1
                except Exception as exc:  # noqa: BLE001
                    results["fail"] += 1
                    if len(results["errors"]) < 5:
                        results["errors"].append(str(exc)[:120])

        await _aio.gather(*[_run(it) for it in selected])

        return {"ok": True, "already_done": False, "done_hours": done_hours,
                "target": ONLINE_TARGET_HOURS, "gap": gap,
                "selected": len(selected), "started": results["ok"],
                "failed": results["fail"], "errors": results["errors"],
                "n_course": n_course, "n_wk": n_wk,
                "got_hours": round(got_hours, 2)}
    finally:
        await client.aclose()


@app.post("/api/auto-fill-online-fast")
async def auto_fill_online_fast():
    """极速补齐网络自学学时：只刷微课、按学时从小到大选，全并发刷满。"""
    import asyncio as _aio
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    try:
        try:
            h = await client.fetch_study_hours_home()
            done_hours = float(h.get("yearOnlDrtn") or 0)
        except Exception as exc:  # noqa: BLE001
            return JSONResponse(
                {"ok": False, "error": f"读取当前学时失败：{exc}"}, status_code=400)

        gap = round(ONLINE_TARGET_HOURS - done_hours, 2)
        if gap <= 0:
            return {"ok": True, "already_done": True, "done_hours": done_hours,
                    "message": f"网络自学已完成 {done_hours} 学时，无需补齐"}

        selected = await _fetch_unlearned_wks_shortest(client, gap)

        if not selected:
            return JSONResponse(
                {"ok": False,
                 "error": "微课广场未找到可学的未完成微课"}, status_code=400)

        # 全并发 capture（微课短小，极速刷满）
        stats = await _capture_list(client, ccb, selected, conc=10)

        return {"ok": True, "already_done": False, "fast": True,
                "done_hours": done_hours,
                "target": ONLINE_TARGET_HOURS, "gap": gap,
                "selected": len(selected), "started": stats["ok"],
                "failed": stats["fail"], "errors": stats["errors"],
                "n_course": stats["n_course"], "n_wk": stats["n_wk"],
                "got_hours": stats["got_hours"]}
    finally:
        await client.aclose()


# ==================== 添加课程 ====================

# ==================== 网络自学广场（课程/微课/案例） ====================

# 广场未学扫描短缓存：逐课查建行进度很慢（6-15s），60s 内翻页/切走切回直接复用。
# 结构 {(ccb,mt,title,order_type): (expire_ts, unlearned_items, raw_off, reached_end)}
_square_cache: dict[tuple, tuple] = {}
_square_cache_lock = asyncio.Lock()
_square_inflight: dict[tuple, asyncio.Future] = {}
SQUARE_CACHE_TTL = 60


@app.get("/api/square/{kind}")
async def square_list(kind: str, offset: int = 0, limit: int = 20,
                       title: str = "", order_type: int = 1,
                       show: str = "unlearned"):
    """课程/微课列表，无需签名。kind: course=mt1, wk=mt4。

    show=unlearned（默认）：只返回建行真实进度<100 的课；后端内部翻页
    补齐到 limit 条未学内容。show=all：原样返回。
    注意：这里 offset 是"未学序列"的偏移，不是建行原始 offset。
    """
    import asyncio as _aio
    module_map = {"course": 1, "wk": 4}
    mt = module_map.get(kind)
    if mt is None:
        return JSONResponse({"ok": False, "error": "未知分类"}, status_code=404)
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    sem = _aio.Semaphore(16)

    def _map_item(x) -> dict:
        return {
            "id": x.get("id"),
            "title": x.get("title"),
            "cover": x.get("photoUrl"),
            "author": x.get("author"),
            "dept": x.get("ouName"),
            "hours": x.get("knowledgeHours"),
            "std_hours": x.get("standardStudyHours"),
            "score": x.get("averageCommentScore"),
            "persons": x.get("studyPersonCount"),
            "supports": x.get("supportCount"),
            "file_type": x.get("fileType"),
            "knowledge_url": x.get("knowledgeUrl"),
        }

    try:
        # show=all：直接取一页
        if show == "all":
            url = ("https://api.u.ccb.com/v1/userSide/knowledge/centre/list"
                   f"?offset={offset}&limit={limit}")
            body = {"title": title, "moduleType": mt, "orderType": order_type,
                    "displayEBookFlag": 0, "authTagIds": "[]", "theDeptFlag": 0,
                    "lastMonth": 0, "orderTypeBy": 1}
            r = await client._client.post(url, json=body, timeout=30)
            if r.status_code != 200:
                return JSONResponse(
                    {"ok": False, "error": r.text[:300]}, status_code=r.status_code)
            rows = r.json().get("datas") or r.json().get("data") or []
            items = [_map_item(x) for x in rows]
            local_map = await _local_video_map(ccb)
            for it in items:
                it["local_state"] = local_map.get(str(it["id"]), "")
            return {"ok": True, "items": items, "offset": offset,
                    "limit": limit, "show": show, "has_more": len(rows) >= limit}

        # unlearned：从建行原始 0 开始扫描，跳过已完成，按未学偏移切片。
        # 为控制成本，最多扫描原始 300 条。扫描结果按账号+分类+关键词缓存 60s，
        # 翻页/切走切回直接复用，不够窗口时只从上次的 raw_off 继续增量扫描。
        MAX_SCAN = 300
        page = max(limit, 20)
        ckey = (ccb, mt, title.strip(), order_type)
        now = time.time()
        async with _square_cache_lock:
            hit = _square_cache.get(ckey)
            if hit and hit[0] > now:
                unlearned = [dict(it) for it in hit[1]]
                raw_off = hit[2]
                reached_end = hit[3]
            else:
                unlearned, raw_off, reached_end = [], 0, False

        async def _check(x):
            async with sem:
                p = await client.fetch_knowledge_progress(str(x.get("id")))
            return x, p

        while (len(unlearned) < offset + limit
               and not reached_end and raw_off < MAX_SCAN):
            url = ("https://api.u.ccb.com/v1/userSide/knowledge/centre/list"
                   f"?offset={raw_off}&limit={page}")
            body = {"title": title, "moduleType": mt, "orderType": order_type,
                    "displayEBookFlag": 0, "authTagIds": "[]", "theDeptFlag": 0,
                    "lastMonth": 0, "orderTypeBy": 1}
            r = await client._client.post(url, json=body, timeout=30)
            if r.status_code != 200:
                return JSONResponse(
                    {"ok": False, "error": r.text[:300]}, status_code=r.status_code)
            rows = r.json().get("datas") or r.json().get("data") or []
            if len(rows) < page:
                reached_end = True

            checked = await asyncio.gather(*[_check(x) for x in rows])
            for x, p in checked:
                if not (p is not None and p >= 100):
                    it = _map_item(x)
                    it["my_progress"] = p
                    unlearned.append(it)

            raw_off += len(rows)

        async with _square_cache_lock:
            _square_cache[ckey] = (now + SQUARE_CACHE_TTL,
                                   [dict(it) for it in unlearned],
                                   raw_off, reached_end)

        page_items = [dict(it) for it in unlearned[offset:offset + limit]]
        local_map = await _local_video_map(ccb)
        for it in page_items:
            it["local_state"] = local_map.get(str(it["id"]), "")
        # has_more：未学序列在窗口后还有；或原始未扫完（可能还有未学）
        has_more = len(unlearned) > offset + limit or (
            raw_off < MAX_SCAN and not reached_end)
        return {"ok": True, "items": page_items, "offset": offset,
                "limit": limit, "show": show, "has_more": has_more}
    finally:
        await client.aclose()


@app.post("/api/courses")
async def add_course(package_id: str = Form(...), title: str = Form("")):
    raw = package_id.strip()
    pid = extract_course_id(raw)
    is_workshop = "workshop" in raw or "myworkshop" in raw
    is_case = "case" in raw
    try:
        ccb = _require_login()
        client = await runner.client_for_user(ccb)
        if is_workshop:
            # 未报名专题班的 v2 详情接口直接 HTTP400
            # （apis.workshops.user.not.exist），先补报名再同步——
            # 与 /api/workshops/learn 的 learn_workshop 链路对齐；
            # 已报名/重复报名的业务错误容错跳过，401 上抛。
            from services.ccb_api import ApiError
            try:
                await client.register_workshop(pid)
                logger.info("专题班 %s 经拉取入口报名成功（账号 %s）", pid, ccb)
            except ApiError as exc:
                if exc.status_code == 401:
                    raise
                logger.info("专题班报名跳过（可能已报名）：%s", exc)
            _, n = await sync_workshop(client, pid, title.strip(), owner_ccb=ccb)
        else:
            ck = "case" if is_case else "course"
            _, n = await sync_course(client, pid, title.strip(),
                                     owner_ccb=ccb, kind=ck)
        await client.aclose()
    except Exception as exc:  # noqa: BLE001
        logger.exception("sync failed")
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    kind = "workshop" if is_workshop else ("case" if is_case else "course")
    return {"ok": True, "videos": n, "kind": kind}


# ==================== 学习足迹 ====================

# hf 学习足迹 resourceType → 可刷类型（真机 /hf/studyHistory/type 坐实）：
# 0 课程 / 2 专题班 / 5 微课 / 9 听建（URL 与课程同构 course/#/play，
#   客服话术类音频/短视频，走同一 knowledge 视频链路）可刷；
# 1 图书(epub阅读) / 3 直播(回放静态页) / 6 案例(图文) / 7 乐学 /
# 8 训练营(考试+作业，v3.2已放弃) / 10 帖子 / 11 问答 无法解析。
HISTORY_TYPE_KIND = {"0": "course", "2": "workshop", "5": "wk", "9": "course"}


def _classify_history(row: dict) -> str:
    """返回 workshop / wk / course / unknown。以 resourceType 为准，URL 兜底。"""
    rt = str(row.get("resourceType") or "")
    if rt in HISTORY_TYPE_KIND:
        return HISTORY_TYPE_KIND[rt]
    url = f"{row.get('pcUrl') or ''} {row.get('h5Url') or ''}".lower()
    if "workshop" in url or "myworkshop" in url:
        return "workshop"
    if "course" in url:
        return "course"
    return "unknown"


@app.get("/api/my-history/types")
async def my_history_types():
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    try:
        rows = await client.fetch_history_types()
    finally:
        await client.aclose()
    types = []
    for r in rows:
        types.append({
            "resourceType": str(r.get("resourceType") or r.get("id") or ""),
            "name": str(r.get("resourceName") or r.get("typeName")
                        or r.get("resourceTypeName") or r.get("name")
                        or r.get("text") or "未命名"),
        })
    return {"ok": True, "types": types}


@app.get("/api/my-history")
async def my_history_list(page: int = 1, size: int = 20,
                          type: str = "", keyword: str = ""):
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    try:
        data = await client.fetch_history_list(
            page_number=max(1, page), page_size=min(50, max(1, size)),
            resource_type=type, keyword=keyword)
    except Exception as exc:  # noqa: BLE001
        logger.exception("history list failed")
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    finally:
        await client.aclose()
    items = []
    for r in data["list"]:
        kind = _classify_history(r)
        rid = str(r.get("resourceId") or "")
        purl = str(r.get("pcUrl") or "")
        hurl = str(r.get("h5Url") or "")
        name = str(r.get("resourceName") or "").strip()
        # 已下架/无资源：类型可能可解析，但没有任何可定位的 id/url
        if kind != "unknown" and not rid and not purl and not hurl:
            kind = "unknown"
        items.append({
            "name": name or "（内容已下架）",
            "resource_id": rid,
            "resource_type": str(r.get("resourceType") or ""),
            "pc_url": purl,
            "h5_url": hurl,
            "update_date": str(r.get("updateDate") or r.get("studyDate") or ""),
            "cover": str(r.get("imgUrl") or r.get("resourceImg") or ""),
            "duration": str(r.get("duration") or ""),
            "kind": kind,
            "parseable": kind != "unknown",
        })
    return {"ok": True, "items": items, "total": data["total"],
            "page": data["page"], "has_more": data["has_more"]}


@app.post("/api/my-history/learn")
async def my_history_learn(request: Request):
    """学习足迹单项学习：直接拉取并自动开刷（复用 capture 链路）。"""
    ccb = _require_login()
    form = await request.form()
    raw = str(form.get("url") or "").strip()
    rid = str(form.get("resource_id") or "").strip()
    kind = str(form.get("kind") or "").strip()
    if not raw and rid:
        # 无 URL 时只有专题班能按 id 走，其余无法拼课程链接
        raw = rid
    if kind == "unknown":
        return JSONResponse({"ok": False, "error": "无法解析此课程"}, status_code=400)
    client = await runner.client_for_user(ccb)
    try:
        try:
            result = await _capture_one(client, ccb, raw, kind)
        except license_client.GuardDenied as denied:
            return JSONResponse(
                {"ok": False, "code": denied.code, "error": denied.message,
                 "need_membership": True}, status_code=403)
        except Exception as exc:  # noqa: BLE001
            logger.exception("history learn failed")
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    finally:
        await client.aclose()
    return {"ok": True, **result}


# ==================== 训练营 ====================

def _pct(v) -> float:
    try:
        return max(0.0, min(100.0, float(str(v).replace("%", "").strip() or 0)))
    except (TypeError, ValueError):
        return 0.0


def _camp_process_from_modules(rows: list[dict]) -> float:
    vals = [_pct(x.get("process")) for x in rows or [] if x.get("process") is not None]
    if not vals:
        return 0.0
    return round(sum(vals) / len(vals), 1)


def _camp_brief(rec: dict) -> dict:
    return {
        "id": str(rec.get("id") or ""),
        "title": str(rec.get("title") or ""),
        "cover": str(rec.get("coverUrl") or rec.get("coverAppUrl") or ""),
        "hours": rec.get("knowledgeHours") or 0,
        "done_hours": rec.get("userKnowledgeHours") or 0,
        "process": rec.get("process") or 0,
        "camp_status": rec.get("campStatus"),
        "join_flag": rec.get("joinFlag"),
        "approve_flag": rec.get("approveFlag"),
    }


@app.get("/camps", response_class=HTMLResponse)
async def camps_page(request: Request):
    """训练营广场（我报名且进行中的营）。"""
    denied = await _require_login_page(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "camps.html", {"request": request, "cn_name": ""})


@app.get("/camps/{camp_id}", response_class=HTMLResponse)
async def camp_detail_page(camp_id: str, request: Request):
    """训练营详情（模块树）。"""
    denied = await _require_login_page(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "camp_detail.html", {"request": request, "cn_name": "", "camp_id": camp_id})


@app.get("/api/camps")
async def api_camps(scope: str = "mine"):
    """训练营广场。

    scope=mine（默认）：只返回我加入且进行中(campStatus=2)的营（selectMyCampPage）。
    scope=all：全站进行中营（selectCampPage），join_flag 标报名态；
               未报名的营不查进度（建行进度接口要求先加入，否则 400），
               已报名营并发补模块实时进度。
    """
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    try:
        if scope == "all":
            # selectCampPage 建行硬限每页 10 条（传 size 无效），翻页拉前 8 页约 80 个营
            camps = []
            for page_no in range(1, 9):
                batch = await client.fetch_camp_page(current=page_no, size=10)
                if not batch:
                    break
                camps.extend(batch)
                if len(batch) < 10:
                    break
        else:
            try:
                data = await client.fetch_my_camps()
                camps = data["records"]
            except Exception:  # noqa: BLE001
                camps = await client.fetch_camp_page()
        items = []
        joined_briefs = []
        for r in camps:
            brief = _camp_brief(r)
            joined = str(brief["join_flag"]) in ("1", "True", "true")
            # selectMyCampPage 的 joinFlag 恒为 null，本身只返我的营 -> 视为已加入
            if scope == "mine":
                joined = True
            if brief["camp_status"] != 2:
                continue
            brief["joined"] = joined
            items.append(brief)
            if joined:
                joined_briefs.append(brief)

        # 封皮进度条：列表记录 process 恒为 0，只对已加入营拉模块实时进度（并发）
        async def _fill(brief):
            try:
                rows = await client.camp_module_process(brief["id"])
                brief["process"] = _camp_process_from_modules(rows)
            except Exception:  # noqa: BLE001
                pass
        if joined_briefs:
            await asyncio.gather(*(_fill(b) for b in joined_briefs))
        return {"ok": True, "items": items, "scope": scope}
    finally:
        await client.aclose()


@app.post("/api/camps/{camp_id}/join")
async def api_camp_join(camp_id: str):
    """加入训练营（GET register?campId=，幂等容错已加入）。

    前端必须二次确认后才调用：加入后训练营/考核/任务会挂到用户名下。
    """
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    try:
        rel = await client.camp_check_user(camp_id)
        if rel.get("joinFlag"):
            return {"ok": True, "joined": True, "already": True}
        await client.camp_register(camp_id)
        return {"ok": True, "joined": True}
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    finally:
        await client.aclose()


@app.get("/api/camps/{camp_id}/tree")
async def api_camp_tree(camp_id: str):
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    try:
        tree = await client.fetch_camp_tree(camp_id)
        parsed = camp_svc.parse_camp_tree(tree)
        # 本地在播/已加状态：按视频 knowledge_id 匹配本地课程
        local_map = await _local_camp_video_map(ccb)
        # 扁平列表与各页 videos 是不同对象，两处都打状态
        for v in parsed["videos"]:
            v["local_state"] = local_map.get(v["knowledge_id"], "")
        for p in parsed["pages"]:
            for v in p["videos"]:
                v["local_state"] = local_map.get(v["knowledge_id"], "")
        # 营级进程锁：仅当前营任一视频在刷即为 true（不影响其它营）
        camp_playing = any(
            local_map.get(v["knowledge_id"]) == "playing"
            for v in parsed["videos"])

        # 实操作业完成态：树节点本身不带作业 progress，只对含作业的页
        # 并发拉一次组件详情（compMapList[].progress），注入 done/progress。
        async def _fill_tasks(page: dict) -> None:
            if not page.get("tasks"):
                return
            try:
                comps = await client.camp_page_components(camp_id, page["page_id"])
            except Exception:  # noqa: BLE001
                return
            prog_map = {}
            for comp in comps:
                try:
                    prog_map[str(comp.get("id"))] = float(comp.get("progress") or 0)
                except (TypeError, ValueError):
                    prog_map[str(comp.get("id"))] = 0.0
            for t in page["tasks"]:
                prog = prog_map.get(str(t.get("component_map_id")), 0.0)
                t["progress"] = prog
                t["done"] = prog >= 100

        await asyncio.gather(*[_fill_tasks(p) for p in parsed["pages"]])

        # 考试标记：为含非认证考试的页拉 preview，标出 AI 更适合的卷
        # （随机抽题卷 examType=1，或题量>=10 的大卷自研枚举不适用）。
        token = await runner.ensure_user_token(ccb)
        er0 = ExamRunner(token)

        async def _fill_exams(page: dict) -> None:
            # 注意：不再按「认证/正式」等名字关键词排除——真机确认这类卷只是命名，
            # 属性与普通考试一致（固定/随机、及格制），AI 一律可答。
            exams = [e for e in page.get("exams", []) if e.get("arrange_id")]
            if not exams:
                return
            for e in exams:
                try:
                    pv = await er0.preview(e["arrange_id"])
                except Exception:  # noqa: BLE001
                    continue
                qty = 0
                try:
                    qty = int(pv.get("totalQuestionQty") or 0)
                except (TypeError, ValueError):
                    qty = 0
                et = str(pv.get("examType") or "0")
                e["exam_type"] = et
                e["question_count"] = qty
                e["ai_preferred"] = (et == "1" or qty >= 10)

        await asyncio.gather(*[_fill_exams(p) for p in parsed["pages"]])
        await er0.aclose()

        return {"ok": True, "camp_playing": camp_playing, **parsed}
    except Exception as exc:  # noqa: BLE001
        logger.exception("camp tree failed")
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    finally:
        await client.aclose()


async def _local_camp_video_map(ccb: str) -> dict:
    """knowledge_id → playing/added 本地状态（训练营视频按课程 kind 入库）。"""
    async with SessionLocal() as session:
        rows = (await session.execute(
            select(Course).where(Course.owner_ccb == ccb)
        )).scalars().all()
        m = {}
        for c in rows:
            if c.kind not in ("course", "wk"):
                continue
            vids = (await session.execute(
                select(Video).where(Video.course_id == c.id)
            )).scalars().all()
            any_playing = any(runner.is_active(v.id) or
                              v.status in ("running", "queued") for v in vids)
            all_done = bool(vids) and all(v.status == "done" for v in vids)
            state = "playing" if any_playing else ("done" if all_done else "added")
            m[str(c.package_id)] = state
            for v in vids:
                if v.parent_id:
                    m[str(v.parent_id)] = state
        return m


@app.post("/api/camps/{camp_id}/learn")
async def api_camp_learn(camp_id: str, request: Request):
    """整营刷视频：遍历模块树所有 cuVideo，逐个走 capture 链路入库+开刷。
    考试/作业不自动（随堂测另有入口；认证考/作业页面提示手动）。
    """
    ccb = _require_login()
    form = await request.form()
    only_ids = str(form.get("ids") or "").strip()
    client = await runner.client_for_user(ccb)
    ok, failed, skipped = [], [], 0
    try:
        tree = await client.fetch_camp_tree(camp_id)
        parsed = camp_svc.parse_camp_tree(tree)
        want = {x for x in only_ids.split(",") if x} if only_ids else None
        for v in parsed["videos"]:
            kid = v["knowledge_id"]
            if want is not None and kid not in want:
                skipped += 1
                continue
            url = v.get("pc_url") or v.get("knowledge_url") or kid
            if url and not url.startswith("http"):
                url = "https://u.ccb.com" + (url if url.startswith("/") else "/" + url)
            try:
                await _capture_one(client, ccb, url, "course")
                ok.append({"id": kid, "title": v["title"]})
            except Exception as exc:  # noqa: BLE001
                logger.warning("camp video fail %s: %s", kid, exc)
                failed.append({"id": kid, "title": v["title"],
                               "error": str(exc)[:120]})
        return {"ok": True, "learned": ok, "failed": failed,
                "skipped": skipped, "total_videos": parsed["stats"]["videos"]}
    finally:
        await client.aclose()


# ==================== 训练营随堂测（排除法满分） ====================

@app.get("/api/camps/quiz/preview")
async def camp_quiz_preview(arrange_id: str):
    """侦察一个 cuExam：是否不限次/客观题，可否自动满分。"""
    from services.exam import ExamRunner
    from services import camp_quiz
    ccb = _require_login()
    er = ExamRunner(await runner.ensure_user_token(ccb))
    try:
        pv = await er.preview(arrange_id)
        map_id = pv.get("userExamMapId")
        auto = False
        reason = ""
        q_summary = []
        try:
            paper = await er.start_exam(arrange_id, map_id)
            reason = camp_quiz.validate_objective(paper)
            for q in paper.get("combinedQuestions", []):
                items = q.get("ChoiceItems") or q.get("JudgeItems") or []
                q_summary.append({
                    "type": q.get("QuestionType"),
                    "options": len(items),
                    "stem": (q.get("QuestionContent") or "")[:30],
                })
            auto = not reason
        except Exception as exc:  # noqa: BLE001
            reason = f"无法开考：{exc}"
        unlimited = str(pv.get("examTimes")) in ("0", "None", "")
        return {
            "ok": True,
            "name": pv.get("arrangeName"),
            "unlimited": unlimited and bool(pv.get("isAllowRepeat") == 1),
            "exam_times": pv.get("examTimes"),
            "pass_score": pv.get("passScore"),
            "total": pv.get("totalQuestionQty"),
            "objective": auto,
            "reason": reason,
            "questions": q_summary,
            "can_auto": unlimited and bool(pv.get("isAllowRepeat") == 1) and auto,
        }
    finally:
        await er.aclose()


@app.post("/api/camps/quiz/solve")
async def camp_quiz_solve(request: Request):
    """随堂测作答。mode=exact（默认，排除法刷满分）/ random（随机选一次，不保证过）。"""
    from services.exam import ExamRunner
    from services import camp_quiz
    ccb = _require_login()
    form = await request.form()
    arrange_id = str(form.get("arrange_id") or "").strip()
    mode = str(form.get("mode") or "exact").strip()
    if not arrange_id:
        return JSONResponse({"ok": False, "error": "缺少 arrange_id"}, status_code=400)
    er = ExamRunner(await runner.ensure_user_token(ccb))
    try:
        if mode == "random":
            result = await camp_quiz.solve_quiz_random(er, arrange_id, used_time=60)
        else:
            result = await camp_quiz.solve_quiz(er, arrange_id, used_time=60)
        return {"ok": True, **result}
    except camp_quiz.QuizSolveError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    except Exception as exc:  # noqa: BLE001
        logger.exception("camp quiz solve failed")
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    finally:
        await er.aclose()


def _is_cert_exam(page_title: str, exam_name: str) -> bool:
    return bool(__import__("re").search(r"认证|正式|期末|结业", page_title + exam_name))


# 课程包组件类型 → 上报 studyType（与训练营前端一致）
def _component_study_type(code: str) -> int:
    c = ("cuWeb" + code[2:]) if code and code.startswith("cu") else (code or "")
    if c in ("cuWebVideo", "cuWebAudio", "cuWebCampLive"):
        return 1
    if c in ("cuWebText", "cuWebPicture"):
        return 2
    if c in ("cuWebOutLink", "cuWebBook"):
        return 3
    return 4


# 这些组件不走 userComponent/create（考试看成绩、作业/投票另算）
_COMP_REPORT_SKIP = {"cuWebExam", "cuWebWorkPlan", "cuWebAssigntask",
                     "cuWebVote", "cuWebComment"}


async def _report_page_components(client, camp_id: str, page_id: str) -> int:
    """补报课程包内全部可学习组件（等价于网页点进课程包），触发建行结算。

    必须在视频刷满、必做考试通过之后调用，否则建行仍判定未完成。
    返回成功上报的组件数。
    """
    try:
        comps = await client.camp_page_components(camp_id, page_id)
    except Exception:  # noqa: BLE001
        return 0
    n = 0
    for c in comps:
        code = c.get("componentCode") or ""
        web = ("cuWeb" + code[2:]) if code.startswith("cu") else code
        cid = c.get("id")
        if not cid or web in _COMP_REPORT_SKIP:
            continue
        try:
            await client.camp_report_component(camp_id, cid,
                                               _component_study_type(code))
            n += 1
        except Exception:  # noqa: BLE001
            pass
    return n



@app.post("/api/camps/{camp_id}/page/{page_id}/finish")
async def camp_finish_page(camp_id: str, page_id: str):
    """完成单个课程包：把页内必做考试考到通过 → checkUserPage → clickFinish。
    成功（finishFlag=1）返回 finished:true；含认证考/作业或视频未刷完则说明原因。
    """
    from services.exam import ExamRunner
    from services import camp_quiz
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    er = None
    try:
        tree = await client.fetch_camp_tree(camp_id)
        parsed = camp_svc.parse_camp_tree(tree)
        page = next((p for p in parsed["pages"] if p["page_id"] == page_id), None)
        if not page:
            return JSONResponse({"ok": False, "error": "未找到该课程包"}, status_code=404)
        if page.get("finished"):
            return {"ok": True, "finished": True, "already": True,
                    "title": page["title"]}
        # 不再按名字拦截「认证考」：属性同普通考试（自研搞不定可改用 AI 按钮）。
        if page.get("tasks"):
            return {"ok": False, "need_manual": "task", "title": page["title"]}

        # 非认证考试：差分→枚举，考到通过（30 场内）
        er = ExamRunner(await runner.ensure_user_token(ccb))
        quiz_res = []
        for e in page["exams"]:
            aid = e.get("arrange_id")
            if not aid:
                continue
            try:
                try:
                    r = await camp_quiz.solve_quiz_diff(er, aid, max_attempts=30)
                except camp_quiz.QuizManualRequired:
                    raise
                except camp_quiz.QuizSolveError:
                    r = await camp_quiz.solve_quiz_fast(er, aid, max_attempts=30)
                quiz_res.append({"name": e.get("name"), "ok": r.get("ok"),
                                 "rounds": r.get("rounds")})
            except camp_quiz.QuizManualRequired:
                return {"ok": False, "need_manual": "quiz", "title": page["title"],
                        "exam": e.get("name")}

        # 先补报页内组件（等价于网页点进课程包），触发建行结算。
        # 建行结算有秒级延迟，补报后轮询闸门若干次再判定。
        await _report_page_components(client, camp_id, page_id)
        can = False
        for _ in range(4):           # 0.8s × 4 ≈ 最多等 ~3.2s
            await asyncio.sleep(0.8)
            can = await client.camp_check_user_page(camp_id, page_id)
            if can:
                break
        if not can:
            return {"ok": False, "need_manual": "video", "title": page["title"],
                    "hint": "视频尚未刷完或组件未结算，请先用一键完成刷视频后再来"}
        await client.camp_click_finish(camp_id, page_id)
        return {"ok": True, "finished": True, "title": page["title"],
                "quizzes": quiz_res}
    finally:
        await client.aclose()
        if er:
            await er.aclose()


@app.post("/api/camps/{camp_id}/page/{page_id}/task/{task_id}/submit")
async def camp_submit_task(camp_id: str, page_id: str, task_id: str):
    """实操作业（cuAssigntask）用合法空白 docx 自动提交。

    task_id = 作业组件的 pageComponentMapId（树里 tasks[].component_map_id）。
    链路：查 columnId → 上传内置空白 docx 到 COS → userWork/save 提交。
    作业无人考核内容、只校验文件类型（zip 服务端拒收，docx 通过）。
    """
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    try:
        tree = await client.fetch_camp_tree(camp_id)
        parsed = camp_svc.parse_camp_tree(tree)
        page = next((p for p in parsed["pages"] if p["page_id"] == page_id), None)
        if not page:
            return JSONResponse({"ok": False, "error": "未找到该课程包"}, status_code=404)
        task = next((t for t in page.get("tasks", [])
                     if str(t.get("component_map_id")) == str(task_id)), None)
        if not task:
            return JSONResponse({"ok": False, "error": "该页无此实操作业"}, status_code=404)

        # 1) 取 columnId
        info = await client.camp_assignment_column(page_id, task_id)
        column_id = info.get("column_id")
        if not column_id:
            return {"ok": False, "error": "未取到作业 columnId，需网页手动提交"}
        try:
            prog = float(info.get("progress") or 0)
        except (TypeError, ValueError):
            prog = 0.0
        if prog >= 100:
            return {"ok": True, "already": True,
                    "title": task.get("name") or "实操作业"}

        # 2) 上传空白 docx（文件名带页标题，便于老师端识别）
        safe_title = (page.get("title") or "作业").replace("/", "-")[:40]
        file_name = f"{safe_title}-作业.docx"
        file_url = await client.camp_upload_blank_docx(file_name)

        # 3) 提交（content 必填）
        await client.camp_submit_assignment(
            camp_id, task_id, column_id, file_url, file_name,
            content="已完成实操练习，作业成果详见附件。",
        )
        return {"ok": True, "submitted": True,
                "title": task.get("name") or "实操作业",
                "file": file_name}
    finally:
        await client.aclose()


@app.post("/api/camps/{camp_id}/page/{page_id}/ai-finish")
async def camp_page_ai_finish(camp_id: str, page_id: str):
    """AI 答完本页所有非认证考试，再走组件补报→checkUserPage→clickFinish 闭环。

    用于自研枚举搞不定的考试（随机抽题卷 examType=1、含多选的大题量等）。
    前端须先 /api/ai/status 检测开通并做风险确认。
    """
    from services import ai_exam
    ccb = _require_login()
    _h = await _ai_health()
    if not _h["ok"]:
        return JSONResponse({"ok": False, "need_ai": True,
                             "error": _h["error"] or "尚未配置 AI，请先到「AI 设置」配置模型通道"},
                            status_code=400)
    client = await runner.client_for_user(ccb)
    er = None
    try:
        tree = await client.fetch_camp_tree(camp_id)
        parsed = camp_svc.parse_camp_tree(tree)
        page = next((p for p in parsed["pages"] if p["page_id"] == page_id), None)
        if not page:
            return JSONResponse({"ok": False, "error": "未找到该课程包"}, status_code=404)
        if page.get("finished"):
            return {"ok": True, "finished": True, "already": True, "title": page["title"]}
        # 不再按名字拦截「认证考」：真机确认其属性与普通考试一致，AI 正常作答。

        token = await runner.ensure_user_token(ccb)
        er = ExamRunner(token)
        store = ai_store()
        ai = AI(config=store, auto_failover=True)

        quiz_res = []
        for e in page["exams"]:
            aid = e.get("arrange_id")
            if not aid:
                continue
            pv = await er.preview(aid)
            map_id = pv.get("userExamMapId") or ""
            try:
                r = await ai_exam.ai_solve_paper(ai, er, aid, map_id)
            except Exception as exc:  # noqa: BLE001
                logger.warning("camp ai-finish solve failed page=%s exam=%s: %s",
                               page_id, e.get("name"), exc, exc_info=True)
                return JSONResponse(
                    {"ok": False, "need_manual": "ai",
                     "title": page["title"], "exam": e.get("name"),
                     "error": f"{type(exc).__name__}: {exc}"[:200]},
                    status_code=200)
            quiz_res.append({"name": e.get("name"), "answered": r["answered"],
                             "total": r["total"], "skipped": len(r["skipped"])})

        # 补报页内组件，触发结算后轮询闸门
        await _report_page_components(client, camp_id, page_id)
        can = False
        for _ in range(4):
            await asyncio.sleep(0.8)
            can = await client.camp_check_user_page(camp_id, page_id)
            if can:
                break
        if not can:
            # 考试已由 AI 答完，但视频未刷满/组件未结算：考试本身成功，整包待视频。
            return {"ok": True, "finished": False, "quiz_done": True,
                    "need_manual": "video", "title": page["title"],
                    "quizzes": quiz_res,
                    "hint": "AI 已答完考试，等本课程包视频刷完后即可点「完成学习」"}
        await client.camp_click_finish(camp_id, page_id)
        return {"ok": True, "finished": True, "title": page["title"],
                "quizzes": quiz_res}
    finally:
        await client.aclose()
        if er:
            await er.aclose()


@app.post("/api/camps/{camp_id}/quiz-random-all")
async def camp_quiz_random_all(camp_id: str):
    """整营随堂测/模拟测验各随机答一次（开哥拍板：不追求通过、不阻塞刷课）。
    认证考跳过；逐个考，单个失败不影响其余；返回通过/未通过清单。
    """
    from services.exam import ExamRunner
    from services import camp_quiz
    ccb = _require_login()
    client = await runner.client_for_user(ccb)
    er = None
    passed, failed, skipped, errors = [], [], [], []
    try:
        tree = await client.fetch_camp_tree(camp_id)
        parsed = camp_svc.parse_camp_tree(tree)
        er = ExamRunner(await runner.ensure_user_token(ccb))
        for p in parsed["pages"]:
            for e in p["exams"]:
                aid = e.get("arrange_id")
                name = e.get("name") or "考试"
                if not aid:
                    skipped.append({"name": name, "reason": "无 arrangeId"})
                    continue
                # 名字带「认证」不特殊处理：属性同普通考试，照常尝试。
                try:
                    r = await camp_quiz.solve_quiz_random(er, aid, used_time=60)
                    item = {"name": name, "arrange_id": aid, "page": p["title"],
                            "score": r.get("score"), "max": r.get("max"),
                            "is_pass": r.get("is_pass")}
                    (passed if r.get("is_pass") else failed).append(item)
                except camp_quiz.QuizSolveError as exc:
                    skipped.append({"name": name, "reason": str(exc)[:100]})
                except Exception as exc:  # noqa: BLE001
                    logger.warning("camp random quiz fail %s: %s", aid, exc)
                    errors.append({"name": name, "error": str(exc)[:120]})
        return {"ok": True, "passed": passed, "failed": failed,
                "skipped": skipped, "errors": errors}
    finally:
        await client.aclose()
        if er:
            await er.aclose()


# 进程内一键完成任务状态：{job_id: {...}}
_DOALL_JOBS: dict[str, dict] = {}


async def _run_do_all(job_id: str, ccb: str, camp_id: str, use_ai: bool = False) -> None:
    """后台一键完成（完整进度提交闭环）：
      1) 视频逐个入库开刷（后台 2 倍速）
      2) 必做考试：小卷先自研差分/枚举考到通过；随机抽题/大题量卷（或自研失败时），
         若 use_ai=True 用 AI 整卷作答，否则转「待手动」
      3) 轮询建行 checkUserPage：某页前置满足(data:true)立即 clickFinish 提交，
         直到全部课程包 finishFlag=1 或等待超时；被阻塞页（认证考/作业/超时）列出。
    """
    from services.exam import ExamRunner
    from services import camp_quiz
    job = _DOALL_JOBS[job_id]
    client = await runner.client_for_user(ccb)
    er = None
    v_ok, v_fail = [], []
    q_pass, q_fail, q_skip, q_err = [], [], [], []
    try:
        tree = await client.fetch_camp_tree(camp_id)
        parsed = camp_svc.parse_camp_tree(tree)
        vids = parsed["videos"]
        pages = parsed["pages"]
        total_v = len(vids)
        job["total_videos"] = total_v
        job["total_exams"] = parsed["stats"]["exams"]
        job["total_pages"] = len(pages)

        # 1) 视频入库开刷
        for i, v in enumerate(vids, 1):
            job.update(stage="video", index=i, total=total_v,
                       current=v["title"][:24])
            kid = v["knowledge_id"]
            url = v.get("pc_url") or v.get("knowledge_url") or kid
            if url and not url.startswith("http"):
                url = "https://u.ccb.com" + (url if url.startswith("/") else "/" + url)
            try:
                await _capture_one(client, ccb, url, "course")
                v_ok.append({"id": kid, "title": v["title"]})
            except Exception as exc:  # noqa: BLE001
                logger.warning("do-all video fail %s: %s", kid, exc)
                v_fail.append({"id": kid, "title": v["title"], "error": str(exc)[:120]})

        # 2) 必做考试：小卷自研差分/枚举；随机抽题/大题量（或自研失败）且允许 AI 时用 AI。
        er = ExamRunner(await runner.ensure_user_token(ccb))
        from services import ai_exam as _ai_exam
        # use_ai 时惰性构造 AI（真实探测通道可用才构造；不可用则走待手动）
        _ai = None
        if use_ai and (await _ai_health())["ok"]:
            _ai = AI(config=ai_store(), auto_failover=True)

        async def _do_ai(aid: str):
            pv = await er.preview(aid)
            return await _ai_exam.ai_solve_paper(
                _ai, er, aid, pv.get("userExamMapId") or "")

        manual_quiz_pages: set[str] = set()
        exam_items = [(p, e) for p in pages for e in p["exams"]]
        for i, (p, e) in enumerate(exam_items, 1):
            aid = e.get("arrange_id")
            name = e.get("name") or "考试"
            job.update(stage="exam", index=i, total=len(exam_items), current=name[:24])
            if not aid:
                q_skip.append({"name": name, "page": p["title"], "reason": "无 arrangeId"})
                continue
            # 判断是否直接走 AI：随机抽题卷(examType=1)或题量>=10，不白跑枚举
            go_ai_direct = False
            if use_ai and _ai is not None:
                try:
                    pv0 = await er.preview(aid)
                    et = str(pv0.get("examType") or "0")
                    qty = int(pv0.get("totalQuestionQty") or 0)
                    go_ai_direct = (et == "1" or qty >= 10)
                except Exception:  # noqa: BLE001
                    go_ai_direct = False
            if go_ai_direct:
                try:
                    r = await _do_ai(aid)
                    q_pass.append({"name": name, "page": p["title"], "is_pass": True,
                                   "score": None, "max": None, "rounds": 1, "mode": "ai"})
                    job.update(exam_note=f"AI 作答 {r['answered']}/{r['total']}")
                    continue
                except Exception as exc:  # noqa: BLE001
                    logger.warning("do-all ai quiz fail %s: %s", aid, exc)
                    q_skip.append({"name": name, "page": p["title"],
                                   "reason": f"AI 答题失败：{str(exc)[:60]}"})
                    manual_quiz_pages.add(p["page_id"])
                    continue
            try:
                # 纯单选/判断优先用基线差分法（大题量更省场次），
                # 含多选回退逐题快速枚举；两者都超预算则抛 QuizManualRequired。
                try:
                    r = await camp_quiz.solve_quiz_diff(er, aid, max_attempts=30)
                except camp_quiz.QuizManualRequired:
                    raise
                except camp_quiz.QuizSolveError:
                    r = await camp_quiz.solve_quiz_fast(er, aid, max_attempts=30)
                item = {"name": name, "page": p["title"],
                        "score": r.get("score"), "max": r.get("max"),
                        "is_pass": r.get("is_pass"), "rounds": r.get("rounds"),
                        "mode": r.get("mode")}
                (q_pass if r.get("ok") else q_fail).append(item)
            except camp_quiz.QuizManualRequired as exc:
                # 自研 30 次未过：允许 AI 则用 AI 兜底，否则该包转手动
                if use_ai and _ai is not None:
                    try:
                        r = await _do_ai(aid)
                        q_pass.append({"name": name, "page": p["title"], "is_pass": True,
                                       "score": None, "max": None, "rounds": 1, "mode": "ai"})
                        continue
                    except Exception as ai_exc:  # noqa: BLE001
                        logger.warning("do-all ai fallback fail %s: %s", aid, ai_exc)
                q_skip.append({"name": name, "page": p["title"],
                               "reason": ("未配置AI，" if not use_ai else "") + str(exc)[:70]})
                manual_quiz_pages.add(p["page_id"])
            except camp_quiz.QuizSolveError as exc:
                q_skip.append({"name": name, "page": p["title"], "reason": str(exc)[:100]})
                manual_quiz_pages.add(p["page_id"])
            except Exception as exc:  # noqa: BLE001
                logger.warning("do-all quiz fail %s: %s", aid, exc)
                q_err.append({"name": name, "page": p["title"], "error": str(exc)[:120]})

        # 2.5) 实操作业自动提交（空白合法 docx），与单独页「空白文档提交」同一链路。
        #      已提交(progress>=100)跳过；作业是课程包 checkUserPage 的前置条件，
        #      不交作业会一直停在「观看中」。
        task_done: list[dict] = []
        task_fail: list[dict] = []
        pages_with_tasks = [p for p in pages if p.get("tasks")]
        for ti, p in enumerate(pages_with_tasks, 1):
            pid = p["page_id"]
            job.update(stage="task", index=ti, total=len(pages_with_tasks),
                       current=p["title"][:24])
            try:
                # 拉组件详情，取每个作业的实时 progress（树节点不带）
                comps = await client.camp_page_components(camp_id, pid)
                prog = {}
                for c in comps:
                    try:
                        prog[str(c.get("id"))] = float(c.get("progress") or 0)
                    except (TypeError, ValueError):
                        prog[str(c.get("id"))] = 0.0
                for t in p["tasks"]:
                    tmap = str(t.get("component_map_id"))
                    if prog.get(tmap, 0.0) >= 100:
                        continue                # 已提交，幂等跳过
                    info = await client.camp_assignment_column(pid, tmap)
                    column_id = info.get("column_id")
                    if not column_id:
                        task_fail.append({"page": p["title"], "error": "无 columnId"})
                        continue
                    ftitle = (p.get("title") or "作业").replace("/", "-")[:40]
                    fname = f"{ftitle}-作业.docx"
                    furl = await client.camp_upload_blank_docx(fname)
                    await client.camp_submit_assignment(
                        camp_id, tmap, column_id, furl, fname,
                        content="已完成实操练习，作业成果详见附件。")
                    task_done.append({"page": p["title"], "file": fname})
            except Exception as exc:  # noqa: BLE001
                logger.warning("do-all task fail page=%s: %s", pid, exc)
                task_fail.append({"page": p["title"], "error": str(exc)[:100]})

        # 3) 逐页提交课程包完成：轮询 checkUserPage，true 即 clickFinish。
        #    页内含枚举未过考试，本流程无法满足，预先标记为手动（作业已自动提交）。
        blocked_reason: dict[str, str] = {}
        for p in pages:
            if p["page_id"] in manual_quiz_pages:
                blocked_reason[p["page_id"]] = "考试自研未通过，请用 AI 答题后再提交"
            # 作业提交失败的包也标手动（其余作业已自动交）
            fail_pages = {f["page"] for f in task_fail}
            if p["title"] in fail_pages and p["page_id"] not in blocked_reason:
                blocked_reason[p["page_id"]] = "实操作业自动提交失败，需手动上传"

        finished: list[dict] = []
        pending = [p for p in pages if p["page_id"] not in blocked_reason]
        auto_total = len(pending)          # 可自动完成的包数（手动包不计入分母）
        n_manual = len(blocked_reason)
        job.update(stage="finish", index=0, total=auto_total,
                   current=f"0/{auto_total}", auto_total=auto_total,
                   manual_total=n_manual)
        reported: set[str] = set()   # 已补报过组件的页（每轮只补报新增，省请求）
        # 等待上限：按视频学时估算（2 倍速 + 余量），至少 12 分钟
        est_wait = max(720, int(parsed["stats"]["video_hours"] * 3600 / 2 * 1.3) + 600)
        waited = 0
        interval = 20
        while pending and waited < est_wait:
            still = []
            for p in pending:
                pid = p["page_id"]
                job.update(stage="finish", index=len(finished), total=auto_total,
                           current=f"{len(finished)}/{auto_total}",
                           auto_total=auto_total, manual_total=n_manual)
                # 每轮对尚未补报过的页补报组件（=网页点进课程包），触发建行结算
                if pid not in reported:
                    if await _report_page_components(client, camp_id, pid):
                        reported.add(pid)
                try:
                    await asyncio.sleep(0.3)
                    can = await client.camp_check_user_page(camp_id, pid)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("check page fail %s: %s", pid, exc)
                    still.append(p)
                    continue
                if can:
                    try:
                        await client.camp_click_finish(camp_id, pid)
                        finished.append({"page_id": pid, "title": p["title"]})
                    except Exception as exc:  # noqa: BLE001
                        logger.warning("finish page fail %s: %s", pid, exc)
                        blocked_reason[pid] = f"提交失败：{str(exc)[:80]}"
                else:
                    still.append(p)
            pending = still
            if pending:
                await asyncio.sleep(interval)
                waited += interval

        blocked: list[dict] = []
        for p in pages:
            pid = p["page_id"]
            if any(f["page_id"] == pid for f in finished):
                continue
            reason = blocked_reason.get(pid)
            if not reason:
                reason = f"等待超时（视频可能未刷完），已等 {waited // 60} 分钟，请稍后再点"
            blocked.append({"page_id": pid, "title": p["title"], "reason": reason})

        job.update(stage="done", status="done", current="",
                   result={"videos": {"learned": len(v_ok), "failed": v_fail,
                                      "total": total_v},
                           "exams": {"passed": q_pass, "failed": q_fail,
                                     "skipped": q_skip, "errors": q_err},
                           "tasks": {"submitted": task_done, "failed": task_fail},
                           "pages": {"finished": finished, "blocked": blocked,
                                     "total": len(pages)}})
    except Exception as exc:  # noqa: BLE001
        logger.exception("do-all job failed")
        job.update(stage="error", status="error", error=str(exc)[:200])
    finally:
        await client.aclose()
        if er:
            await er.aclose()


@app.post("/api/camps/{camp_id}/do-all")
async def camp_do_all(camp_id: str, use_ai: str = Form("0")):
    """整营一键完成（后台任务，立即返回 job_id，前端轮询状态）。

    use_ai=1 时：随机抽题/大题量考试直接 AI 作答，自研失败的也用 AI 兜底。
    """
    import uuid as _uuid
    use_ai_flag = str(use_ai) in ("1", "true", "on", "yes")
    # 即使前端要求 AI，服务端再真实探测通道可用性（不只是「配置过」）：
    # 换 API / key 失效后静态配置仍在，不拦会静默降级为纯自研流程
    if use_ai_flag and not (await _ai_health())["ok"]:
        use_ai_flag = False
    ccb = _require_login()
    # 同营已有运行中任务则复用
    for jid, j in _DOALL_JOBS.items():
        if j.get("camp_id") == camp_id and j.get("owner") == ccb and \
                j.get("status") == "running":
            return {"ok": True, "job_id": jid, "reuse": True}
    job_id = str(_uuid.uuid4())
    _DOALL_JOBS[job_id] = {"camp_id": camp_id, "owner": ccb,
                           "status": "running", "stage": "init",
                           "index": 0, "total": 0, "current": ""}
    asyncio.create_task(_run_do_all(job_id, ccb, camp_id, use_ai=use_ai_flag))
    return {"ok": True, "job_id": job_id, "use_ai": use_ai_flag}


@app.get("/api/camps/do-all/{job_id}/status")
async def camp_do_all_status(job_id: str):
    ccb = _require_login()
    j = _DOALL_JOBS.get(job_id)
    if not j or j.get("owner") != ccb:
        return JSONResponse({"ok": False, "error": "任务不存在"}, status_code=404)
    return {"ok": True, **j}



# ==================== 扫描 ====================

@app.post("/api/scan")
async def api_scan():
    expanded, failed = [], []
    try:
        ccb = _require_login()
        client = await runner.client_for_user(ccb)
        stats = await scan_all(client)
        async with SessionLocal() as session:
            todo = [(r.ref_id, r.title) for r in (await session.execute(
                select(StudyItem).where(
                    StudyItem.item_type == "workshop",
                    StudyItem.action == "ready",
                )
            )).scalars()]
        for ref_id, t in todo:
            try:
                await sync_workshop(client, ref_id, t, owner_ccb=ccb)
                expanded.append(t)
            except Exception as exc:  # noqa: BLE001
                logger.warning("展开失败 %s: %s", t, exc)
                failed.append({"title": t, "error": str(exc)})
        await client.aclose()
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    return {"ok": True, "stats": stats,
            "expanded": expanded, "failed": failed}


# ==================== 首页三态 ====================

def _course_bucket(total: int, done: int, has_active: bool) -> str:
    if has_active:
        return "watching"
    if total > 0 and done >= total:
        return "done"
    return "ready"


def build_overview(courses, videos, is_active) -> dict:
    """一次性汇总，返回 course_id -> {total,done,active}。

    普通课程：直接数自身视频。
    workshop 父班：递归汇总所有子孙课程的视频（修复首页 0/0）。
    courses/videos 为已分离的 ORM 对象列表。
    """
    # 每个非父课程：直接统计自身视频
    vids_by_course: dict[int, list] = {}
    for v in videos:
        vids_by_course.setdefault(v.course_id, []).append(v)

    agg = {c.id: {"total": 0, "done": 0, "active": False} for c in courses}

    def course_is_workshop(c):
        return c.kind == "workshop"

    # 先放每个课程“自身直挂视频”，仅对非workshop叶子计入自身；
    # workshop 的数字来自其子课程。
    for c in courses:
        rec = agg[c.id]
        if not course_is_workshop(c):
            vs = vids_by_course.get(c.id, [])
            rec["total"] = len(vs)
            rec["done"] = sum(1 for v in vs if v.status == "done")
            rec["active"] = any(
                v.status in ("running", "queued") and is_active(v.id) for v in vs
            )

    # 自底向上：每个 workshop = 直接子课程聚合之和
    # 用重复松弛（最大20层）
    for _ in range(20):
        changed = False
        for c in courses:
            if not course_is_workshop(c):
                continue
            t = d = a = 0
            for ch in courses:
                if ch.parent_course_id == c.id:
                    r = agg[ch.id]
                    t += r["total"]; d += r["done"]
                    a = a or r["active"]
            r = agg[c.id]
            if (r["total"], r["done"], r["active"]) != (t, d, a):
                r["total"], r["done"], r["active"] = t, d, a
                changed = True
        if not changed:
            break
    return agg


# v5.5 新主页/看板独立页：抽出首页数据装配，供旧 / 与新 /home-v2、/learn-board 共用，
# 保证三处 buckets/hours 口径完全一致，不重复实现。
# v5.6.8：加 60s 进程内 TTL 缓存。该装配每次实时调 2 个建行远程学时接口（串行），
# 是首页 SSR 回源 0.8~1.2s 的主因；学时/课程桶 60s 内复用，首页与 tab 切换显著提速。
# key 按 ccb 隔离；并发同账号请求用 lock 合并，避免缓存击穿重复打建行。
_HOME_PAYLOAD_TTL = 60.0
_home_payload_cache: dict[str, tuple[float, dict]] = {}
_home_payload_locks: dict[str, asyncio.Lock] = {}


def _invalidate_home_payload(ccb: str | None = None) -> None:
    """课程/视频状态变更后主动清首页装配缓存，避免 60s 内看到旧桶状态。
    不传 ccb（如批量/账号不明确场景）则清空全部账号缓存。"""
    if ccb is None:
        _home_payload_cache.clear()
    else:
        _home_payload_cache.pop(ccb, None)


async def _build_home_payload(ccb: str) -> dict:
    now = time.time()
    hit = _home_payload_cache.get(ccb)
    if hit and now - hit[0] < _HOME_PAYLOAD_TTL:
        return hit[1]
    lock = _home_payload_locks.setdefault(ccb, asyncio.Lock())
    async with lock:
        # 双检：等锁期间可能已被别的请求填充
        hit = _home_payload_cache.get(ccb)
        if hit and time.time() - hit[0] < _HOME_PAYLOAD_TTL:
            return hit[1]
        payload = await _build_home_payload_uncached(ccb)
        _home_payload_cache[ccb] = (time.time(), payload)
        return payload


async def _build_home_payload_uncached(ccb: str) -> dict:
    buckets = {"ready": [], "watching": [], "done": []}
    async with SessionLocal() as session:
        course_rows = (await session.execute(
            select(Course).where(Course.owner_ccb == ccb).order_by(Course.id.desc())
        )).scalars()
        courses = list(course_rows)
        video_rows = (await session.execute(
            select(Video).where(Video.owner_ccb == ccb)
        )).scalars()
        videos = list(video_rows)
        session.expunge_all()

    overview = build_overview(courses, videos, runner.is_active)

    # 首页只显示顶层条目：父班（workshop）+ 无父课程；
    # 有父的子课程不重复平铺（进父班详情查看）。
    for c in courses:
        if c.parent_course_id is not None:
            continue
        rec = overview[c.id]
        total, done, has_active = rec["total"], rec["done"], rec["active"]
        bucket = _course_bucket(total, done, has_active)
        buckets[bucket].append({
            "id": c.id, "title": c.title, "total": total, "done": done,
            "kind": c.kind,
            "pct": round(done / total * 100, 1) if total else 0.0,
            "active": has_active,
        })

    hours_cards = []
    cn_name = ccb

    # 基本培训（240 学时，PersonCenter 口径）：独立 try，失败不阻断集中/网络两项。
    # 复用与 /api/basic-train/hours 相同的 fetch + compute 折算逻辑。
    try:
        from services.ccb_api import compute_basic_train_hours
        bt_client = await runner.client_for_user(ccb)
        try:
            bt_raw = await bt_client.fetch_basic_train_hours()
        finally:
            await bt_client.aclose()
        bt_calc = compute_basic_train_hours(
            bt_raw.get("standardStudyScore"),
            bt_raw.get("actualStudyScoreRate"))
        if bt_calc["standard"] > 0:
            hours_cards.append({
                "name": "基本培训",
                "done": bt_calc["actual"],
                "target": bt_calc["standard"],
                "gap": bt_calc["gap"],
                "pct": min(100.0, bt_calc["rate_pct"]),
                "source": "basic",
            })
    except Exception:  # noqa: BLE001
        logger.warning("首页基本培训学时读取失败", exc_info=True)

    try:
        client = await runner.client_for_user(ccb)
        h = await client.fetch_study_hours_home()
        await client.aclose()
        cn_name = str(h.get("cnName") or ccb)

        def _card(name, dk, tk):
            done = float(h.get(dk) or 0)
            target = float(h.get(tk) or 0)
            pct = round(done / target * 100, 1) if target else 0.0
            return {"name": name, "done": round(done, 2),
                    "target": round(target, 2),
                    "gap": round(max(0.0, target - done), 2),
                    "pct": min(100.0, pct)}

        hours_cards += [
            _card("今年集中培训", "yearTrDrtn", "foucusUpToHours"),
            _card("今年网络自学", "yearOnlDrtn", "selfStudyUpToHours"),
        ]
    except Exception:  # noqa: BLE001
        logger.warning("学时读取失败", exc_info=True)

    # 环形总进度：按三项培训目标学时(基本240/集中90/网络50)加权，
    # 每项有效学时 = min(已完成, 目标)（达标即封顶为 1 份），加权完成率=有效和/目标和。
    ring_pct = 0.0
    if hours_cards:
        total_target = sum(float(c.get("target") or 0) for c in hours_cards)
        if total_target > 0:
            effective = sum(
                min(float(c.get("done") or 0), float(c.get("target") or 0))
                for c in hours_cards
            )
            ring_pct = round(min(100.0, effective / total_target * 100), 1)

    if buckets["watching"]:
        default_tab = "watching"
    elif buckets["ready"]:
        default_tab = "ready"
    else:
        default_tab = "done"

    return {"buckets": buckets, "default_tab": default_tab,
            "cn_name": cn_name,
            "concurrency": runner.concurrency, "hours_cards": hours_cards,
            "ring_pct": ring_pct}


@app.get("/", response_class=HTMLResponse)
async def index(request: Request):
    # v5.5 起默认首页切到新版（G10 液态玻璃）。未登录仍回登录页。
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""}
        )
    ccb = get_current_ccb()
    payload = await _build_home_payload(ccb)
    hour = datetime.now(ZoneInfo("Asia/Shanghai")).hour
    if hour < 6:
        greeting = "夜深了"
    elif hour < 11:
        greeting = "早上好"
    elif hour < 14:
        greeting = "中午好"
    elif hour < 18:
        greeting = "下午好"
    else:
        greeting = "晚上好"
    return templates.TemplateResponse(
        "home_v2.html", {"request": request, "greeting": greeting, **payload},
    )


# 旧版主页保留入口（供新旧对比/回滚，侧栏“旧版主页”指向这里）
@app.get("/legacy", response_class=HTMLResponse)
async def legacy_index(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""}
        )
    ccb = get_current_ccb()
    payload = await _build_home_payload(ccb)
    return templates.TemplateResponse(
        "index.html", {"request": request, **payload},
    )


# ==================== v5.5 新版主页（独立页，不动旧 /） ====================
@app.get("/home-v2", response_class=HTMLResponse)
async def home_v2(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""}
        )
    ccb = get_current_ccb()
    payload = await _build_home_payload(ccb)
    # 时段问候：显式按东八区计算，不依赖容器系统时区（容器默认 UTC 会误判深夜/白天）
    try:
        hour = datetime.now(ZoneInfo("Asia/Shanghai")).hour
    except Exception:  # noqa: BLE001
        hour = time.localtime().tm_hour
    if hour < 6:
        greeting = "夜深了"
    elif hour < 11:
        greeting = "早上好"
    elif hour < 14:
        greeting = "中午好"
    elif hour < 18:
        greeting = "下午好"
    else:
        greeting = "晚上好"
    return templates.TemplateResponse(
        "home_v2.html",
        {"request": request, "greeting": greeting, **payload},
    )


# v5.5 观看进度独立页：添加课程 + 三状态看板（从旧主页完整迁出）
@app.get("/learn-board", response_class=HTMLResponse)
async def learn_board(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""}
        )
    ccb = get_current_ccb()
    payload = await _build_home_payload(ccb)
    return templates.TemplateResponse(
        "learn_board.html", {"request": request, **payload},
    )


# v5.5 工具面板：AI 考试 + 二维码营销（其余功能二期接入）
@app.get("/v2/tools", response_class=HTMLResponse)
async def tools_v2_page(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""})
    return templates.TemplateResponse(
        "tools_v2.html", {"request": request})


# v5.5 我的：个人信息 + 会员卡（/api/status）+ 功能权限 + 关于 + 退出
@app.get("/v2/mine", response_class=HTMLResponse)
async def mine_v2_page(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""})
    return templates.TemplateResponse(
        "mine_v2.html", {"request": request})


# v5.5 会员兑换 v2：复用 redeem.js 与 /api/redeem、/api/status
@app.get("/v2/redeem", response_class=HTMLResponse)
async def redeem_v2_page(request: Request):
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""})
    return templates.TemplateResponse(
        "redeem_v2.html", {"request": request})


# ==================== v5.5 v2 子页面路由（返回键外壳，无侧边栏，接口与旧页共用） ====================
async def _v2_denied(request: Request):
    """v2 页统一登录校验，未登录返回登录页，已登录返回 None。"""
    if not (get_current_ccb() and
            await runner.is_user_logged_in(get_current_ccb())):
        return templates.TemplateResponse(
            "login.html", {"request": request, "error": ""})
    return None


@app.get("/v2/central-train", response_class=HTMLResponse)
async def v2_central_train(request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "central_train_v2.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb())})


@app.get("/v2/online-train", response_class=HTMLResponse)
async def v2_online_train(request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "online_train_v2.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb())})


@app.get("/v2/capture", response_class=HTMLResponse)
async def v2_capture(request: Request, url: str = "", text: str = "", title: str = ""):
    denied = await _v2_denied(request)
    if denied:
        return denied
    target = url.strip()
    if not target:
        m = re.search(r"https?://\S+", text.strip())
        target = m.group(0) if m else ""
    return templates.TemplateResponse(
        "capture_v2.html",
        {"request": request, "url": target,
         "cn_name": await runner.get_cn_name(get_current_ccb())})


@app.get("/v2/exam", response_class=HTMLResponse)
async def v2_exam(request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    ccb = get_current_ccb()
    return templates.TemplateResponse(
        "exam_v2.html",
        {"request": request, "cn_name": await runner.get_cn_name(ccb)})


@app.get("/v2/exam/bank", response_class=HTMLResponse)
async def v2_exam_bank(request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    ccb = get_current_ccb()
    return templates.TemplateResponse(
        "bank_v2.html",
        {"request": request, "cn_name": await runner.get_cn_name(ccb)})


@app.get("/v2/qr-visit", response_class=HTMLResponse)
async def v2_qr_visit(request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "qr_visit_v2.html", {"request": request, "cn_name": ""})


@app.get("/v2/my-history", response_class=HTMLResponse)
async def v2_my_history(request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "my_history_v2.html", {"request": request, "cn_name": ""})


@app.get("/v2/play-settings", response_class=HTMLResponse)
async def v2_play_settings(request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "play_settings_v2.html", {"request": request, "cn_name": ""})


@app.get("/v2/ai-settings", response_class=HTMLResponse)
async def v2_ai_settings(request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "ai_settings_v2.html", {"request": request, "cn_name": ""})


@app.get("/v2/workshops", response_class=HTMLResponse)
async def v2_workshops(request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "workshops_v2.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb())})


@app.get("/v2/camps", response_class=HTMLResponse)
async def v2_camps(request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "camps_v2.html", {"request": request, "cn_name": ""})


@app.get("/v2/camps/{camp_id}", response_class=HTMLResponse)
async def v2_camp_detail(camp_id: str, request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "camp_detail_v2.html",
        {"request": request, "cn_name": "", "camp_id": camp_id})


@app.get("/v2/search", response_class=HTMLResponse)
async def v2_search(request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    return templates.TemplateResponse(
        "search_v2.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb())})


@app.get("/v2/square/{kind}", response_class=HTMLResponse)
async def v2_square(kind: str, request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    page_name = SQUARE_PAGES.get(kind)
    if page_name is None:
        return JSONResponse({"error": "未知分类"}, status_code=404)
    return templates.TemplateResponse(
        "square_v2.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb()),
         "page_name": page_name})


@app.get("/v2/learn/{kind}", response_class=HTMLResponse)
async def v2_learn(kind: str, request: Request):
    denied = await _v2_denied(request)
    if denied:
        return denied
    meta = LEARN_PAGES.get(kind)
    if meta is None:
        return JSONResponse({"error": "未知分类"}, status_code=404)
    return templates.TemplateResponse(
        "learn_v2.html",
        {"request": request,
         "cn_name": await runner.get_cn_name(get_current_ccb()),
         "page_name": meta.get("name") if isinstance(meta, dict) else kind})


# ==================== 详情 ====================

@app.get("/courses/{course_pk}")
async def course_detail_page(request: Request, course_pk: int):
    ccb = _require_login()
    async with SessionLocal() as session:
        course = await session.get(Course, course_pk)
        if course is None or course.owner_ccb != ccb:
            return JSONResponse({"error": "无权访问或不存在"}, status_code=403)

        if course.kind == "workshop":
            children = (await session.execute(
                select(Course).where(
                    Course.parent_course_id == course_pk
                ).order_by(Course.id)
            )).scalars()
            child_list = []
            for ch in children:
                total = ch.total_videos
                done = (await session.execute(
                    select(func.count(Video.id)).where(
                        Video.course_id == ch.id, Video.status == "done"
                    )
                )).scalar() or 0
                child_list.append({
                    "id": ch.id, "title": ch.title, "total": total,
                    "done": done,
                    "pct": round(done / total * 100, 1) if total else 0.0,
                })
            meta = json.loads(course.workshop_meta or "{}")
            st = sum(c["total"] for c in child_list)
            sd = sum(c["done"] for c in child_list)
            meta["progress"] = round(sd / st * 100, 2) if st else 0.0
            return templates.TemplateResponse(
                "workshop.html",
                {"request": request, "course": course, "meta": meta,
                 "children_json": json.dumps(child_list, ensure_ascii=False)},
            )

        videos = (await session.execute(
            select(Video).where(Video.course_id == course_pk).order_by(Video.id)
        )).scalars()
        data = [_video_dict(v) for v in videos]
        # 播放页标签按真实来源 kind：专题班绿 / 微课蓝 / 课程橘
        if course.kind == "workshop":
            kind_label, kind_cls = "专题班", "ws"
        elif course.kind == "wk":
            kind_label, kind_cls = "微课", "wk"
        else:
            kind_label, kind_cls = "课程", "course"
    return templates.TemplateResponse(
        "course.html",
        {"request": request, "course": course,
         "kind_label": kind_label, "kind_cls": kind_cls,
         "videos_json": json.dumps(data, ensure_ascii=False)},
    )


@app.get("/api/my-courses")
async def my_courses():
    """当前建行账号顶层课程实时汇总（供首页静默刷新）。"""
    ccb = _require_login()
    async with SessionLocal() as session:
        courses = list((await session.execute(
            select(Course).where(Course.owner_ccb == ccb).order_by(Course.id.desc())
        )).scalars())
        videos = list((await session.execute(
            select(Video).where(Video.owner_ccb == ccb)
        )).scalars())
        session.expunge_all()
    overview = build_overview(courses, videos, runner.is_active)
    out = []
    for c in courses:
        if c.parent_course_id is not None:
            continue
        rec = overview[c.id]
        total, done, has_active = rec["total"], rec["done"], rec["active"]
        out.append({
            "id": c.id, "total": total, "done": done, "kind": c.kind,
            "pct": round(done / total * 100, 1) if total else 0.0,
            "active": has_active,
        })
    return {"courses": out}


@app.get("/api/courses/{course_pk}/videos")
async def list_videos(course_pk: int):
    ccb = _require_login()
    async with SessionLocal() as session:
        course = await session.get(Course, course_pk)
        if course is None or course.owner_ccb != ccb:
            return JSONResponse({"error": "无权访问"}, status_code=403)
        videos = (await session.execute(
            select(Video).where(Video.course_id == course_pk).order_by(Video.id)
        )).scalars()
        return {"videos": [_video_dict(v) for v in videos]}


# ==================== 刷课控制 ====================

@app.post("/api/courses/{course_pk}/start")
async def start_course_api(course_pk: int):
    ccb = _require_login()
    async with SessionLocal() as session:
        course = await session.get(Course, course_pk)
        if course is None or course.owner_ccb != ccb:
            return JSONResponse({"ok": False, "error": "无权访问"}, status_code=403)
        kind = course.kind
    if kind == "workshop":
        await runner.start_workshop(course_pk, owner_ccb=ccb)
    else:
        await runner.start_course(course_pk, owner_ccb=ccb)
    _invalidate_home_payload(ccb)
    return {"ok": True}


@app.post("/api/videos/{video_pk}/start")
async def start_video_api(video_pk: int):
    ccb = _require_login()
    async with SessionLocal() as session:
        video = await session.get(Video, video_pk)
        if video is None or video.owner_ccb != ccb:
            return JSONResponse({"ok": False, "error": "无权访问"}, status_code=403)
    await runner.start_video(video_pk, owner_ccb=ccb)
    _invalidate_home_payload(ccb)
    return {"ok": True}


@app.post("/api/videos/{video_pk}/pause")
async def pause_video_api(video_pk: int):
    ccb = _require_login()
    async with SessionLocal() as session:
        video = await session.get(Video, video_pk)
        if video is None or video.owner_ccb != ccb:
            return JSONResponse({"ok": False, "error": "无权访问"}, status_code=403)
    await runner.pause_video(video_pk)
    _invalidate_home_payload(ccb)
    return {"ok": True}


# ==================== 清除记录 ====================

@app.post("/api/courses/clear")
async def clear_bucket(bucket: str = Form(...)):
    """清除本建行账号指定分区的本地课程记录。

    bucket: ready=准备观看 done=已观看 watching=正在观看（先停止）
    仅删本地数据，不影响建行平台。
    """
    if bucket not in ("ready", "done", "watching"):
        return JSONResponse({"ok": False, "error": "非法分区"}, status_code=400)
    ccb = _require_login()
    async with SessionLocal() as session:
        courses = list((await session.execute(
            select(Course).where(Course.owner_ccb == ccb)
        )).scalars())
        videos = list((await session.execute(
            select(Video).where(Video.owner_ccb == ccb)
        )).scalars())
    overview = build_overview(courses, videos, runner.is_active)

    # 仅顶层条目参与判定与删除
    targets = []
    for c in courses:
        if c.parent_course_id is not None:
            continue
        rec = overview[c.id]
        total, done, has_active = rec["total"], rec["done"], rec["active"]
        b = "watching" if has_active else (
            "done" if (total > 0 and done >= total) else "ready"
        )
        if b == bucket:
            targets.append(c)

    n = 0
    async with SessionLocal() as session:
        for c in targets:
            # 收集该顶层条目下所有视频（父班含子课程视频）先停止
            vids = list((await session.execute(
                select(Video.id).where(Video.owner_ccb == ccb)
            )).scalars())
            # 更精确：仅该顶层及其子孙的视频；全部停止影响小
            for vid in vids:
                await runner.pause_video(vid)
            top = await session.get(Course, c.id)
            await session.delete(top)  # 级联删除子课程/视频
            n += 1
        await session.commit()
    _invalidate_home_payload(ccb)
    return {"ok": True, "deleted": n}


APP_VERSION = "v5.7.1"
APP_NAME = "建行学习 · 所向无敌"


@app.get("/api/version")
async def version_info():
    return {"version": APP_VERSION, "name": APP_NAME}


@app.get("/api/announcement")
async def get_announcement():
    """返回当前版本公告及是否需要弹窗。

    需要弹：无记录、seen!=1，或记录的版本与当前版本不一致（新版本自动重置）。
    """
    info = ANNOUNCEMENTS.get(APP_VERSION, {"date": "", "items": []})
    async with SessionLocal() as session:
        row = (await session.execute(select(Announcement).limit(1))).scalar_one_or_none()
        should_show = row is None or row.seen != 1 or row.seen_version != APP_VERSION
    return {
        "version": APP_VERSION,
        "date": info.get("date", ""),
        "items": info.get("items", []),
        "show": should_show,
    }


@app.post("/api/announcement/read")
async def mark_announcement_read():
    """关闭弹窗：置 seen=1，并同步当前版本号。"""
    async with SessionLocal() as session:
        row = (await session.execute(select(Announcement).limit(1))).scalar_one_or_none()
        if row is None:
            row = Announcement()
            session.add(row)
        row.seen = 1
        row.seen_version = APP_VERSION
        await session.commit()
    return {"ok": True}


# ==================== 考试助手（/ote 在线考试） ====================
# 任务态：内存即可（重启中断一场考试无伤，交卷前一切动作可重来）。
import asyncio as _aio_exam  # noqa: E402
from services.exam import ExamError, ExamTimeLimited, ExamRunner, MIN_DURATION  # noqa: E402
from services import exam_bank  # noqa: E402

_exam_state: dict[str, dict] = {}  # ccb_user -> 状态
_exam_lock = _aio_exam.Lock()


def _exam_state_of(ccb: str) -> dict:
    return _exam_state.setdefault(
        ccb,
        {"phase": "idle", "message": "", "total": 0, "answered": 0,
         "skipped": [], "score": None, "attempts": 0, "started_at": 0,
         "duration": 0, "elapsed": 0, "error": "", "name": "",
         "threshold": 0, "predict": None, "ctx": None,
         # 攒题模式
         "mode": "single", "bank_round": 0, "bank_total": 0,
         "bank_new": 0, "bank_cover": None, "bank_target": 0,
         "bank_stop": False, "bank_scores": [], "bank_pool": None,
         "bank_fast": False,
         # 共享题库信息（供直接考试展示来源）
         "bank_info": None,
         # 取消直接考试后待整合的开考卷（引导转攒题）
         "pending_paper": None, "pending_cover": None},
         )


@app.get("/exam", response_class=HTMLResponse)
async def exam_page(request: Request):
    ccb = _require_login()
    name = await runner.get_cn_name(ccb)
    return templates.TemplateResponse(
        "exam.html", {"request": request, "cn_name": name}
    )


@app.get("/exam/bank", response_class=HTMLResponse)
async def exam_bank_page(request: Request):
    ccb = _require_login()
    name = await runner.get_cn_name(ccb)
    return templates.TemplateResponse(
        "bank.html", {"request": request, "cn_name": name}
    )


@app.post("/api/exam/inspect")
async def exam_inspect(url: str = Form(...)):
    """只读侦察：解析链接 -> 预览，返回是否可自动作答，不开考。"""
    ccb = _require_login()
    token = await runner.ensure_user_token(ccb)
    er = ExamRunner(token)
    try:
        ids = ExamRunner.parse_ids(url)
        if not ids["arrangeId"]:
            return JSONResponse(
                {"ok": False, "error": "链接中未识别到考试ID（examArrangeID）"},
                status_code=400,
            )
        pv = await er.preview(ids["arrangeId"])
        repeat = int(pv.get("isAllowRepeat") or 0)  # 1=允许重复进入
        # 考试次数上限：0=不限次数；>=1 即有次数限制（真机实测存在
        # isAllowRepeat=1 但 examTimes=1 的"只能考一次"考试，不能只信 isAllowRepeat）。
        exam_times = pv.get("examTimes")
        try:
            exam_times = int(exam_times) if exam_times is not None else 0
        except (TypeError, ValueError):
            exam_times = 0
        limited = exam_times >= 1  # 有次数限制即视为不可白卷探路
        # 预览阶段判据是 isAllowViewResult（交卷后可查看答卷/答案）；
        # isShowCorrectAnswers 只在交卷后的 resultview 才出现。
        show_ans = int(pv.get("isAllowViewResult") or 0)
        status = pv.get("userStatus")  # NotStarted/Doing/Done
        # 已交卷场次数：限次卷查平台历史（供前端按剩余次数提示，不靠 Done 猜）
        used_times = 0
        map_id_resp = pv.get("userExamMapId") or ids["mapId"]
        if exam_times >= 1 and map_id_resp:
            try:
                _recs = await er.submitted_list(ids["arrangeId"], map_id_resp)
                used_times = len([r for r in _recs
                                  if str(r.get("status", "")).lower() in ("done", "submited")])
            except Exception:  # noqa: BLE001
                used_times = 0
        # 可自动：不限次数 且 交卷可看答案
        feasible = (repeat == 1 and not limited and show_ans == 1)
        if not feasible:
            # 不可查看答案是数学上的死穴（白卷后也拿不到标准答案），优先点明
            if show_ans == 0:
                reason = f"交卷后不允许查看答案（考试仅 {exam_times} 次），无法获取标准答案" if limited \
                         else "该考试关闭了交卷后查看答案，取不到标准答案"
            elif limited:
                reason = f"考试次数受限（仅 {exam_times} 次），无法白卷探路"
            else:
                reason = "该考试不支持重复参加，无法白卷探路"
        else:
            reason = ""
        return {
            "ok": True,
            "examId": ids["examId"],
            "arrangeId": ids["arrangeId"],
            "mapId": pv.get("userExamMapId") or ids["mapId"],
            "name": pv.get("arrangeName"),
            "total": pv.get("totalQuestionQty"),
            "maxScore": pv.get("maxScore"),
            "passScore": pv.get("passScore"),
            "duration": pv.get("duration"),
            "repeat": repeat,
            "examTimes": exam_times,
            "usedTimes": used_times,
            "showAnswer": show_ans,
            "userStatus": status,
            "feasible": feasible,
            "reason": reason,
        }
    except ExamError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    finally:
        await er.aclose()


def _planned_duration(total: int) -> int:
    """模拟真人答题时长：每题 2-4 秒随机，总计不少于 3 分钟。"""
    per = total * random.randint(2, 4)
    return max(MIN_DURATION, per)


@app.post("/api/exam/start")
async def exam_start(arrangeId: str = Form(...), mapId: str = Form(...),
                     threshold: float = Form(0)):
    """直接考试（纯消费者 v4.0）：使用本地共享题库，只开一场、不交白卷。

    无题库 -> 拒绝并提示先用攒题模式；有题库 -> 开一场匹配 -> 阈值确认 -> 等待交卷。
    threshold：可接受的最低分值率（0-100）。低于阈值停 confirm 等用户决策。
    """
    ccb = _require_login()
    st = _exam_state_of(ccb)
    async with _exam_lock:
        if st["phase"] in ("probing", "answering", "waiting", "farming"):
            return JSONResponse(
                {"ok": False, "error": "已有一场考试在进行中"}, status_code=400
            )
        if not exam_bank.has_bank(arrangeId):
            return JSONResponse(
                {"ok": False, "error": "未检测到本场考试的题库，请先用攒题模式考试"},
                status_code=400,
            )
        st.update(phase="probing", mode="single",
                  message="正在读取共享题库并开始考试…",
                  error="", skipped=[], score=None, attempts=1, answered=0,
                  started_at=int(time.time()), elapsed=0,
                  threshold=float(threshold), predict=None, ctx=None,
                  bank_info=exam_bank.bank_meta(arrangeId),
                  pending_paper=None, pending_cover=None)

    async def _submit_phase(er, paper2, answers, plan):
        """等待伪装 -> 作答交卷 -> 成绩。"""
        st["phase"] = "waiting"
        st["message"] = "正在自动作答，请勿退出或关闭页面…"
        t0 = time.time()
        while True:
            el = int(time.time() - t0)
            st["elapsed"] = el
            if el >= plan:
                break
            await _aio_exam.sleep(min(2, plan - el))
        st["phase"] = "answering"
        st["message"] = "提交答案并交卷…"
        await er.submit_answered(paper2, arrangeId, answers, plan)
        stat = await _result_with_retry(er, paper2["userExamId"], arrangeId,
                                        expect_answered=bool(answers), map_id=mapId,
                                        total=len(paper2.get("combinedQuestions", [])))
        st["score"] = {
            "score": stat.get("score"), "maxScore": stat.get("maxScore"),
            "isPass": stat.get("isPass"), "correctRate": stat.get("correctRate"),
            "usedTime": stat.get("usedTime"),
        }
        st["phase"] = "done"
        st["message"] = "考试完成"

    async def _job():
        er = ExamRunner(await runner.ensure_user_token(ccb))
        try:
            # 1) 读取共享题库（可能由其他账号攒取）
            answer_key = exam_bank.build_key(arrangeId)
            if not answer_key:
                raise ExamError("题库为空，请先用攒题模式考试")

            # 2) 只开一场，直接用共享库匹配（不交白卷）
            st["phase"] = "answering"
            st["message"] = "开始考试并用题库匹配答案…"
            paper = await er.start_exam(arrangeId, mapId)
            total = len(paper.get("combinedQuestions", []))
            st["total"] = total
            answers, skipped = ExamRunner.map_answers(paper, answer_key)
            st["answered"] = len(answers)
            st["skipped"] = skipped

            # 3) 按分值预测覆盖率
            cov = ExamRunner.coverage(paper, answer_key)
            rate = cov["rate"]
            st["bank_cover"] = cov
            st["predict"] = {"rate": rate, "answered": cov["matched_q"],
                             "skipped": cov["skipped_q"], "total": total}
            st["ctx"] = {"paper": paper, "answers": answers, "arrangeId": arrangeId, "mapId": mapId}
            if not answers:
                raise ExamError("本场题目无一命中题库，终止（不盲考），请先攒题扩充覆盖率")

            thr = st["threshold"]
            if rate < thr:
                # 达不到阈值：停手等决策。当前开考卷保留，取消后可转攒题整合。
                st["phase"] = "confirm"
                st["pending_paper"] = paper
                st["pending_cover"] = cov
                st["message"] = (
                    f"题库本场覆盖率仅 {rate}%（{cov['matched_q']}/{total} 题），"
                    f"低于你设定的 {thr:g}% 阈值。可「仍交卷」或「取消去攒题补库」"
                )
                return

            # 4) 达标：70~150s 拟真等待后交卷（与攒题正式场同一计分安全区间）
            plan = random.randint(BANK_SCORE_WAIT_MIN, BANK_SCORE_WAIT_MAX)
            pv = await er.preview(arrangeId)
            dur = pv.get("duration")
            if dur:
                plan = min(plan, max(BANK_SCORE_WAIT_MIN, int(dur * 60 * 0.6) - 60))
            st["duration"] = plan
            await _submit_phase(er, paper, answers, plan)
            st["ctx"] = None
        except Exception as exc:  # noqa: BLE001
            logger.warning("exam job failed: %s", exc)
            st["phase"] = "error"
            st["error"] = str(exc)
            st["message"] = f"失败：{exc}"
            st["ctx"] = None
        finally:
            await er.aclose()

    _aio_exam.create_task(_job())
    return {"ok": True}


@app.post("/api/exam/ai/start")
async def exam_ai_start(arrangeId: str = Form(...), mapId: str = Form("")):
    """AI 大模型整卷作答：不依赖可重考/可看答案，开一场→AI读整卷给答案→交一次。

    适用于任何客观题为主的考试（含限次、随机抽题卷）。
    前端须先调 /api/ai/status 检测开通并弹风险确认，再调本接口。
    """
    from services import ai_exam
    ccb = _require_login()
    _h = await _ai_health()
    if not _h["ok"]:
        return JSONResponse({"ok": False, "need_ai": True,
                             "error": _h["error"] or "尚未配置 AI，请先到「AI 设置」配置模型通道"},
                            status_code=400)

    # 只读预检：限次考试若次数已用完/已交卷，平台 start 直接 400 TimeLimited，
    # 提前拦下给出人话，避免前端只看到原始 JSON（预检只读，绝不开考、不消耗机会）。
    async def _preflight(reason_prefix: str = "") -> dict | None:
        token0 = await runner.ensure_user_token(ccb)
        er0 = ExamRunner(token0)
        try:
            pv0 = await er0.preview(arrangeId)
        except Exception:  # noqa: BLE001
            pv0 = {}
        try:
            et = pv0.get("examTimes")
            et = int(et) if et is not None else 0
            ustatus = pv0.get("userStatus") or ""
            mid = mapId or pv0.get("userExamMapId") or ""
            # 已交卷场次数：限次卷以平台历史为准（不限次时取不到历史无妨）
            used = 0
            if et >= 1:
                recs = await er0.submitted_list(arrangeId, mid) if mid else []
                done = [r for r in recs if str(r.get("status", "")).lower() in ("done", "submited")]
                used = len(done)
                if used >= et:
                    return {
                        "ok": False, "time_limited": True, "exam_times": et,
                        "used_times": used,
                        "error": (f"{reason_prefix}该考试仅允许 {et} 次，你已交卷 {used} 次，"
                                  "次数已用完，无法再开始（平台 TimeLimited）。请到平台确认考试状态。"),
                    }
                if len(recs) >= et:
                    return {
                        "ok": False, "time_limited": True, "exam_times": et,
                        "used_times": len(recs),
                        "error": (f"{reason_prefix}该考试仅允许 {et} 次，已有 {len(recs)} 场考试记录，"
                                  "无法再开始（平台 TimeLimited）。请到平台确认考试状态。"),
                    }
            # userStatus=Done 只代表「交过至少一次卷」，不是「不能再考」：
            # 可重考卷（examTimes>1 或不限次）交完一场状态就是 Done，仍可再开。
            # 只有以下两种情况才拦：①明确限次且历史数已达上限（上面已判）；
            # ②Done 但既读不到次数(0=不限)也拿不到 mapId 无法核实——此时交给平台 start 决定。
            # 故 Done 本身不再无条件拦截，避免误杀「10 次机会考了 1 次想再考」。
            if ustatus == "Done" and et == 1 and used >= 1:
                return {
                    "ok": False, "time_limited": True, "exam_times": et,
                    "used_times": used,
                    "error": (f"{reason_prefix}该考试仅允许 1 次且你已交卷，无法再开始。"
                              "请到平台确认考试状态。"),
                }
        finally:
            await er0.aclose()
        return None

    blocked = await _preflight()
    if blocked:
        return JSONResponse(blocked, status_code=400)

    st = _exam_state_of(ccb)
    async with _exam_lock:
        if st["phase"] in ("probing", "answering", "waiting", "farming", "ai"):
            return JSONResponse({"ok": False, "error": "已有一场考试在进行中"},
                                status_code=400)
        st.update(phase="ai", mode="ai", message="准备 AI 答题…",
                  error="", skipped=[], score=None, attempts=1, answered=0,
                  started_at=int(time.time()), elapsed=0, total=0,
                  name="", predict=None, ctx=None, pending_paper=None,
                  pending_cover=None, ai_detail=None)

    async def _job():
        er = ExamRunner(await runner.ensure_user_token(ccb))
        try:
            store = ai_store()
            ai = AI(config=store, auto_failover=True)

            def _prog(k):
                st["message"] = k.get("message", st["message"])
                if k.get("total"):
                    st["total"] = k["total"]
                if k.get("answered") is not None:
                    st["answered"] = k["answered"]
                if k.get("skipped") is not None:
                    st["skipped"] = k["skipped"]
                st["ai_phase"] = k.get("phase")

            # 名称
            try:
                pv = await er.preview(arrangeId)
                st["name"] = pv.get("arrangeName") or "AI 答题"
                map_id = mapId or pv.get("userExamMapId") or ""
            except Exception:  # noqa: BLE001
                map_id = mapId

            res = await ai_exam.ai_solve_paper(ai, er, arrangeId, map_id, _prog)
            st["total"] = res["total"]
            st["answered"] = res["answered"]
            st["skipped"] = res["skipped"]
            st["message"] = "已交卷，等待平台批改…"
            st["phase"] = "waiting"

            stat = await _result_with_retry(
                er, res["paper"]["userExamId"], arrangeId,
                expect_answered=False, tries=12, gap=4, map_id=map_id,
                total=res.get("total"))
            st["score"] = {
                "score": stat.get("score"), "maxScore": stat.get("maxScore"),
                "isPass": stat.get("isPass"), "correctRate": stat.get("correctRate"),
                "usedTime": stat.get("usedTime"),
                "score_hidden": bool(stat.get("score_hidden")),
            }
            if stat.get("score_hidden"):
                st["message"] = "已交卷（该考试不允许查看成绩）"
            else:
                st["message"] = "AI 答题完成"
            st["phase"] = "done"
        except ExamTimeLimited as exc:
            logger.warning("ai exam rejected by platform TimeLimited: %s", exc.raw)
            st["phase"] = "error"
            st["error"] = (str(exc) + "。本次在开考阶段就被拒绝，试卷未开出、未交卷，"
                                      "不会消耗考试机会；之前的考试次数请前往平台确认。")
            st["message"] = "失败：考试时间/次数受限"
        except Exception as exc:  # noqa: BLE001
            logger.warning("ai exam failed: %s", exc)
            st["phase"] = "error"
            st["error"] = str(exc)
            st["message"] = f"失败：{exc}"
        finally:
            await er.aclose()

    _aio_exam.create_task(_job())
    return {"ok": True}


@app.post("/api/exam/continue")
async def exam_continue(action: str = Form(...)):
    """直接考试阈值未达标的决策：
    submit=仍然交卷 / cancel=放弃（保留开考卷待转攒题）/ tofarm=取消并转攒题整合。
    """
    ccb = _require_login()
    st = _exam_state_of(ccb)
    if st["phase"] != "confirm":
        return JSONResponse({"ok": False, "error": "当前没有等待确认的考试"}, status_code=400)
    ctx = st.get("ctx")
    if not ctx:
        return JSONResponse({"ok": False, "error": "考试上下文已失效"}, status_code=400)

    if action in ("cancel", "tofarm"):
        # 保留 pending_paper 供攒题整合（同一张 start 卷，平台幂等）；不立即交卷
        st["ctx"] = None
        if action == "tofarm":
            st["phase"] = "idle"
            st["message"] = "已取消直接考试，可启动攒题模式整合当前开考卷"
            return {"ok": True, "cancelled": True, "toFarm": True}
        st["phase"] = "cancelled"
        st["message"] = "已取消：本场未交卷，可前往平台自行处理或改用攒题模式"
        return {"ok": True, "cancelled": True}

    # 仍然交卷（含 70~150s 等待，后台执行）
    er = ExamRunner(await runner.ensure_user_token(ccb))

    async def _go():
        try:
            await _exam_submit_now(st, er, ctx)
        finally:
            await er.aclose()

    _aio_exam.create_task(_go())
    return {"ok": True}


async def _exam_submit_now(st, er, ctx):
    """continue 时的交卷（含等待）。v4.0 直接考试 ctx 用 'paper' 键。"""
    paper = ctx.get("paper") or ctx.get("paper2")
    answers = ctx["answers"]
    arrange_id = ctx.get("arrangeId")
    map_id = ctx.get("mapId")
    plan = st["duration"] or random.randint(BANK_SCORE_WAIT_MIN, BANK_SCORE_WAIT_MAX)
    st["phase"] = "waiting"
    st["message"] = "正在自动作答，请勿退出或关闭页面…"
    import time as _t
    t0 = _t.time()
    while True:
        el = int(_t.time() - t0)
        st["elapsed"] = el
        if el >= plan:
            break
        await _aio_exam.sleep(min(2, plan - el))
    st["phase"] = "answering"
    st["message"] = "提交答案并交卷…"
    await er.submit_answered(paper, arrange_id, answers, plan)
    stat = await _result_with_retry(er, paper["userExamId"], arrange_id,
                                    expect_answered=bool(answers), map_id=map_id,
                                    total=len(paper.get("combinedQuestions", [])))
    st["score"] = {
        "score": stat.get("score"), "maxScore": stat.get("maxScore"),
        "isPass": stat.get("isPass"), "correctRate": stat.get("correctRate"),
        "usedTime": stat.get("usedTime"),
        "score_hidden": bool(stat.get("score_hidden")),
    }
    st["phase"] = "done"
    st["message"] = ("已交卷（该考试不允许查看成绩）" if stat.get("score_hidden")
                     else "考试完成（低于阈值仍按你确认提交）")
    st["ctx"] = None


@app.get("/api/exam/status")
async def exam_status():
    ccb = _require_login()
    st = _exam_state_of(ccb)
    return {
        "phase": st["phase"], "message": st["message"], "total": st["total"],
        "answered": st["answered"], "skipped": st["skipped"],
        "attempts": st["attempts"], "score": st["score"],
        "duration": st["duration"], "elapsed": st["elapsed"],
        "error": st["error"], "name": st.get("name", ""),
        "threshold": st.get("threshold", 0), "predict": st.get("predict"),
        "mode": st.get("mode", "single"),
        "bankRound": st.get("bank_round", 0),
        "bankTotal": st.get("bank_total", 0),
        "bankNew": st.get("bank_new", 0),
        "bankCover": st.get("bank_cover"),
        "bankTarget": st.get("bank_target", 0),
        "bankPool": st.get("bank_pool"),
        "bankScores": st.get("bank_scores", []),
        "bankFast": st.get("bank_fast", False),
        "aiPhase": st.get("ai_phase"),
    }


# ==================== 攒题模式 ====================
# 抽题大题库：反复"开一场 -> 用本地库测本场覆盖率 -> 不达标则秒交白卷、读答案入库 ->
# 隔 3 秒下一场"，直到某一场覆盖率达到目标分值率，就在【这一场】正式作答交卷。
# 场数自适应、达标即停；每场白卷在账号留一条 0 分记录（薅答案的固有代价）。
BANK_MAX_ROUNDS = 60      # 安全阀：最多薅 60 场，防题库无限大时死循环
BANK_GAP_MIN = 3          # 场间随机间隔下限（秒）
BANK_GAP_MAX = 8          # 场间随机间隔上限（秒）
BANK_MIN_WAIT = 3         # 攒题模式拟真等待下限（秒）
# 真机数据（2026-10-12，公司部小课堂100题/30分钟限时）：
# usedTimes=61s→90分、180s→89分、200s→20分、270s→90分、300s→91/92分。
# 结论：并无"必须300秒"硬门槛，1~2分钟即可正常计分；交卷后立即查成绩会读到0，
# 系平台批改延迟（markDate 晚于 submitTime 数秒~数分钟），勿误判为超时。
# 注意反例：usedTimes=97s 曾得0分——除时长外还须保证 usedTime 与平台独立计时一致、
# 提交体合法。故拟真等待取 70~150s 随机安全区间，且 usedTime 按真实等待上报。
BANK_SCORE_WAIT_MIN = 70
BANK_SCORE_WAIT_MAX = 150


def _safe_duration(total_q: int, paper: dict, exam_duration_min: int | None = None) -> int:
    """拟真等待 vs 平台硬限时的较小值，预留提交时间，杜绝短考被拖到超时。

    - 拟真：每题 2-4 秒（沿用单次考试节奏），下限 3 秒。
    - 平台限时（分钟）：最多占用其 60%，且预留 60 秒提交，避免压线被强制交卷。
    """
    plan = max(BANK_MIN_WAIT, total_q * random.randint(2, 4))
    if exam_duration_min and exam_duration_min > 0:
        cap = int(exam_duration_min * 60 * 0.6) - 60
        if cap > 0:
            plan = min(plan, cap)
    return max(BANK_MIN_WAIT, plan)


def _compute_correct_rate(stat: dict, total: int | None) -> int | None:
    """用平台返回的各题型「答对几道」真实计算正确率（百分比，取整）。

    建行 statistics 不返回 correctRate 字段（旧代码直接 get 恒为 None，
    导致满分卷弹窗显示 0）。可用字段：correctSingleChoice /
    correctMultiChoice / correctJudge。total 缺失或非正则返回 None（前端显示 -）。
    """
    if not total or total <= 0:
        return None
    correct = 0
    found = False
    for k in ("correctSingleChoice", "correctMultiChoice", "correctJudge"):
        v = stat.get(k)
        if isinstance(v, (int, float)):
            correct += int(v)
            found = True
    if not found:
        return None
    return max(0, min(100, round(correct * 100 / total)))


async def _result_with_retry(er, user_exam_id, arrange_id, expect_answered=True,
                             tries=12, gap=5, map_id=None, expect_rate=None,
                             total=None):
    """交卷后取成绩。v5.0.1 重写查分时序，根治「等待比答题还久」。

    建行两套成绩接口（真机坐实）：
    - statistics：提交后 ~0.3s 即返回准确 isPass 与各题型答对题数，
      但其 score 恒为 0、status 长期 Submited，总分不算；
    - submitted 历史：约 20s 后才落盘总分 score（status=Done、带 markDate）。

    旧实现死等 statistics 变 Done+有分，必然拖到轮询耗尽（实测 2 分钟）。
    新策略——每轮先 statistics 拿即时 isPass/正确数，再查历史接口等总分：
    历史 Done 有分 → 立即返回（合并 statistics 的正确数算正确率）；
    历史未落盘但 statistics 已有 isPass → 凭即时判定先返回，总分可能暂缺；
    前密后疏轮询（2/2/3/3/5/5/8/8/10…），整体上限约 45s 而非傻等满。
    """
    # 前密后疏：批改通常 20s 内落盘，前段快速探、后段拉长省请求
    delays = [2, 2, 3, 3, 5, 5, 8, 8, 10, 10, 10, 10]
    last_stat: dict = {}
    hidden = False  # 考试设置了不允许查看成绩（isShowScore NoPermission）
    for i in range(tries):
        # 1) statistics：即时 isPass + 各题型正确数（score 恒 0，不用它判分）
        try:
            last_stat = (await er.result_score(user_exam_id, arrange_id)) or {}
        except Exception as exc:  # noqa: BLE001
            # 交卷（204）已成功，仅查分被平台拒绝：该考试不开放成绩查看，
            # 不再重试（每轮都是同一个 400），按「已交卷、成绩隐藏」成功收尾。
            if "isShowScore" in str(exc) or "NoPermission" in str(exc):
                hidden = True
                break
            raise

        # 2) 历史接口：批改落盘后的最终总分（约 20s 后才有）
        hist: dict = {}
        if map_id:
            try:
                hist = await er.history_score(arrange_id, map_id, user_exam_id) or {}
            except Exception:  # noqa: BLE001
                hist = {}
        hs = hist.get("score")
        hist_ready = (
            hist.get("markDate") and hs is not None
            and (not expect_answered or hs > 0)
        )
        if hist_ready:
            merged = {**last_stat, **hist}
            merged["correctRate"] = _compute_correct_rate(
                {**last_stat, **hist}, total)
            return merged

        # 3) 总分未落盘，但 statistics 已有即时合格判定 → 先返回，不再干等
        if last_stat.get("isPass") is not None:
            last_stat["correctRate"] = _compute_correct_rate(last_stat, total)
            return last_stat

        if i < tries - 1:
            await _aio_exam.sleep(delays[i] if i < len(delays) else gap)

    if hidden:
        return {"score_hidden": True}

    # 兜底：最后再试一次历史接口（覆盖轮询窗口外才落盘的情形）
    if map_id:
        try:
            hist = await er.history_score(arrange_id, map_id, user_exam_id) or {}
            hs = hist.get("score")
            if hist.get("markDate") and hs is not None and (not expect_answered or hs > 0):
                merged = {**last_stat, **hist}
                merged["correctRate"] = _compute_correct_rate(merged, total)
                return merged
        except Exception:  # noqa: BLE001
            pass
    last_stat["correctRate"] = _compute_correct_rate(last_stat, total)
    return last_stat


async def _do_submit(er, st, paper, answers, arrange_id, plan, map_id=None):
    """等待伪装 -> 作答交卷 -> 取成绩，写入 st（供 farm 与单考复用）。"""
    st["phase"] = "waiting"
    st["duration"] = plan
    t0 = time.time()
    while True:
        el = int(time.time() - t0)
        st["elapsed"] = el
        if el >= plan:
            break
        await _aio_exam.sleep(min(2, plan - el))
    st["phase"] = "answering"
    st["message"] = "提交答案并交卷，等待平台批改…"
    await er.submit_answered(paper, arrange_id, answers, plan)
    stat = await _result_with_retry(er, paper["userExamId"], arrange_id,
                                    expect_answered=bool(answers), map_id=map_id,
                                    total=len(paper.get("combinedQuestions", [])))
    st["score"] = {
        "score": stat.get("score"), "maxScore": stat.get("maxScore"),
        "isPass": stat.get("isPass"), "correctRate": stat.get("correctRate"),
        "usedTime": stat.get("usedTime"),
        "score_hidden": bool(stat.get("score_hidden")),
    }
    st["phase"] = "done"
    st["message"] = "已交卷（该考试不允许查看成绩）" if stat.get("score_hidden") else "考试完成"




@app.post("/api/exam/farm/start")
async def exam_farm_start(arrangeId: str = Form(...), mapId: str = Form(...),
                          target: float = Form(80), fast: int = Form(0)):
    """启动攒题模式。target=本场要求达到的分值覆盖率(0-100)。

    fast=0（默认·拟真）：每场"已收录题正常作答+未知题空着"，真实等待约5分钟再交，
                        平台计分→每张探题卷都是合格成绩、无 0 分记录，节律像真人。
    fast=1（快速·有痕）：秒交白卷，薅题快但每场留一条 0 分、usedTime=0，机器特征明显。
    """
    ccb = _require_login()
    st = _exam_state_of(ccb)
    async with _exam_lock:
        if st["phase"] in ("probing", "answering", "waiting", "farming"):
            return JSONResponse(
                {"ok": False, "error": "已有一场考试在进行中"}, status_code=400
            )
        st.update(phase="farming", mode="bank",
                  message="攒题模式启动…", error="", skipped=[], score=None,
                  attempts=0, answered=0, elapsed=0, threshold=float(target),
                  predict=None, ctx=None, bank_round=0, bank_new=0,
                  bank_cover=None, bank_target=float(target), bank_stop=False,
                  bank_scores=[], bank_pool=None, bank_fast=bool(fast))
        st["bank_total"] = exam_bank.count(arrangeId)

    async def _farm():
        er = ExamRunner(await runner.ensure_user_token(ccb))
        try:
            pv = await er.preview(arrangeId)
            exam_duration_min = pv.get("duration")
            exam_name = pv.get("arrangeName")
            exam_bank.register_bank(arrangeId, exam_name, ccb)
            # 直接考试取消后转来的已开考卷：作为第 1 场整合，不浪费、不留悬挂
            seed_paper = st.get("pending_paper")
            prev_stems: set[str] | None = None
            prev_count = 0
            rnd = 0

            async def process_round(paper, rnd):
                """处理一场：测覆盖→达标正式作答 / 未达标探题入库。返回 'done' 或继续。"""
                qs = paper.get("combinedQuestions", [])
                st["total"] = len(qs)
                key = exam_bank.build_key(arrangeId)
                cov = ExamRunner.coverage(paper, key)
                st["bank_cover"] = cov
                st["answered"] = cov["matched_q"]
                cur_stems = ExamRunner.paper_stems(paper)
                return cov, cur_stems, key

            # 若有直接考试取消留下的开考卷，先把它作为首场（仍在同一幂等考试会话）
            pending = seed_paper
            while rnd < BANK_MAX_ROUNDS and not st["bank_stop"]:
                rnd += 1
                st["bank_round"] = rnd
                st["message"] = f"第 {rnd} 场：开考并用题库测本场覆盖率…"
                if pending is not None:
                    paper = pending
                    pending = None
                else:
                    paper = await er.start_exam(arrangeId, mapId)
                cov, cur_stems, key = await process_round(paper, rnd)

                if prev_stems is not None and prev_count > 0:
                    overlap = len(prev_stems & cur_stems)
                    pool = exam_bank.chapman_pool_size(prev_count, len(cur_stems), overlap)
                    if pool:
                        st["bank_pool"] = pool
                prev_stems, prev_count = cur_stems, len(cur_stems)

                st["message"] = (
                    f"第 {rnd} 场：本场覆盖率 {cov['rate']}%（{cov['matched_q']}/"
                    f"{cov['total_q']} 题）"
                )

                if cov["rate"] >= st["bank_target"]:
                    # 达标：就在这一场正式作答（答已知+空未知），真实等待后交卷
                    answers, skipped = ExamRunner.map_answers(paper, key)
                    st["skipped"] = skipped
                    st["attempts"] = rnd
                    # 无论拟真还是快速，达标后的正式场都必须等够计分安全时长（70~150s），
                    # 否则 usedTime 过小（实测 0~1s 必 0 分）正式卷会拿不到成绩。
                    # “快速”只省在探题攒库阶段（白卷秒交），不省最终要分的这一场。
                    plan = random.randint(BANK_SCORE_WAIT_MIN, BANK_SCORE_WAIT_MAX)
                    if exam_duration_min:
                        plan = min(plan, max(BANK_SCORE_WAIT_MIN,
                                             int(exam_duration_min * 60 * 0.6) - 60))
                    st["phase"] = "waiting"
                    st["message"] = (
                        f"覆盖率达标（{cov['rate']}%），正式作答，真实作答 {plan} 秒后交卷…"
                    )
                    await _do_submit(er, st, paper, answers, arrangeId, plan, map_id=mapId)
                    st["ctx"] = None
                    return

                # ---- 未达标：探题场 ----
                answers, _sk = ExamRunner.map_answers(paper, key)
                if st["bank_fast"]:
                    # 快速：秒交白卷（留 0 分），不等待
                    await er.submit_blank(paper, arrangeId)
                    wait_s = 0
                else:
                    # 拟真：答已收录题、空未知题，真实等待 70~150s 随机后交
                    wait_s = random.randint(BANK_SCORE_WAIT_MIN, BANK_SCORE_WAIT_MAX)
                    st["phase"] = "waiting"
                    st["duration"] = wait_s
                    t0 = time.time()
                    while True:
                        el = int(time.time() - t0)
                        st["elapsed"] = el
                        if el >= wait_s:
                            break
                        if st["bank_stop"]:
                            break
                        await _aio_exam.sleep(min(2, wait_s - el))
                    st["phase"] = "farming"
                    await er.submit_answered(paper, arrangeId, answers, wait_s)

                # 读答案入库（记录贡献账号）+ 读本场成绩
                res = await er.fetch_result(paper["userExamId"], arrangeId)
                added = exam_bank.upsert_result(arrangeId, res, account=ccb, exam_name=exam_name)
                st["pending_paper"] = None  # 整合后清掉直接考试遗留卷
                st["bank_new"] += added
                st["bank_total"] = exam_bank.count(arrangeId)
                st["attempts"] = rnd
                round_score = None
                if not st["bank_fast"]:
                    try:
                        sc = await _result_with_retry(
                            er, paper["userExamId"], arrangeId,
                            expect_answered=bool(answers), tries=6, gap=5,
                            map_id=mapId,
                            total=len(paper.get("combinedQuestions", [])))
                        round_score = sc.get("score")
                        st["bank_scores"].append({"round": rnd, "score": round_score,
                                                  "cover": cov["rate"]})
                    except Exception:  # noqa: BLE001
                        pass
                pool_txt = f"，预估题库 {st['bank_pool']} 题" if st["bank_pool"] else ""
                mode_txt = (f"本场 {round_score} 分" if round_score is not None else "白卷")
                st["message"] = (
                    f"第 {rnd} 场{mode_txt}，薅 +{added} 题（累计 {st['bank_total']} 题{pool_txt}）…"
                )
                if st["bank_stop"]:
                    break
                gap = random.randint(BANK_GAP_MIN, BANK_GAP_MAX)
                await _aio_exam.sleep(gap)

            if st["bank_stop"]:
                st["phase"] = "idle"
                st["message"] = f"已手动停止攒题（题库累计 {st['bank_total']} 题，可下次继续）"
            else:
                st["phase"] = "error"
                st["error"] = (
                    f"已连刷 {BANK_MAX_ROUNDS} 场仍未达到 {st['bank_target']}% 覆盖率，"
                    f"已停止（题库累计 {st['bank_total']} 题）。可再次启动继续攒，或降低目标覆盖率。"
                )
                st["message"] = "攒题停止：未达标"
        except Exception as exc:  # noqa: BLE001
            logger.warning("exam farm failed: %s", exc)
            st["phase"] = "error"
            st["error"] = str(exc)
            st["message"] = f"失败：{exc}"
        finally:
            await er.aclose()

    _aio_exam.create_task(_farm())
    return {"ok": True}


@app.post("/api/exam/farm/stop")
async def exam_farm_stop():
    """请求停止攒题（在当前这一场结束后停，不强交正在考的卷）。"""
    ccb = _require_login()
    st = _exam_state_of(ccb)
    if st.get("phase") != "farming":
        return JSONResponse({"ok": False, "error": "当前没有运行中的攒题任务"}, status_code=400)
    st["bank_stop"] = True
    st["message"] = "将在当前场次结束后停止攒题…"
    return {"ok": True}



# ==================== 题库管理（本地共享题库，v4.0） ====================

def _human_size(n: float) -> str:
    if n < 1024:
        return f"{n:.0f}B"
    if n < 1024 * 1024:
        return f"{n/1024:.1f}KB"
    return f"{n/1024/1024:.2f}MB"


@app.get("/api/bank/list")
async def bank_list():
    """所有共享题库：考试名/题量/占用大小/日期/贡献者。"""
    _require_login()
    rows = exam_bank.list_banks()
    for r in rows:
        r["sizeText"] = _human_size(r["sizeBytes"])
    return {"ok": True, "items": rows}


@app.get("/api/bank/contributions")
async def bank_contributions(arrangeId: str):
    """某题库的贡献流水（谁/何时/+几题/累计）。"""
    _require_login()
    return {"ok": True, "items": exam_bank.contributions(arrangeId)}


@app.get("/api/bank/export")
async def bank_export(arrangeId: str):
    """导出单个题库 JSON，文件名=考试名。"""
    _require_login()
    if not exam_bank.has_bank(arrangeId):
        return JSONResponse({"ok": False, "error": "题库不存在"}, status_code=404)
    fname, data = exam_bank.export_bank(arrangeId)
    payload = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
    from urllib.parse import quote
    disp = "attachment; filename*=UTF-8''" + quote(fname)
    return Response(content=payload, media_type="application/json; charset=utf-8",
                    headers={"Content-Disposition": disp})


@app.post("/api/bank/export-batch")
async def bank_export_batch(arrangeIds: str = Form(...)):
    """批量导出：多个题库打包为 zip（arrangeIds 逗号分隔）。返回 zip 下载。"""
    import io, zipfile
    from urllib.parse import quote
    _require_login()
    ids = [x.strip() for x in arrangeIds.split(",") if x.strip()]
    ids = [i for i in ids if exam_bank.has_bank(i)]
    if not ids:
        return JSONResponse({"ok": False, "error": "没有可导出的题库"}, status_code=400)
    buf = io.BytesIO()
    used: dict[str, int] = {}
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for aid in ids:
            fname, data = exam_bank.export_bank(aid)
            base = fname
            n = used.get(base, 0) + 1
            used[base] = n
            if n > 1:
                fname = fname[:-5] + f"({n}).json"
            z.writestr(fname, json.dumps(data, ensure_ascii=False, indent=2))
    raw = buf.getvalue()
    stamp = time.strftime("%Y%m%d")
    disp = "attachment; filename*=UTF-8''" + quote(f"考试题库导出_{stamp}.zip")
    return Response(content=raw, media_type="application/zip",
                    headers={"Content-Disposition": disp})


@app.post("/api/bank/delete")
async def bank_delete(arrangeIds: str = Form(...)):
    """单个/批量删除题库（arrangeIds 逗号分隔）。"""
    _require_login()
    ids = [x.strip() for x in arrangeIds.split(",") if x.strip()]
    if not ids:
        return JSONResponse({"ok": False, "error": "未指定题库"}, status_code=400)
    n = exam_bank.delete_banks(ids)
    return {"ok": True, "deletedQuestions": n, "deletedBanks": len(ids)}


@app.post("/api/bank/import-history")
async def bank_import_history(request: Request):
    """从「可查看题库」的已考成绩自动整理题库（只读建行、不重新开考）。

    body: {link: 考试介绍链接或裸 arrangeId}
    """
    ccb = _require_login()
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": "请求体格式错误"}, status_code=400)
    raw = str((body or {}).get("link") or "").strip()
    if not raw:
        return JSONResponse({"ok": False, "error": "请粘贴考试链接"}, status_code=400)
    from services.bank_import import import_bank_from_history, BankImportError
    client = await runner.client_for_user(ccb)
    try:
        result = await import_bank_from_history(client, raw, ccb)
        return result
    except BankImportError as exc:
        # 业务可预期错误（未开放/无交卷/无答案）：400 + 中文原因
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    except Exception as exc:  # noqa: BLE001
        logger.exception("bank import history failed")
        return JSONResponse({"ok": False, "error": f"导入失败：{exc}"}, status_code=502)
