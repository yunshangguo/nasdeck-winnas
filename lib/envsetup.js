'use strict';
/* ==================================================================
 * envsetup.js — 容器工作台的「WSL / Docker 环境检测 + 安装」
 *
 * 设计原则：
 *  1. 检测全部真实探活（wsl.exe / PowerShell / TCP 2375 / docker.exe），
 *     读不到就如实返回 N/A，绝不编造。
 *  2. 安装复用 WslDockerManager 项目里经过验证的提权脚本，不依赖它的服务进程；
 *     脚本路径默认按「同目录兄弟项目」推导，可用环境变量覆盖。
 *  3. 安装是长耗时系统级操作：提权后后台跑，前端轮询日志，不阻塞 HTTP 请求。
 *  4. 本模块零第三方依赖，与 NasDeck 后端风格一致。
 * ================================================================== */
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const WSL_EXE = (() => {
  const sr = process.env.SystemRoot || 'C:\\Windows';
  for (const p of [path.join(sr, 'System32', 'wsl.exe'), path.join(sr, 'Sysnative', 'wsl.exe')]) {
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  return 'wsl.exe';
})();

function run(cmd, args, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    try {
      cp.execFile(cmd, args, {
        timeout: opts.timeout || 15000, windowsHide: true,
        maxBuffer: 8 * 1024 * 1024, cwd: opts.cwd || undefined
      }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          out: decode((stdout || '').toString ? stdout.toString('utf8') : String(stdout || '')),
          errOut: decode((stderr || '').toString ? stderr.toString('utf8') : String(stderr || '')),
          error: err ? String(err.message || err) : null
        });
      });
    } catch (e) { resolve({ ok: false, out: '', errOut: '', error: e.message }); }
  });
}
function decode(s) {
  // wsl.exe 经管道输出可能是 UTF-16LE；按字节特征判定后重解一次。
  try {
    if (!s) return '';
    const b = Buffer.from(s, 'utf8');
    if (b.length >= 4) {
      let oddZero = 0, pairs = 0;
      for (let i = 0; i + 1 < Math.min(b.length, 400); i += 2) { pairs++; if (b[i + 1] === 0) oddZero++; }
      if (pairs && oddZero / pairs >= 0.6) return b.toString('utf16le').replace(/\0+$/, '');
    }
  } catch (e) {}
  return String(s).replace(/\0/g, '');
}
const ps = (expr, timeout) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', expr], { timeout: timeout || 15000 });

function tcpUp(host, port, ms) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: host, port: port });
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { sock.destroy(); } catch (e) {} resolve(v); };
    sock.setTimeout(ms || 1200);
    sock.on('connect', () => finish(true));
    sock.on('error', () => finish(false));
    sock.on('timeout', () => finish(false));
  });
}

// ---- 安装脚本定位 ----
function detectScript() {
  const env = process.env.NASDECK_SETUP_SCRIPT;
  const candidates = [];
  if (env) candidates.push(env);
  // 兄弟项目：lib/ -> 项目根 -> 上一级（项目父目录）\WslDockerManager\01-WslDockerManager\install
  const projectRoot = path.resolve(__dirname, '..');
  const parent = path.resolve(projectRoot, '..');
  candidates.push(
    path.join(parent, 'WslDockerManager', '01-WslDockerManager', 'install', 'setup-prereqs.ps1'),
    path.join(parent, 'WslDockerManager', 'install', 'setup-prereqs.ps1'),
    path.join(projectRoot, 'WslDockerManager', '01-WslDockerManager', 'install', 'setup-prereqs.ps1'),
    path.join(process.env.USERPROFILE || '', 'WslDockerManager', 'install', 'setup-prereqs.ps1')
  );
  for (const f of candidates) { try { if (f && fs.existsSync(f)) return f; } catch (e) {} }
  return env || candidates[1];
}

