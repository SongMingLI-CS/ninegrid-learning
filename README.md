# 九格行动 · NINEGRID

把自然语言学习需求编排成“学习赛季 → 阶段 → 主线/支线 → 任务链 → 具体任务”。先预览并确认课程蓝图，再按日预算推进主线；支线自愿，按需解锁。进入任务后才生成并缓存完整讲解、示例、引导练习、独立挑战和提示。答案可自评记录，或由配置好的 DeepSeek 核验；只有 AI 验证的能力成果会解锁九格。

界面使用浅色底、分阶段的课程目录和独立的任务详情。九格记录通过验收的学习成果，收藏与交易放在单独的页面。

## 本地盲评与费用核对

运行 `npm run build:review` 后打开 `dist-review/index.html`。可独立填写合成样本评审、裁定分歧、导入已有模型记录，并逐笔核对用量、独立账单和费率。工具离线运行，不发起计费请求。详见[使用说明](docs/local-review.md)。

## 方法设计

- 白月光学习法：把“背完概念”换成追踪来源、关联和下一条线索。参照 [baiyueguang-learning-skill](https://github.com/zhiliscope/baiyueguang-learning-skill)。
- Learn-Anything：让目标变成有先后依赖、进度存档和真实产出的学习地图。参照 [learn-anything](https://github.com/d-wwei/learn-anything)。
- RetainCraft：把主动回忆、解释和间隔复习放进任务完成后的循环。参照 [RetainCraft](https://github.com/kaixiad/RetainCraft)。
- 九格保险箱：任务奖励只由达成检查点解锁。超过时间不加分，也不鼓励连续十几个小时硬撑。

只借鉴公开的学习理念；此项目的数据模型、规则、前端和服务端独立编写。复习安排是简化的 SM-2 风格调度，不是 FSRS，也没有在本产品中验证过效果。AI 反馈只辅助学习；重要结论仍需对照权威资料。

## 快速体验

建议使用与构建镜像和自动测试一致的 Node.js 24。在 PowerShell 中运行以下命令。

    npm ci --registry=https://registry.npmjs.org/ --replace-registry-host=always
    npm run dev

打开 Vite 显示的本机地址即可体验预置 NumPy 赛季，无需 API Key，也不会向 DeepSeek 发送内容。预置示例从 ndarray、shape、dtype 起步，覆盖索引、切片、布尔筛选与聚合；自评完成不会被显示为 AI 掌握分。

## 接入 DeepSeek

1. 从 DeepSeek 官方控制台取得 API Key。
2. 将 .env.example 复制成 .env 并填写 DEEPSEEK_API_KEY。该文件已在 .gitignore 中。
3. 重启 npm run dev，应用会自动连接本机服务。个人模式也支持在“连接设置”中临时输入 Key，刷新或关闭后即清除。账号模式只使用服务端配置。
4. 输入学习需求、粘贴材料，并调整当前基础、最终作品、每日预算、周期及语言偏好；预览 AI 蓝图后再确认部署。

服务端调用官方 DeepSeek Chat Completions JSON Output 接口，验证返回数据和无环前置关系后才启用新赛季。失败会保留原赛季。

密钥从本地 Express 服务发往固定的 https://api.deepseek.com/chat/completions，不会暴露给 Vite 浏览器、不写入 localStorage 或导出档案。目标、任务文本和证据会在生成或 AI 验收时发送给 DeepSeek。不要提交他人的敏感资料。服务默认绑定 127.0.0.1；不要直接暴露到公网。

可在本机 .env 中配置：

    DEEPSEEK_API_KEY=your-key
    DEEPSEEK_MODEL=deepseek-flash
    PORT=8787
    HOST=127.0.0.1

参考 [Chat Completions 文档](https://api-docs.deepseek.com/api/create-chat-completion/) 和 [JSON Output 指南](https://api-docs.deepseek.com/guides/json_mode/)。

## 项目能力

- 今日节目表按预算安排复习、主线与可选支线；学习工作区提供 16px 起正文、术语解释、示例、挑战、验收和提示。
- 课程规划、日程、任务讲解、提示、验收与学习调整分别走服务端 API；AI 结果由 Zod Schema 和任务依赖关系校验。
- 服务端按课程时长发放确定性经验和哈弗币；有效任务、任务链、阶段与赛季成果可发放图鉴藏品，学习、复习与升级验收各自去重并保留来源。
- 登录账号的赛季档案保存于 PostgreSQL；赛季读写按 `owner_user_id` 校验并使用 revision 乐观并发控制，浏览器 localStorage 仅作辅助缓存。每个新蓝图会创建独立赛季。
- 任务结算由服务器检查任务解锁、当前证据和自评/服务端 AI 评价；数据库事务写入赛季进度、奖励流水、钱包与仓库，唯一领取键用于重复请求去重。
- 学习图片保存在私有持久目录，按用户/赛季/任务授权访问；上传校验实际图片格式并重编码，视觉分析经服务端将实际图片内容发送给 `deepseek-flash`。图片本身不会通过验收。
- `/inventory` 是跨赛季账号仓库，支持图鉴、详情、收藏锁定、主页展示选择与事务出售；`/shop` 负责保险箱购买与服务端随机开箱，`/challenges` 提供可选的三档学习挑战，`/profile` 展示私有成长档案。
- 保险箱售价、掉落池、概率与固定回收价使用版本化配置，完整概率精确求和为 1，回收期望低于售价。挑战验收依赖已配置的 AI 服务，服务故障会退回一次入场费。
- 预置 NumPy 学习行动从已学 ndarray、shape、dtype 开始，不假定掌握高级索引或机器学习。原 Python 赛季仍作为示例与可切换档案。

[评分与补答规则](docs/assessment.md)说明了哪些答案需要补充理由，以及如何处理自评、挑战和旧评分。

## 验证

    npm test
    npm run build
    npm run typecheck:postgres

[持续集成](.github/workflows/ci.yml) 在主分支、当前开发分支和拉取请求上执行。使用 Node.js 24 和锁文件安装依赖，分别在上海与 UTC 时区运行测试，再执行生产构建、验证脚本类型检查、Compose 配置检查及 PostgreSQL 16 的临时库恢复演练。模型使用本地替身，流水线不需要线上密钥，不会部署。有关命令行工具和附加检查见 [恢复说明](docs/recovery.md)。

测试覆盖 API Schema 与提示、任务进度/奖励/复习/多目标切换、自然语言字段提取、视频总预算和仓库界面，以及 NumPy 学习流程。若未配置 DeepSeek Key，外部生成、评价和视觉分析不可用；本地 NumPy 预置课程与模拟接口均明确区分。

界面截图：[1366×768 课程总览](output/playwright/ninegrid-overview.png) · [1920×1080 学习工作区](output/playwright/ninegrid-workspace.png)

## 构建

    npm run build

## Ubuntu 部署预备

Ubuntu 部署使用独立 PostgreSQL 与持久附件卷；`APP_PORT` 默认仅映射到 `127.0.0.1:8787`。请在已确认空闲的备用端口和独立 Compose 项目名下测试。登录 Cookie 在生产模式要求 HTTPS，因此反向代理需终止 TLS，并把请求转发到本机端口。

1. Ubuntu 安装 Docker Engine 与 Compose 插件；将仓库克隆到服务器，复制 `.env.example` 为 `.env`。
2. 设置 `POSTGRES_PASSWORD`、`SESSION_SECRET`、`APP_ORIGIN`。密码与会话密钥必须换成随机值，可用 `openssl rand -hex 32` 生成；`APP_ORIGIN` 填实际 HTTPS 域名。按需配置 `DEEPSEEK_API_KEY`、`YOUTUBE_API_KEY`。
3. 执行 `docker compose config --quiet` 检查配置，再执行 `docker compose up -d --build`。应用启动时自动迁移数据库；Nginx/Caddy 等 TLS 反向代理应转发到本机 `127.0.0.1:8787`。
4. 仅在确认可信代理跳数后设置 `TRUST_PROXY=1`。按 [备份、验证和恢复](docs/recovery.md) 保存数据库、私有附件和校验清单。脚本先核对备份配对与摘要，再恢复到独立新库和目录，注销恢复库中的旧会话，逐件检查附件。不会自动切换应用。

`npm run test:postgres` 在本机启动临时原生 PostgreSQL，并验证重复迁移、注册/登录、所有权隔离、存档读写、并发奖励、证据版本、私有附件、服务重启和独立库备份恢复；测试默认使用项目依赖中的 PostgreSQL。用 `PG_BIN_DIR` 选择其他版本的 `bin` 目录（需含 postgres、initdb、pg_ctl），例如 Ubuntu 的 `/usr/lib/postgresql/16/bin`。备份和恢复需要同主版本的 pg_dump 和 pg_restore，可用 `PG_TOOLS_DIR` 指定其目录。所有测试数据都写入新建的临时集群，版本不匹配会在初始化前退出。测试停止写入后自动枚举 public 下的全部普通表，校验重启和独立恢复前后的有序内容摘要，并检查每个附件的大小与 SHA-256。随后只在恢复副本里注销旧会话，重新登录并核对当前赛季、学习进度、三份草稿、资料、藏品偏好、附件下载和购买重试，验证原库与恢复库的业务行均未改变。Ubuntu 集成部署和真实 DeepSeek/YouTube 在线请求需分别报告；缺少外部密钥时不会把模拟测试描述成在线验证。浏览器端保留原始本机档案，确认导入时服务器会将旧成果记为自行完成，不采信旧钱包或 AI 标记。

### 挑战交卷与恢复

挑战草稿只暂存在当前标签页，按账号、挑战、赛季、任务及难度隔离。刷新或从后台回来只核对服务器记录，不会自动扣费或提交答案。另一台设备先交卷时，服务器收到的答案会锁定，本地不同的草稿保留供复制。清空输入、放弃或确认相同答案后清除该草稿，退出登录会清除当前账号在该标签页的挑战草稿。关闭标签页、设备清理数据或禁用存储均可能使草稿无法恢复。

数据库升级到 `012_challenge_attempts.sql` 后，首次交卷由数据库时间判定是否按时，评分耗时不占用答题时间。已交卷后，其他会话只能核对结果。评分持续超过三分钟时，可以原样重试，先前请求迟到的回包无权结算或退款。服务端只会提交一次结算，超时重试仍可能多调用一次模型。

升级前应先停止接收新请求并排空旧版评分进程。旧版进程没有校验尝试编号，不应和新版同时处理挑战。迁移只增加可空字段，旧的评价中记录按原交卷时间判断能否重试。回退时保留新列和已有结算，先停止新版服务并核对仍在评分的记录。

## 方法出处

- [白月光学习法](https://github.com/zhiliscope/baiyueguang-learning-skill)
- [Learn-Anything](https://github.com/d-wwei/learn-anything)
- [RetainCraft](https://github.com/kaixiad/RetainCraft)
- [Python 官方教程](https://docs.python.org/3/tutorial/index.html)
- [DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)

## 许可

MIT，详见 LICENSE。

## 账号模式的模型用量与限额

迁移 `013_provider_attempts.sql` 会创建模型请求记录表。账号模式使用服务端配置的文本模型和固定的图片分析模型。浏览器传入的模型名称和密钥不能覆盖它们。个人模式仍按本机配置工作，不写入账号用量表，也不应用下面三个账号模式的限制。

| 环境变量 | 范围 |
|---|---|
| `AI_DAILY_CALL_LIMIT` | 每个账号每个 UTC 自然日的请求次数 |
| `AI_GLOBAL_DAILY_CALL_LIMIT` | 共用同一数据库的所有账号每个 UTC 自然日的请求总次数 |
| `AI_MAX_IN_FLIGHT` | 每个账号尚未结束且未过期的请求数，跨日期有效 |

多实例须使用一致配置。在隔离环境先核对配置，再同时启用。省略或填 `unlimited` 表示不另设上限。可填写 0 至 999999999 的十进制整数，任一项为 0 即暂停账号模型调用。空字符串、负数、小数和多余前导零会阻止启动。每个账号每 60 秒仍限制 20 次文本和 10 次图片请求。个人和全局次数均合计文本与图片，生成一门课程可能需要多次调用。这些限制不约束实际金额或 token 总量。

服务端先在短事务中登记一次请求，完成后再记录结果。无法登记时不向模型发送内容。请求中断或服务异常时，已登记的次数仍计入当日额度，最长在该调用超时时间加 15 秒后释放并发名额。课程生成仅在明确限流且服务端给出不超过 60 秒的等待时间时自动再试一次，等待期间可以取消。超时、断网或响应不完整时，先核对草稿和用量再决定是否继续。手动重试仍可能再次计费。

登录后从「连接设置」查看今日调用次数，或使用同一会话访问 `GET /api/ai/usage`。按 UTC 零点重置当日统计。只合计服务商返回且输入、输出和总数一致的 token，缺失或异常用量显示为待核对，费用以服务商账单为准。记录表只存请求编号、账号编号、固定用途、模型名、输出上限、时间、状态与用量，不存问题、回答、图片或凭据。每日重置不会删除历史记录。

升级前先备份数据库和附件并排空旧进程。旧服务不执行新限额。需要回退时保留记录表，先停用服务端模型凭据，再切回旧程序并核对未结束请求。恢复新服务时先核对当日用量和配置，避免旧进程绕过配额。
