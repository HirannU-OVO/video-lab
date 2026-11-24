// -*- coding: utf-8 -*-
// Video Lab — 内嵌 HTTP 服务器
// 在 Electron 主进程内启动，对外暴露与本体等价的功能，浏览器访问 http://localhost:<port>
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
let electron = null;
try { electron = require('electron'); } catch (e) {}
const { app, dialog, shell } = (electron && typeof electron === 'object') ? electron : {};

const APP_VERSION = (() => {
  try {
    if (app && typeof app.getVersion === 'function') return app.getVersion();
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    return pkg.version || '1.0.0';
  } catch (e) {
    return '1.0.0';
  }
})();

const FRONTEND_DIR = path.join(__dirname, 'frontend');
const ICON_DIR = path.join(__dirname, 'icon');
// 前端资源版本指纹：每次进程启动都会变化 —— 注入 HTML 里 JS/CSS 引用 URL（?v=），URL 变化后浏览器必然重新拉取、避免强缓存。
const FRONTEND_VER = Date.now().toString(36);

// 打开目录后把资源管理器窗口前置：浏览器发起时同样会被前台锁压到后台。
// ⚠ 不给资源管理器设持久置顶（会一直压着其它窗口），只做一次前置。
const RAISE_EXPLORER_PS = [
  'Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes',
  "Add-Type -MemberDefinition @'",
  '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
  '[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
  '[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);',
  '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
  '[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);',
  "'@ -Name R -Namespace W",
  '$r = [System.Windows.Automation.AutomationElement]::RootElement',
  '$c = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, "CabinetWClass")',
  '$t = $env:VL_FOLDER_TITLE',
  '$h = [IntPtr]::Zero',
  'for ($i = 0; $i -lt 40; $i++) {',
  '  Start-Sleep -Milliseconds 100',
  '  $all = @($r.FindAll([System.Windows.Automation.TreeScope]::Children, $c))',
  '  if ($all.Count -eq 0) { continue }',
  '  $pick = $null',
  '  if ($t) { foreach ($w in $all) { if ($w.Current.Name -eq $t) { $pick = $w; break } } }',
  '  if (-not $pick) { $pick = $all[0] }',
  '  $h = [IntPtr]$pick.Current.NativeWindowHandle',
  '  break',
  '}',
  'if ($h -ne [IntPtr]::Zero) {',
  '  $fg = [W.R]::GetForegroundWindow()',
  '  $p = 0',
  '  $tid = [W.R]::GetWindowThreadProcessId($fg, [ref]$p)',
  '  $my = [W.R]::GetCurrentThreadId()',
  '  [W.R]::AttachThreadInput($my, $tid, $true) | Out-Null',
  '  [W.R]::BringWindowToTop($h) | Out-Null',
  '  [W.R]::SetForegroundWindow($h) | Out-Null',
  '  [W.R]::AttachThreadInput($my, $tid, $false) | Out-Null',
  '}'
].join('\r\n');
const RAISE_EXPLORER_PATH = path.join(require('os').tmpdir(), 'vl-raise-explorer.ps1');
function raiseExplorerWindow(folderName) {
  try {
    fs.writeFileSync(RAISE_EXPLORER_PATH, '\ufeff' + RAISE_EXPLORER_PS, 'utf8');
    const cp = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', RAISE_EXPLORER_PATH], {
      windowsHide: true, stdio: 'ignore',
      env: Object.assign({}, process.env, { VL_FOLDER_TITLE: String(folderName || '') })
    });
    cp.on('error', () => {});
    cp.unref();
  } catch (e) {}
}

// 打开目录 / 文件：先用 Electron 的 shell.openPath（有真实错误串），失败再回退 cmd /c start。
// ⚠ 回退时整个命令行必须作为**一个参数**传给 cmd：拆成多个参数时 Node 会给含引号的参数再加一层
//   转义，start 的「标题 + 目标」会错位并静默失败（表现为调用返回成功但窗口不出现）。
// ⚠ 回退不能用等待进程退出的方式：start 拉起的 explorer 会继承管道句柄，回调要等到窗口关闭才触发。
function openDirForeground(target) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    Promise.resolve()
      .then(() => (shell && typeof shell.openPath === 'function' ? shell.openPath(target) : Promise.reject('No electron shell')))
      .then((err) => {
        if (!err) {
          raiseExplorerWindow(path.basename(target));
          finish({ ok: true });
          return;
        }
        try {
          const cp = spawn('cmd.exe', ['/c', 'start "" "' + target + '"'], { windowsHide: true, detached: true, stdio: 'ignore' });
          cp.unref();
          cp.on('error', (e) => finish({ ok: false, error: String(e && e.message || e) }));
          setTimeout(() => { raiseExplorerWindow(path.basename(target)); finish({ ok: true }); }, 300);
        } catch (e) { finish({ ok: false, error: String(e && e.message || e) }); }
      })
      .catch((e) => finish({ ok: false, error: String(e && e.message || e) }));
  });
}

// 纯 backend 类 channel：直接转发到 api.<method>，args 数组展开
// [channel, apiMethod, argTransform?] argTransform 可选，用于处理布尔/默认值

// Let's require the specs directly as objects!
// That's much cleaner than strings!

const SYSTEM_ROUTES_SPEC = {
  api_manifest: {
    desc: '获取后端所有 HTTP/IPC 接口的自描述清单（含参数规范、只读性与破坏性标识）',
    args: [],
    readonly: true,
    destructive: false,
  },
  api_health: {
    desc: '获取服务运行健康状态（版本号、进程 PID、运行目录、素材根、任务数、端口与运行时间）',
    args: [],
    readonly: true,
    destructive: false,
  },
};

const DIALOG_ROUTES_SPEC = {
  choose_mask_file: {
    desc: '弹出系统对话框选择视频水印文件',
    args: [{ name: 'prevPath', type: 'string', required: false, desc: '默认起始路径' }],
    readonly: true,
    destructive: false,
  },
  pick_directory: {
    desc: '弹出系统对话框选择单个文件夹',
    args: [
      { name: 'title', type: 'string', required: false, desc: '对话框标题' },
      { name: 'defaultPath', type: 'string', required: false, desc: '默认起始路径' },
    ],
    readonly: true,
    destructive: false,
  },
  pick_save_file: {
    desc: '弹出系统对话框选择保存文件路径',
    args: [
      { name: 'title', type: 'string', required: false, desc: '对话框标题' },
      { name: 'defaultPath', type: 'string', required: false, desc: '默认保存路径' },
    ],
    readonly: true,
    destructive: false,
  },
  choose_workdir: {
    desc: '弹出系统对话框选择工作路径根目录并切换',
    args: [],
    readonly: false,
    destructive: false,
  },
  pick_watermark: {
    desc: '弹出系统对话框选择水印 PNG 图片',
    args: [{ name: 'defaultPath', type: 'string', required: false, desc: '默认起始路径' }],
    readonly: true,
    destructive: false,
  },
  pick_image: {
    desc: '弹出系统对话框选择叠加图片',
    args: [{ name: 'defaultPath', type: 'string', required: false, desc: '默认起始路径' }],
    readonly: true,
    destructive: false,
  },
  pick_exclude: {
    desc: '弹出系统对话框多选要排除的文件或目录',
    args: [],
    readonly: true,
    destructive: false,
  },
  pick_paths: {
    desc: '弹出系统对话框多选文件夹',
    args: [],
    readonly: true,
    destructive: false,
  },
  pick_paths_files: {
    desc: '弹出系统对话框多选视频文件',
    args: [],
    readonly: true,
    destructive: false,
  },
  pick_paths_dirs: {
    desc: '弹出系统对话框多选文件夹并递归扫描',
    args: [],
    readonly: true,
    destructive: false,
  },
  resolve_shortcut: {
    desc: '解析 Windows .lnk 快捷方式目标真实路径',
    args: [{ name: 'shortcutPath', type: 'string', required: true, desc: '快捷方式路径' }],
    readonly: true,
    destructive: false,
  },
  mask_add_source: {
    desc: '向水印项目添加待处理视频源',
    args: [
      { name: 'project', type: 'string', required: true, desc: '项目名称' },
      { name: 'sources', type: 'array', required: true, desc: '素材文件路径列表' },
    ],
    readonly: false,
    destructive: false,
  },
  pick_single_folder: {
    desc: '弹出系统对话框选择单个文件夹路径',
    args: [],
    readonly: true,
    destructive: false,
  },
};

const SHELL_ROUTES_SPEC = {
  open_external: {
    desc: '在系统默认浏览器中打开外部 URL 链接',
    args: [{ name: 'url', type: 'string', required: true, desc: '外部网页 URL' }],
    readonly: true,
    destructive: false,
  },
  open_replica_output: {
    desc: '在系统文件资源管理器中打开复刻成片输出目录并置顶',
    args: [{ name: 'taskId', type: 'string', required: true, desc: '任务 ID' }],
    readonly: true,
    destructive: false,
  },
  task_replica_outdir: {
    desc: '查询复刻任务的实际输出目录路径',
    args: [{ name: 'taskId', type: 'string', required: true, desc: '任务 ID' }],
    readonly: true,
    destructive: false,
  },
  open_path: {
    desc: '在系统文件资源管理器或关联程序中打开指定路径',
    args: [{ name: 'targetPath', type: 'string', required: true, desc: '文件或文件夹路径' }],
    readonly: true,
    destructive: false,
  },
  open_parent: {
    desc: '在系统文件资源管理器中打开指定文件的父级文件夹',
    args: [{ name: 'targetPath', type: 'string', required: true, desc: '文件路径' }],
    readonly: true,
    destructive: false,
  },
  open_folder_select: {
    desc: '在系统文件资源管理器中打开文件夹并高亮定位指定文件',
    args: [{ name: 'targetPath', type: 'string', required: true, desc: '要高亮的文件路径' }],
    readonly: true,
    destructive: false,
  },
  open_project_dir: {
    desc: '在系统文件资源管理器中打开项目主目录',
    args: [{ name: 'project', type: 'string', required: true, desc: '项目名称' }],
    readonly: true,
    destructive: false,
  },
  external_edit: {
    desc: '使用系统关联文本编辑器打开指定配置文件',
    args: [{ name: 'targetPath', type: 'string', required: true, desc: '文本文件路径' }],
    readonly: true,
    destructive: false,
  },
};

