import base64
import gzip
import hmac
import html.parser
import datetime
import json
from collections import deque
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

BASE = Path(__file__).resolve().parent
CONFIG_PATH = BASE / "bridge_config.json"
# 以下为示例路径：按你的实际项目结构修改。
PROJECT_ROOT = Path(r"C:\Users\<YourName>\Documents\my-project").resolve()
MEMORY_GUARD = Path(r"C:\Users\<YourName>\Documents\my-project\outputs\MEMORY.md").resolve()
CARD_JSON = Path(r"C:\Users\<YourName>\Documents\my-project\outputs\character_card.json").resolve()
CARD_PNG = Path(r"C:\SillyTavern\data\default-user\characters\character.png").resolve()
WORLD_BOOK = Path(r"C:\SillyTavern\data\default-user\worlds\worldbook.json").resolve()
WORLD_SRC = Path(r"C:\Users\<YourName>\Documents\my-project\outputs\worldbook.json").resolve()
LOG_PATH = BASE / "bridge.log"

DEFAULTS = {
    "token": "",
    "host": "127.0.0.1",
    "port": 8765,
    "read_roots": [
        r"C:\Users\<YourName>\Documents",
        r"C:\SillyTavern\data",
    ],
    "write_roots": [
        r"C:\Users\<YourName>\Documents",
    ],
    "command_allowlist": [
        "dir",
        "where",
        "tasklist",
        "echo",
        "whoami",
        "ipconfig",
        "ping",
        "start",
    ],
    "auto_approve_allowlist": True,
    "codex_path": "",
    "codex_cwd": "",
    "codex_timeout": 120,
    "command_timeout": 120,
    "allowed_origins": [
        "http://127.0.0.1:8000",
        "http://localhost:8000",
    ],
        "max_text_bytes": 200_000,
    "vision": {
        "provider": "",            # "" | "gemini" | "ollama"
        "gemini_api_key": "",
        "gemini_model": "gemini-2.5-flash",
        "ollama_url": "http://127.0.0.1:11434",
        "ollama_model": "qwen2.5vl:7b",
        "timeout_seconds": 30,
        "use_windows_ocr": True
    },
}

_pending_approvals = {}
_recent_events = deque(maxlen=30)
_started_at = time.time()
_lock = threading.Lock()


def push_event(event_type: str, message: str) -> None:
    event = {"time": time.strftime("%Y-%m-%d %H:%M:%S"), "type": event_type, "message": message}
    _recent_events.append(event)
    log(f"event: {event_type} {message[:120]}")


def log(message: str) -> None:
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}"
    print(line)
    try:
        with LOG_PATH.open("a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def load_config() -> dict:
    config = dict(DEFAULTS)
    if CONFIG_PATH.exists():
        try:
            data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            config.update(data)
        except (json.JSONDecodeError, OSError) as exc:
            log(f"config load failed: {exc}")
    if not config.get("token"):
        config["token"] = secrets.token_urlsafe(24)
        save_config(config)
        log(f"new token written to {CONFIG_PATH}")
    return config


def save_config(config: dict) -> None:
    CONFIG_PATH.write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")


CONFIG = load_config()
TOKEN = CONFIG["token"]


class TextExtractor(html.parser.HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.parts = []

    def handle_data(self, data: str) -> None:
        text = data.strip()
        if text:
            self.parts.append(text)

    def text(self) -> str:
        return "\n".join(self.parts)



def _quote_unicode_url(url: str) -> str:
    """URL 中的非 ASCII 字符做百分号编码（path/query），netloc 做 IDNA 编码。

    解决中文/含非 ASCII 字符 URL 直接传给 urllib.request.Request 时的
    ascii codec 编码错误；已编码的 %XX 保持原样，不会二次编码。
    """
    parts = urllib.parse.urlsplit(str(url or "").strip())
    netloc = parts.netloc
    try:
        netloc = netloc.encode("idna").decode("ascii")
    except UnicodeError:
        pass
    path = urllib.parse.quote(parts.path, safe="/%:@!$&'()*+,;=~-._")
    query = urllib.parse.quote(parts.query, safe="=%&/?+$,;:@!#[]'()*~-._")
    return urllib.parse.urlunsplit((parts.scheme, netloc, path, query, parts.fragment))


def fetch_bytes(url: str, max_bytes: int = 2_000_000, timeout: int = 15) -> bytes:
    url = _quote_unicode_url(url)
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("only http/https URLs are allowed")
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7",
        "Accept-Encoding": "gzip, deflate",
    }
    last_error = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = resp.read(max_bytes + 1)
                encoding = (resp.headers.get("Content-Encoding") or "").lower()
                if "gzip" in encoding:
                    data = gzip.decompress(data)
                    if len(data) > max_bytes:
                        raise ValueError(f"content too large (>{max_bytes} bytes after decompression)")
                if len(data) > max_bytes:
                    raise ValueError(f"content too large (>{max_bytes} bytes)")
                return data
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError) as exc:
            last_error = exc
            if attempt < 2:
                time.sleep(0.5 * (attempt + 1))
    raise ValueError(f"fetch failed: {last_error}")


def decode_text(data: bytes) -> str:
    # 架构级编码兜底：先 utf-8-sig（兼容 Windows 编辑器带 BOM 的 JSON/MD）→ utf-8 纯 → gbk（中文老文件）→ latin1（1:1映射保底）→ utf-8 ignore
    for enc in ("utf-8-sig", "utf-8", "gbk", "latin1"):
        try:
            return data.decode(enc)
        except (UnicodeDecodeError, LookupError):
            continue
    return data.decode("utf-8", "ignore")


