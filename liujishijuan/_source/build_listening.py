# 把听力原文（CET-6-Listening-10-Years 数据集，CC BY 4.0）按本地试卷归档
#
# 数据集目录里每套只有 set1 / set2 两个编号，和本地 slug 的「第几套」不是一回事；
# 同一考次内用「听力题干的选项文本」和本地 PDF 做相似度匹配，确定 setK -> slug。
#
# 输出：
#   assets/js/listening.js     window.CET6_LISTENING = { slug: {set, blocks:[...]} }
#   控制台打印映射与匹配分数，供人工抽查
import glob
import json
import os
import re
import sys
from difflib import SequenceMatcher

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pdf_sections as P

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "listening")
ROOT = os.path.dirname(HERE)
TEMP = os.path.join(os.environ.get("TEMP", "/tmp"))
# PDF 文本缓存在项目内（早先落在系统临时目录，机器重开就没了）
PDF_TEXT = os.path.join(HERE, "pdftext.json")
if not os.path.exists(PDF_TEXT):
    for _c in (os.path.join(TEMP, "pdftext2.json"), "/tmp/pdftext2.json"):
        if os.path.exists(_c):
            PDF_TEXT = _c
            break
OUT_JS = os.path.join(ROOT, "assets", "js", "listening.js")

# 原文里小节标题 -> 面板上的分组名
HEAD_PAT = re.compile(r"^#\s*(Section\s+[ABC]|Conversation\s+\w+|Passage\s+\w+|Recording\s+\w+|News\s+Report\s+\w+)\s*$")
SECTION_CN = {
    "Section A": "长对话",
    "Section B": "短文理解",
    "Section C": "讲座/讲话",
}


def norm(s):
    s = (s or "").replace("\u2019", "'").replace("\u2018", "'")
    s = s.replace("\u201c", '"').replace("\u201d", '"')
    s = s.replace("\u2014", "-").replace("\u2013", "-")
    return re.sub(r"\s+", " ", s).strip().lower()


def parse_transcript(path):
    """返回 blocks: [{section, title, text, nums:[..]}]"""
    blocks = []
    section = ""
    cur = None
    for raw in open(path, encoding="utf-8-sig").read().splitlines():
        line = raw.rstrip()
        m = HEAD_PAT.match(line.strip())
        if line.startswith("#"):
            if m:
                name = re.sub(r"\s+", " ", m.group(1)).strip()
                if name.startswith("Section"):
                    if cur:
                        blocks.append(cur)
                    section = name
                    cur = None
                else:
                    if cur:
                        blocks.append(cur)
                    cur = {"section": section, "title": name, "text": []}
            continue
        if cur is None:
            continue
        if line.strip():
            cur["text"].append(line.strip())
    if cur:
        blocks.append(cur)

    out = []
    for b in blocks:
        text = "\n".join(b["text"])
        text = text.replace("# ·听力原文·", "").strip()
        if len(text) < 40:
            continue
        nums = sorted({int(x) for x in re.findall(r"\[(\d{1,2})\]", text)})
        out.append(
            {"section": b["section"], "title": b["title"], "text": text, "nums": nums}
        )
    return out


def parse_stem(path):
    """q_stem.txt -> {题号: '选项文本拼接'}"""
    txt = open(path, encoding="utf-8-sig").read()
    out = {}
    cur = None
    for line in txt.splitlines():
        m = re.match(r"^\s*(\d{1,2})\.\s*(.*)$", line)
        if m:
            cur = int(m.group(1))
            out[cur] = m.group(2)
            continue
        if cur is not None and line.strip():
            out[cur] = out[cur] + " " + line.strip()
    return out


def local_key(slug, pdf):
    sec = P.split_sections(pdf[slug]["raw"])
    qs = P.parse_questions(sec["listening"])
    out = {}
    for n, q in qs.items():
        opts = q.get("options") or {}
        if isinstance(opts, dict):
            body = " ".join(str(v) for v in opts.values())
        else:
            body = " ".join(str(v) for v in opts)
        out[n] = norm((q.get("stem") or "") + " " + body)
    return out


def grams(text, n=3):
    w = re.findall(r"[a-z']+", text)
    return {tuple(w[i : i + n]) for i in range(len(w) - n + 1)}


def sim(a, b):
    """词 3-gram 命中率：PDF 常有单词粘连和选项交错，比整串 diff 稳"""
    A, B = grams(a), grams(b)
    if not A or not B:
        return 0.0
    return len(A & B) / min(len(A), len(B))


def score_pair(local, stems):
    """逐题比：题号对得上才比，最后取平均（题号可能整体错位，所以也试偏移）"""
    best = 0.0
    for off in (0, 1, -1):
        tot, cnt = 0.0, 0
        for n, ltxt in local.items():
            g = stems.get(n + off)
            if not g:
                continue
            tot += sim(ltxt, norm(g))
            cnt += 1
        if cnt >= 8:
            best = max(best, tot / cnt)
    return best


