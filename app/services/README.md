# 引擎模块（以预编译二进制分发）

本目录下的业务引擎不随开源仓库发布源码：

| 模块 | 职责 |
|---|---|
| `ccb_api` | 平台业务接口封装（含实操作业/训练营等） |
| `progress` | 学习进度心跳与点位算法 |
| `sync` / `scanner` | 课程/专题班拉取、扫描与落库 |
| `basic_train` / `central_train` | 基本/集中培训学时缺口计算与一键补齐调度 |
| `es_search` | 全站课程/微课/专题班检索封装 |
| `runner` | 会话生命周期、调度与并发、断点续刷 |
| `login` | 中心化登录（向控制中心换取建行票据 + 会员令牌，本地无登录器） |
| `session` | 请求级签名会话 Cookie、contextvars 身份隔离与登录限频 |
| `exam` / `exam_bank` / `bank_import` | 在线考试、共享题库与已考成绩导入 |
| `camp` / `camp_quiz` / `ai_exam` | 训练营树解析、考试差分枚举、AI 整卷作答 |
| `qr_client` / `qr_history` | 二维码浏览量与流水 |
| `license_client` | 发布版授权闸门客户端（公开镜像向中心化 License Server 校验账号授权；私有部署不配环境变量则恒放行） |

它们在发布镜像内以编译后的
`*.cpython-312-x86_64-linux-gnu.so` 形式存在，运行时被 Python 正常导入，
**使用 `docker compose`（拉取成品镜像）即可获得完整功能，无需也无法在此处本地构建引擎。**

> AI 接入层 `app/aikit/` 是独立的 MIT 开源通用模块（另有公开仓 TheMrxk/aikit），
> 不属于机密引擎，以明文随本仓发布。

源码编译流程见仓库 `release/`（`engine.list` 白名单、`compile_engines.py`、
`Dockerfile.app` 多阶段构建）。本仓库其余部分（路由、模型、前端、调度编排、
发版工具链、aikit）均为明文，可供学习与审计。