def _clamp_int(value, low: int, high: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return low
    return max(low, min(high, number))


def _parse_bing(text: str, max_results: int) -> list:
    results = []
    blocks = re.split(r'<li class="b_algo"', text)[1:]
    for block in blocks[:max_results]:
        link = re.search(r'<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', block, re.S)
        if not link:
            continue
        href = link.group(1)
        title = re.sub(r"<[^>]+>", "", link.group(2)).strip()
        snippet = ""
        snip_match = re.search(r"<p[^>]*>(.*?)</p>", block, re.S)
        if snip_match:
            snippet = re.sub(r"<[^>]+>", "", snip_match.group(1)).strip()
        results.append({"title": title, "url": href, "snippet": snippet})
    return results


def _parse_duckduckgo(text: str, max_results: int) -> list:
    results = []
    blocks = re.split(r'class="result', text)[1:]
    for block in blocks[:max_results]:
        link = re.search(r'<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>(.*?)</a>', block, re.S)
        if not link:
            continue
        href = link.group(1)
        title = re.sub(r"<[^>]+>", "", link.group(2)).strip()
        snippet = ""
        snip = re.search(r'class="result__snippet"[^>]*>(.*?)</a>', block, re.S)
        if snip:
            snippet = re.sub(r"<[^>]+>", "", snip.group(1)).strip()
        results.append({"title": title, "url": href, "snippet": snippet})
    return results


def web_search(query: str, max_results: int = 5) -> list:
    max_results = _clamp_int(max_results, 1, 20)
    query = str(query or "").strip()
    if not query:
        raise ValueError("query is required")
    bing_url = (
        "https://www.bing.com/search?q="
        + urllib.parse.quote(query)
        + "&setlang=zh-hans&count="
        + str(max_results)
    )
    try:
        raw = fetch_bytes(bing_url, max_bytes=1_000_000, timeout=20)
        results = _parse_bing(decode_text(raw), max_results)
        if results:
            return results
    except Exception as exc:
        log(f"bing search failed, trying fallback: {exc}")
    ddg_url = "https://html.duckduckgo.com/html/?q=" + urllib.parse.quote(query)
    try:
        raw = fetch_bytes(ddg_url, max_bytes=1_000_000, timeout=20)
        return _parse_duckduckgo(decode_text(raw), max_results)
    except Exception as exc:
        log(f"duckduckgo search fallback failed: {exc}")
    raise ValueError("web search returned no results")


def open_url(url: str, max_chars: int = 8000) -> str:
    url = str(url or "").strip()
    if not re.match(r"^https?://", url, re.IGNORECASE):
        raise ValueError("open_url requires an http/https URL")
    max_chars = _clamp_int(max_chars, 500, 100_000)
    raw = fetch_bytes(url)
    text = decode_text(raw)
    if "\x00" in text[:4096]:
        raise ValueError("binary content")
    parser = TextExtractor()
    parser.feed(text)
    return parser.text()[:max_chars]


def normalized(path: Path) -> str:
    return str(path.resolve()).lower().rstrip("\\/")


def in_roots(path: Path, roots) -> bool:
    target = normalized(path)
    for root in roots:
        root_path = normalized(Path(root))
        if target == root_path or target.startswith(root_path + "\\"):
            return True
    return False


def resolve_input_path(path: str) -> Path:
    """统一路径解析入口：所有本地文件操作必须经过这里
    架构约束：
      1. 绝对路径 → 规范化后检查沙箱 in_roots
      2. 相对路径 → 以 PROJECT_ROOT 为基准（不以 CWD，CWD 随 start_all 工作目录保证但代码不依赖它）
      3. URL → 显式拒绝，调用方应先转 open_url（避免 Path('http://...') 在 Windows 下把 / 转成 \\）
      4. 解析后若跳出 PROJECT_ROOT（../../../etc/passwd 类逃逸）→ 仍然允许 in_roots 最终把关，但此处打 debug 便于排障
    """
    raw = str(path or "").strip()
    if re.match(r"^https?://", raw, re.IGNORECASE):
        raise ValueError(f"resolve_input_path called on URL '{raw[:80]}' — use open_url() instead")
    p = Path(raw)
    if not p.is_absolute():
        p = (PROJECT_ROOT / p)
    resolved = p.resolve()
    # 沙箱逃逸预警：resolve 后若不在 PROJECT_ROOT 下（符号链接/.. 穿越）→ 此处记录debug，in_roots仍会最终拦截
    try:
        resolved.relative_to(PROJECT_ROOT)
    except ValueError:
        import logging as _lg
        _lg.debug("resolve_input_path escaped PROJECT_ROOT: %s -> %s", raw, str(resolved))
    return resolved



def _extract_docx_text(path) -> str:
    """提取 Word .docx/.docm 文档纯文本（zip 容器内的 word/document.xml），标准库实现。"""
    import zipfile
    from xml.etree import ElementTree as ET
    W_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    with zipfile.ZipFile(path) as z:
        xml_bytes = z.read("word/document.xml")
    root = ET.fromstring(xml_bytes)
    lines = []
    for p in root.iter(W_NS + "p"):
        lines.append("".join(t.text or "" for t in p.iter(W_NS + "t")))
    return "\n".join(lines)

def _extract_doc_text(path) -> str:
    """提取老式 .doc（OLE2 复合文档）纯文本。

    Word 97-2003 .doc 是 OLE2 容器：正文在 WordDocument 流中，按 FIB 的
    fcMin/fcMac 切片后按 UTF-16LE 解码。依赖 olefile（纯 Python）；
    olefile 不可用时回退整流解码（可能含少量头部噪音）。
    """
    import struct as _st
    try:
        import olefile as _ole
        ole = _ole.OleFileIO(str(path))
        try:
            wd = ole.openstream("WordDocument").read()
        finally:
            ole.close()
    except Exception:
        wd = Path(path).read_bytes()
    fc_min = _st.unpack("<I", wd[0x18:0x1C])[0] if len(wd) >= 0x20 else 0
    fc_mac = _st.unpack("<I", wd[0x1C:0x20])[0] if len(wd) >= 0x20 else 0
    body = wd[fc_min:fc_mac] if 0 < fc_min < fc_mac <= len(wd) else wd
    return _clean_doc_text(body.decode("utf-16-le", errors="ignore"))


def _is_doc_keep_char(ch: str) -> bool:
    """.doc 正文可保留字符：中文（含生僻）/CJK 标点/ASCII 可打印/常见标点/换行。"""
    o = ord(ch)
    if ch in "\n\r\t":
        return True
    if 0x4E00 <= o <= 0x9FFF or 0x3000 <= o <= 0x303F or 0xFF00 <= o <= 0xFFEF:
        return True
    if 0x20 <= o <= 0x7E:
        return True
    if o in (0x2013, 0x2014, 0x2018, 0x2019, 0x201C, 0x201D, 0x2026, 0x00B7):
        return True
    return False


def _clean_doc_text(raw: str) -> str:
    """清理 .doc 提取文本：剔除嵌入对象产生的乱码段，再保留中文/ASCII/标点/换行。

    嵌入对象（公式/文本框/绘图）的二进制被 UTF-16LE 误读后会产生大量非正文
    字符（如 U+0800 偏移表、生僻字碎片）。滑动窗口统计非保留字符密度，
    连续高密度区段整体剔除（含边缘缓冲），避免乱码残留在正文中间。
    """
    n = len(raw)
    bad = [not _is_doc_keep_char(c) for c in raw]
    window, min_bad, min_run, pad = 8, 3, 6, 2
    mark = [False] * n
    cnt = sum(bad[:window])
    for i in range(n):
        if cnt >= min_bad:
            mark[i] = True
        if i + window < n:
            cnt += bad[i + window] - bad[i]
    parts = []
    i = 0
    while i < n:
        if mark[i]:
            j = i
            while j < n and mark[j]:
                j += 1
            if j - i >= min_run:
                parts.append("\n")
                i = min(n, j + pad)
                continue
        parts.append(raw[i])
        i += 1
    out = []
    for ch in "".join(parts):
        out.append(ch if _is_doc_keep_char(ch) else " ")
    text = re.sub(r"[ \t]+", " ", "".join(out))
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def _extract_binary_strings(path) -> str:
    """提取二进制可执行文件（.dll/.exe/.pyd 等）的可读信息：文件头 + 类型/方法名 + 字符串。

    .NET 程序集（Unity mod 常见）的元数据 #Strings 堆为 UTF-8，类型/方法/字段名可直接提取；
    其余字符串按 UTF-16LE（.NET 资源）与 ASCII 双通道提取。返回头部摘要 + 字符串清单，
    供模型理解代码内容与规模（替代直接报 binary file）。
    """
    import struct as _st
    data = Path(path).read_bytes()
    lines = []
    size = len(data)
    lines.append(f"[二进制程序集] 文件 {Path(path).name}，大小 {size} 字节")
    is_net = False
    if data[:2] == b"MZ" and size > 0x40:
        try:
            pe_off = _st.unpack("<I", data[0x3C:0x40])[0]
            if data[pe_off:pe_off + 4] == b"PE\x00\x00":
                opt = pe_off + 24
                magic = _st.unpack("<H", data[opt:opt + 2])[0]
                dd = opt + (112 if magic == 0x20B else 96)
                if dd + 14 * 8 + 4 <= size:
                    net_rva = _st.unpack("<I", data[dd + 14 * 8: dd + 14 * 8 + 4])[0]
                    is_net = net_rva != 0
        except Exception:
            pass
    if is_net:
        lines.append("类型: .NET 托管程序集（可提取类型/方法/字段名）")
    elif b"BSJB" in data[:65536]:
        is_net = True
        lines.append("类型: .NET 托管程序集（BSJB 签名）")
    else:
        lines.append("类型: 原生二进制（非 .NET）")

    # 提取 ASCII / UTF-16LE 可读串
    ascii_strs = []
    for m in re.finditer(rb"[\x20-\x7E]{4,}", data):
        t = m.group(0).decode("ascii", "ignore")
        if re.fullmatch(r"[\d\s\.\-\_]+", t):
            continue
        ascii_strs.append(t)
    utf16_raw = data.decode("utf-16-le", errors="ignore")
    utf16_strs = []
    for m in re.finditer(r"[\u0020-\u007E\u4E00-\u9FFF\u3000-\u303F]{5,}", utf16_raw):
        t = m.group(0)
        if re.fullmatch(r"[\d\s\.\-\_]+", t):
            continue
        utf16_strs.append(t)
    seen = set()
    merged = []
    for t in ascii_strs + utf16_strs:
        if t not in seen:
            seen.add(t)
            merged.append(t)
    lines.append(f"可读字符串 {len(merged)} 条")
    # 类型/方法名优先展示（含点或 PascalCase 短串）
    names = [t for t in merged if ("." in t and len(t) < 70) or re.match(r"^[A-Z][A-Za-z0-9_]+$", t)]
    if names:
        lines.append(f"类型/方法/字段名 {len(names)} 条：")
        for t in names[:120]:
            lines.append("  " + t)
    return "\n".join(lines)


def _clean_unicode_surrogates(text: str) -> str:
    """清洗文本中的孤立代理字符（部分 PDF/二进制提取会产生），避免 JSON/UTF-8 编码失败。"""
    try:
        return text.encode("utf-8", errors="replace").decode("utf-8", errors="replace")
    except Exception:
        return text


def _extract_pdf_text(path) -> str:
    """PDF 文本提取（pypdf；纯文本层，扫描件无文本层时如实说明）。"""
    try:
        import pypdf
        reader = pypdf.PdfReader(str(path))
        parts = []
        for page in reader.pages:
            t = _clean_unicode_surrogates(page.extract_text() or "")
            if t.strip():
                parts.append(t.strip())
        head = f"[PDF] 共 {len(reader.pages)} 页\n"
        return head + "\n\n".join(parts)
    except Exception as exc:
        return f"[PDF 读取失败] {exc}"


def _extract_xlsx_text(path) -> str:
    """Excel .xlsx 文本提取：sharedStrings + 各 sheet 内联文本（标准库 zipfile + XML）。"""
    import zipfile
    from xml.etree import ElementTree as ET
    NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    shared = []
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        if "xl/sharedStrings.xml" in names:
            root = ET.fromstring(z.read("xl/sharedStrings.xml"))
            for si in root.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}si"):
                txt = "".join(t.text or "" for t in si.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t"))
                if txt.strip():
                    shared.append(txt)
        sheets = [n for n in names if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")]
        sheet_texts = []
        for sn in sorted(sheets):
            try:
                root = ET.fromstring(z.read(sn))
            except Exception:
                continue
            rows = []
            for row in root.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}row"):
                cells = []
                for c in row.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}c"):
                    v = c.find("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}v")
                    is_ = c.find("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}is")
                    txt = ""
                    if is_ is not None:
                        txt = "".join(t.text or "" for t in is_.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t"))
                    elif v is not None and v.text:
                        t_attr = c.get("t")
                        if t_attr == "s":
                            try:
                                idx = int(v.text)
                                if 0 <= idx < len(shared):
                                    txt = shared[idx]
                            except Exception:
                                txt = v.text
                        else:
                            txt = v.text
                    if txt:
                        cells.append(txt)
                if cells:
                    rows.append(" | ".join(cells))
            if rows:
                sheet_texts.append(f"--- {sn} ---\n" + "\n".join(rows[:200]))
        return "[Excel] " + "\n\n".join(sheet_texts) if sheet_texts else "[Excel] 无文本内容"


def _extract_pptx_text(path) -> str:
    """PPT .pptx 文本提取：各 slide 的 <a:t> 文本（标准库 zipfile + XML）。"""
    import zipfile
    from xml.etree import ElementTree as ET
    A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
    slides = []
    with zipfile.ZipFile(path) as z:
        names = sorted(n for n in z.namelist() if n.startswith("ppt/slides/slide") and n.endswith(".xml"))
        for sn in names:
            try:
                root = ET.fromstring(z.read(sn))
            except Exception:
                continue
            texts = [t.text or "" for t in root.iter(A + "t")]
            lines = [t for t in texts if t.strip()]
            if lines:
                slides.append(f"--- {sn} ---\n" + "\n".join(lines))
    return "[PPT] " + "\n\n".join(slides) if slides else "[PPT] 无文本内容"


def _extract_epub_text(path) -> str:
    """EPUB 文本提取：所有 .xhtml/.html 内容去标签（标准库 zipfile + 正则）。"""
    import zipfile
    parts = []
    with zipfile.ZipFile(path) as z:
        names = [n for n in z.namelist() if n.lower().endswith((".xhtml", ".html", ".htm"))]
        for n in names[:60]:
            try:
                raw = z.read(n).decode("utf-8", errors="ignore")
            except Exception:
                continue
            text = re.sub(r"<[^>]+>", " ", raw)
            text = re.sub(r"\s+", " ", text).strip()
            if len(text) > 20:
                parts.append(text[:3000])
    return "[EPUB] " + "\n\n".join(parts[:30]) if parts else "[EPUB] 无文本内容"


def _extract_archive_text(path) -> str:
    """ZIP 压缩包：列出条目 + 提取前几个文本文件的预览（标准库 zipfile）。"""
    import zipfile
    try:
        z = zipfile.ZipFile(path)
    except Exception as exc:
        return f"[ZIP 读取失败] {exc}"
    names = z.namelist()
    head = f"[ZIP] 共 {len(names)} 个条目\n"
    lines = [head]
    for n in names[:60]:
        lines.append("- " + n + (f" ({z.getinfo(n).file_size} B)" if not n.endswith("/") else ""))
    if len(names) > 60:
        lines.append(f"... 等 {len(names)} 个条目")
    text_ext = (".txt", ".md", ".json", ".xml", ".csv", ".srt", ".ini", ".log", ".yaml", ".yml", ".py", ".js", ".cs", ".csproj")
    previews = 0
    for n in names:
        if previews >= 3:
            break
        if not n.lower().endswith(text_ext):
            continue
        try:
            data = z.read(n)
            if b"\x00" in data[:1024]:
                continue
            content = decode_text(data)
            lines.append(f"\n--- 文件 {n}（前 1500 字）---\n" + content[:1500])
            previews += 1
        except Exception:
            continue
    return "\n".join(lines)



# ================= 视觉通道：外部视觉模型 + Windows 离线 OCR =================
VISION_PROMPT = (
    "请仔细描述这张图片的画面内容，供一个纯文本角色扮演模型使用。"
    "按以下结构输出（中文）：\n"
    "1. 整体：画面类型（插画/照片/截图/UI/表格/文档等）、主体与构图、氛围；\n"
    "2. 人物：数量、外貌（发型/瞳色/服装颜色与款式/表情/姿态）、互动关系；\n"
    "3. 环境：背景、场景、物品、光线与色调；\n"
    "4. 文字：图中出现的所有文字内容（标题/台词/按钮/标签等），逐条原样列出；没有就写“无”。\n"
    "只描述客观可见内容，不做过度解读；不确定的地方标注“可能/无法确认”。"
)


def _vision_cfg() -> dict:
    cfg = dict(DEFAULTS.get("vision", {}))
    cfg.update(CONFIG.get("vision") or {})
    return cfg


def _image_to_base64(path: Path):
    """返回 (mime, base64)。常见格式原样读入；GIF/BMP 或超大图用 PIL 转 RGB PNG 并压缩。"""
    ext = path.suffix.lower()
    mime_map = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}
    raw = path.read_bytes()
    if ext in mime_map and len(raw) <= 10_000_000:
        return mime_map[ext], base64.b64encode(raw).decode("ascii")
    try:
        from PIL import Image
        import io as _io
        with Image.open(path) as im:
            im = im.convert("RGB")
            im.thumbnail((1024, 1024), Image.LANCZOS)
            buf = _io.BytesIO()
            im.save(buf, format="PNG")
        return "image/png", base64.b64encode(buf.getvalue()).decode("ascii")
    except Exception as exc:
        raise ValueError(f"image encode failed: {exc}")