const PROGRESS_ROUTES_SPEC = {
  reset_precheck: {
    desc: '重置预检测状态并广播实时进度事件',
    args: [],
    readonly: false,
    destructive: false,
  },
  refresh_precache: {
    desc: '手动刷新预检测与文件缓存，并广播进度',
    args: [],
    readonly: false,
    destructive: false,
  },
  locate_task: {
    desc: '在主界面中定位并高亮显示任务对应的配置或日志',
    args: [
      { name: 'taskId', type: 'string', required: true, desc: '任务 ID' },
      { name: 'target', type: 'string', required: false, desc: '定位目标类型：config/log' },
    ],
    readonly: true,
    destructive: false,
  },
};

const UNSUPPORTED_ROUTES_SPEC = {
  capabilities: {
    desc: '查询宿主环境能力支持清单',
    args: [],
    readonly: true,
    destructive: false,
  },
  window_caps: {
    desc: '查询窗口控制能力',
    args: [],
    readonly: true,
    destructive: false,
  },
  window_minimize: {
    desc: '最小化窗口（浏览器侧空实现）',
    args: [],
    readonly: true,
    destructive: false,
  },
  window_toggle_maximize: {
    desc: '最大化/还原窗口（浏览器侧空实现）',
    args: [],
    readonly: true,
    destructive: false,
  },
  window_close: {
    desc: '关闭窗口（浏览器侧空实现）',
    args: [],
    readonly: true,
    destructive: false,
  },
  window_max_changed_listen: {
    desc: '监听窗口最大化变更（浏览器侧空实现）',
    args: [],
    readonly: true,
    destructive: false,
  },
  tray_menu_click: {
    desc: '托盘菜单交互触发（浏览器侧不支持）',
    args: [],
    readonly: true,
    destructive: false,
  },
  choose_close_behavior: {
    desc: '设置关闭按钮行为（退出或最小化托盘）',
    args: [],
    readonly: false,
    destructive: false,
  },
  confirm_quit: {
    desc: '确认退出应用程序（浏览器侧不支持）',
    args: [],
    readonly: true,
    destructive: false,
  },
  force_close_settings: {
    desc: '强制关闭设置面板',
    args: [],
    readonly: true,
    destructive: false,
  },
  open_task_window: {
    desc: '打开任务管理窗口（浏览器侧返回跳转 URL）',
    args: [],
    readonly: true,
    destructive: false,
  },
  open_tool_window: {
    desc: '打开工具处理窗口（浏览器侧返回跳转 URL）',
    args: [],
    readonly: true,
    destructive: false,
  },
  open_settings_window: {
    desc: '打开设置窗口（浏览器侧返回跳转 URL）',
    args: [],
    readonly: true,
    destructive: false,
  },
  start_update: {
    desc: '开始下载应用更新包',
    args: [],
    readonly: false,
    destructive: false,
  },
  apply_update: {
    desc: '重启并应用更新包',
    args: [],
    readonly: false,
    destructive: false,
  },
};

const EXTRA_ROUTES_SPEC = {
  get_runlog: {
    desc: '读取系统运行日志（按日期分片或获取日期文件列表）',
    args: [{ name: 'options', type: 'object', required: false, desc: '选项（list: true 列出日志，或 date 指定日期）' }],
    readonly: true,
    destructive: false,
    http: true,
  },
  get_app_info: {
    desc: '一次性获取完整的应用环境、模块与配置上下文',
    args: [],
    readonly: true,
    destructive: false,
    http: true,
  },
  get_api_index: {
    desc: '获取全部 API 通道索引与 IPC 通信能力概览',
    args: [],
    readonly: true,
    destructive: false,
    http: true,
  },
  get_settings: {
    desc: '获取应用全部核心设置项（主题、工作路径、自动升级、HTTP 参数等）',
    args: [],
    readonly: true,
    destructive: false,
    http: true,
  },
  save_settings: {
    desc: '保存应用核心设置项',
    args: [{ name: 'settings', type: 'object', required: true, desc: '更新的设置对象' }],
    readonly: false,
    destructive: false,
    http: true,
  },
};

const IPC_ROUTES_SPEC = {
  save_guide: {
    desc: '保存新手引导设置并切换工作根目录（仅限客户端 IPC）',
    args: [{ name: 'params', type: 'object', required: true, desc: '引导参数（root: 目标素材根）' }],
    readonly: false,
    destructive: false,
    http: false,
  },
  get_skin: {
    desc: '获取当前生效的界面皮肤主题标识（仅限客户端 IPC）',
    args: [],
    readonly: true,
    destructive: false,
    http: false,
  },
  set_skin: {
    desc: '切换并持久化保存界面皮肤主题（仅限客户端 IPC）',
    args: [{ name: 'skinId', type: 'string', required: true, desc: '皮肤标识（如 white_blue/amber_glow 等）' }],
    readonly: false,
    destructive: false,
    http: false,
  },
  get_changelog_popup: {
    desc: '获取未弹出的更新日志内容（仅限客户端 IPC）',
    args: [],
    readonly: true,
    destructive: false,
    http: false,
  },
  ack_changelog_popup: {
    desc: '确认已阅读更新日志弹窗并记录版本标记（仅限客户端 IPC）',
    args: [],
    readonly: false,
    destructive: false,
    http: false,
  },
  get_app_version: {
    desc: '获取应用版本号（仅限客户端 IPC）',
    args: [],
    readonly: true,
    destructive: false,
    http: false,
  },
  get_browser_url: {
    desc: '获取带当前访问 Token 的 Web 端服务完整 URL（仅限客户端 IPC）',
    args: [],
    readonly: true,
    destructive: false,
    http: false,
  },
  check_update: {
    desc: '检查线上是否存在新版本更新（仅限客户端 IPC）',
    args: [{ name: 'silent', type: 'boolean', required: false, desc: '是否静默检查' }],
    readonly: true,
    destructive: false,
    http: false,
  },
  apply_update_pref: {
    desc: '应用更新设置偏好（仅限客户端 IPC）',
    args: [{ name: 'pref', type: 'object', required: true, desc: '偏好设置' }],
    readonly: false,
    destructive: false,
    http: false,
  },
  respond_discard_config: {
    desc: '响应未保存配置丢弃确认（仅限客户端 IPC）',
    args: [],
    readonly: true,
    destructive: false,
    http: false,
  },
};

