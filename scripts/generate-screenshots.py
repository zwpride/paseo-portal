#!/usr/bin/env python3
"""Generate synthetic 1440x900 dark-theme Paseo Portal Marketplace screenshots.

Outputs:
  - assets/screenshot-en.png
  - assets/screenshot-zh-CN.png

Uses only synthetic demo data (gpu-dev, MacBook Pro, /workspace/experiment).
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Sequence

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
ASSETS_DIR = ROOT / "assets"

WIDTH = 1440
HEIGHT = 900
SCALE = 2  # Supersampling factor for crisp anti-aliased borders, curves, and text

# Fonts available in Debian/Ubuntu images with graceful fallbacks.
FONT_LATIN_REG = "/usr/share/fonts/truetype/lato/Lato-Regular.ttf"
FONT_LATIN_MED = "/usr/share/fonts/truetype/lato/Lato-Medium.ttf"
FONT_LATIN_BOLD = "/usr/share/fonts/truetype/lato/Lato-Bold.ttf"
FONT_MONO_REG = "/usr/share/fonts/truetype/noto/NotoSansMono-Regular.ttf"
FONT_MONO_BOLD = "/usr/share/fonts/truetype/noto/NotoSansMono-Bold.ttf"
FONT_CJK = "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf"
FONT_DEJAVU = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"

# Palette aligned with assets/icon.png (deep navy slate + cyan + emerald).
BG_APP = "#080d16"
BG_TOPBAR = "#0d1422"
BG_SIDEBAR = "#0b111d"
BG_PANEL = "#090f1c"
BG_CARD = "#101929"
BG_CARD_ACTIVE = "#132238"
BG_POPOVER = "#111a2b"
BG_TOOLBAR = "#0e1626"
BG_INPUT = "#090f1c"
BG_DRAWER = "#090e18"
BG_DRAWER_BAR = "#0d1524"

BORDER_SUBTLE = "#1a2538"
BORDER = "#223047"
BORDER_STRONG = "#2e415e"
BORDER_ACCENT = "#2d6fa3"

TEXT_PRIMARY = "#f1f5f9"
TEXT_SECONDARY = "#cbd5e1"
TEXT_MUTED = "#8fa2bc"
TEXT_DIM = "#64748b"

CYAN = "#38bdf8"
CYAN_BG = "#0c2538"
CYAN_BORDER = "#1e5b85"

EMERALD = "#34d399"
TEAL = "#2dd4bf"
EMERALD_BG = "#0a2623"
EMERALD_BORDER = "#165e54"

AMBER = "#fbbf24"
AMBER_BG = "#2b200c"
AMBER_BORDER = "#6e4c11"

VIOLET = "#a78bfa"
VIOLET_BG = "#1f1936"
VIOLET_BORDER = "#4c3d82"


def S(v: float) -> int:
    return int(round(v * SCALE))


def _load_font(candidates: Sequence[str], size_px: int) -> ImageFont.FreeTypeFont:
    scaled = max(1, int(round(size_px * SCALE)))
    for path in candidates:
        if Path(path).exists():
            return ImageFont.truetype(path, scaled)
    return ImageFont.load_default()


class FontBank:
    def __init__(self) -> None:
        self._cache: dict[tuple[str, int], ImageFont.FreeTypeFont] = {}

    def get(self, kind: str, size: int) -> ImageFont.FreeTypeFont:
        key = (kind, size)
        if key not in self._cache:
            if kind == "bold":
                self._cache[key] = _load_font([FONT_LATIN_BOLD, FONT_DEJAVU, FONT_CJK], size)
            elif kind == "med":
                self._cache[key] = _load_font([FONT_LATIN_MED, FONT_LATIN_REG, FONT_CJK], size)
            elif kind == "mono":
                self._cache[key] = _load_font([FONT_MONO_REG, FONT_DEJAVU, FONT_CJK], size)
            elif kind == "mono_bold":
                self._cache[key] = _load_font([FONT_MONO_BOLD, FONT_MONO_REG, FONT_CJK], size)
            elif kind == "cjk":
                self._cache[key] = _load_font([FONT_CJK, FONT_LATIN_REG, FONT_DEJAVU], size)
            elif kind == "sym":
                self._cache[key] = _load_font([FONT_DEJAVU, FONT_CJK], size)
            else:
                self._cache[key] = _load_font([FONT_LATIN_REG, FONT_DEJAVU, FONT_CJK], size)
        return self._cache[key]


FONTS = FontBank()


def _is_cjk(ch: str) -> bool:
    code = ord(ch)
    return (
        0x2E80 <= code <= 0x9FFF
        or 0xF900 <= code <= 0xFAFF
        or 0xFF00 <= code <= 0xFFEF
        or 0x3000 <= code <= 0x303F
    )


def _is_special_sym(ch: str) -> bool:
    return ch in "↗←→↻▾×‹›·•"


def _split_runs(text: str, base_kind: str) -> list[tuple[str, str]]:
    if not text:
        return []
    runs: list[tuple[str, str]] = []
    cur_kind = ""
    buf: list[str] = []
    for ch in text:
        if _is_cjk(ch):
            k = "cjk"
        elif _is_special_sym(ch):
            k = "sym"
        else:
            k = base_kind
        if k != cur_kind and buf:
            runs.append((cur_kind, "".join(buf)))
            buf = []
        cur_kind = k
        buf.append(ch)
    if buf:
        runs.append((cur_kind, "".join(buf)))
    return runs


def measure_text(draw: ImageDraw.ImageDraw, text: str, size: int, kind: str = "reg") -> float:
    total = 0.0
    for run_kind, seg in _split_runs(text, kind):
        font = FONTS.get(run_kind, size)
        total += draw.textlength(seg, font=font) / SCALE
    return total


def draw_text(
    draw: ImageDraw.ImageDraw,
    x: float,
    y: float,
    text: str,
    size: int,
    fill: str,
    kind: str = "reg",
    anchor_y: str = "top",
    align_right: bool = False,
) -> float:
    """Draw mixed Latin/mono/symbol/CJK runs cleanly aligned on baseline."""
    w = measure_text(draw, text, size, kind)
    cx = (x - w) if align_right else x
    # Vertical adjustment using reference box height for consistent centering.
    ref_font = FONTS.get("cjk" if any(_is_cjk(c) for c in text) else kind, size)
    ascent, descent = ref_font.getmetrics()
    line_h = (ascent + descent) / SCALE
    if anchor_y == "center":
        baseline_y = y - line_h / 2 + ascent / SCALE
    else:
        baseline_y = y + ascent / SCALE

    px = S(cx)
    for run_kind, seg in _split_runs(text, kind):
        font = FONTS.get(run_kind, size)
        y_nudge = 0
        if run_kind == "cjk":
            y_nudge = -S(0.6)
        elif run_kind == "sym":
            y_nudge = -S(0.3)
        draw.text((px, S(baseline_y) + y_nudge), seg, font=font, fill=fill, anchor="ls")
        px += int(round(draw.textlength(seg, font=font)))
    return w


def rrect(
    draw: ImageDraw.ImageDraw,
    box: tuple[float, float, float, float],
    radius: float,
    fill: str | None = None,
    outline: str | None = None,
    width: float = 1.0,
) -> None:
    x0, y0, x1, y1 = box
    draw.rounded_rectangle(
        (S(x0), S(y0), S(x1), S(y1)),
        radius=S(radius),
        fill=fill,
        outline=outline,
        width=max(1, S(width)) if outline else 0,
    )


def draw_dot(
    draw: ImageDraw.ImageDraw,
    cx: float,
    cy: float,
    r: float,
    fill: str,
    halo: tuple[int, int, int, int] | None = None,
) -> None:
    if halo is not None:
        # Draw glow directly on caller RGBA overlay if needed; here solid ring fallback.
        hr = r * 1.9
        draw.ellipse((S(cx - hr), S(cy - hr), S(cx + hr), S(cy + hr)), fill=halo)
    draw.ellipse((S(cx - r), S(cy - r), S(cx + r), S(cy + r)), fill=fill)


def draw_pill(
    draw: ImageDraw.ImageDraw,
    x: float,
    y: float,
    text: str,
    fg: str,
    bg: str,
    border: str,
    size: int = 10,
    height: float = 20,
    pad_x: float = 8,
    kind: str = "mono",
    dot_color: str | None = None,
) -> float:
    tw = measure_text(draw, text, size, kind)
    dot_space = 11 if dot_color else 0
    w = tw + pad_x * 2 + dot_space
    rrect(draw, (x, y, x + w, y + height), radius=height / 2, fill=bg, outline=border, width=1.0)
    tx = x + pad_x
    if dot_color:
        draw_dot(draw, tx + 3, y + height / 2, 3.0, dot_color)
        tx += dot_space
    draw_text(draw, tx, y + height / 2, text, size, fg, kind=kind, anchor_y="center")
    return w


def draw_ghost_btn(
    draw: ImageDraw.ImageDraw,
    x: float,
    y: float,
    text: str,
    height: float = 24,
    pad_x: float = 9,
    size: int = 11,
    active: bool = False,
    accent: bool = False,
    kind: str = "med",
    align_right: bool = False,
) -> tuple[float, float]:
    tw = measure_text(draw, text, size, kind)
    w = tw + pad_x * 2
    bx = x - w if align_right else x
    if accent:
        fill, outline, fg = CYAN_BG, CYAN_BORDER, "#7dd3fc"
    elif active:
        fill, outline, fg = "#172740", "#355175", TEXT_PRIMARY
    else:
        fill, outline, fg = "#0f1829", BORDER, TEXT_SECONDARY
    rrect(draw, (bx, y, bx + w, y + height), radius=6, fill=fill, outline=outline, width=1.0)
    draw_text(draw, bx + pad_x, y + height / 2, text, size, fg, kind=kind, anchor_y="center")
    return bx, w


RESAMPLE_LANCZOS = getattr(Image, "Resampling", Image).LANCZOS


def load_rounded_icon(size_px: int) -> Image.Image | None:
    icon_path = ASSETS_DIR / "icon.png"
    if not icon_path.exists():
        return None
    icon = Image.open(icon_path).convert("RGBA").resize((S(size_px), S(size_px)), RESAMPLE_LANCZOS)
    mask = Image.new("L", (S(size_px), S(size_px)), 0)
    mdraw = ImageDraw.Draw(mask)
    mdraw.rounded_rectangle((0, 0, S(size_px) - 1, S(size_px) - 1), radius=S(6), fill=255)
    icon.putalpha(mask)
    return icon


def catmull_rom(pts: list[tuple[float, float]], steps: int = 16) -> list[tuple[float, float]]:
    if len(pts) < 4:
        return pts
    out: list[tuple[float, float]] = []
    ext = [pts[0]] + pts + [pts[-1]]
    for i in range(1, len(ext) - 2):
        p0, p1, p2, p3 = ext[i - 1], ext[i], ext[i + 1], ext[i + 2]
        for s in range(steps):
            t = s / steps
            t2 = t * t
            t3 = t2 * t
            x = 0.5 * (
                (2 * p1[0])
                + (-p0[0] + p2[0]) * t
                + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2
                + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3
            )
            y = 0.5 * (
                (2 * p1[1])
                + (-p0[1] + p2[1]) * t
                + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2
                + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3
            )
            out.append((x, y))
    out.append(pts[-1])
    return out


def draw_copy_icon(draw: ImageDraw.ImageDraw, x: float, y: float, color: str) -> None:
    rrect(draw, (x, y + 3, x + 8, y + 12), radius=1.5, outline=color, width=1.1)
    draw.line(
        [(S(x + 3), S(y + 3)), (S(x + 3), S(y)), (S(x + 11), S(y)), (S(x + 11), S(y + 9)), (S(x + 8), S(y + 9))],
        fill=color,
        width=max(1, S(1.1)),
    )


def draw_dashed_polyline(
    draw: ImageDraw.ImageDraw,
    pts: list[tuple[float, float]],
    color: str,
    width: float = 1.4,
    dash: float = 5.0,
    gap: float = 4.0,
) -> None:
    dist_accum = 0.0
    drawing = True
    for i in range(len(pts) - 1):
        x0, y0 = pts[i]
        x1, y1 = pts[i + 1]
        seg_len = math.hypot(x1 - x0, y1 - y0)
        if seg_len < 1e-3:
            continue
        pos = 0.0
        while pos < seg_len:
            limit = dash if drawing else gap
            remain = limit - dist_accum
            step = min(remain, seg_len - pos)
            if drawing:
                t0 = pos / seg_len
                t1 = (pos + step) / seg_len
                sx = x0 + (x1 - x0) * t0
                sy = y0 + (y1 - y0) * t0
                ex = x0 + (x1 - x0) * t1
                ey = y0 + (y1 - y0) * t1
                draw.line([(S(sx), S(sy)), (S(ex), S(ey))], fill=color, width=max(1, S(width)))
            pos += step
            dist_accum += step
            if dist_accum >= limit - 1e-4:
                dist_accum = 0.0
                drawing = not drawing


def get_copy(lang: str) -> dict:
    if lang == "zh-CN":
        return {
            "window_sub": "Portal · gpu-dev",
            "mode_pill": "本地映射已就绪",
            "mode_peer": "MacBook Pro",
            "omnibox_placeholder": ":8000 /report/",
            "open_btn": "打开",
            "ports_header": "端口列表",
            "ports_sub": "gpu-dev · 仅限回环",
            "services": [
                {
                    "port": ":8000",
                    "name": "实验看板",
                    "badges": [("HTTP 200", "ok"), ("工作区", "sky")],
                    "active": True,
                },
                {
                    "port": ":18081",
                    "name": "LLM 流式游乐场",
                    "badges": [("HTTP 200", "ok"), ("SSE", "violet")],
                    "active": False,
                },
                {
                    "port": ":18082",
                    "name": "粒子引力场沙盒",
                    "badges": [("HTTP 200", "ok"), ("60FPS", "amber")],
                    "active": False,
                },
                {
                    "port": ":18083",
                    "name": "WebSocket 测速看板",
                    "badges": [("HTTP 200", "ok"), ("WS", "sky")],
                    "active": False,
                },
            ],
            "act_split": "分屏",
            "act_copy": "复制",
            "pop_title": "Ports 快捷弹窗",
            "pop_ws_group": "当前工作区",
            "pop_other_group": "其他运行中服务",
            "pop_open": "打开",
            "pop_copy": "复制",
            "pop_footer_left": "127.0.0.1 回环上游",
            "pop_footer_right": "MacBook Pro · Tailscale",
            "tabs": [
                (":8000 实验看板", True, EMERALD),
                (":18081 LLM 流式", False, VIOLET),
                (":18083 WS 测速", False, CYAN),
            ],
            "url_badge": "HTTP 200 · 14ms · SSE",
            "viewports": ["自适应", "1280", "390"],
            "devtools_btn": "调试台",
            "dash_title": "实验训练对比看板",
            "dash_sub": "run-24  ·  /workspace/experiment  ·  lr=3e-4  ·  batch=64",
            "dash_live": "SSE 实时连接中",
            "dash_baseline": "对比基线: run-23",
            "metrics": [
                ("训练损失", "0.184", "-12.4%", EMERALD),
                ("验证准确率", "94.6%", "+1.8%", EMERALD),
                ("吞吐速率", "1,240 tok/s", "+92 tok/s", CYAN),
                ("显存占用", "38.2 / 80 GB", "48%", CYAN),
            ],
            "chart_title": "训练与验证损失曲线",
            "legend_train": "训练损失 (run-24)",
            "legend_eval": "验证损失 (run-24)",
            "legend_base": "基线 (run-23)",
            "x_axis": "Epoch",
            "drawer_console": "Console",
            "drawer_network": "Network",
            "drawer_bridge": "RPC 虚拟浏览器桥 · 实时",
            "copy_diag": "复制诊断日志",
            "net_label": "最近代理请求",
            "tooltip_epoch": "epoch 18",
        }
    return {
        "window_sub": "Portal · gpu-dev",
        "mode_pill": "Local Forward",
        "mode_peer": "MacBook Pro",
        "omnibox_placeholder": ":8000 /report/",
        "open_btn": "Open",
        "ports_header": "PORTS",
        "ports_sub": "gpu-dev · loopback",
        "services": [
            {
                "port": ":8000",
                "name": "Experiment Dashboard",
                "badges": [("HTTP 200", "ok"), ("Workspace", "sky")],
                "active": True,
            },
            {
                "port": ":18081",
                "name": "LLM Streaming Playground",
                "badges": [("HTTP 200", "ok"), ("SSE", "violet")],
                "active": False,
            },
            {
                "port": ":18082",
                "name": "Particle Sandbox",
                "badges": [("HTTP 200", "ok"), ("60FPS", "amber")],
                "active": False,
            },
            {
                "port": ":18083",
                "name": "WebSocket Latency Board",
                "badges": [("HTTP 200", "ok"), ("WS", "sky")],
                "active": False,
            },
        ],
        "act_split": "Split",
        "act_copy": "Copy",
        "pop_title": "Ports Quick Popover",
        "pop_ws_group": "CURRENT WORKSPACE",
        "pop_other_group": "OTHER RUNNING SERVICES",
        "pop_open": "Open",
        "pop_copy": "Copy",
        "pop_footer_left": "127.0.0.1 loopback upstream",
        "pop_footer_right": "MacBook Pro · Tailscale",
        "tabs": [
            (":8000 Experiment Dashboard", True, EMERALD),
            (":18081 LLM Streaming", False, VIOLET),
            (":18083 WS Latency", False, CYAN),
        ],
        "url_badge": "HTTP 200 · 14ms · SSE",
        "viewports": ["Auto", "1280", "390"],
        "devtools_btn": "DevTools",
        "dash_title": "Experiment Dashboard",
        "dash_sub": "run-24  ·  /workspace/experiment  ·  lr=3e-4  ·  batch=64",
        "dash_live": "SSE Connected",
        "dash_baseline": "Baseline: run-23",
        "metrics": [
            ("Train Loss", "0.184", "-12.4%", EMERALD),
            ("Eval Accuracy", "94.6%", "+1.8%", EMERALD),
            ("Throughput", "1,240 tok/s", "+92 tok/s", CYAN),
            ("GPU Memory", "38.2 / 80 GB", "48%", CYAN),
        ],
        "chart_title": "Training & Validation Loss",
        "legend_train": "train_loss (run-24)",
        "legend_eval": "eval_loss (run-24)",
        "legend_base": "baseline (run-23)",
        "x_axis": "Epoch",
        "drawer_console": "Console",
        "drawer_network": "Network",
        "drawer_bridge": "RPC Virtual Bridge · live",
        "copy_diag": "Copy diagnostics",
        "net_label": "RECENT NETWORK",
        "tooltip_epoch": "epoch 18",
    }


def badge_palette(tone: str) -> tuple[str, str, str]:
    if tone == "ok":
        return EMERALD, EMERALD_BG, EMERALD_BORDER
    if tone == "violet":
        return VIOLET, VIOLET_BG, VIOLET_BORDER
    if tone == "amber":
        return AMBER, AMBER_BG, AMBER_BORDER
    return CYAN, CYAN_BG, CYAN_BORDER


def render_screenshot(lang: str, out_path: Path) -> None:
    c = get_copy(lang)
    img = Image.new("RGBA", (S(WIDTH), S(HEIGHT)), BG_APP)
    draw = ImageDraw.Draw(img, "RGBA")

    # ── Top window bar ─────────────────────────────────────────────────────
    draw.rectangle((0, 0, S(WIDTH), S(52)), fill=BG_TOPBAR)
    draw.line((0, S(52), S(WIDTH), S(52)), fill=BORDER, width=S(1))

    # macOS window controls
    for cx, col in [(24, "#ff5f57"), (44, "#febc2e"), (64, "#28c840")]:
        draw_dot(draw, cx, 26, 6.0, col)
    draw.line((S(86), S(16), S(86), S(36)), fill=BORDER_SUBTLE, width=S(1))

    icon = load_rounded_icon(24)
    if icon is not None:
        img.alpha_composite(icon, (S(102), S(14)))
    draw_text(draw, 134, 26, "Paseo", 14, TEXT_PRIMARY, kind="bold", anchor_y="center")
    draw_text(draw, 180, 26, "/", 14, TEXT_DIM, kind="reg", anchor_y="center")
    draw_text(draw, 194, 26, c["window_sub"], 13, TEXT_SECONDARY, kind="med", anchor_y="center")

    # Top-right: 3-state mode pill & host selector
    mode_w = measure_text(draw, c["mode_pill"], 11, "med") + measure_text(draw, c["mode_peer"], 11, "mono") + 52
    mode_x = WIDTH - 20 - mode_w
    rrect(draw, (mode_x, 12, WIDTH - 20, 40), radius=14, fill=EMERALD_BG, outline=EMERALD_BORDER, width=1.0)
    draw_dot(draw, mode_x + 14, 26, 3.6, EMERALD, halo=(52, 211, 153, 45))
    tx = mode_x + 24
    tx += draw_text(draw, tx, 26, c["mode_pill"], 11, "#a7f3d0", kind="med", anchor_y="center")
    draw_text(draw, tx + 8, 26, "·", 11, "#34d399", kind="sym", anchor_y="center")
    draw_text(draw, tx + 18, 26, c["mode_peer"], 11, "#6ee7b7", kind="mono", anchor_y="center")

    host_w = 108
    host_x = mode_x - 12 - host_w
    rrect(draw, (host_x, 12, host_x + host_w, 40), radius=14, fill="#111a2c", outline=BORDER, width=1.0)
    draw_dot(draw, host_x + 14, 26, 3.2, CYAN)
    draw_text(draw, host_x + 24, 26, "gpu-dev", 11, TEXT_PRIMARY, kind="mono_bold", anchor_y="center")
    draw_text(draw, host_x + host_w - 17, 26, "▾", 11, TEXT_MUTED, kind="sym", anchor_y="center", align_right=False)

    # ── Left Sidebar: Ports panel + ComposerPortsPopover ───────────────────
    SIDE_W = 452
    draw.rectangle((0, S(52), S(SIDE_W), S(HEIGHT)), fill=BG_SIDEBAR)
    draw.line((S(SIDE_W), S(52), S(SIDE_W), S(HEIGHT)), fill=BORDER, width=S(1))

    lx, rx = 20, SIDE_W - 20

    # Unified omnibox
    rrect(draw, (lx, 70, rx, 112), radius=10, fill=BG_INPUT, outline=BORDER_STRONG, width=1.0)
    # Small plug/search circle icon
    draw.ellipse((S(lx + 13), S(86), S(lx + 23), S(96)), outline=CYAN, width=S(1.4))
    draw.line((S(lx + 21), S(95), S(lx + 25), S(99)), fill=CYAN, width=S(1.4))
    draw_text(draw, lx + 34, 91, "127.0.0.1", 12, TEXT_DIM, kind="mono", anchor_y="center")
    draw_text(draw, lx + 106, 91, c["omnibox_placeholder"], 12, TEXT_PRIMARY, kind="mono", anchor_y="center")
    open_w = measure_text(draw, c["open_btn"], 11, "bold") + 24
    rrect(draw, (rx - open_w - 6, 76, rx - 6, 106), radius=7, fill=CYAN_BG, outline=CYAN_BORDER, width=1.0)
    draw_text(draw, rx - open_w - 6 + 12, 91, c["open_btn"], 11, "#7dd3fc", kind="bold", anchor_y="center")

    # Section header
    draw_text(draw, lx, 138, c["ports_header"], 11, TEXT_MUTED, kind="bold", anchor_y="center")
    cnt_x = lx + measure_text(draw, c["ports_header"], 11, "bold") + 8
    draw_pill(draw, cnt_x, 129, "4", TEXT_SECONDARY, "#152136", BORDER, size=10, height=18, pad_x=7)
    draw_text(draw, rx - 30, 138, c["ports_sub"], 10, TEXT_DIM, kind="mono", anchor_y="center", align_right=True)
    rrect(draw, (rx - 22, 127, rx, 149), radius=6, fill="#101a2c", outline=BORDER, width=1.0)
    draw_text(draw, rx - 15.5, 138, "↻", 12, TEXT_MUTED, kind="sym", anchor_y="center")

    # 4 service rows
    ry = 160
    row_h = 78
    row_gap = 10
    for svc in c["services"]:
        is_act = svc["active"]
        bg = BG_CARD_ACTIVE if is_act else BG_CARD
        bd = BORDER_ACCENT if is_act else BORDER_SUBTLE
        rrect(draw, (lx, ry, rx, ry + row_h), radius=10, fill=bg, outline=bd, width=1.1 if is_act else 1.0)
        if is_act:
            rrect(draw, (lx, ry + 14, lx + 3.5, ry + row_h - 14), radius=2, fill=CYAN)

        # Row top line: dot + port + name
        dot_col = EMERALD if is_act else "#22c55e"
        draw_dot(draw, lx + 16, ry + 24, 3.6, dot_col, halo=(52, 211, 153, 45) if is_act else None)
        pw = draw_text(draw, lx + 28, ry + 24, svc["port"], 13, CYAN, kind="mono_bold", anchor_y="center")
        draw_text(draw, lx + 28 + pw + 10, ry + 24, svc["name"], 13, TEXT_PRIMARY, kind="bold", anchor_y="center")

        # Row bottom line: left badges, right ghost/outline buttons
        bx = lx + 28
        for btxt, btone in svc["badges"]:
            fg, bbg, bbd = badge_palette(btone)
            bw = draw_pill(draw, bx, ry + 45, btxt, fg, bbg, bbd, size=10, height=20, pad_x=7, kind="mono")
            bx += bw + 6

        cur_x = rx - 10
        cur_x, _ = draw_ghost_btn(draw, cur_x, ry + 43, c["act_copy"], height=24, pad_x=8, size=10, align_right=True)
        cur_x -= 6
        cur_x, _ = draw_ghost_btn(draw, cur_x, ry + 43, "↗", height=24, pad_x=8, size=11, kind="sym", align_right=True)
        cur_x -= 6
        draw_ghost_btn(
            draw,
            cur_x,
            ry + 43,
            c["act_split"],
            height=24,
            pad_x=9,
            size=10,
            accent=is_act,
            align_right=True,
        )

        ry += row_h + row_gap

    # ComposerPortsPopover floating card
    py0, py1 = 528, 878
    # Soft elevation shadow
    shadow_layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow_layer, "RGBA")
    sd.rounded_rectangle(
        (S(lx + 2), S(py0 + 6), S(rx - 2), S(py1 + 8)),
        radius=S(14),
        fill=(0, 0, 0, 120),
    )
    img.alpha_composite(shadow_layer)
    draw = ImageDraw.Draw(img, "RGBA")

    rrect(draw, (lx, py0, rx, py1), radius=12, fill=BG_POPOVER, outline=BORDER_STRONG, width=1.1)
    # Card header
    draw.rounded_rectangle((S(lx + 1), S(py0 + 1), S(rx - 1), S(py0 + 40)), radius=S(11), fill="#142034")
    draw.rectangle((S(lx + 1), S(py0 + 28), S(rx - 1), S(py0 + 40)), fill="#142034")
    draw.line((S(lx), S(py0 + 40), S(rx), S(py0 + 40)), fill=BORDER, width=S(1))
    draw_dot(draw, lx + 16, py0 + 20, 3.2, CYAN)
    draw_text(draw, lx + 26, py0 + 20, c["pop_title"], 11, TEXT_PRIMARY, kind="bold", anchor_y="center")
    draw_pill(draw, rx - 72, py0 + 10, "gpu-dev", TEXT_SECONDARY, "#0f1829", BORDER, size=10, height=20, pad_x=8)

    # Current workspace group
    draw_text(draw, lx + 14, py0 + 57, c["pop_ws_group"], 9.5, TEXT_DIM, kind="bold", anchor_y="center")
    draw_text(draw, rx - 14, py0 + 57, "/workspace/experiment", 9.5, TEXT_DIM, kind="mono", anchor_y="center", align_right=True)

    # Highlighted workspace service row inside popover
    rrect(draw, (lx + 10, py0 + 70, rx - 10, py0 + 114), radius=8, fill="#152640", outline=CYAN_BORDER, width=1.0)
    draw_dot(draw, lx + 23, py0 + 92, 3.2, EMERALD)
    pw = draw_text(draw, lx + 33, py0 + 92, ":8000", 11.5, CYAN, kind="mono_bold", anchor_y="center")
    draw_text(draw, lx + 33 + pw + 7, py0 + 92, c["services"][0]["name"], 11.5, TEXT_PRIMARY, kind="med", anchor_y="center")
    px_btn = rx - 18
    px_btn, _ = draw_ghost_btn(draw, px_btn, py0 + 81, c["pop_copy"], height=22, pad_x=7, size=10, align_right=True)
    px_btn -= 5
    px_btn, _ = draw_ghost_btn(draw, px_btn, py0 + 81, "↗", height=22, pad_x=6, size=10, kind="sym", align_right=True)
    px_btn -= 5
    draw_ghost_btn(draw, px_btn, py0 + 81, c["pop_open"], height=22, pad_x=7, size=10, accent=True, align_right=True)

    # Other running services group
    draw.line((S(lx + 14), S(py0 + 128), S(rx - 14), S(py0 + 128)), fill=BORDER_SUBTLE, width=S(1))
    draw_text(draw, lx + 14, py0 + 144, c["pop_other_group"], 9.5, TEXT_DIM, kind="bold", anchor_y="center")

    compact_rows = [
        (":18081", c["services"][1]["name"], "SSE", "violet"),
        (":18082", c["services"][2]["name"], "60FPS", "amber"),
        (":18083", c["services"][3]["name"], "WS", "sky"),
    ]
    cy = py0 + 160
    for cport, cname, cbadge, ctone in compact_rows:
        rrect(draw, (lx + 10, cy, rx - 10, cy + 40), radius=7, fill="#0e1728", outline=BORDER_SUBTLE, width=1.0)
        draw_dot(draw, lx + 23, cy + 20, 2.8, EMERALD)
        cw = draw_text(draw, lx + 33, cy + 20, cport, 11, CYAN, kind="mono_bold", anchor_y="center")
        draw_text(draw, lx + 33 + cw + 7, cy + 20, cname, 11, TEXT_SECONDARY, kind="reg", anchor_y="center")
        fg, bbg, bbd = badge_palette(ctone)
        bw = measure_text(draw, cbadge, 9.5, "mono") + 12
        draw_pill(draw, rx - 48 - bw, cy + 11, cbadge, fg, bbg, bbd, size=9.5, height=18, pad_x=6, kind="mono")
        draw_ghost_btn(draw, rx - 18, cy + 9, "↗", height=22, pad_x=6, size=10, kind="sym", align_right=True)
        cy += 46

    # Popover footer
    draw.line((S(lx), S(py1 - 38), S(rx), S(py1 - 38)), fill=BORDER, width=S(1))
    draw_dot(draw, lx + 16, py1 - 19, 2.6, TEAL)
    draw_text(draw, lx + 26, py1 - 19, c["pop_footer_left"], 10, TEXT_DIM, kind="mono", anchor_y="center")
    draw_text(draw, rx - 14, py1 - 19, c["pop_footer_right"], 10, TEXT_MUTED, kind="mono", anchor_y="center", align_right=True)

    # ── Right Panel: Enhanced Web Viewer ───────────────────────────────────
    vx0 = SIDE_W
    vx1 = WIDTH

    # Multi-port tab bar
    draw.rectangle((S(vx0), S(52), S(vx1), S(92)), fill=BG_SIDEBAR)
    draw.line((S(vx0), S(92), S(vx1), S(92)), fill=BORDER, width=S(1))

    tx = vx0 + 14
    for label, active, dot_col in c["tabs"]:
        tw = measure_text(draw, label, 11.5, "med" if active else "reg")
        tab_w = tw + 52
        if active:
            rrect(draw, (tx, 58, tx + tab_w, 93), radius=8, fill=BG_TOOLBAR, outline=BORDER, width=1.0)
            draw.rectangle((S(tx + 1), S(86), S(tx + tab_w - 1), S(93)), fill=BG_TOOLBAR)
            rrect(draw, (tx + 10, 58, tx + tab_w - 10, 61), radius=1.5, fill=CYAN)
        else:
            rrect(draw, (tx, 61, tx + tab_w, 89), radius=7, fill="#0e1524", outline=BORDER_SUBTLE, width=1.0)
        draw_dot(draw, tx + 13, 75, 3.0, dot_col)
        draw_text(
            draw,
            tx + 23,
            75,
            label,
            11.5,
            TEXT_PRIMARY if active else TEXT_MUTED,
            kind="med" if active else "reg",
            anchor_y="center",
        )
        draw_text(draw, tx + tab_w - 16, 75, "×", 11, TEXT_DIM, kind="sym", anchor_y="center")
        tx += tab_w + 8
    rrect(draw, (tx, 62, tx + 28, 88), radius=7, fill="#0e1524", outline=BORDER_SUBTLE, width=1.0)
    draw_text(draw, tx + 9.5, 75, "+", 13, TEXT_MUTED, kind="mono", anchor_y="center")

    # Toolbar + unified omnibox
    draw.rectangle((S(vx0), S(92), S(vx1), S(142)), fill=BG_TOOLBAR)
    draw.line((S(vx0), S(142), S(vx1), S(142)), fill=BORDER, width=S(1))

    nav_x = vx0 + 18
    for sym in ["←", "→", "↻"]:
        rrect(draw, (nav_x, 102, nav_x + 28, 132), radius=7, fill="#111b2f", outline=BORDER, width=1.0)
        draw_text(draw, nav_x + 8.5, 117, sym, 12, TEXT_SECONDARY if sym != "→" else TEXT_DIM, kind="sym", anchor_y="center")
        nav_x += 34

    # Unified omnibox with live status badge
    omni_x0 = nav_x + 8
    omni_x1 = 1152
    rrect(draw, (omni_x0, 101, omni_x1, 133), radius=8, fill=BG_INPUT, outline=BORDER_STRONG, width=1.0)
    draw_dot(draw, omni_x0 + 14, 117, 3.2, EMERALD)
    ox = omni_x0 + 25
    ox += draw_text(draw, ox, 117, "127.0.0.1 ", 12, TEXT_DIM, kind="mono", anchor_y="center")
    ox += draw_text(draw, ox, 117, ":8000 ", 12, CYAN, kind="mono_bold", anchor_y="center")
    draw_text(draw, ox, 117, "/report/", 12, TEXT_PRIMARY, kind="mono", anchor_y="center")

    ub_w = measure_text(draw, c["url_badge"], 10.5, "mono_bold") + 28
    draw_pill(
        draw,
        omni_x1 - ub_w - 6,
        106,
        c["url_badge"],
        "#6ee7b7",
        EMERALD_BG,
        EMERALD_BORDER,
        size=10.5,
        height=22,
        pad_x=9,
        kind="mono_bold",
        dot_color=EMERALD,
    )

    # Viewport presets segmented control
    vp_x = 1164
    vp_w_total = 158
    rrect(draw, (vp_x, 101, vp_x + vp_w_total, 133), radius=8, fill="#090f1c", outline=BORDER, width=1.0)
    seg_w = vp_w_total / 3
    for i, vp_label in enumerate(c["viewports"]):
        sx0 = vp_x + i * seg_w
        if i == 0:
            rrect(draw, (sx0 + 3, 104, sx0 + seg_w - 2, 130), radius=6, fill="#192842", outline=BORDER_STRONG, width=1.0)
        tw = measure_text(draw, vp_label, 10.5, "med" if i == 0 else "mono")
        draw_text(
            draw,
            sx0 + (seg_w - tw) / 2,
            117,
            vp_label,
            10.5,
            TEXT_PRIMARY if i == 0 else TEXT_MUTED,
            kind="med" if i == 0 else "mono",
            anchor_y="center",
        )

    # DevTools active toggle button
    dt_x0 = 1334
    dt_x1 = 1420
    rrect(draw, (dt_x0, 101, dt_x1, 133), radius=8, fill=CYAN_BG, outline=CYAN_BORDER, width=1.0)
    tw_dt = measure_text(draw, c["devtools_btn"], 11, "bold")
    draw_text(
        draw,
        dt_x0 + (dt_x1 - dt_x0 - tw_dt) / 2,
        117,
        c["devtools_btn"],
        11,
        "#7dd3fc",
        kind="bold",
        anchor_y="center",
    )

    # ── Web Preview Viewport (Experiment Dashboard) ────────────────────────
    px0, py_top, px1, py_bot = vx0 + 20, 158, WIDTH - 20, 646
    rrect(draw, (px0, py_top, px1, py_bot), radius=12, fill="#0c1424", outline=BORDER, width=1.0)

    # Dashboard header
    draw_text(draw, px0 + 24, py_top + 28, c["dash_title"], 19, TEXT_PRIMARY, kind="bold", anchor_y="center")
    draw_text(draw, px0 + 24, py_top + 52, c["dash_sub"], 11, TEXT_MUTED, kind="mono", anchor_y="center")

    base_w = measure_text(draw, c["dash_baseline"], 10.5, "mono") + 20
    draw_pill(draw, px1 - 24 - base_w, py_top + 22, c["dash_baseline"], TEXT_SECONDARY, "#121e33", BORDER, size=10.5, height=24, pad_x=10, kind="mono")
    live_w = measure_text(draw, c["dash_live"], 10.5, "med") + 30
    draw_pill(
        draw,
        px1 - 24 - base_w - 10 - live_w,
        py_top + 22,
        c["dash_live"],
        "#6ee7b7",
        EMERALD_BG,
        EMERALD_BORDER,
        size=10.5,
        height=24,
        pad_x=9,
        kind="med",
        dot_color=EMERALD,
    )

    # 4 Metric cards
    mc_y0, mc_y1 = py_top + 74, py_top + 158
    mc_gap = 14
    mc_w = (px1 - px0 - 48 - mc_gap * 3) / 4
    for i, (m_label, m_val, m_delta, m_col) in enumerate(c["metrics"]):
        mx0 = px0 + 24 + i * (mc_w + mc_gap)
        mx1 = mx0 + mc_w
        rrect(draw, (mx0, mc_y0, mx1, mc_y1), radius=10, fill="#101a2e", outline=BORDER_SUBTLE, width=1.0)
        draw_text(draw, mx0 + 16, mc_y0 + 22, m_label, 11, TEXT_MUTED, kind="med", anchor_y="center")
        draw_text(draw, mx0 + 16, mc_y0 + 52, m_val, 20, TEXT_PRIMARY, kind="mono_bold", anchor_y="center")
        if i == 3:
            # Memory bar
            bar_x0, bar_x1, bar_y = mx0 + 16, mx1 - 54, mc_y0 + 72
            rrect(draw, (bar_x0, bar_y, bar_x1, bar_y + 5), radius=2.5, fill="#1a2942")
            fill_x1 = bar_x0 + (bar_x1 - bar_x0) * 0.48
            rrect(draw, (bar_x0, bar_y, fill_x1, bar_y + 5), radius=2.5, fill=CYAN)
            draw_text(draw, mx1 - 16, bar_y + 2.5, m_delta, 10, CYAN, kind="mono_bold", anchor_y="center", align_right=True)
        else:
            draw_text(draw, mx1 - 16, mc_y0 + 22, m_delta, 10.5, m_col, kind="mono_bold", anchor_y="center", align_right=True)

    # Loss Curve Card
    ch_x0, ch_y0, ch_x1, ch_y1 = px0 + 24, mc_y1 + 16, px1 - 24, py_bot - 20
    rrect(draw, (ch_x0, ch_y0, ch_x1, ch_y1), radius=10, fill="#0e1729", outline=BORDER_SUBTLE, width=1.0)

    draw_text(draw, ch_x0 + 20, ch_y0 + 24, c["chart_title"], 13, TEXT_PRIMARY, kind="bold", anchor_y="center")
    # Legend right aligned
    leg_x = ch_x1 - 20
    for ltxt, lcol, dashed in [
        (c["legend_base"], "#64748b", True),
        (c["legend_eval"], EMERALD, False),
        (c["legend_train"], CYAN, False),
    ]:
        lw = measure_text(draw, ltxt, 10.5, "mono")
        leg_x -= lw
        draw_text(draw, leg_x, ch_y0 + 24, ltxt, 10.5, TEXT_MUTED, kind="mono", anchor_y="center")
        if dashed:
            draw.line([(S(leg_x - 20), S(ch_y0 + 24)), (S(leg_x - 6), S(ch_y0 + 24))], fill=lcol, width=S(2))
        else:
            draw_dot(draw, leg_x - 10, ch_y0 + 24, 3.8, lcol)
        leg_x -= 32

    # Plot coordinates
    pl_x0, pl_x1 = ch_x0 + 52, ch_x1 - 24
    pl_y0, pl_y1 = ch_y0 + 54, ch_y1 - 36
    plot_w = pl_x1 - pl_x0
    plot_h = pl_y1 - pl_y0

    def map_pt(epoch: float, loss: float) -> tuple[float, float]:
        x = pl_x0 + (epoch / 30.0) * plot_w
        y = pl_y1 - ((loss - 0.08) / (0.95 - 0.08)) * plot_h
        return x, y

    # Grid lines + Y ticks
    for tick in [0.1, 0.3, 0.5, 0.7, 0.9]:
        _, gy = map_pt(0, tick)
        draw.line([(S(pl_x0), S(gy)), (S(pl_x1), S(gy))], fill="#19253b", width=S(1))
        draw_text(draw, pl_x0 - 10, gy, f"{tick:.1f}", 10, TEXT_DIM, kind="mono", anchor_y="center", align_right=True)

    # X axis ticks
    for ep in [0, 5, 10, 15, 20, 25, 30]:
        gx, _ = map_pt(ep, 0.1)
        draw_text(draw, gx, pl_y1 + 16, str(ep), 10, TEXT_DIM, kind="mono", anchor_y="center")

    # Synthetic smooth curves
    train_raw = [
        (0, 0.88), (2, 0.69), (4, 0.56), (6, 0.46), (9, 0.35), (12, 0.285),
        (15, 0.232), (18, 0.184), (21, 0.158), (24, 0.141), (27, 0.129), (30, 0.121),
    ]
    eval_raw = [
        (0, 0.90), (2, 0.74), (4, 0.60), (6, 0.50), (9, 0.39), (12, 0.315),
        (15, 0.262), (18, 0.219), (21, 0.197), (24, 0.184), (27, 0.178), (30, 0.175),
    ]
    base_raw = [
        (0, 0.91), (3, 0.73), (6, 0.58), (9, 0.47), (12, 0.39), (15, 0.32),
        (18, 0.271), (21, 0.252), (24, 0.240), (27, 0.234), (30, 0.230),
    ]

    train_curve = catmull_rom([map_pt(e, v) for e, v in train_raw], steps=18)
    eval_curve = catmull_rom([map_pt(e, v) for e, v in eval_raw], steps=18)
    base_curve = catmull_rom([map_pt(e, v) for e, v in base_raw], steps=14)

    # Translucent vertical gradient fill under train_curve
    area_layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ad = ImageDraw.Draw(area_layer, "RGBA")
    poly = [(S(x), S(y)) for x, y in train_curve] + [(S(pl_x1), S(pl_y1)), (S(pl_x0), S(pl_y1))]
    ad.polygon(poly, fill=(56, 189, 248, 38))
    # Subtle second deeper band near bottom for soft depth fade
    fade_mask = Image.new("L", img.size, 0)
    fdraw = ImageDraw.Draw(fade_mask)
    y_top_s, y_bot_s = S(pl_y0), S(pl_y1)
    for py in range(y_top_s, y_bot_s + 1):
        t = (py - y_top_s) / max(1, y_bot_s - y_top_s)
        alpha = int(255 * (1.0 - t * 0.85))
        fdraw.line([(S(pl_x0), py), (S(pl_x1), py)], fill=alpha)
    area_r, area_g, area_b, area_a = area_layer.split()
    area_a = Image.eval(area_a, lambda a: a)
    from PIL import ImageChops
    area_layer.putalpha(ImageChops.multiply(area_a, fade_mask))
    img.alpha_composite(area_layer)
    draw = ImageDraw.Draw(img, "RGBA")

    draw_dashed_polyline(draw, base_curve, "#64748b", width=1.6, dash=6, gap=5)
    draw.line([(S(x), S(y)) for x, y in eval_curve], fill=EMERALD, width=S(2.2), joint="curve")
    draw.line([(S(x), S(y)) for x, y in train_curve], fill=CYAN, width=S(2.6), joint="curve")

    # Crosshair at epoch 18
    hx, hy_t = map_pt(18, 0.184)
    _, hy_e = map_pt(18, 0.219)
    draw_dashed_polyline(draw, [(hx, pl_y0), (hx, pl_y1)], "#334155", width=1.1, dash=4, gap=4)
    draw_dot(draw, hx, hy_e, 4.5, EMERALD, halo=(52, 211, 153, 60))
    draw_dot(draw, hx, hy_e, 2.0, "#0b111d")
    draw_dot(draw, hx, hy_t, 5.0, CYAN, halo=(56, 189, 248, 70))
    draw_dot(draw, hx, hy_t, 2.2, "#0b111d")

    # Tooltip card
    tt_x0, tt_y0, tt_x1, tt_y1 = hx + 16, pl_y0 + 18, hx + 178, pl_y0 + 106
    rrect(draw, (tt_x0, tt_y0, tt_x1, tt_y1), radius=8, fill="#111c30", outline=BORDER_STRONG, width=1.0)
    draw_text(draw, tt_x0 + 12, tt_y0 + 16, c["tooltip_epoch"], 10.5, TEXT_PRIMARY, kind="mono_bold", anchor_y="center")
    for idx_t, (lbl, val, col) in enumerate([
        ("train", "0.184", CYAN),
        ("eval", "0.219", EMERALD),
        ("base", "0.271", TEXT_MUTED),
    ]):
        ty = tt_y0 + 38 + idx_t * 19
        draw_dot(draw, tt_x0 + 15, ty, 2.8, col)
        draw_text(draw, tt_x0 + 25, ty, lbl, 10, TEXT_MUTED, kind="mono", anchor_y="center")
        draw_text(draw, tt_x1 - 12, ty, val, 10.5, TEXT_PRIMARY, kind="mono_bold", anchor_y="center", align_right=True)

    # ── Bottom Console / Network DevTools Drawer ───────────────────────────
    dy0 = 662
    draw.rectangle((S(vx0), S(dy0), S(vx1), S(HEIGHT)), fill=BG_DRAWER)
    draw.line((S(vx0), S(dy0), S(vx1), S(dy0)), fill=BORDER_STRONG, width=S(1))

    # Drawer header bar
    draw.rectangle((S(vx0), S(dy0 + 1), S(vx1), S(dy0 + 38)), fill=BG_DRAWER_BAR)
    draw.line((S(vx0), S(dy0 + 38), S(vx1), S(dy0 + 38)), fill=BORDER, width=S(1))

    # Tabs: Console (active) | Network
    draw_text(draw, vx0 + 22, dy0 + 19, c["drawer_console"], 11.5, TEXT_PRIMARY, kind="bold", anchor_y="center")
    draw_pill(draw, vx0 + 82, dy0 + 10, "3", "#7dd3fc", CYAN_BG, CYAN_BORDER, size=9.5, height=18, pad_x=6, kind="mono_bold")
    rrect(draw, (vx0 + 16, dy0 + 35, vx0 + 108, dy0 + 38), radius=1.5, fill=CYAN)

    draw_text(draw, vx0 + 132, dy0 + 19, c["drawer_network"], 11.5, TEXT_MUTED, kind="med", anchor_y="center")
    draw_pill(draw, vx0 + 194, dy0 + 10, "4", TEXT_MUTED, "#141f33", BORDER, size=9.5, height=18, pad_x=6, kind="mono")

    draw_dot(draw, vx0 + 244, dy0 + 19, 2.8, TEAL)
    draw_text(draw, vx0 + 254, dy0 + 19, c["drawer_bridge"], 10.5, TEXT_DIM, kind="mono", anchor_y="center")

    # Copy diagnostics button
    cd_w = measure_text(draw, c["copy_diag"], 11, "med") + 38
    cd_x0 = WIDTH - 20 - cd_w
    rrect(draw, (cd_x0, dy0 + 7, WIDTH - 20, dy0 + 31), radius=6, fill="#132238", outline=CYAN_BORDER, width=1.0)
    draw_copy_icon(draw, cd_x0 + 10, dy0 + 13, "#7dd3fc")
    draw_text(draw, cd_x0 + 28, dy0 + 19, c["copy_diag"], 11, "#7dd3fc", kind="med", anchor_y="center")

    # Sample Console logs
    logs = [
        ("[info]", CYAN, "#0c2538", "14:22:08.112", "[portal-bridge] SSE stream connected -> ./api/events (200 OK)"),
        ("[log] ", TEXT_MUTED, "#141f33", "14:22:09.004", "metrics update: epoch=18 train_loss=0.184 eval_acc=94.6%"),
        ("[warn]", AMBER, AMBER_BG, "14:22:09.418", "[chart] downsampled 2400 -> 240 points for 60fps rendering"),
    ]
    ly = dy0 + 50
    for i, (lvl, lcol, lbg, ts, msg) in enumerate(logs):
        if i == 2:
            draw.rectangle((S(vx0 + 1), S(ly - 8), S(vx1), S(ly + 20)), fill="#1a160c")
        rrect(draw, (vx0 + 18, ly - 3, vx0 + 68, ly + 15), radius=4, fill=lbg)
        draw_text(draw, vx0 + 24, ly + 6, lvl.strip(), 9.5, lcol, kind="mono_bold", anchor_y="center")
        draw_text(draw, vx0 + 82, ly + 6, ts, 10.5, TEXT_DIM, kind="mono", anchor_y="center")
        draw_text(draw, vx0 + 184, ly + 6, msg, 11, TEXT_SECONDARY if i != 2 else "#fde68a", kind="mono", anchor_y="center")
        draw.line((S(vx0 + 16), S(ly + 21), S(vx1 - 16), S(ly + 21)), fill="#131c2e", width=S(1))
        ly += 30

    # Compact Network summary strip
    ny0 = dy0 + 148
    draw.rectangle((S(vx0 + 1), S(ny0), S(vx1), S(HEIGHT)), fill="#0b1220")
    draw.line((S(vx0), S(ny0), S(vx1), S(ny0)), fill=BORDER, width=S(1))
    draw_text(draw, vx0 + 20, ny0 + 19, c["net_label"], 9.5, TEXT_DIM, kind="bold", anchor_y="center")

    net_reqs = [
        ("GET", "./report/", "200", "14ms", "HTML", EMERALD),
        ("GET", "./api/metrics", "200", "6ms", "JSON", EMERALD),
        ("GET", "./api/events", "200", "SSE", "live", VIOLET),
        ("WS", "./ws/live", "101", "4ms", "bi-dir", CYAN),
    ]
    nx_gap = 12
    nx_w = (WIDTH - vx0 - 40 - nx_gap * 3) / 4
    for i, (method, path, code, lat, kind_lbl, col) in enumerate(net_reqs):
        cx0 = vx0 + 20 + i * (nx_w + nx_gap)
        cx1 = cx0 + nx_w
        rrect(draw, (cx0, ny0 + 34, cx1, ny0 + 76), radius=7, fill="#10192b", outline=BORDER_SUBTLE, width=1.0)
        mw = draw_text(draw, cx0 + 10, ny0 + 48, method, 9.5, CYAN if method == "WS" else TEXT_MUTED, kind="mono_bold", anchor_y="center")
        draw_text(draw, cx0 + 16 + mw, ny0 + 48, path, 10, TEXT_PRIMARY, kind="mono", anchor_y="center")
        draw_text(draw, cx0 + 10, ny0 + 65, f"{code} · {lat}", 9.5, col, kind="mono_bold", anchor_y="center")
        draw_text(draw, cx1 - 10, ny0 + 65, kind_lbl, 9.5, TEXT_DIM, kind="mono", anchor_y="center", align_right=True)

    # Downsample to exact 1440x900 RGB PNG
    final = img.convert("RGB").resize((WIDTH, HEIGHT), RESAMPLE_LANCZOS)
    ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    final.save(out_path, format="PNG", optimize=True)


def main() -> None:
    render_screenshot("en", ASSETS_DIR / "screenshot-en.png")
    render_screenshot("zh-CN", ASSETS_DIR / "screenshot-zh-CN.png")
    for name in ["screenshot-en.png", "screenshot-zh-CN.png"]:
        p = ASSETS_DIR / name
        im = Image.open(p)
        print(f"Generated {p} ({im.size[0]}x{im.size[1]}, {p.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