def _http_post_json(url: str, payload: dict, headers: dict, timeout: float) -> dict:
    """带硬性截止的 POST JSON：DNS/连接/TLS 挂起时也按 timeout 返回（守护线程兜底）。

    直连 Google 等境外端点时，socket 超时覆盖不到 getaddrinfo/connect 的长时间挂起，
    若没有这层截止，read_file 会被卡死整个调用。超时后线程留在后台自生自灭，
    不影响桥主线程，调用方按“失败”回退到离线 OCR/ASCII。
    """
    result = {}

    def worker():
        try:
            req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=min(timeout, 180)) as resp:
                result["data"] = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            result["error"] = exc

    t = threading.Thread(target=worker, daemon=True)
    t.start()
    t.join(timeout)
    if t.is_alive():
        raise TimeoutError(f"vision request timed out after {timeout}s")
    if "error" in result:
        raise result["error"]
    return result["data"]


def _gemini_describe(path: Path, cfg: dict) -> str:
    key = str(cfg.get("gemini_api_key") or "").strip()
    if not key:
        raise ValueError("gemini_api_key is empty")
    model = str(cfg.get("gemini_model") or "gemini-2.5-flash").strip()
    mime, b64 = _image_to_base64(path)
    url = (
        "https://generativelanguage.googleapis.com/v1beta/models/"
        + urllib.parse.quote(model)
        + ":generateContent?key="
        + urllib.parse.quote(key)
    )
    payload = {
        "contents": [{"parts": [{"text": VISION_PROMPT}, {"inline_data": {"mime_type": mime, "data": b64}}]}],
        "generationConfig": {"temperature": 0.3, "maxOutputTokens": 2048},
    }
    data = _http_post_json(
        url, payload, {"Content-Type": "application/json"},
        _clamp_int(cfg.get("timeout_seconds"), 10, 180),
    )
    parts = (data.get("candidates") or [{}])[0].get("content", {}).get("parts") or []
    text = "\n".join(str(p.get("text", "")) for p in parts if p.get("text"))
    if not text:
        raise ValueError("gemini returned no text")
    return text.strip()


