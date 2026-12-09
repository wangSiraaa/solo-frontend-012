# 修造车间 · 照片对照工位（本地工位工具）

面向修造车间收件 / 复验流程的本地 Web 工位：**轻量接单列表 → 打开本件照片复看 → 开具照片对照单**。
针对平板横竖屏切换、键盘移动焦点、相似缩略图导致“对照单引用另一件零件原图”，以及旧照片 EXIF 拍摄方向与显示边缘不一致等问题，做了身份绑定与方向实测核验。

- 零运行时第三方依赖：Node.js ≥ 18 自带 `http` / `fs` / `crypto` / `zlib`。
- 样例照片由 `tools/generate-sample.mjs` 用内置光栅引擎合成，并用系统 ImageMagick 编码为**带真实 EXIF Orientation** 的 JPEG（运行时补拍/晚到图也走同一引擎；无 ImageMagick 时回退纯 Node PNG）。
- 所有数据保存在本机 `data/`（`catalog.json` 样例目录、`db.json` 运行态、`media/blob` 内容寻址原图、`media/thumb` 缩略图），不访问外网。

## 启动

```bash
node server.js            # 默认 http://localhost:8080
PORT=9000 node server.js  # 换端口
```

打开后即为 120 件工单的轻量列表。平板规格建议窗口 820×1180（竖）或 1180×820（横），Chrome 关闭缓存（DevTools → Network → Disable cache，或自动化里 `Network.setCacheDisabled`）。

重新生成样例（会重建 `data/catalog.json` 与媒体）：

```bash
npm run generate -- --force
```

## 操作流程

1. **接单**：列表每行有「接单」按钮（或进入照片对照后点「① 接单确认本件零件」）。接单生成 `ACC-xxxx`，把 `orderId + partId + 图号 + 库位` 绑定到本次接单。
2. **复看照片**：点「核对照片」打开对照浮层。只请求本件三个槽位（正面 / 细部 / 复验）的元数据、小缩略图与当前查看槽位的大图；**不预取相邻零件原图**。
   - 主图按 EXIF 元数据与照片内置的顶（品红 `TOP` 边带）/ 底（绿 `BOTTOM` 边带）标记，在 0/90/180/270 四种呈现中实测打分，选择边缘正确的方向再上屏——因此无论浏览器是否已自动应用 EXIF，都不会双重旋转或漏旋转。
   - 每张图显示图像身份（`img_<sha16>`、完整 SHA256）、编码尺寸→读者尺寸、EXIF Orientation 与实测校正角、来源（样例 / 补拍 / 旧工位晚到）。
3. **开具对照单**：点「② 签发照片对照单」。服务端在签发瞬间锁定该单三个槽位的确切 `assetId / sha256 / url / 方向元数据`，生成 `CMP-20261209-xxxx`。
   - 键盘 Enter、触摸点按、鼠标点击、横竖屏旋转后的确认都走同一个 `POST /api/sheets`；相同图像集 / 相同幂等键重复确认返回**同一笔单**，确认痕迹（通道、方向、视口）追加在单上。
   - 服务端校验每张图必须属于本单 `partId`，跨零件引用返回 `409 CROSS_PART_IMAGE`。
4. **对照单页签**：接单与复验双方读取同一份 `/api/sheets`；打开任一单按锁定 URL 读回原始图像并再次做方向核验。
5. **缺照**：样例 `WO-20261209-077`（P-077 深沟球轴承）合法缺少「细部」照。该件可正常接单、查看其余照片、登记缺照（`GAP-xxxx`）或补拍；缺槽位时签发返回 `422 MISSING_PHOTOS`，**不生成任何看似齐全的对照单**，可随时关闭去处理别件。
6. **晚到 / 切工位 / 补拍谱系**（对照面板内有演练按钮，等价于真实队列）：
   - 「模拟旧工位晚到图」：来自 `ST-WS-OLD` 的新图像只以 `lifecycle:"late"` 入档，**不改变 current**；主视图可预览并显式「采用为当前图」。
   - 顶部工位切换到「新工位 · 替补平板 C」后，主视图自动回到该槽位当前采用图，不把旧/晚到图当当前图。
   - 「重新采集此槽位」产生新的内容寻址图像版本，旧版标记 `superseded` 但文件保留。补拍后签发得到 `revision+1`、`revisionOf/rootId` 可追踪的新单；已签旧单仍按锁定的 SHA 读回原图像。

## 样例构成（120 件 / 359 张）

- 第 **14、15** 件是两件**同名相邻零件**：名称均为「耐油密封垫片」，图号 `MP-1140-A` / `MP-1140-B`，库位 `A-04-014` / `A-04-015`，同造型、仅身份色（蓝/橙）与代码不同。
- 10 件**窄长件**（长传动轴等，读者场景 1080×300 极端宽高比）。
- **38 张**带真实 EXIF Orientation（3 / 6 / 8，含窄长件），生成时已用 ImageMagick `-auto-orient` 解码并采样顶/底色带自检；前端在 Chrome 131 实际解码+画布显示中再次核验。
- 1 件合法缺少细部照（#077）。

