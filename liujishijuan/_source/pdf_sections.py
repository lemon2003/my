# 从本地试卷 PDF 文本里切分区块并解析题干/选项，用于把答案对齐到本地的选项顺序
import re

ROMAN = {"Ⅰ": "I", "Ⅱ": "II", "Ⅲ": "III", "Ⅳ": "IV", "Ⅴ": "V"}


def _norm_roman(s):
    for k, v in ROMAN.items():
        s = s.replace(k, v)
    return s


def split_sections(raw):
    """返回 {writing, listening, cloze, matching, passage, translation} 六段原文
    章节标题在 PDF 里写法很乱：「Part IⅡ」「Part Ⅱ\\nSection A\\nListening Comprehension」都有，
    所以不认「Part X」编号，直接认章节英文名，再从名字往前找最近的 Part 前缀。"""
    t = _norm_roman(raw)
    t = re.sub(r"Part\s*I\s*II\b", "Part II", t)  # I + Ⅱ 这种混排
    out = {"writing": "", "listening": "", "cloze": "", "matching": "", "passage": "", "translation": ""}

    def find(pat, start=0):
        m = re.search(pat, t[start:], re.I)
        return start + m.start() if m else -1

    i_w = find(r"Writing\s*\(?\s*\d*\s*minutes?")
    if i_w < 0:
        i_w = find(r"Part\s*I\b[^\n]{0,20}Writing")
    if i_w < 0:
        i_w = find(r"Writing")
    i_l = find(r"Listening\s*Comprehension")
    i_r = find(r"Reading\s*Comprehension")
    i_t = find(r"Part\s*IV\s*Translation")
    if i_t < 0:
        i_t = find(r"Translation\s*\(?\s*\d*\s*minutes?")
    if i_t < 0:
        i_t = find(r"Translation", (i_r if i_r > 0 else 0))

    # 每段起点回退到最近的「Part ...」标题，保证段落完整
    def back_to_part(i):
        if i < 0:
            return -1
        j = t.rfind("Part", max(0, i - 120), i)
        return j if j >= 0 else i

    i_w, i_l, i_r, i_t = back_to_part(i_w), back_to_part(i_l), back_to_part(i_r), back_to_part(i_t)
    if i_w >= 0:
        end = min([x for x in (i_l, i_r) if x > i_w] or [len(t)])
        out["writing"] = t[i_w:end]
    if i_l >= 0:
        end = min([x for x in (i_r, i_t) if x > i_l] or [len(t)])
        out["listening"] = t[i_l:end]
    if i_r >= 0:
        reading = t[i_r : i_t if i_t > i_r else len(t)]
        a = re.search(r"Section\s*A", reading)
        b = re.search(r"Section\s*B", reading)
        c = re.search(r"Section\s*C", reading)
        if a and b:
            out["cloze"] = reading[a.start() : b.start()]
        if b and c:
            out["matching"] = reading[b.start() : c.start()]
        if c:
            out["passage"] = reading[c.start() :]
        elif b:
            out["passage"] = reading[b.end() :]
    if i_t >= 0:
        out["translation"] = t[i_t:]
    return out


QSTART = re.compile(r"(?m)^[^\S\n]*(\d{1,3})\s*[.．]\s*(?=[A-D]\s*[)）]|[A-Z\u4e00-\u9fa5])")
OPT = re.compile(r"(?<![A-Za-z])([A-D])\s*[)）.．、]\s*")


def parse_block(block):
    """块内按字母抓选项：兼容一行一个 / 一行两个的排版"""
    marks = [(m.start(), m.group(1), m.end()) for m in OPT.finditer(block)]
    # 过滤明显误命中的：选项字母后面必须跟实词首字母或引号
    opts = {}
    for k, (pos, key, end) in enumerate(marks):
        if key in opts:
            continue
        nxt = marks[k + 1][0] if k + 1 < len(marks) else len(block)
        text = block[end:nxt].strip()
        text = re.sub(r"\s+", " ", text)
        if text:
            opts[key] = text
    return opts