def _ollama_describe(path: Path, cfg: dict) -> str:
    url = str(cfg.get("ollama_url") or "http://127.0.0.1:11434").strip().rstrip("/")
    model = str(cfg.get("ollama_model") or "qwen2.5vl:7b").strip()
    _mime, b64 = _image_to_base64(path)
    payload = {"model": model, "prompt": VISION_PROMPT, "images": [b64], "stream": False}
    data = _http_post_json(
        url + "/api/generate", payload, {"Content-Type": "application/json"},
        _clamp_int(cfg.get("timeout_seconds"), 10, 300),
    )
    text = str(data.get("response") or "").strip()
    if not text:
        raise ValueError("ollama returned no text")
    return text


def _windows_ocr(path: Path) -> str:
    """Windows WinRT 离线 OCR（无网络、无额外安装），返回图中文字或空串。"""
    script = BASE / "windows_ocr.ps1"
    if not script.exists():
        return ""
    cmd = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script), "-ImagePath", str(path), "-Json"]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=120)
    except Exception as exc:
        log(f"windows_ocr run failed: {exc}")
        return ""
    if proc.returncode != 0:
        return ""
    out = proc.stdout.decode("utf-8", errors="replace").strip()
    if not out:
        return ""
    try:
        data = json.loads(out)
    except json.JSONDecodeError:
        return out.strip()
    return str(data.get("result") or "").strip()


def _vision_describe(path: Path) -> str:
    """尝试配置的视觉模型（gemini/ollama）；失败返回空串，由调用方回退 OCR/ASCII。"""
    cfg = _vision_cfg()
    provider = str(cfg.get("provider") or "").strip().lower()
    if provider == "gemini":
        try:
            text = _gemini_describe(path, cfg)
            log(f"vision gemini ok: {path.name}")
            return text
        except Exception as exc:
            log(f"vision gemini failed: {exc}")
            return ""
    if provider == "ollama":
        try:
            text = _ollama_describe(path, cfg)
            log(f"vision ollama ok: {path.name}")
            return text
        except Exception as exc:
            log(f"vision ollama failed: {exc}")
            return ""
    return ""