// 纯 backend 类 channel：直接转发到 api.<method>，args 数组展开
// [channel, apiMethod, argTransform?] argTransform 可选，用于处理布尔/默认值
const PURE_BACKEND_ROUTES = {
  report_ui_error: {
    m: 'reportUiError',
    a: (args) => [args[0]],
    desc: '上报前端 UI 异常日志',
    args: [{ name: 'err', type: 'object|string', required: true, desc: '错误对象或错误信息' }],
    readonly: false,
    destructive: false,
  },
  read_log: {
    m: 'readLog',
    a: (args) => [args[0]],
    desc: '读取系统运行日志',
    args: [{ name: 'options', type: 'object', required: false, desc: '日志读取配置（file, tail, lines 等）' }],
    readonly: true,
    destructive: false,
  },
  get_log_level: {
    m: 'getLogLevel',
    a: () => [],
    desc: '获取当前运行日志级别',
    args: [],
    readonly: true,
    destructive: false,
  },
  set_log_level: {
    m: 'setLogLevel',
    a: (args) => [args[0]],
    desc: '设置运行日志级别（debug/info/warn/error）',
    args: [{ name: 'level', type: 'string', required: true, desc: '日志级别' }],
    readonly: false,
    destructive: false,
  },
  export_diag_pack: {
    m: 'exportDiagPack',
    a: (args) => [args[0], args[1]],
    desc: '导出系统诊断信息包（zip 压缩包）',
    args: [
      { name: 'outPath', type: 'string', required: true, desc: '目标压缩包路径' },
      { name: 'options', type: 'object', required: false, desc: '导出选项' },
    ],
    readonly: false,
    destructive: false,
  },
  list_projects: {
    m: 'listProjectsAsync',
    a: (args) => [!!args[0]],
    desc: '获取项目列表（支持 force=true 强制重新扫描磁盘）',
    args: [{ name: 'force', type: 'boolean', required: false, desc: '是否强制重新扫描磁盘' }],
    readonly: true,
    destructive: false,
  },
  data_dir_scan: {
    m: 'dataDirScan',
    a: () => [],
    desc: '扫描数据目录中可清理的缓存和临时文件',
    args: [],
    readonly: true,
    destructive: false,
  },
  data_dir_clean: {
    m: 'dataDirClean',
    a: (args) => [args[0]],
    desc: '清理数据目录中指定的缓存项（软删除至回收站）',
    args: [{ name: 'keys', type: 'array', required: true, desc: '要清理的项目标识列表' }],
    readonly: false,
    destructive: true,
  },
  list_versions: {
    m: 'listVersions',
    a: (args) => [args[0], args[1], args[2]],
    desc: '列出指定项目或配置的各日期分支版本',
    args: [
      { name: 'project', type: 'string', required: false, desc: '项目名称' },
      { name: 'configName', type: 'string', required: false, desc: '配置名称' },
      { name: 'opts', type: 'object', required: false, desc: '查询选项' },
    ],
    readonly: true,
    destructive: false,
  },
  read_config: {
    m: 'readConfig',
    a: (args) => [args[0]],
    desc: '读取单个配置文件的完整参数与片段规则',
    args: [{ name: 'filePath', type: 'string', required: true, desc: '配置文件路径' }],
    readonly: true,
    destructive: false,
  },
  save_config: {
    m: 'saveConfig',
    a: (args) => [args[0], args[1], args[2], args[3], args[4]],
    desc: '保存/就地覆盖配置文件',
    args: [
      { name: 'filePath', type: 'string', required: true, desc: '配置文件路径' },
      { name: 'folders', type: 'array', required: false, desc: '素材目录列表' },
      { name: 'excludes', type: 'array', required: false, desc: '排除规则' },
      { name: 'watermark', type: 'object', required: false, desc: '水印设置' },
      { name: 'newName', type: 'string', required: false, desc: '就地改名的新名称' },
    ],
    readonly: false,
    destructive: true,
  },
  save_config_today: {
    m: 'saveConfigToday',
    a: (args) => [args[0], args[1], args[2], args[3], args[4], args[5]],
    desc: '将当前配置另存为今日日期分支配置',
    args: [
      { name: 'name', type: 'string', required: true, desc: '配置名称' },
      { name: 'folders', type: 'array', required: false, desc: '素材目录列表' },
      { name: 'excludes', type: 'array', required: false, desc: '排除规则' },
      { name: 'watermark', type: 'object', required: false, desc: '水印设置' },
      { name: 'project', type: 'string', required: false, desc: '项目名称' },
      { name: 'targetDate', type: 'string', required: false, desc: '指定日期分支（默认今日）' },
    ],
    readonly: false,
    destructive: false,
  },
  new_empty_config: {
    m: 'newEmptyConfig',
    a: (args) => [args[0]],
    desc: '创建新的空白配置文件',
    args: [{ name: 'name', type: 'string', required: true, desc: '配置名称' }],
    readonly: false,
    destructive: false,
  },
  create_project: {
    m: 'createProject',
    a: (args) => [args[0], args[1]],
    desc: '创建新项目并初始化目录结构',
    args: [
      { name: 'name', type: 'string', required: true, desc: '项目名称' },
      { name: 'options', type: 'object', required: false, desc: '创建选项' },
    ],
    readonly: false,
    destructive: false,
  },
  rename_project: {
    m: 'renameProject',
    a: (args) => [args[0], args[1], args[2]],
    desc: '重命名项目目录',
    args: [
      { name: 'oldName', type: 'string', required: true, desc: '原项目名称' },
      { name: 'newName', type: 'string', required: true, desc: '新项目名称' },
      { name: 'options', type: 'object', required: false, desc: '重命名选项' },
    ],
    readonly: false,
    destructive: false,
  },
  remove_branch: {
    m: 'removeBranch',
    a: (args) => [args[0], args[1]],
    desc: '删除日期分支配置文件或成片目录（移至回收站）',
    args: [
      { name: 'filePath', type: 'string', required: true, desc: '配置文件路径' },
      { name: 'scope', type: 'string', required: false, desc: '删除范围：txt/both/folder' },
    ],
    readonly: false,
    destructive: true,
  },
  rename_config: {
    m: 'renameConfig',
    a: (args) => [args[0], args[1]],
    desc: '重命名配置文件（连带更新配对日志名）',
    args: [
      { name: 'filePath', type: 'string', required: true, desc: '原配置文件绝对路径' },
      { name: 'newName', type: 'string', required: true, desc: '新配置名称（不含 .txt）' },
    ],
    readonly: false,
    destructive: false,
  },
  delete_config: {
    m: 'removeBranch',
    a: (args) => [args[0], args[1] || 'txt'],
    desc: '删除配置文件（软删除至回收站）',
    args: [
      { name: 'filePath', type: 'string', required: true, desc: '配置文件路径' },
      { name: 'scope', type: 'string', required: false, desc: '删除范围：txt/both/folder，默认 txt' },
    ],
    readonly: false,
    destructive: true,
  },
  branch_other_txt: {
    m: 'branchOtherTxt',
    a: (args) => [args[0]],
    desc: '获取同一分支目录下的其它非配对 txt 文件列表',
    args: [{ name: 'filePath', type: 'string', required: true, desc: '配置文件路径' }],
    readonly: true,
    destructive: false,
  },
  precheck: {
    m: 'precheck',
    a: (args) => [args[0], args[1]],
    desc: '执行任务预检测（校验路径、素材数量、磁盘空间与环境）',
    args: [
      { name: 'project', type: 'string', required: false, desc: '项目名称' },
      { name: 'configName', type: 'string', required: false, desc: '配置名称' },
    ],
    readonly: true,
    destructive: false,
  },
  list_logs: {
    m: 'listLogs',
    a: (args) => [args[0], args[1], args[2]],
    desc: '列出成片日志文件列表',
    args: [
      { name: 'project', type: 'string', required: false, desc: '项目名称' },
      { name: 'configName', type: 'string', required: false, desc: '配置名称' },
      { name: 'options', type: 'object', required: false, desc: '筛选选项' },
    ],
    readonly: true,
    destructive: false,
  },
  search_logs: {
    m: 'searchLogs',
    a: (args) => [args[0]],
    desc: '按关键字搜索成片日志记录',
    args: [{ name: 'keyword', type: 'string', required: true, desc: '搜索关键字' }],
    readonly: true,
    destructive: false,
  },
  get_log_content: {
    m: 'logContent',
    a: (args) => [args[0], args[1]],
    desc: '读取成片日志条目与使用的片段列表',
    args: [
      { name: 'fromPath', type: 'string', required: true, desc: '日志文件路径' },
      { name: 'configName', type: 'string', required: false, desc: '关联配置名称' },
    ],
    readonly: true,
    destructive: false,
  },
  list_log_files: {
    m: 'listLogFiles',
    a: (args) => [args[0], args[1]],
    desc: '列出所有已扫描到的物理日志文件',
    args: [
      { name: 'project', type: 'string', required: false, desc: '项目名称' },
      { name: 'configName', type: 'string', required: false, desc: '配置名称' },
    ],
    readonly: true,
    destructive: false,
  },
  read_log_tail: {
    m: 'readLogTail',
    a: (args) => [args[0], args[1]],
    desc: '读取指定日志文件尾部 N 行',
    args: [
      { name: 'filePath', type: 'string', required: true, desc: '日志文件路径' },
      { name: 'lines', type: 'number', required: false, desc: '读取行数（默认 100）' },
    ],
    readonly: true,
    destructive: false,
  },
  find_replica_output: {
    m: 'findReplicaOutput',
    a: (args) => [args[0], args[1]],
    desc: '查找复刻任务对应的成片输出目录',
    args: [
      { name: 'project', type: 'string', required: true, desc: '项目名称' },
      { name: 'configName', type: 'string', required: false, desc: '配置名称' },
    ],
    readonly: true,
    destructive: false,
  },
  check_exists: {
    m: 'checkExists',
    a: (args) => [args[0]],
    desc: '批量检查多个片段文件路径是否存在',
    args: [{ name: 'paths', type: 'array', required: true, desc: '待检查的文件路径列表' }],
    readonly: true,
    destructive: false,
  },
  check_watermark_project: {
    m: 'checkWatermarkProject',
    a: (args) => [args[0], args[1]],
    desc: '检查项目水印设置的有效性',
    args: [
      { name: 'project', type: 'string', required: true, desc: '项目名称' },
      { name: 'watermark', type: 'object', required: false, desc: '待校验的水印配置' },
    ],
    readonly: true,
    destructive: false,
  },
  find_watermark_project: {
    m: 'findWatermarkProject',
    a: (args) => [args[0], args[1]],
    desc: '查找并获取项目默认使用的水印文件路径',
    args: [
      { name: 'project', type: 'string', required: true, desc: '项目名称' },
      { name: 'options', type: 'object', required: false, desc: '查找选项' },
    ],
    readonly: true,
    destructive: false,
  },
  get_project_watermark: {
    m: 'getProjectWatermark',
    a: (args) => [args[0]],
    desc: '读取项目的水印配置',
    args: [{ name: 'project', type: 'string', required: true, desc: '项目名称' }],
    readonly: true,
    destructive: false,
  },
  set_project_watermark: {
    m: 'setProjectWatermark',
    a: (args) => [args[0], args[1], args[2], args[3], args[4], args[5]],
    desc: '保存项目水印配置',
    args: [
      { name: 'project', type: 'string', required: true, desc: '项目名称' },
      { name: 'path', type: 'string', required: false, desc: '水印文件路径' },
      { name: 'pos', type: 'string', required: false, desc: '水印位置' },
      { name: 'scale', type: 'number', required: false, desc: '缩放比例' },
      { name: 'opacity', type: 'number', required: false, desc: '不透明度' },
      { name: 'options', type: 'object', required: false, desc: '扩展参数' },
    ],
    readonly: false,
    destructive: false,
  },
  run_batch: {
    m: 'runBatch',
    a: (args) => [args[0], args[1], args[2]],
    desc: '启动批量模式视频生成任务',
    args: [
      { name: 'configPath', type: 'string', required: true, desc: '配置文件路径' },
      { name: 'options', type: 'object', required: false, desc: '生成选项（数量、参数等）' },
      { name: 'extra', type: 'object', required: false, desc: '附加环境参数' },
    ],
    readonly: false,
    destructive: false,
  },
  run_replica: {
    m: 'runReplica',
    a: (args) => [args[0], args[1], args[2], args[3]],
    desc: '启动复刻模式任务',
    args: [
      { name: 'logPath', type: 'string', required: true, desc: '复刻依据的日志文件路径' },
      { name: 'configPath', type: 'string', required: false, desc: '配置文件路径' },
      { name: 'options', type: 'object', required: false, desc: '复刻选项' },
      { name: 'extra', type: 'object', required: false, desc: '附加参数' },
    ],
    readonly: false,
    destructive: false,
  },
  continue_replica: {
    m: 'continueReplica',
    a: (args) => [args[0]],
    desc: '接续/续跑已中断或未完成的复刻任务',
    args: [{ name: 'taskId', type: 'string', required: true, desc: '任务 ID' }],
    readonly: false,
    destructive: false,
  },
  list_tasks: {
    m: 'snapshotTasks',
    a: () => [],
    desc: '获取所有任务列表快照（含运行中、排队、暂停与历史记录）',
    args: [],
    readonly: true,
    destructive: false,
  },
  get_task: {
    m: 'getTask',
    a: (args) => [args[0]],
    desc: '查询单个任务状态与进度详情',
    args: [{ name: 'taskId', type: 'string', required: true, desc: '任务 ID' }],
    readonly: true,
    destructive: false,
  },
  stop_task: {
    m: 'stopTask',
    a: (args) => [args[0]],
    desc: '停止或取消正在运行或排队中的任务',
    args: [{ name: 'taskId', type: 'string', required: true, desc: '任务 ID' }],
    readonly: false,
    destructive: false,
  },
  rerun_task: {
    m: 'rerunTask',
    a: (args) => [args[0]],
    desc: '重新运行指定任务',
    args: [{ name: 'taskId', type: 'string', required: true, desc: '任务 ID' }],
    readonly: false,
    destructive: false,
  },
  pin_task: {
    m: 'pinTask',
    a: (args) => [args[0]],
    desc: '置顶或调整任务在队列中的显示顺位',
    args: [{ name: 'taskId', type: 'string', required: true, desc: '任务 ID' }],
    readonly: false,
    destructive: false,
  },
  reorder_tasks: {
    m: 'reorderTasks',
    a: (args) => [args[0]],
    desc: '批量重新调整任务队列顺序',
    args: [{ name: 'taskIds', type: 'array', required: true, desc: '排序后的任务 ID 列表' }],
    readonly: false,
    destructive: false,
  },
  pause_task: {
    m: 'pauseTask',
    a: (args) => [args[0]],
    desc: '暂停正在运行或排队中的任务',
    args: [{ name: 'taskId', type: 'string', required: true, desc: '任务 ID' }],
    readonly: false,
    destructive: false,
  },
  resume_task: {
    m: 'resumeTask',
    a: (args) => [args[0]],
    desc: '恢复已暂停的任务继续执行',
    args: [{ name: 'taskId', type: 'string', required: true, desc: '任务 ID' }],
    readonly: false,
    destructive: false,
  },
  clear_finished_tasks: {
    m: 'clearFinishedTasks',
    a: (args) => [args[0]],
    desc: '清理已结束（完成/失败/停止）的任务记录',
    args: [{ name: 'options', type: 'object', required: false, desc: '清理选项' }],
    readonly: false,
    destructive: true,
  },
  clear_done_tasks: {
    m: 'clearDoneTasks',
    a: (args) => [args[0] || {}],
    desc: '批量清理所有已完成的任务记录',
    args: [{ name: 'options', type: 'object', required: false, desc: '清理选项' }],
    readonly: false,
    destructive: true,
  },
  get_changelog: {
    m: 'getChangelog',
    a: () => [],
    desc: '获取版本更新日志（CHANGELOG.md）内容',
    args: [],
    readonly: true,
    destructive: false,
  },
  get_readme: {
    m: 'getReadme',
    a: () => [],
    desc: '获取使用说明文档（README.md）内容',
    args: [],
    readonly: true,
    destructive: false,
  },
  get_about_info: {
    m: 'getAboutInfo',
    a: () => [],
    desc: '获取关于页面的应用信息与组件状态',
    args: [],
    readonly: true,
    destructive: false,
  },
  clear_task: {
    m: 'clearTask',
    a: (args) => [args[0]],
    desc: '删除单条指定的任务历史记录',
    args: [{ name: 'taskId', type: 'string', required: true, desc: '任务 ID' }],
    readonly: false,
    destructive: true,
  },
  regroup_task: {
    m: 'regroupTask',
    a: (args) => [args[0], args[1]],
    desc: '为任务重新指定业务归属日',
    args: [
      { name: 'taskId', type: 'string', required: true, desc: '任务 ID' },
      { name: 'date', type: 'string', required: true, desc: '归属日期' },
    ],
    readonly: false,
    destructive: false,
  },
  resume_all_tasks: {
    m: 'resumeAllTasks',
    a: () => [],
    desc: '一键恢复所有已暂停的任务',
    args: [],
    readonly: false,
    destructive: false,
  },
  pause_all_tasks: {
    m: 'pauseAllTasks',
    a: () => [],
    desc: '一键暂停当前所有运行中与排队任务',
    args: [],
    readonly: false,
    destructive: false,
  },
  run_mask: {
    m: 'runMask',
    a: (args) => [args[0]],
    desc: '启动水印与主题处理任务',
    args: [{ name: 'params', type: 'object', required: true, desc: '任务参数' }],
    readonly: false,
    destructive: false,
  },
  continue_mask: {
    m: 'continueMask',
    a: (args) => [args[0]],
    desc: '续跑未完成的水印处理任务',
    args: [{ name: 'taskId', type: 'string', required: true, desc: '任务 ID' }],
    readonly: false,
    destructive: false,
  },
  list_tools: {
    m: 'listTools',
    a: () => [],
    desc: '列出所有可用的后处理与工具模块清单',
    args: [],
    readonly: true,
    destructive: false,
  },
  run_tool: {
    m: 'runTool',
    a: (args) => [args[0]],
    desc: '启动视频处理工具任务（截取/拼接/转码/画布等）',
    args: [{ name: 'params', type: 'object', required: true, desc: '工具执行参数' }],
    readonly: false,
    destructive: false,
  },
  rerun_tool_task: {
    m: 'rerunToolTask',
    a: (args) => [args[0]],
    desc: '重新执行已结束的工具任务',
    args: [{ name: 'taskId', type: 'string', required: true, desc: '任务 ID' }],
    readonly: false,
    destructive: false,
  },
  list_dir: {
    m: 'listDir',
    a: (args) => [args[0]],
    desc: '列出指定目录下的文件与子文件夹',
    args: [{ name: 'dirPath', type: 'string', required: true, desc: '目录路径' }],
    readonly: true,
    destructive: false,
  },
  ensure_ffmpeg: {
    m: 'ensureFfmpeg',
    a: () => [{ force: true }],
    desc: '检查并确保 ffmpeg/ffprobe 依赖可用',
    args: [],
    readonly: true,
    destructive: false,
  },
  canvas_preview_frame: {
    m: 'canvasPreviewFrame',
    a: (args) => [args[0]],
    desc: '画布合成单帧实时预览渲染',
    args: [{ name: 'params', type: 'object', required: true, desc: '预览参数（背景、源视频、滤镜等）' }],
    readonly: false,
    destructive: false,
  },
  canvas_list_backgrounds: {
    m: 'canvasListBackgrounds',
    a: (args) => [args[0]],
    desc: '获取画布合成可选的背景图片/视频列表',
    args: [{ name: 'dirPath', type: 'string', required: false, desc: '指定背景搜索目录' }],
    readonly: true,
    destructive: false,
  },
  canvas_list_sources: {
    m: 'canvasListSources',
    a: (args) => [args[0], args[1]],
    desc: '扫描并列出待合成为画布的主视频源',
    args: [
      { name: 'dirPath', type: 'string', required: true, desc: '主视频目录' },
      { name: 'options', type: 'object', required: false, desc: '扫描选项' },
    ],
    readonly: true,
    destructive: false,
  },
  canvas_preset_list: {
    m: 'canvasPresetList',
    a: () => [],
    desc: '获取画布合成预设方案列表',
    args: [],
    readonly: true,
    destructive: false,
  },
  canvas_preset_save: {
    m: 'canvasPresetSave',
    a: (args) => [args[0], args[1]],
    desc: '保存画布合成预设方案',
    args: [
      { name: 'name', type: 'string', required: true, desc: '预设名称' },
      { name: 'preset', type: 'object', required: true, desc: '预设参数详情' },
    ],
    readonly: false,
    destructive: false,
  },
  canvas_preset_delete: {
    m: 'canvasPresetDelete',
    a: (args) => [args[0]],
    desc: '删除画布合成预设方案',
    args: [{ name: 'name', type: 'string', required: true, desc: '预设名称' }],
    readonly: false,
    destructive: true,
  },
  list_mask_projects: {
    m: 'listMaskProjects',
    a: () => [],
    desc: '列出水印处理模块的项目列表',
    args: [],
    readonly: true,
    destructive: false,
  },
  list_mask_videos: {
    m: 'listMaskVideos',
    a: (args) => [args[0]],
    desc: '列出水印项目的视频素材文件',
    args: [{ name: 'project', type: 'string', required: true, desc: '项目名称' }],
    readonly: true,
    destructive: false,
  },
  list_mask_masks: {
    m: 'listMaskMasks',
    a: (args) => [args[0]],
    desc: '列出水印项目的可选遮罩与水印文件',
    args: [{ name: 'project', type: 'string', required: true, desc: '项目名称' }],
    readonly: true,
    destructive: false,
  },
  scan_mask_raw_dirs: {
    m: 'scanMaskRawDirs',
    a: (args) => [args[0]],
    desc: '扫描水印原素材目录',
    args: [{ name: 'dirPath', type: 'string', required: true, desc: '扫描目录' }],
    readonly: true,
    destructive: false,
  },
  scan_mask_theme_sig: {
    m: 'maskThemeSig',
    a: (args) => [args[0]],
    desc: '扫描水印主题指纹签名',
    args: [{ name: 'project', type: 'string', required: true, desc: '项目名称' }],
    readonly: true,
    destructive: false,
  },
  list_mask_logs: {
    m: 'listMaskLogs',
    a: (args) => [args[0]],
    desc: '列出水印处理日志文件',
    args: [{ name: 'project', type: 'string', required: true, desc: '项目名称' }],
    readonly: true,
    destructive: false,
  },
  get_mask_session: {
    m: 'getMaskSession',
    a: (args) => [args[0]],
    desc: '获取水印模块当前会话记忆状态',
    args: [{ name: 'project', type: 'string', required: false, desc: '项目名称' }],
    readonly: true,
    destructive: false,
  },
  save_mask_session: {
    m: 'saveMaskSession',
    a: (args) => [args[0], args[1]],
    desc: '保存水印模块会话状态',
    args: [
      { name: 'project', type: 'string', required: true, desc: '项目名称' },
      { name: 'session', type: 'object', required: true, desc: '会话状态数据' },
    ],
    readonly: false,
    destructive: false,
  },
  clear_mask_session: {
    m: 'clearMaskSession',
    a: (args) => [args[0]],
    desc: '清空水印模块会话状态',
    args: [{ name: 'project', type: 'string', required: false, desc: '项目名称' }],
    readonly: false,
    destructive: true,
  },
  get_mask_default_dir: {
    m: 'getMaskDefaultDir',
    a: (args) => [args[0]],
    desc: '获取水印模块默认工作目录',
    args: [{ name: 'project', type: 'string', required: false, desc: '项目名称' }],
    readonly: true,
    destructive: false,
  },
  set_mask_default_dir: {
    m: 'setMaskDefaultDir',
    a: (args) => [args[0], args[1]],
    desc: '设置水印模块默认工作目录',
    args: [
      { name: 'project', type: 'string', required: true, desc: '项目名称' },
      { name: 'dirPath', type: 'string', required: true, desc: '工作目录路径' },
    ],
    readonly: false,
    destructive: false,
  },
  delete_mask_videos: {
    m: 'deleteMaskVideos',
    a: (args) => [args[0]],
    desc: '批量删除水印视频素材（移入回收站）',
    args: [{ name: 'paths', type: 'array', required: true, desc: '文件路径列表' }],
    readonly: false,
    destructive: true,
  },
  move_mask_out: {
    m: 'moveMaskOut',
    a: (args) => [args[0], args[1], args[2]],
    desc: '移动水印产物至指定文件夹',
    args: [
      { name: 'paths', type: 'array', required: true, desc: '产物路径列表' },
      { name: 'targetDir', type: 'string', required: true, desc: '目标文件夹' },
      { name: 'options', type: 'object', required: false, desc: '移动选项' },
    ],
    readonly: false,
    destructive: false,
  },
  relocate_mask_out: {
    m: 'relocateMaskOut',
    a: (args) => [args[0], args[1], args[2]],
    desc: '重定位水印产物输出路径',
    args: [
      { name: 'project', type: 'string', required: true, desc: '项目名称' },
      { name: 'oldDir', type: 'string', required: true, desc: '原目录' },
      { name: 'newDir', type: 'string', required: true, desc: '新目录' },
    ],
    readonly: false,
    destructive: false,
  },
  delete_mask_log: {
    m: 'deleteMaskLog',
    a: (args) => [args[0], args[1]],
    desc: '删除水印处理日志记录',
    args: [
      { name: 'project', type: 'string', required: true, desc: '项目名称' },
      { name: 'logName', type: 'string', required: true, desc: '日志文件名' },
    ],
    readonly: false,
    destructive: true,
  },
  delete_secondary_products: {
    m: 'deleteSecondaryProducts',
    a: (args) => [args[0], args[1]],
    desc: '删除视频次级衍生副产物（移入回收站）',
    args: [
      { name: 'project', type: 'string', required: true, desc: '项目名称' },
      { name: 'paths', type: 'array', required: true, desc: '副产物路径列表' },
    ],
    readonly: false,
    destructive: true,
  },
  clean_duplicate_star: {
    m: 'cleanDuplicateStar',
    a: (args) => [!!args[0]],
    desc: '清理成片目录中带星号的重复片段副本',
    args: [{ name: 'dryRun', type: 'boolean', required: false, desc: '是否仅扫描不删除' }],
    readonly: false,
    destructive: true,
  },
  get_root: {
    m: 'getRoot',
    a: () => [],
    desc: '获取当前素材根目录绝对路径',
    args: [],
    readonly: true,
    destructive: false,
  },
  check_env: {
    m: 'checkEnvAsync',
    a: () => [],
    desc: '异步检查系统依赖环境（Node/FFmpeg/显卡/磁盘空间等）',
    args: [],
    readonly: true,
    destructive: false,
  },
  cancel_precheck: {
    m: 'cancelPrecheck',
    a: () => [],
    desc: '取消正在执行的预检测流程',
    args: [],
    readonly: false,
    destructive: false,
  },
  clean_video_cache: {
    m: 'cleanVideoCache',
    a: () => [],
    desc: '清理视频缩略图与元数据缓存',
    args: [],
    readonly: false,
    destructive: true,
  },
  cache_info: {
    m: 'cacheInfo',
    a: () => [],
    desc: '获取 SQLite 缓存库与磁盘占用概要信息',
    args: [],
    readonly: true,
    destructive: false,
  },
  cache_stats: {
    m: 'cacheStats',
    a: () => [],
    desc: '获取缓存命中率与分表性能统计数据',
    args: [],
    readonly: true,
    destructive: false,
  },
  clean_caches: {
    m: 'cleanCaches',
    a: () => [],
    desc: '清理全部过期或孤立的缓存条目',
    args: [],
    readonly: false,
    destructive: true,
  },
};