// ---- 检测 ----
let cache = { at: 0, data: null };
async function detect(force) {
  if (!force && cache.data && Date.now() - cache.at < 5000) return cache.data;
  const t0 = Date.now();

  // WSL：优先 --version（现代），失败用 -l -v 兜底
  const ver = await run(WSL_EXE, ['--version'], { timeout: 12000 });
  const list = await run(WSL_EXE, ['-l', '-v'], { timeout: 12000 });
  const hasVersion = /WSL\s+version/i.test(ver.out) || /\d+\.\d+/.test(ver.out);
  const listText = (list.out || '') + (list.errOut || '');
  const hasDistroLine = /(debian|ubuntu|kali|alpine|opensuse|fedora|arch|wsl)/i.test(listText);
  // 区分「真没装」与「被沙箱/权限拦住」：后者标 unknown，不谎报 missing。
  const blocked = /permission denied|access is denied|拒绝访问|sandbox|safe_delete|blocked|EPERM/i.test((ver.error || '') + (ver.errOut || '') + (list.error || '') + (list.errOut || ''));
  const missingCmd = /not recognized|ENOENT|command not found|不是内部或外部命令/i.test((ver.error || '') + (ver.errOut || ''));
  let wslInstalled = hasVersion || hasDistroLine;
  let wslStatus = wslInstalled ? 'ok' : (blocked ? 'unknown' : (missingCmd ? 'missing' : 'unknown'));
  const distros = [];
  if (hasDistroLine) {
    for (const line of listText.split(/\r?\n/)) {
      const m = line.match(/^\s*\*?\s*([A-Za-z0-9_.\- ]+?)\s{2,}(\d+)?\s+(Running|Stopped|运行|停止)?/i);
      if (m && m[1].trim()) distros.push({ name: m[1].trim(), version: m[2] || '', state: m[3] || '' });
    }
  }

  // Docker Engine：2375 TCP
  const engineUp = await tcpUp('127.0.0.1', 2375, 1200);
  let version = '';
  let containers = null;
  if (engineUp) {
    try {
      const http = require('http');
      const getJson = (p) => new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port: 2375, path: p, timeout: 2500 }, (res) => {
          let s = ''; res.on('data', (d) => s += d); res.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { resolve(null); } });
        });
        req.on('error', () => resolve(null)); req.on('timeout', () => { try { req.destroy(); } catch (e) {} resolve(null); });
      });
      const v = await getJson('/version');
      version = (v && (v.Version || v.ApiVersion)) || '';
      const cs = await getJson('/containers/json?all=1');
      if (Array.isArray(cs)) containers = cs.length;
    } catch (e) {}
  }

  // Windows 侧 docker CLI
  let cli = '';
  const cliProbe = await run('docker.exe', ['--version'], { timeout: 8000 });
  if (cliProbe.ok && /docker version/i.test(cliProbe.out)) cli = cliProbe.out.trim();

  // 虚拟化
  let virtualization = null;
  try {
    const hv = await ps('(Get-CimInstance Win32_ComputerSystem).HypervisorPresent', 12000);
    virtualization = /true/i.test(hv.out) ? 'on' : (/false/i.test(hv.out) ? 'off' : 'unknown');
  } catch (e) { virtualization = 'unknown'; }

  const checks = [
    { key: 'virtualization', label: 'CPU 虚拟化', ok: virtualization === 'on', status: virtualization === 'on' ? 'ok' : (virtualization === 'off' ? 'missing' : 'unknown'), detail: virtualization === 'on' ? '已开启' : (virtualization === 'off' ? 'BIOS 中未开启' : 'N/A') },
    { key: 'wsl', label: 'WSL 运行时', ok: !!wslInstalled, status: wslStatus, detail: (ver.out || ver.errOut || list.out || list.errOut || ver.error || '').split(/\r?\n/).filter(Boolean).slice(0, 2).join(' / ') || 'N/A' },
    { key: 'distro', label: 'WSL 发行版', ok: distros.length > 0, status: distros.length ? 'ok' : 'missing', detail: distros.length ? distros.map(d => d.name + (d.state ? '(' + d.state + ')' : '')).join(', ') : '未检测到发行版' },
    { key: 'engine', label: 'Docker 引擎 (2375)', ok: !!engineUp, status: engineUp ? 'ok' : 'missing', detail: engineUp ? ('在线' + (version ? ' · ' + version : '')) : '127.0.0.1:2375 无监听' },
    { key: 'cli', label: 'Windows docker.exe', ok: !!cli, status: cli ? 'ok' : 'missing', detail: cli || '未检测到（可选）' }
  ];

  const data = {
    ok: true,
    at: Date.now(), elapsedMs: Date.now() - t0,
    wsl: { installed: !!wslInstalled, status: wslStatus, version: (ver.out || '').split(/\r?\n/).filter(Boolean)[0] || '', distros: distros, detail: wslInstalled ? '已安装' : (wslStatus === 'unknown' ? '无法确认（可能被安全策略拦截）' : '未安装') },
    docker: { engineUp: !!engineUp, version: version, containers: containers, cli: cli, endpoint: '127.0.0.1:2375', detail: engineUp ? '引擎在线' : '引擎未运行' },
    virtualization: virtualization,
    checks: checks,
    missing: checks.filter(x => x.status === 'missing').length,
    ready: !!(wslInstalled && engineUp),
    installer: { available: fs.existsSync(detectScript()), path: detectScript() }
  };
  cache = { at: Date.now(), data };
  return data;
}

// ---- 安装调度（后台任务 + 日志轮询） ----
const LOG = path.join(os.tmpdir(), 'nasdeck-env-setup.log');
const state = { running: false, scope: '', started: 0, finished: 0, status: 'idle', message: '' };

function appendLog(line) {
  try { fs.appendFileSync(LOG, String(line).replace(/\r?\n/g, ' ') + '\n', 'utf8'); } catch (e) {}
}
function readLog(offset) {
  try {
    const buf = fs.readFileSync(LOG);
    const start = Math.max(0, Number(offset) || 0);
    return { offset: buf.length, text: buf.slice(start).toString('utf8') };
  } catch (e) { return { offset: 0, text: '' }; }
}

function status(since) {
  const l = readLog(since);
  return Object.assign({}, state, { log: l.text, offset: l.offset, logPath: LOG });
}