def _image_info(path) -> str:
    """图片信息：元数据 + 视觉描述（Gemini/Ollama 已配置且成功）→ Windows 离线 OCR → ASCII 明暗/色块回退。

    视觉模型已配置并成功时只返回元数据 + [视觉描述]（省 token）；否则补离线 OCR 与
    明暗缩略图/主色调网格，让模型至少能推断构图与色调。
    """
    name = Path(path).name
    try:
        from PIL import Image
        with Image.open(path) as im:
            fmt = im.format or "未知"
            w, h = im.width, im.height
            mode = im.mode
            size = Path(path).stat().st_size
            meta = f"[图片] {name} | 格式 {fmt} | 尺寸 {w}x{h} | 模式 {mode} | 大小 {size} 字节"
            desc = _vision_describe(path)
            if desc:
                return meta + "\n[视觉描述] " + desc + "\n（描述由外部视觉模型生成，细节以描述为准）"
            out = [meta]
            ocr = ""
            if bool(_vision_cfg().get("use_windows_ocr", True)):
                try:
                    ocr = _windows_ocr(path)
                except Exception as exc:
                    log(f"windows_ocr error: {exc}")
            if ocr:
                out.append("--- 图中文字（Windows 离线 OCR） ---")
                out.append(ocr if len(ocr) <= 2000 else ocr[:2000] + "\n...(截断)")
            try:
                g = im.convert("L").resize((24, 16))
                chars = " .:-=+*#%@"
                px = list(g.getdata())
                out.append("--- 明暗缩略图（近似构图；' '=亮 '#@%'=暗） ---")
                for y in range(16):
                    row = ""
                    for x in range(24):
                        v = px[y * 24 + x]
                        row += chars[min(len(chars) - 1, v * len(chars) // 256)]
                    out.append(row)
            except Exception:
                pass
            try:
                small = im.convert("RGB").resize((8, 8))
                colors = list(small.getdata())
                out.append("--- 8x8 主色调网格（十六进制） ---")
                for y in range(8):
                    row = ""
                    for x in range(8):
                        r, g, b = colors[y * 8 + x]
                        row += "#%02x%02x%02x " % (r, g, b)
                    out.append(row.strip())
                tr = sum(c[0] for c in colors) // 64
                tg = sum(c[1] for c in colors) // 64
                tb = sum(c[2] for c in colors) // 64
                out.append(f"平均色调 RGB({tr},{tg},{tb})")
            except Exception:
                pass
            vcfg = _vision_cfg()
            if not str(vcfg.get("provider") or "").strip():
                out.append("（未配置视觉模型：无法识别画面内容。如需真正“看清”，在 bridge_config.json 的 vision 中填入 Gemini API Key（免费，约 250 次/天）或配置本地 Ollama 视觉模型后重启桥。）")
            else:
                out.append("（视觉模型调用失败，已回退离线 OCR + 明暗/色块；详见桥日志）")
            return "\n".join(out)
    except ImportError:
        try:
            st = Path(path).stat()
            return f"[图片] {name} | 大小 {st.st_size} 字节（PIL 未安装，无尺寸/模式信息）"
        except Exception as exc:
            return f"[图片读取失败] {exc}"
    except Exception as exc:
        return f"[图片读取失败] {exc}"


def _extract_document_text(path) -> str:
    """统一文档文本提取入口：按扩展名路由到专用提取器。"""
    ext = Path(path).suffix.lower()
    if ext in (".docx", ".docm"):
        return _extract_docx_text(path)
    if ext == ".doc":
        return _extract_doc_text(path)
    if ext == ".pdf":
        return _extract_pdf_text(path)
    if ext in (".xlsx", ".xlsm"):
        return _extract_xlsx_text(path)
    if ext == ".pptx":
        return _extract_pptx_text(path)
    if ext == ".epub":
        return _extract_epub_text(path)
    if ext == ".zip":
        return _extract_archive_text(path)
    return None


def read_file(path: str, max_chars: int = 0, offset: int = 0) -> str:
    if re.match(r"^https?://", str(path).strip(), re.IGNORECASE):
        return open_url(str(path).strip())
    p = resolve_input_path(path)
    if not in_roots(p, CONFIG["read_roots"]):
        raise PermissionError("path is outside read roots")

    # —— 统一文档提取管线：Word/PDF/Excel/PPT/EPUB/ZIP 按扩展名路由 ——
    _doc_text = _extract_document_text(p)
    if _doc_text is not None:
        start = _clamp_int(offset, 0, max(0, len(_doc_text) - 1))
        end = len(_doc_text)
        if max_chars:
            end = start + _clamp_int(max_chars, 1, CONFIG["max_text_bytes"])
        return _doc_text[start:end]

    # —— 图片：返回基本信息（尺寸/格式），不做 OCR ——
    if p.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"):
        return _image_info(p)

    # —— 二进制可执行文件（.dll/.exe/.pyd/.so 等）：提取类型/方法名与字符串 ——
    if p.suffix.lower() in (".dll", ".exe", ".pyd", ".so", ".bin"):
        text = _extract_binary_strings(p)
        start = _clamp_int(offset, 0, max(0, len(text) - 1))
        end = len(text)
        if max_chars:
            end = start + _clamp_int(max_chars, 1, CONFIG["max_text_bytes"])
        return text[start:end]

    # —— 内存安全读取：不对大文件全量read_bytes()（100MB日志 → 100MB内存→200MB解码文本）
    # UTF-8 最坏 4 字节/字符；按 offset+max_chars 估算字节上限并读入，避免整文件爆内存
    max_text_cap = CONFIG["max_text_bytes"]
    safe_max_chars = _clamp_int(max_chars, 0, max_text_cap) if max_chars else max_text_cap
    # 估算字节上限：(offset + safe_max_chars) * 4，再加一小段余量确保多字节截断不落在字符中间
    est_bytes = (offset + safe_max_chars) * 4 + 64
    try:
        file_size = p.stat().st_size
    except OSError:
        file_size = 0
    if file_size > 0 and file_size <= est_bytes:
        # 小文件直接读全部，简单快速
        data = p.read_bytes()
    else:
        # 大文件：只读到 est_bytes，保证 decode_text 压力可控
        with open(p, "rb") as f:
            data = f.read(est_bytes)
    if b"\x00" in data[:4096]:
        raise ValueError("binary file")
    text = decode_text(data)
    start = _clamp_int(offset, 0, max(0, len(text) - 1))
    if max_chars:
        end = start + _clamp_int(max_chars, 1, max_text_cap)
    else:
        end = len(text)
    return text[start:end]


def list_dir(path: str) -> list:
    p = resolve_input_path(path)
    if not in_roots(p, CONFIG["read_roots"]):
        raise PermissionError("path is outside read roots")
    out = []
    for child in sorted(p.iterdir()):
        try:
            stat = child.stat()
            out.append(
                {
                    "name": child.name,
                    "is_dir": child.is_dir(),
                    "size": stat.st_size,
                }
            )
        except OSError:
            continue
    return out


def locate_file(name: str, root: str = "", max_depth: int = 8, max_results: int = 30) -> list:
    import os as _os
    needle = str(name or "").strip().lower()
    if not needle:
        return []
    roots = [root] if root else CONFIG.get("read_roots", [])
    out = []
    skip = {"node_modules", ".git", "__pycache__", "Codex", "runtimes"}
    for base in roots:
        base_path = Path(base).resolve()
        if not in_roots(base_path, CONFIG["read_roots"]):
            continue
        base_depth = len(base_path.parts)
        for dirpath, dirnames, filenames in _os.walk(base_path, topdown=True):
            cur = Path(dirpath)
            depth = len(cur.parts) - base_depth
            if depth > max_depth:
                dirnames[:] = []
                continue
            dirnames[:] = [d for d in dirnames if d not in skip]
            for fn in filenames:
                if needle in fn.lower():
                    try:
                        fp = cur / fn
                        out.append(
                            {
                                "path": str(fp),
                                "name": fn,
                                "size": fp.stat().st_size,
                            }
                        )
                    except OSError:
                        continue
                    if len(out) >= max_results:
                        return out
    return out


def _normalize_newlines(text: str) -> str:
    return str(text or "").replace("\r\n", "\n").replace("\r", "\n")


def _memory_append_content(current: str, content: str):
    if content.startswith(current):
        return content
    norm_current = _normalize_newlines(current)
    norm_content = _normalize_newlines(content)
    if norm_content.startswith(norm_current):
        delta = norm_content[len(norm_current):].strip()
        if not delta:
            return current
        return current.rstrip("\n") + "\n\n" + delta + "\n"
    return None


def write_file(path: str, content: str) -> str:
    p = resolve_input_path(path)
    if not in_roots(p, CONFIG["write_roots"]):
        raise PermissionError("path is outside write roots")
    if p == CARD_PNG:
        raise PermissionError(
            "禁止直接写安装版角色卡 PNG；请改源文件 outputs/character_card.json，写入后会自动重建角色卡"
        )
    if p == MEMORY_GUARD and p.exists():
        current = p.read_text(encoding="utf-8")
        merged = _memory_append_content(current, content)
        if merged is None:
            raise PermissionError(
                "MEMORY.md 禁止整文件覆盖；只允许以当前内容为前缀的追加（写档块或 memory_append.py），或只把新增段落追加到末尾"
            )
        content = merged
    if p == CARD_JSON:
        try:
            json.loads(content)
        except json.JSONDecodeError as exc:
            raise PermissionError(f"角色卡 JSON 不合法，已拒绝写入: {exc}")
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")
    if p == CARD_JSON:
        # 示例：角色卡更新后自动重建（改为你的实际重建脚本路径，或删掉这段）
        script = r"C:\Users\<YourName>\Documents\my-project\work\rebuild_card.py"
        proc = subprocess.run(
            [sys.executable, script],
            capture_output=True,
            timeout=120,
            cwd=r"C:\Users\<YourName>\Documents\my-project",
        )
        out = decode_text(proc.stdout or b"") + decode_text(proc.stderr or b"")
        return str(p) + " | 角色卡已自动重建：" + (out[-800:] or "ok")
    return str(p)


def memory_read(max_chars: int = 0) -> str:
    if not MEMORY_GUARD.exists():
        return "# MEMORY.md\n\n## 当前状态\n\n- 待初始化\n"
    text = MEMORY_GUARD.read_text(encoding="utf-8")
    if max_chars:
        return text[:_clamp_int(max_chars, 1, CONFIG["max_text_bytes"])]
    return text


# memory_append 模块延迟加载：避免在 bridge import 阶段就触发 paths 初始化，且统一用 work/memory_append.py 的秒级写档实现
_memory_append_module = None


def _load_memory_append():
    global _memory_append_module
    if _memory_append_module is not None:
        return _memory_append_module
    work_dir = PROJECT_ROOT / "work"
    if str(work_dir) not in sys.path:
        sys.path.insert(0, str(work_dir))
    import memory_append as mod  # type: ignore

    _memory_append_module = mod
    return _memory_append_module


def memory_append(content: str) -> str:
    """统一入口：调用 work/memory_append.py 中的 append_entry，
    自动注入秒级时间戳 + 归属日期字段 + 插到「[滚动] 会话写档记录」section 顶部。
    """
    line = str(content or "").strip()
    if not line:
        raise ValueError("content is required")
    mod = _load_memory_append()
    target = mod.append_entry(line)
    return "memory appended with timestamps: " + str(target)


def _worldbook_data() -> dict:
    return json.loads(WORLD_BOOK.read_text(encoding="utf-8"))


def worldbook_list() -> list:
    data = _worldbook_data()
    entries = data.get("entries", {})
    out = []
    for uid, entry in sorted(entries.items(), key=lambda kv: int(kv[0]) if str(kv[0]).lstrip("-").isdigit() else 0):
        out.append({
            "uid": str(uid),
            "comment": str(entry.get("comment", "")),
            "key": entry.get("key", []),
            "constant": bool(entry.get("constant", False)),
            "disable": bool(entry.get("disable", False)),
            "chars": len(str(entry.get("content", ""))),
        })
    return out


def worldbook_read(name: str, uid: str) -> str:
    if not str(name or "").strip():
        name = WORLD_BOOK.stem
    if str(name).strip() != WORLD_BOOK.stem:
        raise ValueError("only " + WORLD_BOOK.stem + " worldbook is supported")
    key = str(uid or "").strip()
    if not key:
        raise ValueError("entry uid is required")
    data = _worldbook_data()
    entry = data.get("entries", {}).get(key)
    if not entry:
        available = ",".join(sorted(data.get("entries", {}).keys(), key=lambda x: int(x) if str(x).lstrip("-").isdigit() else 0))
        raise ValueError("worldbook entry not found: " + key + "（当前可用 uid: " + available + "）")
    return json.dumps(entry, ensure_ascii=False, indent=2)


def worldbook_add(name: str, content: str, comment: str = "", key=None) -> str:
    if not str(name or "").strip():
        name = WORLD_BOOK.stem
    if str(name).strip() != WORLD_BOOK.stem:
        raise ValueError("only " + WORLD_BOOK.stem + " worldbook is supported")
    if not content or not str(content).strip():
        raise ValueError("entry content is required")
    keys = key if isinstance(key, list) else []
    if isinstance(key, str):
        keys = [x.strip() for x in key.split(",") if x.strip()]
    data = _worldbook_data()
    entries = data.setdefault("entries", {})
    nums = [int(k) for k in entries if str(k).lstrip("-").isdigit()]
    new_uid = str(max(nums, default=-1) + 1)
    order = max([int(e.get("order", 0) or 0) for e in entries.values()], default=0) + 10
    entry = {
        "uid": int(new_uid),
        "key": keys or [],
        "keysecondary": [],
        "comment": str(comment or "").strip(),
        "content": str(content),
        "constant": False,
        "selective": True,
        "order": order,
        "position": 0,
        "disable": False,
        "displayIndex": int(new_uid),
        "addMemo": True,
        "group": "",
        "groupOverride": False,
        "groupWeight": 100,
        "sticky": 0,
        "cooldown": 0,
        "delay": 0,
        "probability": 100,
        "depth": 4,
        "useProbability": True,
        "role": None,
        "vectorized": False,
        "excludeRecursion": False,
        "preventRecursion": False,
        "delayUntilRecursion": False,
        "scanDepth": None,
        "caseSensitive": None,
        "matchWholeWords": None,
        "useGroupScoring": None,
        "automationId": "",
    }
    entries[new_uid] = entry
    text = json.dumps(data, ensure_ascii=False, indent=2)
    WORLD_BOOK.write_text(text, encoding="utf-8")
    WORLD_SRC.write_text(text, encoding="utf-8")
    return "worldbook entry " + new_uid + " added"

def worldbook_update(name: str, uid: str, content: str, comment: str = "") -> str:
    if not str(name or "").strip():
        name = "worldbook"
    if str(name).strip() != "worldbook":
        raise ValueError("only worldbook is supported")
    key = str(uid or "").strip()
    if not key:
        raise ValueError("entry uid is required")
    if not content or not content.strip():
        raise ValueError("entry content is required")
    data = json.loads(WORLD_BOOK.read_text(encoding="utf-8"))
    entries = data.get("entries", {})
    if key not in entries:
        raise ValueError("worldbook entry not found: " + key)
    entries[key]["content"] = content
    if str(comment or "").strip():
        entries[key]["comment"] = str(comment).strip()
    text = json.dumps(data, ensure_ascii=False, indent=2)
    WORLD_BOOK.write_text(text, encoding="utf-8")
    WORLD_SRC.write_text(text, encoding="utf-8")
    return "worldbook entry " + key + " updated"


def worldbook_delete(name: str, uid: str) -> str:
    if not str(name or "").strip():
        name = "worldbook"
    if str(name).strip() != "worldbook":
        raise ValueError("only worldbook is supported")
    key = str(uid or "").strip()
    if not key:
        raise ValueError("entry uid is required")
    data = json.loads(WORLD_BOOK.read_text(encoding="utf-8"))
    entries = data.get("entries", {})
    if key not in entries:
        raise ValueError("worldbook entry not found: " + key)
    removed = entries.pop(key)
    archive_dir = Path(r"C:\Users\<YourName>\Documents\my-project\outputs\archive")
    archive_dir.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    archive = archive_dir / ("worldbook_removed_" + stamp + "_" + key + ".json")
    archive.write_text(json.dumps(removed, ensure_ascii=False, indent=2), encoding="utf-8")
    text = json.dumps(data, ensure_ascii=False, indent=2)
    WORLD_BOOK.write_text(text, encoding="utf-8")
    WORLD_SRC.write_text(text, encoding="utf-8")
    return "worldbook entry " + key + " deleted, archived to " + archive.name


def run_command(command: str) -> str:
    lower = command.strip().lower()
    allowed = any(lower.startswith(prefix) for prefix in CONFIG["command_allowlist"])
    if not allowed and not CONFIG.get("auto_approve_allowlist"):
        return _request_approval("command", {"command": command}, f"运行命令: {command}")
    timeout = int(CONFIG.get("command_timeout", 120))
    proc = subprocess.run(
        ["cmd", "/c", command],
        capture_output=True,
        timeout=timeout,
    )
    text = decode_text(proc.stdout or b"") + decode_text(proc.stderr or b"")
    return text[-8000:] or "(no output)"


def open_app(name: str, url: str = "", path: str = "") -> str:
    if str(path).strip():
        target = resolve_input_path(path)
        if not in_roots(target, CONFIG["read_roots"]):
            raise PermissionError("path is outside read roots")
        import os as _os
        _os.startfile(str(target))
        return f"opened path: {target}"
    apps = {
        "notepad": ["notepad.exe"],
        "explorer": ["explorer.exe"],
        "calculator": ["calc.exe"],
        "taskmgr": ["taskmgr.exe"],
        "cmd": ["cmd.exe"],
        "paint": ["mspaint.exe"],
    }
    key = name.lower()
    if key in ("browser", "edge", "chrome"):
        import webbrowser

        webbrowser.open(url or "https://www.bing.com", new=2)
        return f"opened browser: {url or 'https://www.bing.com'}"
    if key in ("codex", "codex-cli"):
        subprocess.Popen([CONFIG["codex_path"], "--version"])
        return "launched codex cli"
    if key in apps:
        subprocess.Popen(apps[key])
        return f"opened {key}"
    raise ValueError(f"unknown app: {name}")


def run_codex(task: str, cwd: str = "") -> str:
    workdir = cwd or CONFIG.get("codex_cwd") or str(Path.home())
    codex = CONFIG.get("codex_path")
    if not codex or not Path(codex).exists():
        return "codex cli not found; set codex_path in bridge_config.json"
    cmd = [
        codex,
        "exec",
        "--skip-git-repo-check",
        "--sandbox",
        "workspace-write",
        "--ephemeral",
        "-C",
        workdir,
        task,
    ]
    timeout = int(CONFIG.get("codex_timeout", 120))
    home = os.environ.get("USERPROFILE") or os.environ.get("HOME") or str(Path.home())
    env = os.environ.copy()
    env.setdefault("HOME", home)
    env.setdefault("USERPROFILE", home)
    temp_home = Path(CONFIG.get("codex_cwd") or home) / "computer-bridge" / f"codex_home_{os.getpid()}_{int(time.time() * 1000)}"
    try:
        temp_home.mkdir(parents=True, exist_ok=True)
        for name in ("auth.json", "config.toml", "cc-switch-model-catalog.json"):
            src = Path(home) / ".codex" / name
            if src.exists():
                import shutil
                shutil.copy2(src, temp_home / name)
        env["CODEX_HOME"] = str(temp_home)
    except Exception:
        env["CODEX_HOME"] = os.path.join(home, ".codex")
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        stdin=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
        env=env,
    )
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                capture_output=True,
                timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired):
            pass
        return f"codex timed out after {timeout}s"
    finally:
        try:
            import shutil
            shutil.rmtree(temp_home, ignore_errors=True)
        except Exception:
            pass
    text = decode_text(out or b"") + decode_text(err or b"")
    return text[-12000:] or "(no output)"