function buildManifest(api, extraRoutes) {
  const map = new Map();
  const registerGroup = (kind, specs, defaultHttp = true) => {
    for (const [channel, spec] of Object.entries(specs || {})) {
      const isHttp = spec.http !== undefined ? !!spec.http : defaultHttp;
      map.set(channel, {
        channel,
        kind: spec.kind || kind,
        desc: spec.desc || '',
        args: Array.isArray(spec.args) ? spec.args : (spec.args === null ? null : []),
        readonly: spec.readonly === true,
        destructive: spec.destructive === true,
        http: isHttp,
      });
    }
  };

  registerGroup('system', SYSTEM_ROUTES_SPEC, true);
  registerGroup('backend', PURE_BACKEND_ROUTES, true);
  registerGroup('dialog', DIALOG_ROUTES_SPEC, true);
  registerGroup('shell', SHELL_ROUTES_SPEC, true);
  registerGroup('progress', PROGRESS_ROUTES_SPEC, true);
  registerGroup('unsupported', UNSUPPORTED_ROUTES_SPEC, true);
  registerGroup('custom', EXTRA_ROUTES_SPEC, true);
  registerGroup('ipc', IPC_ROUTES_SPEC, false);

  if (extraRoutes && typeof extraRoutes === 'object') {
    for (const [k, v] of Object.entries(extraRoutes)) {
      if (!map.has(k)) {
        map.set(k, {
          channel: k,
          kind: (v && v.kind) || 'custom',
          desc: (v && v.desc) || '扩展自定义接口',
          args: (v && v.args) || null,
          readonly: !!(v && v.readonly),
          destructive: !!(v && v.destructive),
          http: (v && v.http !== undefined) ? !!v.http : true,
        });
      }
    }
  }

  const manifest = [...map.values()].sort((a, b) => (a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0));
  return {
    count: manifest.length,
    manifest,
  };
}


