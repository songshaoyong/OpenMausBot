# MausBot for Chrome

Chrome MV3 扩展：在侧边栏里嵌入 OpenMausBot 的 Web UI，并把当前标签页交给 bot 操作（Muse from Meta 形态）。

## 给同事用：零配置

只要同事已经在同一台电脑的 Chrome 里登录过 OpenMausBot 网页，安装扩展后直接点扩展图标即可，**不需要再输入地址、配对码或登录**：

1. 在 Chrome 打开 OpenMausBot 网站并登录（和平时一样，登录一次即可）。
2. 打开 `chrome://extensions`，开启“开发者模式”，点“加载已解压的扩展程序”，选择本目录 `extensions/chrome`。
3. 点击工具栏里的扩展图标（或按 `Alt+Shift+M`）打开侧边栏。

扩展会自动读取本机 OpenMausBot 的登录 Cookie（`omb_session_*`），找到 OpenMausBot 地址，并向服务器换取一个属于扩展自己的会话（`POST /api/extension/session`）。随后：

- 侧边栏直接显示 OpenMausBot 的完整界面，不需要在面板里再次登录；
- 服务器不需要做任何额外配置：只要扩展已连接，bot 的 `agent_browser_*` 工具就会自动走扩展，即使 `config.json` 里之前设置过内置的 `chrome` 引擎也会优先使用扩展；没有扩展连接时则回退到服务器原本的浏览器配置（默认内置 agent-browser），不受影响。
- bot 的系统提示词会列出当前已授权的 Chrome 标签页，并提醒它“当前页/当前标签页”指的就是这个 Chrome 标签页，避免它跑去操作自己的私有桌面。

如果扩展先安装、后登录网页，重新打开侧边栏或点“重试”即可自动连上；自动查找失败时仍可展开“手动配对”输入地址和配对码（设置 → 设备里生成）。

> 浏览器配置：`browserEngine.engine` 留空、`"chrome"` 或 `"agent-browser"` 时，扩展已连接就优先用扩展，未连接则用对应内置引擎；显式写 `"extension"` 表示只用扩展（未连接时没有浏览器工具）。My Chrome 类型的浏览器 profile 仍走原来的 My Chrome。

Chrome 137+ 正式版不支持 `--load-extension`，手动用“加载已解压的扩展程序”即可；自动化验证请用 Chrome for Testing（见 `docs/verification/chrome-extension.md`）。

## 它做什么

- **侧边栏外壳**（`panel/`）：顶栏显示连接状态，主体是一个 `iframe`，加载 `OpenMausBot 地址/?surface=chrome_extension#omb_token=…`；底栏显示当前标签页，并提供“让 MausBot 控制此标签页 / 收回此标签页”按钮。
- **自动登录**：后台只读取名字以 `omb_session_` 开头的 Cookie，探测 `/api/health` 和页面 HTML 找到同时提供界面与 API 的 OpenMausBot 地址，再用该 Cookie 的会话令牌换取扩展专用会话；扩展的外发请求/SSE/WebSocket 只使用这个扩展会话令牌。
- **手动配对（备用）**：面板“手动配对”里填 OpenMausBot 地址（默认 `http://127.0.0.1:5199`，打包版/自托管填对应地址）和设置里的配对码，结果同样保存在 `chrome.storage.local`。
- **浏览器桥**（`background.js`）：
  - 通过 `POST /api/auth/stream-ticket` 换取一次性 ticket，连接 `ws://…/api/extension/link?ticket=…`，断线自动重连；登录过期时会用网站 Cookie 自动重新换取。
  - 授权标签页时创建/加入蓝色 **MausBot** 标签组，并注入 `overlay.js` 在页面右下角显示胶囊（“收回”按钮）。
  - bot 的 `agent_browser_*` 工具调用经 harness 的扩展引擎（`server/browser/extension-engine.ts`）转成命令，由后台通过 `chrome.debugger`（CDP）和页面脚本在真实标签页里执行；首次操作时 Chrome 会显示“正在调试此浏览器”提示条，点提示条上的取消会断开并收回该标签页。
  - 把标签页拖出 MausBot 标签组、关闭标签页或在页面胶囊上点“收回”都会撤销授权。

## 当前支持与限制

- 工具：`agent_browser_*` 全量列出；实际执行支持 status、tabs、open、navigate、snapshot、read、screenshot、click、fill、type、press、select、check、hover、drag、scroll、wait、eval、dialog、close。
- 快照使用页面内脚本生成的 `[eN]` refs（`data-omb-ref`），跨同源 iframe/shadow DOM 有限；不支持跨域 iframe。
- `agent_browser_upload`、`restart_browser` 暂不支持；`close` 只关闭明确指定的标签页，不会关闭整个浏览器。
- 暂未实现 Muse 的页面内“接管/交还”悬浮控件与拖出标签组之外的细粒度接管提示；目前通过胶囊“收回”和拖出标签组撤销授权。
- 浏览器扩展桥目前要求扩展会话带 admin 权限（个人自建/管理员网页登录默认满足）；团队成员受限账号可正常在侧边栏聊天，但浏览器控制链接可能被拒绝。
- 尚未接入 `chrome.declarativeNetRequest` 站点拦截规则、`nativeMessaging` 与本地面单。

## 文件

- `manifest.json`：MV3，权限 `sidePanel tabs tabGroups scripting debugger storage alarms contextMenus cookies`，`host_permissions` 为全部 http/https。
- `background.js`：service worker（自动发现/登录、手动配对、链接、标签授权/标签组、调试器 CDP 中继、overlay 注入）。
- `panel/`：侧边栏外壳页面（`index.html` / `panel.css` / `panel.js`）。
- `overlay.js`：注入标签页的授权胶囊。