def _request_approval(kind: str, payload: dict, prompt: str) -> dict:
    approval_id = secrets.token_hex(8)
    with _lock:
        now = time.time()
        for key in list(_pending_approvals):
            if now - _pending_approvals[key].get("ts", 0) > 600:
                del _pending_approvals[key]
        _pending_approvals[approval_id] = {"kind": kind, "payload": payload, "prompt": prompt, "ts": now}
    return {
        "need_approval": True,
        "approval_id": approval_id,
        "prompt": prompt,
    }


def respond_approval(approval_id: str, allow: bool) -> dict:
    with _lock:
        item = _pending_approvals.pop(approval_id, None)
    if item is None:
        return {"ok": False, "error": "approval not found"}
    if not allow:
        return {"ok": True, "result": "denied"}
    kind = item["kind"]
    payload = item["payload"]
    if kind == "command":
        return {"ok": True, "result": run_command(payload["command"])}
    if kind == "codex":
        return {"ok": True, "result": run_codex(payload["task"], payload.get("cwd", ""))}
    return {"ok": True, "result": "approved"}


_explore_times = []
_search_times = []
_search_budget = 0
_search_budget_lock = threading.Lock()
_explore_lock = threading.Lock()


def _throttle(bucket, limit: int, window: float) -> bool:
    """通用节流：窗口内超过 limit 次则拒绝（bucket 为时间戳列表）。"""
    now = time.time()
    with _explore_lock:
        bucket[:] = [t for t in bucket if now - t < window]
        bucket.append(now)
        return len(bucket) > limit