function createRouteResolver(api, extraRoutes, opts = {}) {
  const actualPort = opts.httpPort || 9527;
  const runLog = opts.runLog || null;
  const broadcastAll = opts.broadcastAll || (() => {});
  const showOpen = opts.showOpen || (() => Promise.resolve({ canceled: true, filePaths: [] }));
  const showSave = opts.showSave || (() => Promise.resolve({ canceled: true, filePath: '' }));
  const getMainWin = opts.getMainWin || (() => null);
  const getSettingsWin = opts.getSettingsWin || (() => null);

  const systemRoutes = {
    api_manifest: () => buildManifest(api, extraRoutes),
    api_health: () => ({
      version: APP_VERSION,
      pid: process.pid,
      cwd: process.cwd(),
      root: (api && typeof api.getRoot === 'function') ? (api.getRoot() || '') : '',
      running_tasks: (api && api.tasks) ? [...api.tasks.values()].filter((t) => t && t.status === 'running').length : 0,
      http_port: actualPort,
      uptime_sec: Math.floor(process.uptime()),
      started_at: new Date(Date.now() - Math.floor(process.uptime() * 1000)).toISOString(),
    }),
  };

  const dialogRoutes = {
    choose_mask_file: async (args) => ({ ok: false }),
    pick_directory: async (args) => '',
    pick_save_file: async (args) => '',
    choose_workdir: async () => ({ ok: false, canceled: true }),
    pick_watermark: async (args) => '',
    pick_image: async (args) => '',
    pick_exclude: async () => [],
    pick_paths: async () => [],
    pick_paths_files: async () => [],
    pick_paths_dirs: async () => [],
    resolve_shortcut: async (args) => (api && api.resolveShortcut ? api.resolveShortcut(args[0]) : null),
    mask_add_source: async (args) => (api && api.maskAddSource ? api.maskAddSource(args[0], args[1]) : null),
    pick_single_folder: async () => '',
  };

  const shellRoutes = {
    open_external: async (args) => ({ ok: true }),
    open_replica_output: async (args) => (api && api.taskReplicaOutputDir ? api.taskReplicaOutputDir(args[0]) : { ok: true }),
    task_replica_outdir: (args) => (api && api.taskReplicaOutputDir ? api.taskReplicaOutputDir(args[0]) : { ok: true }),
    open_path: async (args) => ({ ok: true }),
    open_parent: async (args) => ({ ok: true }),
    open_folder_select: async (args) => ({ ok: true }),
    open_project_dir: async (args) => ({ ok: true }),
    external_edit: async (args) => ({ ok: true }),
  };

  const progressRoutes = {
    reset_precheck: (args) => (api && api.resetPrecheck ? api.resetPrecheck(() => {}) : null),
    refresh_precache: (args) => (api && api.refreshPrecache ? api.refreshPrecache(() => {}) : null),
    locate_task: (args) => (api && api.taskLocate ? api.taskLocate(args[0]) : null),
  };

  const unsupportedRoutes = {
    capabilities: () => ({}),
    window_caps: () => ({ minimizable: false, maximizable: false, closable: false }),
    window_minimize: () => ({ ok: true }),
    window_toggle_maximize: () => ({ ok: true }),
    window_close: () => ({ ok: true }),
    window_max_changed_listen: () => ({ ok: true }),
    tray_menu_click: () => ({ ok: false, error: '浏览器侧不支持' }),
    choose_close_behavior: () => ({ ok: false, error: '浏览器侧不支持' }),
    confirm_quit: () => ({ ok: false, error: '浏览器侧不支持' }),
    force_close_settings: () => ({ ok: true }),
    open_task_window: () => ({ ok: false, error: 'browser_redirect', url: '/task' }),
    open_tool_window: () => ({ ok: false, error: 'browser_redirect', url: '/tool' }),
    open_settings_window: () => ({ ok: false, error: 'browser_redirect', url: '/settings' }),
    start_update: () => ({ ok: false, error: '请在应用本体中完成更新' }),
    apply_update: () => ({ ok: false, error: '请在应用本体中完成更新' }),
  };

  const defaultExtraRoutes = {
    get_runlog: (args) => ({ ok: true }),
    get_app_info: async () => ({ ok: true }),
    get_api_index: () => ({ ok: true }),
    get_settings: () => ({ ok: true }),
    save_settings: (args) => ({ ok: true }),
  };

  return function resolveRoute(channel) {
    if (systemRoutes[channel]) return systemRoutes[channel];
    if (PURE_BACKEND_ROUTES[channel]) {
      const r = PURE_BACKEND_ROUTES[channel];
      return (args) => (api && typeof api[r.m] === 'function' ? api[r.m].apply(api, r.a(args || [])) : Promise.resolve({ ok: true }));
    }
    if (dialogRoutes[channel]) return dialogRoutes[channel];
    if (shellRoutes[channel]) return shellRoutes[channel];
    if (progressRoutes[channel]) return progressRoutes[channel];
    if (unsupportedRoutes[channel]) return unsupportedRoutes[channel];
    if (extraRoutes && extraRoutes[channel]) {
      const target = extraRoutes[channel];
      return typeof target === 'function' ? target : (target && target.handler);
    }
    if (defaultExtraRoutes[channel]) return defaultExtraRoutes[channel];
    return null;
  };
}

