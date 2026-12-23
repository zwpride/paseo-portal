import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocketServer } from "ws";

// ============================================================================
// 1. :18081 — LLM 推理流式游乐场 (SSE + TTFT/TPS + DevTools Console/Network demo)
// ============================================================================
const LLM_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>LLM 推理流式游乐场</title>
<style>
  :root { --bg:#0b1020; --card:#12192d; --card2:#192340; --border:#27345a; --fg:#e8eeff; --muted:#91a0c7; --accent:#5b8cff; --ok:#34d399; --warn:#fbbf24; --err:#fb7185; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:system-ui,-apple-system,"Segoe UI",sans-serif; background:radial-gradient(circle at top right,#1a2650,#0b1020 55%); color:var(--fg); min-height:100vh; padding:20px; }
  .wrap { max-width:980px; margin:0 auto; display:grid; gap:14px; }
  header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; }
  h1 { font-size:20px; margin:0; }
  .sub { color:var(--muted); font-size:12px; margin-top:4px; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:10px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:14px; }
  .kpi-lbl { color:var(--muted); font-size:11px; }
  .kpi-val { font-size:24px; font-weight:700; font-family:ui-monospace,monospace; margin-top:4px; }
  .presets { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:10px; }
  button { background:var(--card2); color:var(--fg); border:1px solid var(--border); border-radius:8px; padding:7px 12px; font-size:12px; font-weight:600; cursor:pointer; }
  button:hover { border-color:var(--accent); }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button.warn { border-color:var(--warn); color:var(--warn); }
  button.err { border-color:var(--err); color:var(--err); }
  textarea { width:100%; min-height:68px; border-radius:8px; border:1px solid var(--border); background:#0d1426; color:var(--fg); padding:10px; font-size:13px; resize:vertical; }
  .row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-top:10px; }
  .output { background:#080d1a; border:1px solid var(--border); border-radius:10px; padding:14px; min-height:150px; white-space:pre-wrap; line-height:1.65; font-size:13.5px; }
  .cursor { display:inline-block; width:8px; height:15px; background:var(--accent); vertical-align:text-bottom; animation:blink 0.9s infinite; margin-left:2px; }
  @keyframes blink { 0%,49% { opacity:1; } 50%,100% { opacity:0; } }
  .probs { display:grid; gap:6px; margin-top:8px; }
  .prob-row { display:grid; grid-template-columns:120px 1fr 56px; gap:8px; align-items:center; font-size:12px; font-family:ui-monospace,monospace; }
  .bar-bg { height:10px; background:#0d1426; border-radius:99px; overflow:hidden; }
  .bar-fill { height:100%; background:linear-gradient(90deg,#5b8cff,#34d399); border-radius:99px; transition:width .2s; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>LLM 推理流式游乐场</h1>
      <div class="sub">实时 SSE Token 流 · TTFT / TPS 仪表 · 调试台 Console / 500 模拟</div>
    </div>
    <span id="state" style="font-size:12px;color:var(--ok);font-weight:600;">● 就绪</span>
  </header>

  <section class="kpis">
    <div class="card"><div class="kpi-lbl">首字延迟 (TTFT)</div><div id="ttft" class="kpi-val">-</div></div>
    <div class="card"><div class="kpi-lbl">输出速度 (Tokens/s)</div><div id="tps" class="kpi-val">-</div></div>
    <div class="card"><div class="kpi-lbl">已接收 Tokens</div><div id="count" class="kpi-val">0</div></div>
    <div class="card"><div class="kpi-lbl">总耗时</div><div id="elapsed" class="kpi-val">-</div></div>
  </section>

  <section class="card">
    <div class="presets">
      <button type="button" data-p="请用三句话总结 Paseo Portal 单端增强预览的核心优势">示例 1：架构总结</button>
      <button type="button" data-p="帮我分析实验 run_042 loss 尖峰的可能原因与排查步骤">示例 2：Loss 诊断</button>
      <button type="button" data-p="解释 Transformer FlashAttention 为什么更省显存">示例 3：算子原理</button>
    </div>
    <textarea id="prompt">请用三句话总结 Paseo Portal 单端增强预览的核心优势</textarea>
    <div class="row">
      <button id="btn-run" class="primary" type="button">▶ 开始流式推理 (SSE)</button>
      <button id="btn-stop" type="button">■ 停止</button>
      <button id="btn-warn" class="warn" type="button">触发 Console 告警</button>
      <button id="btn-err" class="err" type="button">模拟 API 500 报错</button>
    </div>
  </section>

  <section class="card">
    <div class="kpi-lbl" style="margin-bottom:8px;">实时流式输出</div>
    <div id="output" class="output">点击「开始流式推理」查看 SSE 逐 Token 打字机效果。</div>
  </section>

  <section class="card">
    <div class="kpi-lbl">当前 Token Top-4 候选概率分布</div>
    <div id="probs" class="probs"></div>
  </section>
</div>
<script>
(() => {
  const promptEl = document.getElementById("prompt");
  const outputEl = document.getElementById("output");
  const probsEl = document.getElementById("probs");
  const stateEl = document.getElementById("state");
  const ttftEl = document.getElementById("ttft");
  const tpsEl = document.getElementById("tps");
  const countEl = document.getElementById("count");
  const elapsedEl = document.getElementById("elapsed");
  let es = null;

  function renderProbs(items) {
    probsEl.innerHTML = items.map(it =>
      '<div class="prob-row"><span>' + it.token + '</span><div class="bar-bg"><div class="bar-fill" style="width:' + Math.round(it.prob * 100) + '%"></div></div><span>' + (it.prob * 100).toFixed(1) + '%</span></div>'
    ).join("");
  }

  function stop() {
    if (es) { es.close(); es = null; }
    stateEl.textContent = "● 就绪";
    stateEl.style.color = "#34d399";
    const cur = outputEl.querySelector(".cursor");
    if (cur) cur.remove();
  }

  document.querySelectorAll("[data-p]").forEach(btn => {
    btn.addEventListener("click", () => { promptEl.value = btn.dataset.p; });
  });
  document.getElementById("btn-stop").addEventListener("click", stop);
  document.getElementById("btn-warn").addEventListener("click", () => {
    console.warn("[LLM Playground] 模拟告警：KV Cache 使用率达到 87%，建议开启滑动窗口。");
  });
  document.getElementById("btn-err").addEventListener("click", async () => {
    try {
      const r = await fetch("./api/simulate-error");
      console.error("[LLM Playground] 请求返回异常 HTTP " + r.status);
    } catch (err) {
      console.error("[LLM Playground] 网络错误:", err.message);
    }
  });
  document.getElementById("btn-run").addEventListener("click", () => {
    stop();
    outputEl.textContent = "";
    const cursor = document.createElement("span");
    cursor.className = "cursor";
    outputEl.appendChild(cursor);
    const t0 = performance.now();
    let firstAt = null;
    let tokens = 0;
    stateEl.textContent = "● 流式生成中 (SSE)…";
    stateEl.style.color = "#5b8cff";
    console.info("[LLM Playground] 启动 SSE 流:", promptEl.value.slice(0, 40));

    es = new EventSource("./api/stream?prompt=" + encodeURIComponent(promptEl.value));
    es.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.done) {
        stop();
        console.info("[LLM Playground] 生成完成，tokens=" + tokens);
        return;
      }
      const now = performance.now();
      if (firstAt === null) {
        firstAt = now;
        ttftEl.textContent = Math.round(firstAt - t0) + "ms";
      }
      tokens += 1;
      countEl.textContent = String(tokens);
      const sec = Math.max(0.05, (now - t0) / 1000);
      tpsEl.textContent = (tokens / sec).toFixed(1);
      elapsedEl.textContent = sec.toFixed(2) + "s";
      cursor.insertAdjacentText("beforebegin", msg.token);
      if (Array.isArray(msg.topProbs)) renderProbs(msg.topProbs);
    };
    es.onerror = () => {
      stop();
      console.warn("[LLM Playground] SSE 连接已关闭");
    };
  });
})();
</script>
</body>
</html>`;

// ============================================================================
// 2. :18082 — 粒子引力场 · 60FPS 交互沙盒 (Canvas physics)
// ============================================================================
const PARTICLES_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>粒子引力场 · 60FPS 交互沙盒</title>
<style>
  * { box-sizing:border-box; }
  body { margin:0; background:#05070f; color:#e5ecff; font-family:system-ui,-apple-system,sans-serif; overflow:hidden; height:100vh; display:flex; flex-direction:column; }
  .hud { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; padding:10px 14px; background:rgba(10,14,28,0.88); border-bottom:1px solid #1e2948; z-index:2; }
  .title { font-size:14px; font-weight:700; display:flex; align-items:center; gap:8px; }
  .controls { display:flex; flex-wrap:wrap; align-items:center; gap:10px; font-size:12px; color:#9db0e0; }
  label { display:flex; align-items:center; gap:5px; }
  input[type=range] { width:78px; accent-color:#38bdf8; }
  button { background:#16203d; color:#e5ecff; border:1px solid #2b3b68; border-radius:6px; padding:4px 9px; font-size:11px; font-weight:600; cursor:pointer; }
  button.active { border-color:#38bdf8; background:#0c4a6e; }
  #fps { font-family:ui-monospace,monospace; color:#34d399; font-weight:700; }
  canvas { flex:1; display:block; width:100%; height:100%; cursor:crosshair; }
</style>
</head>
<body>
<div class="hud">
  <div class="title">粒子引力场 · 60FPS 交互沙盒 <span id="fps">-- FPS</span></div>
  <div class="controls">
    <label>数量 <input id="cnt" type="range" min="120" max="900" value="420"></label>
    <label>引力 <input id="grav" type="range" min="-15" max="25" value="12"></label>
    <label>拖尾 <input id="trail" type="range" min="5" max="45" value="16"></label>
    <button type="button" data-theme="cyan" class="active">赛博青</button>
    <button type="button" data-theme="violet">极光紫</button>
    <button type="button" data-theme="gold">熔岩金</button>
    <button type="button" id="shock">冲击波</button>
  </div>
</div>
<canvas id="c"></canvas>
<script>
(() => {
  const c = document.getElementById("c");
  const ctx = c.getContext("2d");
  const fpsEl = document.getElementById("fps");
  const cntEl = document.getElementById("cnt");
  const gravEl = document.getElementById("grav");
  const trailEl = document.getElementById("trail");
  const PALETTES = {
    cyan: ["#38bdf8", "#22d3ee", "#818cf8", "#34d399"],
    violet: ["#c084fc", "#e879f9", "#818cf8", "#f472b6"],
    gold: ["#fbbf24", "#fb923c", "#f43f5e", "#fde047"],
  };
  let palette = PALETTES.cyan;
  let w = 0, h = 0;
  let particles = [];
  const pointer = { x: 0, y: 0, active: false };

  function resize() {
    w = c.width = window.innerWidth;
    h = c.height = Math.max(100, window.innerHeight - 50);
    if (!pointer.active) { pointer.x = w / 2; pointer.y = h / 2; }
  }
  function spawn(n) {
    particles = Array.from({ length: n }, (_, i) => {
      const ang = Math.random() * Math.PI * 2;
      const r = 40 + Math.random() * Math.min(w, h) * 0.35;
      return {
        x: w / 2 + Math.cos(ang) * r,
        y: h / 2 + Math.sin(ang) * r,
        vx: -Math.sin(ang) * (1.2 + Math.random()),
        vy: Math.cos(ang) * (1.2 + Math.random()),
        size: 1.3 + Math.random() * 2.1,
        color: palette[i % palette.length],
      };
    });
  }
  function shockwave(ox, oy) {
    for (const p of particles) {
      const dx = p.x - ox, dy = p.y - oy;
      const d = Math.hypot(dx, dy) + 1;
      const force = Math.min(18, 420 / d);
      p.vx += (dx / d) * force;
      p.vy += (dy / d) * force;
    }
  }

  window.addEventListener("resize", resize);
  c.addEventListener("mousemove", e => {
    const rect = c.getBoundingClientRect();
    pointer.x = e.clientX - rect.left;
    pointer.y = e.clientY - rect.top;
    pointer.active = true;
  });
  c.addEventListener("mouseleave", () => { pointer.active = false; });
  c.addEventListener("click", e => {
    const rect = c.getBoundingClientRect();
    shockwave(e.clientX - rect.left, e.clientY - rect.top);
  });
  cntEl.addEventListener("input", () => spawn(Number(cntEl.value)));
  document.getElementById("shock").addEventListener("click", () => shockwave(w / 2, h / 2));
  document.querySelectorAll("[data-theme]").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-theme]").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      palette = PALETTES[btn.dataset.theme] || PALETTES.cyan;
      particles.forEach((p, i) => { p.color = palette[i % palette.length]; });
    });
  });

  resize();
  spawn(Number(cntEl.value));

  let frames = 0, lastFps = performance.now();
  function tick() {
    const alpha = Math.max(0.05, Math.min(0.45, Number(trailEl.value) / 100));
    ctx.fillStyle = "rgba(5,7,15," + alpha + ")";
    ctx.fillRect(0, 0, w, h);
    const g = Number(gravEl.value) * 0.08;
    const tx = pointer.active ? pointer.x : w / 2;
    const ty = pointer.active ? pointer.y : h / 2;
    for (const p of particles) {
      const dx = tx - p.x, dy = ty - p.y;
      const distSq = dx * dx + dy * dy + 120;
      const dist = Math.sqrt(distSq);
      const ax = (dx / dist) * (g * 60 / Math.max(40, dist));
      const ay = (dy / dist) * (g * 60 / Math.max(40, dist));
      // Subtle tangential swirl
      p.vx = (p.vx + ax - (dy / dist) * 0.03) * 0.992;
      p.vy = (p.vy + ay + (dx / dist) * 0.03) * 0.992;
      p.x += p.vx;
      p.y += p.vy;
      if (p.x < 0 || p.x > w) p.vx *= -0.9;
      if (p.y < 0 || p.y > h) p.vy *= -0.9;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
    frames += 1;
    const now = performance.now();
    if (now - lastFps >= 500) {
      fpsEl.textContent = Math.round((frames * 1000) / (now - lastFps)) + " FPS";
      frames = 0;
      lastFps = now;
    }
    requestAnimationFrame(tick);
  }
  tick();
})();
</script>
</body>
</html>`;

// ============================================================================
// 3. :18083 — API 测速与响应式看板 (WS RTT oscilloscope + Echo + multi-page nav)
// ============================================================================
const BENCH_COMMON_CSS = `
  :root { --bg:#0d1117; --card:#161b22; --border:#30363d; --fg:#f0f6fc; --muted:#8b949e; --accent:#58a6ff; --ok:#3fb950; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font-family:system-ui,-apple-system,sans-serif; padding:18px; }
  .wrap { max-width:1020px; margin:0 auto; display:grid; gap:14px; }
  nav { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; border-bottom:1px solid var(--border); padding-bottom:12px; }
  .links { display:flex; gap:8px; }
  a.navlink { color:var(--muted); text-decoration:none; padding:5px 10px; border-radius:6px; border:1px solid var(--border); font-size:12px; font-weight:600; }
  a.navlink.active, a.navlink:hover { color:var(--fg); border-color:var(--accent); }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:12px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px; }
  h1 { font-size:18px; margin:0; }
  h2 { font-size:14px; margin:0 0 10px; }
  .big { font-size:26px; font-weight:700; font-family:ui-monospace,monospace; color:var(--ok); }
  .muted { color:var(--muted); font-size:12px; }
  canvas { width:100%; height:130px; display:block; background:#090d13; border:1px solid var(--border); border-radius:8px; }
  .row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-top:8px; }
  input { flex:1; min-width:120px; background:#090d13; color:var(--fg); border:1px solid var(--border); border-radius:6px; padding:7px 10px; font-size:12px; }
  button { background:#21262d; color:var(--fg); border:1px solid var(--border); border-radius:6px; padding:7px 12px; font-size:12px; font-weight:600; cursor:pointer; }
  button.primary { background:#1f6feb; border-color:#1f6feb; color:#fff; }
  pre { background:#090d13; border:1px solid var(--border); border-radius:8px; padding:10px; font-size:11.5px; overflow:auto; max-height:180px; margin:8px 0 0; }
`;

const BENCH_HOME_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>API 测速与响应式看板</title>
<style>${BENCH_COMMON_CSS}</style>
</head>
<body>
<div class="wrap">
  <nav>
    <div>
      <h1>API 测速与响应式看板</h1>
      <div class="muted">WebSocket RTT 示波器 · GET/POST 实测 · 相对路径多页跳转</div>
    </div>
    <div class="links">
      <a class="navlink active" href="./">概览测速</a>
      <a class="navlink" href="./topology">链路拓扑</a>
    </div>
  </nav>

  <section class="grid">
    <div class="card">
      <div class="muted">WebSocket 状态</div>
      <div id="ws-status" class="big" style="color:var(--muted);">连接中…</div>
      <div class="muted" id="ws-rtt">最近 RTT: - ms</div>
    </div>
    <div class="card">
      <div class="muted">视口尺寸 (测试 自适应/1280/390)</div>
      <div id="vp-size" class="big" style="color:var(--accent);">-</div>
      <div class="muted" id="vp-mode">-</div>
    </div>
  </section>

  <section class="card">
    <h2>WebSocket RTT 示波器 (每 800ms Ping)</h2>
    <canvas id="spark" width="960" height="130"></canvas>
    <div class="row">
      <button id="btn-ping" class="primary" type="button">立即 Ping</button>
      <button id="btn-metrics" type="button">GET /api/metrics</button>
    </div>
  </section>

  <section class="card">
    <h2>POST /api/echo 调试器</h2>
    <div class="row">
      <input id="echo-input" value='{"hello":"paseo-portal","ts":1}' />
      <button id="btn-echo" class="primary" type="button">发送 POST</button>
    </div>
    <pre id="echo-out">等待请求…</pre>
  </section>
</div>
<script>
(() => {
  const wsStatus = document.getElementById("ws-status");
  const wsRtt = document.getElementById("ws-rtt");
  const vpSize = document.getElementById("vp-size");
  const vpMode = document.getElementById("vp-mode");
  const echoOut = document.getElementById("echo-out");
  const canvas = document.getElementById("spark");
  const ctx = canvas.getContext("2d");
  const samples = [];

  function updateViewport() {
    vpSize.textContent = window.innerWidth + " × " + window.innerHeight;
    vpMode.textContent = window.innerWidth <= 480 ? "移动端布局" : window.innerWidth <= 960 ? "分屏/平板布局" : "宽屏桌面布局";
  }
  window.addEventListener("resize", updateViewport);
  updateViewport();

  function draw() {
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (samples.length < 2) return;
    const maxV = Math.max(10, ...samples) * 1.2;
    ctx.strokeStyle = "#30363d";
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    ctx.strokeStyle = "#3fb950";
    ctx.lineWidth = 2;
    ctx.beginPath();
    samples.forEach((v, idx) => {
      const x = (idx / Math.max(1, samples.length - 1)) * (w - 20) + 10;
      const y = h - 14 - (v / maxV) * (h - 28);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  const proto = location.protocol === "https:" ? "wss://" : "ws://";
  const ws = new WebSocket(proto + location.host + "/ws");
  let pingTimer = null;
  function sendPing() {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "ping", sentAt: performance.now() }));
    }
  }
  ws.onopen = () => {
    wsStatus.textContent = "已连接";
    wsStatus.style.color = "#3fb950";
    sendPing();
    pingTimer = setInterval(sendPing, 800);
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (typeof msg.sentAt === "number") {
      const rtt = Math.max(0.1, performance.now() - msg.sentAt);
      samples.push(rtt);
      if (samples.length > 40) samples.shift();
      wsRtt.textContent = "最近 RTT: " + rtt.toFixed(1) + " ms (样本 " + samples.length + ")";
      draw();
    }
  };
  ws.onclose = () => {
    if (pingTimer) clearInterval(pingTimer);
    wsStatus.textContent = "已断开";
    wsStatus.style.color = "#f85149";
  };

  document.getElementById("btn-ping").addEventListener("click", sendPing);
  document.getElementById("btn-metrics").addEventListener("click", async () => {
    const t0 = performance.now();
    const r = await fetch("./api/metrics");
    const json = await r.json();
    echoOut.textContent = "GET /api/metrics (" + Math.round(performance.now() - t0) + "ms)\\n" + JSON.stringify(json, null, 2);
  });
  document.getElementById("btn-echo").addEventListener("click", async () => {
    const t0 = performance.now();
    const raw = document.getElementById("echo-input").value;
    const r = await fetch("./api/echo", { method: "POST", headers: { "Content-Type": "application/json" }, body: raw });
    const json = await r.json();
    echoOut.textContent = "POST /api/echo (" + Math.round(performance.now() - t0) + "ms)\\n" + JSON.stringify(json, null, 2);
  });
})();
</script>
</body>
</html>`;

const BENCH_TOPOLOGY_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>链路拓扑 · API 测速看板</title>
<style>${BENCH_COMMON_CSS}</style>
</head>
<body>
<div class="wrap">
  <nav>
    <div>
      <h1>链路拓扑与导航测试</h1>
      <div class="muted">点击上方「后退 / 前进」测试 Paseo 增强预览地址栏历史</div>
    </div>
    <div class="links">
      <a class="navlink" href="./">概览测速</a>
      <a class="navlink active" href="./topology">链路拓扑</a>
    </div>
  </nav>
  <section class="card">
    <h2>当前请求路径</h2>
    <p class="muted">该页面通过相对路径 <code>./topology</code> 提供服务，适合测试 Paseo Portal 地址栏、历史回退和跨端预览一致性。</p>
    <pre>Browser / Paseo Web
  └─▶ portal.web.open / fetch / sse / ws
        └─▶ Remote Paseo Portal Plugin
              └─▶ 127.0.0.1:18083 (this service)</pre>
  </section>
</div>
</body>
</html>`;

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function sendHtml(res: ServerResponse, html: string) {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

function startLlmServer(port: number) {
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname === "/") return sendHtml(res, LLM_HTML);
    if (u.pathname === "/api/simulate-error") {
      return sendJson(res, 500, { error: "Simulated upstream KV cache OOM (HTTP 500)" });
    }
    if (u.pathname === "/api/stream") {
      const prompt = u.searchParams.get("prompt") ?? "";
      const answer = prompt.includes("Loss")
        ? "检测到 step 4,200 附近的梯度范数突增。\n1. 建议将 learning rate warmup 延长一倍并加入 grad_clip=1.0。\n2. 检查该 batch 是否混入异常超长序列。\n3. 对比混合精度 FP16 与 BF16 的溢出计数。"
        : prompt.includes("FlashAttention")
          ? "FlashAttention 通过分块 Tiling 把 Q/K/V 放进高速 SRAM 计算。\n它避免了将 O(N²) 的完整注意力矩阵写回 HBM 显存，\n在长上下文下既能节省数倍显存，又能显著提升实际吞吐。"
          : "Paseo Portal 单端增强预览只需在远端安装一次插件：\n1. 自动发现回环端口并探测网页标题与状态码；\n2. 复用 Paseo 连接无缝代理 HTTP、SSE 与双向 WebSocket；\n3. 内置 Console/Network 调试台，一键复制诊断日志贴给 Agent。";
      const tokens = Array.from(answer.matchAll(/[\u4e00-\u9fa5]{1,2}|[A-Za-z0-9²_()=.,/]+|\s+|[^\s]/g)).map((m) => m[0]);

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": stream started\n\n");
      let i = 0;
      const timer = setInterval(() => {
        if (i >= tokens.length) {
          res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
          clearInterval(timer);
          res.end();
          return;
        }
        const tok = tokens[i++];
        const topProb = 0.62 + Math.random() * 0.3;
        const r1 = (1 - topProb) * 0.55;
        const r2 = (1 - topProb) * 0.3;
        const r3 = Math.max(0.01, 1 - topProb - r1 - r2);
        res.write(
          `data: ${JSON.stringify({
            token: tok,
            topProbs: [
              { token: tok.trim() || "␣", prob: topProb },
              { token: "模块", prob: r1 },
              { token: "连接", prob: r2 },
              { token: "系统", prob: r3 },
            ],
          })}\n\n`,
        );
      }, 65);
      req.on("close", () => clearInterval(timer));
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });
  return new Promise<typeof server>((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      console.log(`LLM Playground listening at http://127.0.0.1:${port}/`);
      resolve(server);
    });
  });
}