def main():
    pdf = json.load(open(PDF_TEXT, encoding="utf-8"))
    slugs = sorted(s for s in pdf if re.match(r"^\d{4}-\d{2}-cet6-\d$", s))

    # 数据集：考次 -> {setNo: {transcript, stems}}
    data = {}
    for tp in glob.glob(os.path.join(SRC, "*_transcript.md")):
        name = os.path.basename(tp)
        m = re.match(r"(?i)cet6_(\d{4})\.(\d{2})(?:_set(\d))?_transcript\.md", name)
        if not m:
            continue
        y, mo = int(m.group(1)), int(m.group(2))
        st = int(m.group(3) or 1)
        # 该考次全国只考一套听力的，文件名里没有 set 号，题干同理
        stem_file = ""
        for pat in (
            "cet6_%d.%02d_set%d_q_stem.txt" % (y, mo, st),
            "cet6_%d.%02d_q_stem.txt" % (y, mo),
        ):
            f = os.path.join(SRC, pat)
            if os.path.exists(f):
                stem_file = f
                break
        if not stem_file:
            alt = glob.glob(os.path.join(SRC, "*%d.%02d*set%d_q_stem.txt" % (y, mo, st)))
            stem_file = alt[0] if alt else ""
        if not stem_file or not os.path.exists(stem_file):
            continue
        data.setdefault((y, mo), {})[st] = {
            "blocks": parse_transcript(tp),
            "stems": parse_stem(stem_file),
        }

    result = {}
    report = []
    for (y, mo), sets in sorted(data.items()):
        loc = [s for s in slugs if s.startswith("%d-%02d-" % (y, mo))]
        if not loc:
            continue
        keys = {s: local_key(s, pdf) for s in loc}
        cand = []
        for st, info in sets.items():
            for s in loc:
                cand.append((score_pair(keys[s], info["stems"]), st, s))
        cand.sort(key=lambda x: -x[0])
        used_st, used_s = set(), set()
        pairs = []
        for sc, st, s in cand:
            if st in used_st or s in used_s:
                continue
            if sc < 0.55:
                continue
            used_st.add(st)
            used_s.add(s)
            pairs.append((sc, st, s))
        for sc, st, s in pairs:
            info = sets[st]
            result[s] = {
                "set": st,
                "blocks": [
                    {
                        "sec": b["section"],
                        "title": b["title"],
                        "nums": b["nums"],
                        "text": b["text"],
                    }
                    for b in info["blocks"]
                ],
            }
            report.append(
                (
                    s,
                    st,
                    round(sc, 3),
                    len(info["blocks"]),
                    sum(len(b["text"]) for b in info["blocks"]),
                )
            )

    # 十年真题集没覆盖的考次（2026-06 等），用 lazy 笔记抓下来的补上
    extra_path = os.path.join(HERE, "listening_extra.json")
    if os.path.exists(extra_path):
        for k, v in json.load(open(extra_path, encoding="utf-8")).items():
            if k not in result and k in pdf:
                result[k] = {"set": v.get("set", 1), "blocks": v["blocks"]}
                report.append((k, v.get("set", 1), 0.0, len(v["blocks"]),
                               sum(len(b["text"]) for b in v["blocks"])))

    # 原卷里写明「本套听力与第 N 套一致，只是选项顺序不同」的，直接沿用同考次那一套的原文
    for s in slugs:
        if s in result:
            continue
        key = s[:7]
        sib = sorted(x for x in result if x.startswith(key) and not result[x].get("borrow"))
        if not sib:
            continue
        listen_len = len(P.split_sections(pdf[s]["raw"])["listening"])
        if listen_len > 400:
            continue  # 本身有完整听力却没配上，宁可留空也不乱借
        base = sib[0]
        result[s] = {
            "set": result[base]["set"],
            "borrow": base,
            "blocks": result[base]["blocks"],
        }
        report.append((s, result[base]["set"], 0.0, len(result[base]["blocks"]), -listen_len))

    # 借用的套只写引用，不重复存一份（能省一半体积），前端解析时顺着 borrow 找
    slim = {}
    for k, v in result.items():
        if v.get("borrow"):
            slim[k] = {"borrow": v["borrow"]}
        else:
            slim[k] = {"set": v["set"], "blocks": v["blocks"]}

    payload = json.dumps(slim, ensure_ascii=False, separators=(",", ":"))
    with open(OUT_JS, "w", encoding="utf-8") as f:
        f.write(
            "/* 听力原文：来源 CET-6-Listening-10-Years Resources (CC BY 4.0)，\n"
            "   已按题干与选项文本逐套核对到本套试卷 */\n"
            "window.CET6_LISTENING = "
            + payload
            + ";\n"
        )

    print("有原文的套数 %d / %d" % (len(result), len(slugs)))
    miss = [s for s in slugs if s not in result]
    print("缺原文 %d 套：%s" % (len(miss), "、".join(miss)))
    print()
    print("匹配明细（试卷 / 数据集套号 / 相似度 / 段数 / 字数）")
    for r in sorted(report):
        print("  %-18s set%d  %.3f  段%2d  字数%5d" % r)
    print()
    print("写出", OUT_JS, "%.1f KB" % (os.path.getsize(OUT_JS) / 1024))

    # 用数据文件的摘要当版本号，避免浏览器拿旧缓存
    import hashlib

    digest = hashlib.md5(open(OUT_JS, "rb").read()).hexdigest()[:6]
    reader_js = os.path.join(ROOT, "assets", "js", "reader.js")
    src = open(reader_js, encoding="utf-8").read()
    new_src = re.sub(r"listening\.js\?v=[0-9a-z]+", "listening.js?v=" + digest, src)
    if new_src != src:
        open(reader_js, "w", encoding="utf-8").write(new_src)
    print("listening.js 版本号 ->", digest)

    # reader.js 变了，paper.html 里引它的版本号也要跟着换，否则浏览器还用旧脚本
    rj_digest = hashlib.md5(open(reader_js, "rb").read()).hexdigest()[:6]
    paper = os.path.join(ROOT, "paper.html")
    p_src = open(paper, encoding="utf-8").read()
    p_new = re.sub(r"reader\.js\?v=[0-9a-z]+", "reader.js?v=" + rj_digest, p_src)
    if p_new != p_src:
        open(paper, "w", encoding="utf-8").write(p_new)
    print("reader.js 版本号 ->", rj_digest)


if __name__ == "__main__":
    main()