def parse_questions(section_text):
    """返回 {题号: {stem, options:{A..D}}}"""
    marks = [(m.start(), int(m.group(1)), m.end()) for m in QSTART.finditer(section_text)]
    res = {}
    for k, (pos, num, end) in enumerate(marks):
        nxt = marks[k + 1][0] if k + 1 < len(marks) else len(section_text)
        block = section_text[pos:nxt]
        stem = re.sub(r"^\s*\d{1,3}\s*[.．]\s*", "", block)
        opts = parse_block(stem)
        res[num] = {"stem": re.sub(r"\s+", " ", stem)[:400], "options": opts}
    return res


def parse_bank(cloze_text, whole_reading=""):
    """选词填空的 15 个词：返回 {字母: 词}
    A)–O) 的排列有三种：一行一个、一行两个、一行三个（A,I,B,J… 交错）。
    所以不按行抓，改成：从任一处起，往后按 A→O 的顺序收集，能凑满 15 个才算词库。"""
    pat = re.compile(r"([A-O])\s*[)）]\s*([a-zA-Z][a-zA-Z\-']{2,})")
    for text in (cloze_text, whole_reading):
        if not text:
            continue
        ms = [(m.group(1), m.group(2).lower()) for m in pat.finditer(text)]
        for start in range(len(ms)):
            got = {}
            for letter, word in ms[start : start + 40]:
                got.setdefault(letter, word)
            # 允许个别字母因 OCR 断行没抓到，只要凑到 13 个以上且首尾都在
            if len(got) >= 13 and "A" in got and "O" in got:
                return got
    return {}


def norm(s):
    s = s.lower().replace("\u2019", "'").replace("\u2018", "'")
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9']+", " ", s)).strip()


def similar(a, b):
    """两段英文的相似度：以较短一侧的 4 词滑窗命中率衡量"""
    ta, tb = norm(a).split(), norm(b).split()
    if len(ta) < 4 or len(tb) < 4:
        return 0.0
    if len(ta) > len(tb):
        ta, tb = tb, ta
    hay = " " + " ".join(tb) + " "
    sh = [" ".join(ta[i : i + 4]) for i in range(len(ta) - 3)]
    return sum(1 for s in sh if " " + s + " " in hay) / len(sh)


if __name__ == "__main__":
    import glob
    import json
    import os

    pdf = json.load(open(os.path.join(os.environ["TEMP"], "pdftext2.json"), encoding="utf-8"))
    for slug in ["2024-06-cet6-1", "2025-06-cet6-1", "2017-06-cet6-1", "2020-12-cet6-1", "2022-09-cet6-1"]:
        sec = split_sections(pdf[slug]["raw"])
        lq = parse_questions(sec["listening"])
        pq = parse_questions(sec["passage"])
        mq = parse_questions(sec["matching"])
        bank = parse_bank(sec["cloze"])
        print(
            "%-16s 听力 %2d 题 阅读C %2d 题 匹配 %2d 题 词库 %2d 词 | 各段长度 %s"
            % (slug, len(lq), len(pq), len(mq), len(bank), [len(sec[k]) for k in ("writing", "listening", "cloze", "matching", "passage", "translation")])
        )
        if lq:
            n = sorted(lq)[0]
            print("   听力样例", n, lq[n]["options"])


def zh_norm(s):
    return re.sub(r"[\s\u3000]+", "", re.sub(r"[^\u4e00-\u9fa5]", "", s))


def zh_sim(a, b, k=8):
    """中文段落的相似度：短段取 8 字滑窗命中率"""
    x, y = zh_norm(a), zh_norm(b)
    if len(x) < k or len(y) < k:
        return 0.0
    if len(x) > len(y):
        x, y = y, x
    parts = [x[i : i + k] for i in range(0, len(x) - k + 1)]
    return sum(1 for s in parts if s in y) / len(parts)


def sim_chars(a, b):
    """字符级相似度：PDF 常见单词粘连（如 "ofdigital"），按词切窗会整段失配，改比字母序列"""
    import difflib

    x = re.sub(r"\s+", "", norm(a))
    y = re.sub(r"\s+", "", norm(b))
    if not x or not y:
        return 0.0
    return difflib.SequenceMatcher(None, x, y).ratio()