function startParticlesServer(port: number) {
  const server = createServer((req, res) => {
    if ((req.url ?? "/").startsWith("/")) return sendHtml(res, PARTICLES_HTML);
    res.writeHead(404);
    res.end("Not found");
  });
  return new Promise<typeof server>((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      console.log(`Particle Gravity Sandbox listening at http://127.0.0.1:${port}/`);
      resolve(server);
    });
  });
}

function startBenchServer(port: number) {
  const startedAt = Date.now();
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  wss.on("connection", (ws) => {
    ws.on("message", (raw, isBinary) => {
      if (isBinary) {
        ws.send(raw, { binary: true });
        return;
      }
      ws.send(raw.toString("utf8"), { binary: false });
    });
  });

  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname === "/") return sendHtml(res, BENCH_HOME_HTML);
    if (u.pathname === "/topology") return sendHtml(res, BENCH_TOPOLOGY_HTML);
    if (u.pathname === "/api/metrics") {
      return sendJson(res, 200, {
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        activeWsClients: wss.clients.size,
        serverTime: new Date().toISOString(),
      });
    }
    if (u.pathname === "/api/echo" && req.method === "POST") {
      void readBody(req).then((buf) => {
        let parsed: unknown = buf.toString("utf8");
        try {
          parsed = JSON.parse(buf.toString("utf8"));
        } catch {
          // Keep raw string.
        }
        sendJson(res, 200, { received: parsed, bytes: buf.byteLength, ts: Date.now() });
      });
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });

  server.on("upgrade", (req, socket, head) => {
    if ((req.url ?? "/").split("?")[0] !== "/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  return new Promise<typeof server>((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      console.log(`API Benchmark & Topology listening at http://127.0.0.1:${port}/`);
      resolve(server);
    });
  });
}

async function main() {
  const servers = await Promise.all([
    startLlmServer(Number(process.env.LLM_PORT ?? 18081)),
    startParticlesServer(Number(process.env.PARTICLES_PORT ?? 18082)),
    startBenchServer(Number(process.env.BENCH_PORT ?? 18083)),
  ]);
  const shutdown = () => {
    for (const s of servers) s.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