function startHttpServer(opts) {
  const api = opts.api;
  const getMainWin = opts.getMainWin || (() => null);
  const getSettingsWin = opts.getSettingsWin || (() => null);
  const extraRoutes = opts.extraRoutes || {};
  const httpPort = opts.httpPort || 9527;
  // 广播函数：由 main.js 注入，同时推 webContents.send 和 SSE
  const broadcast = opts.broadcast || (function () {});
  // 固定 token：main.js 注入（config.http_token，首次启动生成后持久化，此后长期复用）；未注入（如独立测试）时才临时随机生成。
  const httpToken = (typeof opts.httpToken === 'string' && opts.httpToken) || crypto.randomBytes(16).toString('hex');
  // 运行日志：main.js 注入；浏览器端的写操作也要留痕（IPC 包装只覆盖 Electron 侧）
  const runLog = opts.runLog || null;
  const notFound = (res) => { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not Found'); };
  const sseClients = new Set();

  // SSE 广播：遍历所有连接的 SSE 客户端推送事件
  function sseBroadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data === undefined ? null : data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch (e) {}
    }
  }
  // 统一广播：同时推 Electron 窗口和 SSE 客户端
  function broadcastAll(event, data) {
    try { broadcast(event, data); } catch (e) {}
    sseBroadcast(event, data);
  }

  // dialog/shell 类路由（浏览器侧后端代劳）
  //
  // ★ 浏览器侧的对话框**不挂本体窗口**：用户焦点在浏览器，挂到本体窗口会让对话框被压到后面
        //   （看起来像操作未生效）；不传 parent 时 Electron 弹出独立对话框，正常显示到前台。
  //   桌面端不受影响 —— 那边走 IPC，父窗口就是发起操作的那个窗口。
  const dialogRoutes = {
    choose_mask_file: async (args) => {
      const prev = args[0] || (api.getRoot() || '');
      const r = await showOpen({ title: '选择水印文件', defaultPath: prev, properties: ['openFile'], filters: [{ name: '视频水印', extensions: ['mov', 'mp4'] }] });
      if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false };
      return { ok: true, path: r.filePaths[0] };
    },
    pick_directory: async (args) => {
      const win = getMainWin() || getSettingsWin();
      const result = await showOpen({ title: args[0] || '选择目录', defaultPath: args[1] || api.getRoot() || '', properties: ['openDirectory'] });
      return result.canceled || !result.filePaths || result.filePaths.length === 0 ? '' : result.filePaths[0];
    },
    pick_save_file: async (args) => {
      const win = getMainWin() || getSettingsWin();
      const opts = {
        title: args[0] || '保存到',
        defaultPath: args[1] || 'VideoLab.zip',
        filters: [{ name: '压缩包', extensions: ['zip'] }]
      };
      const result = await showSave(opts);
      return result.canceled || !result.filePath ? '' : result.filePath;
    },
    choose_workdir: async () => {
      const result = await showOpen({ title: '选择工作路径', defaultPath: api.getRoot(), properties: ['openDirectory'] });
      if (result.canceled || !result.filePaths || result.filePaths.length === 0) return { ok: false, canceled: true };
      const dir = result.filePaths[0];
      return { ok: true, root: dir, projects: await api.listProjectsAsync() };
    },
    pick_watermark: async (args) => {
      const defaultPath = String(args[0] || '').trim();
      const result = await showOpen({ title: '选择水印 PNG', defaultPath, properties: ['openFile'], filters: [{ name: 'PNG 图片', extensions: ['png'] }] });
      return result.canceled || !result.filePaths || result.filePaths.length === 0 ? '' : result.filePaths[0];
    },
    pick_image: async (args) => {
      const defaultPath = String(args[0] || '').trim() || api.getRoot();
      const result = await showOpen({ title: '选择要叠加的图片', defaultPath, properties: ['openFile'], filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }] });
      return result.canceled || !result.filePaths || result.filePaths.length === 0 ? '' : result.filePaths[0];
    },
    pick_exclude: async () => {
      const result = await showOpen({ title: '选择要排除的路径（文件夹或视频文件）', defaultPath: api.getRoot(), properties: ['openFile', 'openDirectory', 'multiSelections'] });
      return result.canceled || !result.filePaths || result.filePaths.length === 0 ? [] : result.filePaths;
    },
    pick_paths: async () => {
      const result = await showOpen({ title: '选择要添加的文件夹', defaultPath: api.getRoot(), properties: ['openDirectory', 'multiSelections'] });
      return result.canceled || !result.filePaths || result.filePaths.length === 0 ? [] : result.filePaths;
    },
    pick_paths_files: async () => {
      const result = await showOpen({ title: '选择视频文件（支持 mp4/mov/avi/mkv 等 / .lnk 快捷方式）', defaultPath: api.getRoot(), properties: ['openFile', 'multiSelections'], filters: [{ name: '视频文件', extensions: ['mp4', 'mov', 'avi', 'mkv', 'm4v', 'webm', 'flv', 'lnk'] }] });
      return result.canceled || !result.filePaths || result.filePaths.length === 0 ? [] : result.filePaths;
    },
    pick_paths_dirs: async () => {
      const result = await showOpen({ title: '选择文件夹（将递归扫描其中视频）', defaultPath: api.getRoot(), properties: ['openDirectory', 'multiSelections'] });
      return result.canceled || !result.filePaths || result.filePaths.length === 0 ? [] : result.filePaths;
    },
    resolve_shortcut: async (args) => api.resolveShortcut(args[0]),
    mask_add_source: async (args) => api.maskAddSource(args[0], args[1]),
    pick_single_folder: async () => {
      const result = await showOpen({ title: '选择要修改为的文件夹', defaultPath: api.getRoot(), properties: ['openDirectory'] });
      return result.canceled || !result.filePaths || result.filePaths.length === 0 ? '' : result.filePaths[0];
    },
  };

  const shellRoutes = {
    open_external: async (args) => {
      const url = args[0];
      if (typeof url === 'string' && /^https?:\/\//.test(url)) {
        const err = await shell.openExternal(url);
        return err ? { ok: false, error: err } : { ok: true };
      }
      return { ok: false, error: '无效链接' };
    },
    open_replica_output: async (args) => {
      const r = api.taskReplicaOutputDir(args[0]);
      if (!r.ok) return r;
      return openDirForeground(r.dir);
    },
    task_replica_outdir: (args) => api.taskReplicaOutputDir(args[0]),
    open_path: async (args) => {
      const p = args[0];
      const target = path.resolve(p);
      if (!fs.existsSync(target)) return { ok: false, error: '路径不存在' };
      // 目录走前台方式（与本体一致）；文件保持 shell.openPath 打开关联程序
      if (fs.statSync(target).isDirectory()) return openDirForeground(target);
      const err = await shell.openPath(target);
      return err ? { ok: false, error: err } : { ok: true };
    },
    open_parent: async (args) => {
      const p = args[0];
      const target = path.dirname(path.resolve(p));
      if (fs.existsSync(target)) return openDirForeground(target);
      return { ok: false, error: '路径不存在' };
    },
    open_folder_select: async (args) => {
      const p = String(args[0] || '').replace(/^"|"$/g, '');
      const target = path.resolve(p);
      if (!fs.existsSync(target)) return { ok: false, error: '路径不存在' };
      // 同 IPC 端：目录 → 打开该目录；文件 → 打开所在文件夹并选中该文件
      try {
        if (fs.statSync(target).isDirectory()) return openDirForeground(target);
      } catch (e) { /* stat 失败按文件处理 */ }
      shell.showItemInFolder(target);
      raiseExplorerWindow(path.basename(path.dirname(target)));
      return { ok: true };
    },
    open_project_dir: async (args) => {
      const project = args[0];
      const root = api.getRoot();
      const target = path.resolve(root || '', String(project || ''));
      if (fs.existsSync(target)) return openDirForeground(target);
      return { ok: false, error: '项目目录不存在' };
    },
    external_edit: async (args) => {
      const p = args[0];
      const target = path.resolve(p);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        const err = await shell.openPath(target);
        return err ? { ok: false, error: err } : { ok: true };
      }
      return { ok: false, error: '文件不存在' };
    },
  };

  // 推进度类路由（通过 broadcastAll 推送事件）
  const progressRoutes = {
    reset_precheck: (args) => api.resetPrecheck((s) => { broadcastAll('reset_progress', s); }),
    refresh_precache: (args) => api.refreshPrecache((s) => { broadcastAll('reset_progress', s); }),
    locate_task: (args) => {
      const taskId = args[0];
      const target = args[1];
      const info = api.taskLocate(taskId);
      if (!info || !info.ok) return info;
      const payload = Object.assign({}, info, { target: target === 'log' ? 'log' : 'config', taskId });
      broadcastAll('locate_request', payload);
      return info;
    },
  };

  // 浏览器侧的系统对话框一律**不挂父窗口**：独立对话框。
  // ⚠ 隐藏窗口（静默常驻在托盘）作父会让系统模态对话框卡住主进程，HTTP 请求全部超时。
  // ⚠ 也不能为了靠前就把本体窗口 show 出来，那等于凭空多一个窗口。
  //
  // 独立对话框在浏览器发起时会被系统放到后台（只在任务栏闪烁）。弹窗后用一次性隐藏进程
  // 按标题定位该对话框，借 AttachThreadInput 拿到前台权限再 SetForegroundWindow 前置。
  // ⚠ 直接 SetForegroundWindow 会被前台锁拒绝（本进程没有可见窗口），必须先附着输入线程。
  const RAISE_DIALOG_PS = [
    'Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes',
    "Add-Type -MemberDefinition @'",
    '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
    '[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
    '[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);',
    '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
    '[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);',
    '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);',
    '[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);',
    "'@ -Name R -Namespace W",
    '$r = [System.Windows.Automation.AutomationElement]::RootElement',
    '$c = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, "#32770")',
    '$t = $env:VL_DLG_TITLE',
    '$h = [IntPtr]::Zero',
    'for ($i = 0; $i -lt 40; $i++) {',
    '  Start-Sleep -Milliseconds 100',
    '  foreach ($d in @($r.FindAll([System.Windows.Automation.TreeScope]::Children, $c))) {',
    '    if ((-not $t) -or ($d.Current.Name -eq $t)) { $h = [IntPtr]$d.Current.NativeWindowHandle; break }',
    '  }',
    '  if ($h -ne [IntPtr]::Zero) { break }',
    '}',
    'if ($h -ne [IntPtr]::Zero) {',
    '  $fg = [W.R]::GetForegroundWindow()',
    '  $p = 0',
    '  $tid = [W.R]::GetWindowThreadProcessId($fg, [ref]$p)',
    '  $my = [W.R]::GetCurrentThreadId()',
    '  [W.R]::AttachThreadInput($my, $tid, $true) | Out-Null',
    '  [W.R]::ShowWindow($h, 9) | Out-Null',
    '  [W.R]::BringWindowToTop($h) | Out-Null',
    '  $ok = [W.R]::SetForegroundWindow($h)',
    '  [W.R]::AttachThreadInput($my, $tid, $false) | Out-Null',
    // 置顶：前台锁可能拒绝 SetForegroundWindow，置顶不依赖前台权限，保证对话框在最上层可见
    '  [W.R]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x0003) | Out-Null',
    '  try { [IO.File]::AppendAllText((Join-Path $env:TEMP "vl-raise.log"), ("h=" + $h + " ok=" + $ok + " at=" + (Get-Date -Format "HH:mm:ss.fff") + "`r`n")) } catch { }',
    '} else {',
    '  try { [IO.File]::AppendAllText((Join-Path $env:TEMP "vl-raise.log"), ("no-dialog at=" + (Get-Date -Format "HH:mm:ss.fff") + "`r`n")) } catch { }',
    '}'
  ].join('\r\n');
  const RAISE_SCRIPT_PATH = path.join(require('os').tmpdir(), 'vl-raise-dialog.ps1');
  const RAISE_NODE_LOG = path.join(require('os').tmpdir(), 'vl-raise-node.log');
  function raiseDialog(title) {
    try {
      // 落成脚本文件再执行：-EncodedCommand 传长脚本时静默失效，且出错时无从排查
      fs.writeFileSync(RAISE_SCRIPT_PATH, '\ufeff' + RAISE_DIALOG_PS, 'utf8');
      const cp = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', RAISE_SCRIPT_PATH], {
        windowsHide: true, stdio: 'ignore',
        env: Object.assign({}, process.env, { VL_DLG_TITLE: String(title || '') })
      });
      cp.on('error', (e) => { try { fs.appendFileSync(RAISE_NODE_LOG, 'ERR ' + String(e && e.message || e) + '\n'); } catch (x) {} });
      cp.unref();
    } catch (e) {
      try { fs.appendFileSync(RAISE_NODE_LOG, 'THROW ' + String(e && e.message || e) + '\n'); } catch (x) {}
    }
  }
  // 在途对话框复用：浏览器侧连点会连发请求，每次各弹一个会堆成一排窗口；
  // 这里让重复请求共享同一个结果（第一个选择对全部生效）。
  let inflightOpen = null;
  let inflightSave = null;
  function showOpen(opts) {
    if (inflightOpen) return inflightOpen;
    const p = dialog.showOpenDialog(opts).finally(() => { inflightOpen = null; });
    inflightOpen = p;
    raiseDialog(opts && opts.title);
    return p;
  }
  function showSave(opts) {
    if (inflightSave) return inflightSave;
    const p = dialog.showSaveDialog(opts).finally(() => { inflightSave = null; });
    inflightSave = p;
    raiseDialog(opts && opts.title);
    return p;
  }

  // 宿主能力：从 frontend/capabilities.json 派生**浏览器端**取值。
  // 与 main.js 读同一份清单（那边按 electron 标记），三方（清单 / preload / 本通道）由此不会漂移。
  const hostRoutes = (() => {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(FRONTEND_DIR, 'capabilities.json'), 'utf8'));
      const defs = raw.capabilities || {};
      const out = {};
      for (const k of Object.keys(defs)) out[k] = !!(defs[k] && defs[k].browser);
      return out;
    } catch (e) { return {}; }
  })();

  // 浏览器侧降级路由：返回不支持
  const unsupportedRoutes = {
    capabilities: () => hostRoutes,
    window_caps: () => ({ minimizable: false, maximizable: false, closable: false }),
    window_minimize: () => ({ ok: true }),
    window_toggle_maximize: () => ({ ok: true }),
    window_close: () => ({ ok: true }),
    window_max_changed_listen: () => ({ ok: true }),
    tray_menu_click: () => ({ ok: false, error: '浏览器侧不支持' }),
    choose_close_behavior: () => ({ ok: false, error: '浏览器侧不支持' }),
    confirm_quit: () => ({ ok: false, error: '浏览器侧不支持' }),
    force_close_settings: () => ({ ok: true }),
    open_task_window: () => { return { ok: false, error: 'browser_redirect', url: '/task' }; },
    open_tool_window: () => { return { ok: false, error: 'browser_redirect', url: '/tool' }; },
    open_settings_window: () => { return { ok: false, error: 'browser_redirect', url: '/settings' }; },
    start_update: () => ({ ok: false, error: '请在应用本体中完成更新' }),
    apply_update: () => ({ ok: false, error: '请在应用本体中完成更新' }),
  };

  // 合并所有路由
  const systemRoutes = {
    api_manifest: () => buildManifest(api, extraRoutes),
    api_health: () => ({
      version: APP_VERSION,
      pid: process.pid,
      cwd: process.cwd(),
      root: (api && typeof api.getRoot === 'function') ? (api.getRoot() || '') : '',
      running_tasks: (api && api.tasks) ? [...api.tasks.values()].filter((t) => t && t.status === 'running').length : 0,
      http_port: actualPort,
      uptime_sec: Math.floor(process.uptime()),
      started_at: new Date(Date.now() - Math.floor(process.uptime() * 1000)).toISOString(),
    }),
  };

  const defaultExtraRoutes = {
    get_runlog: (args) => {
      try {
        const rl = runLog || require(path.join(__dirname, 'engines', 'base', 'runlog.js'));
        const o = (args && args[0]) || {};
        if (o.list) return { ok: true, dir: rl.getDir(), files: rl.listDays() };
        return rl.readDay(o.date, o);
      } catch (e) { return { ok: false, error: String(e) }; }
    },
    get_app_info: async () => ({
      ok: true,
      app: 'Video Lab',
      version: APP_VERSION,
      cwd: process.cwd(),
      root: api && typeof api.getRoot === 'function' ? (api.getRoot() || '') : '',
    }),
    get_api_index: () => ({
      ok: true,
      count: channelIndex().length,
      channels: channelIndex(),
      notes: 'POST /api/<channel>',
    }),
    get_settings: () => ({ ok: true }),
    save_settings: (args) => ({ ok: true }),
  };

  function resolveRoute(channel) {
    if (systemRoutes[channel]) return systemRoutes[channel];
    if (PURE_BACKEND_ROUTES[channel]) {
      const r = PURE_BACKEND_ROUTES[channel];
      return (args) => (api && typeof api[r.m] === 'function' ? api[r.m].apply(api, r.a(args || [])) : Promise.resolve({ ok: true }));
    }
    if (dialogRoutes[channel]) return dialogRoutes[channel];
    if (shellRoutes[channel]) return shellRoutes[channel];
    if (progressRoutes[channel]) return progressRoutes[channel];
    if (unsupportedRoutes[channel]) return unsupportedRoutes[channel];
    if (extraRoutes && extraRoutes[channel]) {
      const target = extraRoutes[channel];
      return typeof target === 'function' ? target : (target && target.handler);
    }
    if (defaultExtraRoutes[channel]) return defaultExtraRoutes[channel];
    return null;
  }

  // 可用通道清单：**由各路由表自动生成**（零维护成本）—— 新增通道只需加到某张表里，list_tools/get_api_index 自动可见。
  function channelIndex() {
    const rows = [];
    const push = (kind, table) => Object.keys(table || {}).forEach((name) => rows.push({ name, kind }));
    push('system', systemRoutes);
    push('backend', PURE_BACKEND_ROUTES);
    push('dialog', dialogRoutes);
    push('shell', shellRoutes);
    push('progress', progressRoutes);
    push('unsupported', unsupportedRoutes);
    push('custom', extraRoutes);
    return rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  // token 校验
  function checkToken(req) {
    const url = new URL(req.url, 'http://localhost');
    const qToken = url.searchParams.get('token');
    if (qToken && qToken === httpToken) return true;
    const hToken = req.headers['x-token'];
    if (hToken && hToken === httpToken) return true;
    return false;
  }

  // MIME 类型（含皮肤素材 .webp、字体与音视频，浏览器端加载图片/字体不得回退 octet-stream）
  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.eot': 'application/vnd.ms-fontobject',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.m4a': 'audio/mp4',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.txt': 'text/plain; charset=utf-8',
    '.log': 'text/plain; charset=utf-8',
    '.xml': 'application/xml',
  };

  function serveStatic(req, res, filePath) {
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); res.end('Not Found'); return; }
      const ext = path.extname(filePath).toLowerCase();
      // HTML 内的 JS/CSS 引用统一加 ?v=<版本指纹>：每次启动版本变化 → 资源 URL 变化 → 浏览器必然重拉（仅改 HTML，不动 CSS 内 url()）。
      if (ext === '.html') {
        data = Buffer.from(data.toString('utf8').replace(/(\b(?:src|href)=")([^"?]+\.(?:js|css))(")/g, '$1$2?v=' + FRONTEND_VER + '$3'));
      }
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
      res.end(data);
    });
  }

  function handleApi(req, res, body) {
    let args;
    try { args = body ? JSON.parse(body) : []; } catch (e) { args = []; }
    if (!Array.isArray(args)) args = [args];
    // 从 URL 路径提取 channel：/api/<channel>
    const m = req.url.match(/^\/api\/([a-z_]+)/);
    const channel = m ? m[1] : '';
    const handler = resolveRoute(channel);
    if (!handler) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: '未知接口: ' + channel }));
      return;
    }
    const t0 = Date.now();
    Promise.resolve().then(() => handler(args)).then((result) => {
      if (runLog) runLog.chEvent('http', channel, args, result, Date.now() - t0);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: result === undefined ? null : result }));
    }).catch((err) => {
      if (runLog) runLog.err('http.' + channel, err, { args: runLog.briefArgs(args, 400) });
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: String(err && err.message || err) }));
    });
  }

  function handleSSE(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.write(': connected\n\n');
    sseClients.add(res);
    req.on('close', () => { sseClients.delete(res); });
  }

  // PWA manifest：优先读应用根目录的静态 manifest.json（前端 <link rel="manifest"> 引同一份）
  const manifestPath = path.join(__dirname, 'frontend', 'manifest.json');
  const manifest = fs.existsSync(manifestPath)
    ? fs.readFileSync(manifestPath, 'utf8')
    : JSON.stringify({
    name: 'Video Lab',
    short_name: 'Video Lab',
    description: 'Video Lab — 批量成片项目管理',
    start_url: './',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#6a6fff',
    icons: [
      { src: '/icon/app-icon.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon/app-icon.png', sizes: '512x512', type: 'image/png' },
    ],
  });

  // 最小 service worker（仅满足 PWA 安装条件，不缓存）
  const SW_JS = `self.addEventListener('install', e => self.skipWaiting());\nself.addEventListener('activate', e => self.clients.claim());\nself.addEventListener('fetch', e => {});`;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    // 静态资源（无需 token）
    if (pathname === '/' || pathname === '/index.html') {
      serveStatic(req, res, path.join(FRONTEND_DIR, 'index.html'));
      return;
    }
    if (pathname === '/task' || pathname === '/task.html') {
      serveStatic(req, res, path.join(FRONTEND_DIR, 'task.html'));
      return;
    }
    if (pathname === '/settings' || pathname === '/settings.html') {
      serveStatic(req, res, path.join(FRONTEND_DIR, 'settings.html'));
      return;
    }
    if (pathname === '/tool' || pathname === '/tool.html') {
      serveStatic(req, res, path.join(FRONTEND_DIR, 'tool.html'));
      return;
    }
    if (pathname === '/guide' || pathname === '/guide.html') {
      serveStatic(req, res, path.join(FRONTEND_DIR, 'guide.html'));
      return;
    }
    if (pathname === '/uninstall' || pathname === '/uninstall.html') {
      serveStatic(req, res, path.join(FRONTEND_DIR, 'uninstall.html'));
      return;
      }
    if (pathname === '/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(manifest);
      return;
    }
    if (pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(SW_JS);
      return;
    }
    if (pathname.startsWith('/frontend/')) {
      const rel = pathname.slice('/frontend/'.length).replace(/\.\.\//g, '');
      serveStatic(req, res, path.join(FRONTEND_DIR, rel));
      return;
    }
    if (pathname.startsWith('/icon/')) {
      const rel = pathname.slice('/icon/'.length).replace(/\.\.\//g, '');
      serveStatic(req, res, path.join(ICON_DIR, rel));
      return;
    }
    // HTML/CSS/JS 相对路径兜底：HTML 引用「styles.css / skins/white_blue.css / icons.js /
    // app.js / txapi.js」等相对路径（与 Electron file: 协议下 HTML 位于 frontend/ 目录一致），
    // 以及 CSS 内 url() 相对资源（assets/...、skins/assets/...），统一按 frontend/ 根解析。
    {
      const rel = pathname.replace(/^\/+/, '').replace(/\.\.\//g, '');
      const fp = path.join(FRONTEND_DIR, rel);
      if (rel && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
        serveStatic(req, res, fp);
        return;
      }
    }

    // SSE 端点（需 token）
    if (pathname === '/events') {
      if (!checkToken(req)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      handleSSE(req, res);
      return;
    }

    // API 端点（需 token）
    if (pathname.startsWith('/api/')) {
      if (!checkToken(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: '无效 token' }));
        return;
      }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', c => { body += c; if (body.length > 10 * 1024 * 1024) req.destroy(); });
        req.on('end', () => handleApi(req, res, body));
        req.on('error', () => { res.writeHead(400); res.end('Bad Request'); });
      } else {
        // GET 请求也支持（无 body 时 args 为空数组）
        handleApi(req, res, '');
      }
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  let started = false;
  let actualPort = httpPort;
  return new Promise((resolve) => {
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && !started) {
        // 端口被占用，尝试 +1 重试最多 10 次
        server.close();
        let tryPort = httpPort + 1;
        let attempts = 0;
        function tryNext() {
          if (attempts >= 10) {
            resolve({ ok: false, error: '端口 ' + httpPort + '-'+(httpPort+10)+' 均被占用', broadcastAll });
            return;
          }
          const tmp = http.createServer();
          tmp.on('error', () => { attempts++; tryPort++; tmp.close(); tryNext(); });
          tmp.listen(tryPort, '127.0.0.1', () => { tmp.close(); actualPort = tryPort; doListen(); });
        }
        tryNext();
      } else {
        resolve({ ok: false, error: String(err.message || err), broadcastAll });
      }
    });
    function doListen() {
      server.listen(actualPort, '127.0.0.1', () => {
        started = true;
        resolve({
          ok: true,
          port: actualPort,
          token: httpToken,
          url: 'http://localhost:' + actualPort + '/?token=' + httpToken,
          broadcastAll,
          channelIndex,
          resolveRoute,
          manifest: () => buildManifest(api, extraRoutes),
          close: () => { try { server.close(); } catch (e) {} },
        });
      });
    }
    doListen();
  });
}

module.exports = {
  startHttpServer,
  buildManifest,
  PURE_BACKEND_ROUTES,
  SYSTEM_ROUTES_SPEC,
  DIALOG_ROUTES_SPEC,
  SHELL_ROUTES_SPEC,
  PROGRESS_ROUTES_SPEC,
  UNSUPPORTED_ROUTES_SPEC,
  EXTRA_ROUTES_SPEC,
  IPC_ROUTES_SPEC,
  createRouteResolver,
};