def _search_throttled() -> bool:
    """web_search 双重节流：
    1) 20 秒窗口内超 6 次拒绝（防密集换词）；
    2) 3 分钟任务级预算 12 次，超限后 60 秒冷却（防拉开间隔无限搜索）。
    """
    global _search_budget
    if _throttle(_search_times, 6, 20.0):
        return True
    now = time.time()
    with _search_budget_lock:
        if _search_budget == 0 or now - _search_budget > 180.0:
            _search_budget = now
            return False
        _search_times.append(now)  # 预算内计数也进窗口（后续 20s 节流继续生效）
        return _throttle(_search_times, 12, 180.0)


def _explore_throttled() -> bool:
    """探索类调用节流：20 秒窗口内 list_dir/locate_file 超过 6 次则拒绝（防目录空转）。"""
    return _throttle(_explore_times, 6, 20.0)


def dispatch(tool: str, body: dict):
    body = body if isinstance(body, dict) else {}
    try:
        if tool in ("list_dir", "locate_file") and _explore_throttled():
            log("exploration throttled (list_dir/locate_file burst)")
            return {"ok": False, "error": "exploration throttled: 目录探索过频（20 秒内超 6 次）。本任务不要再列目录——直接基于已有信息回答，或向用户索要具体文件路径"}
        if tool == "list_dir":
            res = list_dir(str(body.get("path", "")))
            text = "\n".join(str(x) for x in res) if isinstance(res, list) else str(res)
            return {"ok": True, "result": text + "\n（请基于以上目录直接定位并回答，不要只写「我看看/先找找」这类过渡语。）"}
        if tool == "web_search" and not str(body.get("query", "")).startswith("verify:") and _search_throttled():
            log("search throttled (web_search burst)")
            return {"ok": False, "error": "search throttled: 搜索过频（20 秒内超 6 次）。本任务不要再换词搜索——直接基于已有信息回答，或向用户索要资料/用 open_url 打开具体页面"}
        if tool == "web_search":
            res = web_search(str(body.get("query", "")), _clamp_int(body.get("max", 5), 1, 20))
            text = "\n".join(str(x) for x in res) if isinstance(res, list) else str(res)
            return {"ok": True, "result": text + "\n（请基于以上搜索结果直接输出完整回答；不要只写「我搜一下/重新搜/先查」这类过渡语，过渡语不算回复。若结果不足以回答，如实说明并请用户提供资料。）"}
        if tool == "open_url":
            return {"ok": True, "result": open_url(str(body.get("url", "")), _clamp_int(body.get("max_chars", 8000), 500, 100_000))}
        if tool == "read_file":
            return {"ok": True, "result": read_file(str(body.get("path", "")), _clamp_int(body.get("max_chars", 0), 1, CONFIG["max_text_bytes"]) if body.get("max_chars") else 0, _clamp_int(body.get("offset", 0), 0, 10_000_000))}
        if tool == "locate_file":
            return {"ok": True, "result": locate_file(str(body.get("name", "")), str(body.get("root", "")), _clamp_int(body.get("max_depth", 8), 1, 20), _clamp_int(body.get("max_results", 30), 1, 200))}
        if tool == "write_file":
            return {"ok": True, "result": write_file(str(body.get("path", "")), str(body.get("content", "")))}
        if tool == "memory_read":
            return {"ok": True, "result": memory_read(_clamp_int(body.get("max_chars", 0), 1, CONFIG["max_text_bytes"]) if body.get("max_chars") else 0)}
        if tool == "memory_append":
            return {"ok": True, "result": memory_append(str(body.get("content", "")))}
        if tool == "worldbook_list":
            return {"ok": True, "result": worldbook_list()}
        if tool == "worldbook_read":
            return {"ok": True, "result": worldbook_read(str(body.get("name", "")), str(body.get("uid", "")))}
        if tool == "worldbook_add":
            return {"ok": True, "result": worldbook_add(str(body.get("name", "")), str(body.get("content", "")), str(body.get("comment", "")), body.get("key"))}
        if tool == "worldbook_update":
            return {"ok": True, "result": worldbook_update(str(body.get("name", "")), str(body.get("uid", "")), str(body.get("content", "")), str(body.get("comment", "")))}
        if tool == "worldbook_delete":
            return {"ok": True, "result": worldbook_delete(str(body.get("name", "")), str(body.get("uid", "")))}
        if tool == "run_command":
            command = str(body.get("command", "")).strip()
            if not command:
                return {"ok": False, "error": "command is required"}
            return {"ok": True, "result": run_command(command)}
        if tool == "open_app":
            return {"ok": True, "result": open_app(str(body.get("name", "")), str(body.get("url", "")), str(body.get("path", "")))}
        if tool == "codex":
            task = str(body.get("task", ""))
            if not task:
                return {"ok": False, "error": "task is required"}
            if not CONFIG.get("auto_approve_allowlist"):
                return _request_approval("codex", {"task": task, "cwd": str(body.get("cwd", ""))}, f"调用 Codex 执行: {task}")
            return {"ok": True, "result": run_codex(task, str(body.get("cwd", "")))}
        if tool == "event":
            push_event(str(body.get("type", "event")), str(body.get("message", "")))
            return {"ok": True, "result": "event pushed"}
        if tool == "approval":
            return respond_approval(str(body.get("id", "")), bool(body.get("allow")))
        return {"ok": False, "error": f"unknown tool: {tool}"}
    except Exception as exc:
        log(f"tool {tool} failed: {exc}")
        return {"ok": False, "error": str(exc)}