## HTTP API（均为本地 JSON）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/bootstrap` | 工位、样例特殊标记、计数 |
| GET | `/api/orders?q=&chip=` | 轻量工单列表（含槽位可用性/方向标记，不含图字节） |
| GET | `/api/orders/:orderId` | 工单详情：零件、接单、各槽位 current 与全部版本、缺照、相关单 |
| POST | `/api/orders/:orderId/accept` | 接单（幂等） `{stationId,channel}` |
| POST | `/api/orders/:orderId/recapture` | 补拍新图像版本 `{slot,stationId,orientation?}` |
| POST | `/api/orders/:orderId/arrivals` | 旧工位晚到图入档（不改 current） `{slot,fromStationId}` |
| POST | `/api/orders/:orderId/adopt` | 显式采用某版本为当前图 `{assetId,stationId}` |
| POST | `/api/gaps` | 登记缺照 `{orderId,missingSlots,stationId,note}` |
| GET | `/api/sheets` / `/api/sheets/:id` | 双方共用的对照单列表 / 锁定详情 |
| POST | `/api/sheets` | 签发（幂等） `{orderId,stationId,channel,idempotencyKey,slots?,viewport,orientation}` |
| POST | `/api/admin/reset` | 用 catalog 重新播种运行态（清掉演练产生的 db） |
| GET | `/media/blob/<sha256>.<jpg\|png>` | 内容寻址原图（`immutable` 长缓存） |
| GET | `/media/thumb/<sha256>.jpg` | 读者方向正确的小缩略图 |

## 自检 / 验收脚本

```bash
node tools/verify.mjs                 # API 不变量 + Playwright 无缓存平板 Chrome 全量实测
VERIFY_BROWSER=0 node tools/verify.mjs   # 只跑 Node/API/资源检查
```

`tools/verify.mjs` 会：

- 用独立 `WC_DATA_DIR=/tmp/wc-verify-data` 复制样例并在 **8091** 端口拉起隔离服务，不污染 `data/db.json`；
- 校验 28+ 项领域不变量（同名对绑定、跨零件 409、缺照 422、幂等同单、晚到不改 current、补拍谱系、旧单 SHA 不可变、EXIF 全量回读）；
- 用 Playwright + 本机 Chromium（缓存禁用、820×1180 触摸上下文）实测：
  - 列表出现后 3 秒窗口内无 `/media/blob/`、`/api/sheets`、`/api/orders/:id` 请求；脚本传输 ≤ 144 KiB；
  - 筛选框与首个「接单」按钮在核对往返/页签切换后位移 ≤ 8 CSS px；
  - o=6 / o=8 照片在真实解码与画布显示中的方向核验（并保存截图到 `/tmp/wc-shots/`）；
  - 键盘 Enter / 触摸 tap / 横屏点击三通道签发的单绑定一致，键盘重复确认只产生同一笔单；
  - 120 件连续查看（途中横竖切换、逐槽位切换、反复关闭）的首图可读时间与选择切换图片传输量；
  - 对照开关 10 轮 + GC 后 `usedJSHeapSize` 留存增量 ≤ 20 MiB（含 CDP `HeapProfiler.collectGarbage`）；
  - 同一界面走完晚到→切新工位→补拍→签发 v1/v2 谱系→打开旧单读回原 SHA；
  - 缺照件签发按钮禁用、登记缺照、无对照单。
- 结果写入 `tools/verify-report.json`。

浏览器自动化依赖（仅自检需要，服务本身不需要）：

```bash
npm i playwright@1.49.1
npx playwright install chromium
# 若系统缺少 Chromium 运行库（无 root 的 Debian），可把 .deb 解包到本地前缀并设置
# LD_LIBRARY_PATH=/path/to/chromelibs/usr/lib/aarch64-linux-gnu
```

## 目录

```
server.js              HTTP 服务 / 静态与媒体 / 安全与缓存头
lib/store.js           持久化、接单、版本化图像、晚到/补拍/采用、幂等签发、缺照
lib/imagery.js         合成场景光栅化、位图字体、方向色带、旋转、PNG/JPEG、EXIF 注入与解析
public/index.html      列表视图 + 对照浮层 + 对照单浮层骨架
public/styles.css      平板优先布局（固定行高/稳定筛选项/触摸目标）
public/app.js          单一状态源、ID 绑定、方向实测渲染、三通道统一签发、资源回收与 __wc 钩子
tools/generate-sample.mjs  120 件/359 张样例生成与方向自检
tools/verify.mjs       端到端验收
data/                  生成的 catalog、db 与媒体（运行时数据）
```

## 关键设计：为什么不会再认错零件 / 方向

- **身份只走稳定 ID**：列表行、槽位、版本、签发请求全部以 `orderId / partId / assetId / sha256` 为键；提交时读服务端 `current` 指针，不读 DOM 顺序、`document.activeElement` 或缩略图索引。键盘移动焦点、触摸、旋转只改变查看状态与 CSS 布局，不改绑定。
- **签发即快照**：对照单保存每张图的内容哈希与方向元数据；媒体按哈希只增不改，后续补拍/晚到/切工位都不能改写已签单。
- **方向以实际显示为准并留证**：EXIF 元数据记录“面向读者的正确方向”，查看器再用边缘标记在真实解码像素上验证；单上同时保留 EXIF 值、元数据旋转角与实测校正结果。
- **缺照不可伪装齐全**：服务端对必需槽位强校验，前端禁用签发并引导登记/补拍/跳转别件。
