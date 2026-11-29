# 解析 iget100 试卷详情页（Next.js RSC 数据流）里的结构化题目与答案
#
# 页面里 self.__next_f.push([1,"..."]) 逐段吐出 flight 流，
# 流由「<hex编号>:<载荷>」的行组成，长文本行的载荷是 T<hex长度>,<原文>。
# 题目数组在某个 JSON 行里：{"categorySlug":"cet6",...,"questions":[...]}
#
# 用法：
#   python iget_rsc.py <exam-url-or-id> [--dump 文件]
import json
import re
import sys
import urllib.request

UA = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36"
}
BASE = "https://iget100.wuhoushu.com"
CHUNK = re.compile(rb'self\.__next_f\.push\(\[1,(.*?)\]\)</script>', re.S)


def fetch(url):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=40) as r:
        return r.read()


def flight_stream(html_bytes):
    """把页面里所有 push 的字符串按顺序拼回 flight 流（bytes）"""
    out = []
    for m in CHUNK.finditer(html_bytes):
        lit = m.group(1).strip()
        try:
            out.append(json.loads(lit.decode("utf-8")))
        except Exception:
            continue
    return "".join(out).encode("utf-8")


def parse_rows(stream):
    """<hex编号>:<载荷> 逐行解析；T<hex长度>,<内容> 按字节长度切，不能用换行切"""
    rows = {}
    i = 0
    n = len(stream)
    seq = 0
    while i < n:
        # 行首编号可以为空（:HL[...] 这类提示行），所以用 * 而不是 +
        m = re.match(rb"([0-9a-f]*):", stream[i:])
        if not m:
            break
        rid = m.group(1).decode() or "#%d" % seq
        seq += 1
        i += m.end()
        m2 = re.match(rb"T([0-9a-f]+),", stream[i:])
        if m2:
            length = int(m2.group(1), 16)
            i += m2.end()
            rows[rid] = stream[i : i + length].decode("utf-8", "replace")
            i += length
        else:
            j = stream.find(b"\n", i)
            if j < 0:
                j = n
            rows[rid] = stream[i:j].decode("utf-8", "replace")
            i = j + 1
    return rows


def bracket_json(text, start):
    """从 text[start] 处的 [ 或 { 起，做括号配对，返回解析出的对象"""
    open_ch = text[start]
    close_ch = "]" if open_ch == "[" else "}"
    depth = 0
    in_str = False
    esc = False
    for k in range(start, len(text)):
        c = text[k]
        if in_str:
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                in_str = False
            continue
        if c == '"':
            in_str = True
        elif c == open_ch:
            depth += 1
        elif c == close_ch:
            depth -= 1
            if depth == 0:
                return json.loads(text[start : k + 1])
    raise ValueError("括号未闭合")


def resolve(value, rows, depth=0):
    """把 $1f 这类引用换成流里对应行的内容"""
    if depth > 5:
        return value
    if isinstance(value, str):
        if value.startswith("$D"):
            return value[2:]
        if value.startswith("$") and re.fullmatch(r"\$[0-9a-f]+", value):
            ref = value[1:]
            row = rows.get(ref)
            if row is None:
                return ""
            row = row.strip()
            if row.startswith("T"):
                return row.split(",", 1)[1]
            if row[:1] in "[{":
                try:
                    return resolve(json.loads(row), rows, depth + 1)
                except Exception:
                    return row
            if row.startswith('"'):
                try:
                    return json.loads(row)
                except Exception:
                    return row.strip('"')
            return row
        return value
    if isinstance(value, list):
        return [resolve(v, rows, depth + 1) for v in value]
    if isinstance(value, dict):
        return {k: resolve(v, rows, depth + 1) for k, v in value.items()}
    return value


def parse_exam(html_bytes):
    rows = parse_rows(flight_stream(html_bytes))
    payload = None
    for v in rows.values():
        if '"questions":[' in v:
            payload = bracket_json(v, v.index("{")) if v.lstrip().startswith("{") else None
            if payload is None:
                k = v.index('"questions":[')
                payload = {"questions": bracket_json(v, k + len('"questions":'))}
            break
    if payload is None:
        raise ValueError("未找到 questions 数组")
    payload = resolve(payload, rows)
    return payload, rows


def load(url_or_id):
    url = url_or_id if url_or_id.startswith("http") else BASE + "/exam/cet6/" + url_or_id
    payload, rows = parse_exam(fetch(url))
    return payload, rows, url


def has_transcript(rows):
    """页面里是否带听力原文：找 Conversation/Directions 之类的长段英文"""
    hits = []
    for rid, v in rows.items():
        if len(v) < 3000:
            continue
        if re.search(r"\b(Conversation|Passage|News Report)\b", v) and re.search(
            r"\b(M|W|Man|Woman)\s*:", v
        ):
            hits.append(rid)
    return hits


if __name__ == "__main__":
    arg = sys.argv[1]
    payload, rows, url = load(arg)
    qs = payload.get("questions") or []
    print("来源", url)
    print("题目 %d 条，题型 %s" % (len(qs), sorted({q.get("type") for q in qs})))
    print("含 listening 原文候选行", has_transcript(rows))
    for q in qs[:6]:
        print(
            q.get("number"),
            q.get("type"),
            "|",
            (q.get("section") or "")[:44],
            "| ans=",
            repr(q.get("answer"))[:30],
            "| stem=",
            (q.get("stem") or "")[:60],
        )
    if "--dump" in sys.argv:
        out = sys.argv[sys.argv.index("--dump") + 1]
        json.dump({"url": url, "payload": payload}, open(out, "w", encoding="utf-8"),
                  ensure_ascii=False, indent=1)
        print("已写入", out)
