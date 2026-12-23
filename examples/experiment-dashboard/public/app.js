(() => {
  const hostBadge = document.getElementById("host-badge");
  const netBadge = document.getElementById("net-badge");
  const sseBadge = document.getElementById("sse-badge");
  const wsBadge = document.getElementById("ws-badge");
  const offlineBanner = document.getElementById("offline-banner");
  const expSelect = document.getElementById("exp-select");
  const windowReadout = document.getElementById("window-readout");
  const perfReadout = document.getElementById("perf-readout");
  const filterStep = document.getElementById("filter-step");
  const filterAnomaly = document.getElementById("filter-anomaly");
  const tableCount = document.getElementById("table-count");
  const tableBody = document.getElementById("table-body");
  const eventLog = document.getElementById("event-log");
  const canvas = document.getElementById("loss-chart");
  const ctx = canvas.getContext("2d");

  let currentPoints = [];
  let viewStart = 0;
  let viewEnd = 0;
  let dragging = false;
  let dragStartX = 0;
  let dragStartView = [0, 0];
  let ws = null;

  function log(msg) {
    const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}\n`;
    eventLog.textContent = (line + eventLog.textContent).slice(0, 6000);
  }

  function setOnline(ok) {
    netBadge.textContent = ok ? "在线" : "离线";
    netBadge.className = ok ? "badge badge-ok" : "badge badge-bad";
    offlineBanner.classList.toggle("hidden", ok);
  }

  function drawChart() {
    const t0 = performance.now();
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (!currentPoints.length) return;

    const start = Math.max(0, Math.floor(viewStart));
    const end = Math.min(currentPoints.length - 1, Math.ceil(viewEnd));
    const count = Math.max(1, end - start + 1);
    const padL = 52;
    const padR = 16;
    const padT = 18;
    const padB = 26;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;

    let minY = Infinity;
    let maxY = -Infinity;
    const stride = Math.max(1, Math.floor(count / Math.max(1, plotW)));
    for (let i = start; i <= end; i += stride) {
      const p = currentPoints[i];
      if (p.loss < minY) minY = p.loss;
      if (p.valLoss < minY) minY = p.valLoss;
      if (p.loss > maxY) maxY = p.loss;
      if (p.valLoss > maxY) maxY = p.valLoss;
    }
    if (!Number.isFinite(minY) || minY === maxY) {
      minY = 0;
      maxY = 4;
    }

    ctx.strokeStyle = "#1e293b";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#94a3b8";
    ctx.font = "11px monospace";
    for (let g = 0; g <= 4; g++) {
      const y = padT + (plotH * g) / 4;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
      const val = maxY - ((maxY - minY) * g) / 4;
      ctx.fillText(val.toFixed(2), 6, y + 4);
    }

    const toX = (idx) => padL + ((idx - start) / count) * plotW;
    const toY = (v) => padT + ((maxY - v) / (maxY - minY)) * plotH;

    // Train loss
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = start; i <= end; i += stride) {
      const x = toX(i);
      const y = toY(currentPoints[i].loss);
      if (i === start) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Val loss
    ctx.strokeStyle = "#34d399";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = start; i <= end; i += stride) {
      const x = toX(i);
      const y = toY(currentPoints[i].valLoss);
      if (i === start) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    windowReadout.textContent = `步骤: ${start + 1} - ${end + 1} (stride=${stride})`;
    const elapsed = performance.now() - t0;
    perfReadout.textContent = `渲染耗时: ${elapsed.toFixed(2)} ms (纯本地)`;
  }

  function renderTable() {
    const q = filterStep.value.trim();
    const onlyAnomaly = filterAnomaly.checked;
    const matched = [];
    for (let i = 0; i < currentPoints.length; i++) {
      const p = currentPoints[i];
      if (onlyAnomaly && !p.anomaly) continue;
      if (q && !String(p.step).includes(q)) continue;
      matched.push(p);
    }
    tableCount.textContent = `${matched.length} 行（显示前 100）`;
    const rows = matched.slice(0, 100).map((p) =>
      `<tr><td>${p.step}</td><td>${p.loss.toFixed(4)}</td><td>${p.valLoss.toFixed(4)}</td><td>${p.lr}</td><td>${p.tokensPerSec}</td><td>${p.gradNorm.toFixed(3)}</td><td>${p.gpuMemMb}</td><td>${p.anomaly ? "异常" : "正常"}</td></tr>`,
    );
    tableBody.innerHTML = rows.join("");
  }

  async function loadExperiment(id) {
    try {
      const res = await fetch(`../api/experiments/${encodeURIComponent(id)}`, { cache: "no-cache" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      currentPoints = data.points;
      viewStart = 0;
      viewEnd = Math.max(0, currentPoints.length - 1);
      setOnline(true);
      drawChart();
      renderTable();
      log(`加载实验 ${id}（${currentPoints.length} 点，bestVal=${data.summary.bestValLoss}）`);
    } catch (err) {
      setOnline(false);
      log(`读取实验 ${id} 失败: ${err.message}`);
    }
  }

  async function init() {
    try {
      const res = await fetch("../api/experiments", { cache: "no-cache" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      hostBadge.textContent = `主机: ${data.hostLabel}`;
      expSelect.innerHTML = data.experiments
        .map((e) => `<option value="${e.id}">${e.name} (${e.points} pts)</option>`)
        .join("");
      setOnline(true);
      if (data.experiments.length > 0) {
        await loadExperiment(data.experiments[0].id);
      }
    } catch (err) {
      setOnline(false);
      log(`初始化失败: ${err.message}`);
    }
    startSse();
    startWs();
  }

  function startSse() {
    const es = new EventSource("../api/events");
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        sseBadge.textContent = `SSE: ${msg.seq}`;
        if (msg.type === "file_updated") {
          log(`检测到远端数据更新: ${msg.experimentId}`);
        }
      } catch {
        // Ignore malformed event.
      }
    };
    es.onerror = () => {
      sseBadge.textContent = "SSE: 重连中";
    };
  }

  function startWs() {
    const proto = location.protocol === "https:" ? "wss://" : "ws://";
    const url = `${proto}${location.host}/ws`;
    ws = new WebSocket(url, "portal-demo.v1");
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      wsBadge.textContent = `WS: 已连接 (${ws.protocol})`;
      wsBadge.className = "badge badge-ok";
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        log(`WS 文本回显: ${ev.data}`);
      } else {
        const bytes = new Uint8Array(ev.data);
        log(`WS 二进制回显: ${bytes.byteLength} bytes (首字节=${bytes[0]})`);
      }
    };
    ws.onclose = () => {
      wsBadge.textContent = "WS: 已断开";
      wsBadge.className = "badge badge-bad";
    };
  }

  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (!currentPoints.length) return;
    const span = viewEnd - viewStart;
    const factor = e.deltaY > 0 ? 1.2 : 0.8;
    const nextSpan = Math.max(20, Math.min(currentPoints.length - 1, span * factor));
    const center = (viewStart + viewEnd) / 2;
    viewStart = Math.max(0, center - nextSpan / 2);
    viewEnd = Math.min(currentPoints.length - 1, viewStart + nextSpan);
    drawChart();
  }, { passive: false });

  canvas.addEventListener("mousedown", (e) => {
    dragging = true;
    dragStartX = e.clientX;
    dragStartView = [viewStart, viewEnd];
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging || !currentPoints.length) return;
    const span = dragStartView[1] - dragStartView[0];
    const dx = ((e.clientX - dragStartX) / Math.max(1, canvas.clientWidth)) * span;
    viewStart = Math.max(0, Math.min(currentPoints.length - 1 - span, dragStartView[0] - dx));
    viewEnd = viewStart + span;
    drawChart();
  });
  window.addEventListener("mouseup", () => { dragging = false; });

  expSelect.addEventListener("change", () => loadExperiment(expSelect.value));
  document.getElementById("btn-refresh").addEventListener("click", () => loadExperiment(expSelect.value));
  document.getElementById("btn-reset-zoom").addEventListener("click", () => {
    viewStart = 0;
    viewEnd = Math.max(0, currentPoints.length - 1);
    drawChart();
  });
  document.getElementById("btn-ws-text").addEventListener("click", () => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ msg: "ping", ts: Date.now() }));
    }
  });
  document.getElementById("btn-ws-bin").addEventListener("click", () => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      const buf = new Uint8Array(1024);
      for (let i = 0; i < buf.length; i++) buf[i] = i & 0xff;
      ws.send(buf);
    }
  });
  filterStep.addEventListener("input", renderTable);
  filterAnomaly.addEventListener("change", renderTable);

  void init();
})();