// 生成只装 WSL 的精简提权脚本（不动 Docker，最快路径）
function writeWslOnlyScript() {
  const dir = path.join(__dirname, '..', 'data', 'tmp');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  const file = path.join(dir, 'nasdeck-install-wsl.ps1');
  const script = [
    '#Requires -RunAsAdministrator',
    '$ErrorActionPreference = "Continue"',
    'Write-Output "==> 1/3 启用 WSL 相关 Windows 功能"',
    'foreach ($f in @("Microsoft-Windows-Subsystem-Linux","VirtualMachinePlatform")) {',
    '  try { $s = (Get-WindowsOptionalFeature -Online -FeatureName $f).State; if ($s -ne "Enabled") { Enable-WindowsOptionalFeature -Online -FeatureName $f -NoRestart | Out-Null; Write-Output "已启用 $f" } else { Write-Output "$f 已启用" } } catch { Write-Output "WARN $f : $($_.Exception.Message)" }',
    '}',
    'Write-Output "==> 2/3 安装 / 更新 WSL 运行时"',
    'try { wsl --install --no-launch 2>&1 | Out-Host } catch { Write-Output "WARN install: $($_.Exception.Message)" }',
    'try { wsl --update 2>&1 | Out-Host } catch { Write-Output "WARN update: $($_.Exception.Message)" }',
    'Write-Output "==> 3/3 安装 Debian 发行版"',
    'try { wsl --install -d Debian --no-launch 2>&1 | Out-Host } catch { Write-Output "WARN distro: $($_.Exception.Message)" }',
    'Write-Output "##DONE WSL 安装/更新完成。如提示需重启，请重启电脑后再使用。"'
  ].join('\r\n');
  fs.writeFileSync(file, script, 'utf8');
  return file;
}

function start(scope) {
  if (state.running) return { ok: false, error: '已有安装任务在进行中', status: status(0) };
  scope = (scope === 'wsl' || scope === 'docker') ? scope : 'all';
  let script;
  if (scope === 'wsl') {
    script = writeWslOnlyScript();
  } else {
    script = detectScript();
    if (!fs.existsSync(script)) return { ok: false, error: '未找到安装脚本 ' + script + '（可设置 NASDECK_SETUP_SCRIPT 指向 setup-prereqs.ps1）' };
  }
  state.running = true; state.scope = scope; state.started = Date.now(); state.finished = 0;
  state.status = 'running'; state.message = '正在请求管理员权限并启动安装…';
  appendLog('\n===== ' + new Date().toISOString() + ' scope=' + scope + ' =====');
  appendLog('安装脚本：' + script);

  const args = '-NoProfile -ExecutionPolicy Bypass -File "' + script + '"';
  const isAdmin = (() => {
    try {
      const r = cp.execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '[bool](([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))'],
        { timeout: 10000, windowsHide: true });
      return /true/i.test(r.toString());
    } catch (e) { return false; }
  })();

  if (isAdmin) {
    appendLog('当前已具备管理员权限，直接运行安装脚本。');
    const child = cp.spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
      { windowsHide: true, detached: true, stdio: 'ignore' });
    child.on('error', (e) => { appendLog('##ERROR 启动失败：' + e.message); state.status = 'error'; state.running = false; state.finished = Date.now(); });
    child.unref();
  } else {
    appendLog('当前非管理员：将弹出 UAC 提权窗口，请在弹窗中点击「是」。');
    const cmd = 'Start-Process -FilePath powershell.exe -ArgumentList ' + JSON.stringify(args) + ' -Verb RunAs';
    cp.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 20000 }, (err) => {
      if (err) { appendLog('##ERROR 提权失败或已取消：' + err.message); state.status = 'error'; state.message = '提权失败或已取消'; state.running = false; state.finished = Date.now(); }
      else appendLog('提权成功，安装向导已在独立窗口运行。');
    });
  }

  // 轮询日志判定完成（脚本以 ##DONE / ##REBOOT / ##ERROR 收尾）
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
    const txt = (() => { try { return fs.readFileSync(LOG, 'utf8').slice(-4000); } catch (e) { return ''; } })();
    if (/##ERROR/.test(txt)) { state.status = 'error'; state.message = '安装失败，请查看日志'; }
    if (/##DONE|##REBOOT/.test(txt)) {
      state.status = /##REBOOT/.test(txt) ? 'reboot' : 'done';
      state.message = /##REBOOT/.test(txt) ? '安装完成，需要重启电脑' : '安装完成';
    }
    if (state.status !== 'running' || ticks > 2700) {
      if (ticks > 2700 && state.status === 'running') { state.status = 'timeout'; state.message = '安装超时（45 分钟）'; }
      state.running = false; state.finished = Date.now();
      clearInterval(timer);
      cache = { at: 0, data: null };
    }
  }, 1000);
  if (timer.unref) timer.unref();
  return { ok: true, scope: scope, message: state.message, status: status(0) };
}

function invalidate() { cache = { at: 0, data: null }; }

module.exports = { detect, start, status, invalidate, detectScript, LOG };