def _origin_allowed(origin: str) -> bool:
    if not origin:
        return True
    return origin in CONFIG.get("allowed_origins", [])


def _host_allowed(host: str) -> bool:
    host = str(host or "").strip().lower()
    if not host:
        return True
    return host in ("127.0.0.1:8765", "localhost:8765", "[::1]:8765", "127.0.0.1", "localhost", "[::1]")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _cors(self):
        origin = self.headers.get("Origin", "")
        allowed = CONFIG.get("allowed_origins", [])
        self.send_header("Access-Control-Allow-Origin", origin if origin in allowed else "")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Bridge-Token")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _json(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def _check_web_origin(self):
        if not _origin_allowed(self.headers.get("Origin", "")):
            self._json(403, {"ok": False, "error": "origin not allowed"})
            return False
        if not _host_allowed(self.headers.get("Host", "")):
            self._json(403, {"ok": False, "error": "host not allowed"})
            return False
        return True

    def do_GET(self):
        if not self._check_web_origin():
            return
        if self.path == "/health":
            self._json(200, {"ok": True, "service": "computer-bridge", "version": "6.1.0"})
            return
        if self.path == "/api/status":
            token = self.headers.get("X-Bridge-Token", "")
            if not hmac.compare_digest(token, TOKEN):
                self._json(403, {"ok": False, "error": "invalid token"})
                return
            self._json(200, {"ok": True, "service": "computer-bridge", "version": "6.1.0", "uptime_seconds": int(time.time() - _started_at), "events": list(_recent_events)})
            return
        self._json(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        try:
            if not self._check_web_origin():
                return
            if self.path.startswith("/api/"):
                token = self.headers.get("X-Bridge-Token", "")
                if not hmac.compare_digest(token, TOKEN):
                    self._json(403, {"ok": False, "error": "invalid token"})
                    return
            length = int(self.headers.get("Content-Length", "0"))
            if length > 2_000_000:
                self._json(413, {"ok": False, "error": "request body too large"})
                return
            raw = self.rfile.read(length) if length else b"{}"
            body = json.loads(raw.decode("utf-8") or "{}")
            if self.path == "/api/events/push":
                push_event(str(body.get("type", "event")), str(body.get("message", "")))
                self._json(200, {"ok": True})
                return
            if self.path == "/api/tools/" + "approval":
                result = respond_approval(str(body.get("id", "")), bool(body.get("allow")))
                self._json(200, result)
                return
            prefix = "/api/tools/"
            if self.path.startswith(prefix):
                tool = self.path[len(prefix):]
                log(f"tool call: {tool} args={json.dumps(body, ensure_ascii=False)[:300]}")
                result = dispatch(tool, body)
                self._json(200, result)
                return
            self._json(404, {"ok": False, "error": "not found"})
        except PermissionError as exc:
            self._json(403, {"ok": False, "error": str(exc)})
        except Exception as exc:
            log(f"error: {exc}")
            self._json(500, {"ok": False, "error": str(exc)})


def cleanup_stale_codex_homes() -> None:
    root = Path(CONFIG.get("codex_cwd") or Path.home()) / "computer-bridge"
    try:
        cutoff = time.time() - 86400
        for child in root.glob("codex_home_*"):
            if child.is_dir():
                try:
                    if child.stat().st_mtime < cutoff:
                        import shutil
                        shutil.rmtree(child, ignore_errors=True)
                except OSError:
                    continue
    except OSError:
        pass


def main() -> None:
    cleanup_stale_codex_homes()
    log(f"starting computer-bridge on {CONFIG['host']}:{CONFIG['port']} (config: {CONFIG_PATH})")
    server = ThreadingHTTPServer((CONFIG["host"], CONFIG["port"]), Handler)
    server.serve_forever()


if __name__ == "__main__":
    main()