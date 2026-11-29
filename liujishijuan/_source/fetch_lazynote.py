# 抓 lazy 笔记（english-exam.lazynote.cn）的听力原文，补齐十年真题集没覆盖的考次
#
# 该站按「篇」组织：part2-section-a / -a-2 / -b / -b-2 / -c / -c-2 / -c-3，
# 一篇正好对应一个 Conversation / Passage / Recording。
# 用法：python fetch_lazynote.py 2026-06-1 2026-06-2
import html as H
import json
import os
import re
import sys
import urllib.request

UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36"}
BASE = "https://english-exam.lazynote.cn/cet6/articles/%s/%s/"
HERE = os.path.dirname(os.path.abspath(__file__))

# 该站两套命名并存：2026 年用 part2-section-a / -a-2，2023 年用 -a-1 / -a-2。
# 所以先读索引页拿实际后缀，再按所在分组里的顺序映射到对话/短文/讲座。
SLOTS = {
    "a": [("Section A", "Conversation One", [1, 2, 3, 4]),
          ("Section A", "Conversation Two", [5, 6, 7, 8])],
    "b": [("Section B", "Passage One", [9, 10, 11]),
          ("Section B", "Passage Two", [12, 13, 14, 15])],
    "c": [("Section C", "Recording One", [16, 17, 18]),
          ("Section C", "Recording Two", [19, 20, 21]),
          ("Section C", "Recording Three", [22, 23, 24, 25])],
}
IDX = r"/cet6/articles/%s/(part2-section-[a-z0-9\-]+)/"

PARA = re.compile(
    r'<div class="art-passage__para"[^>]*>.*?<p[^>]*>(.*?)</p>', re.S
)


def fetch(url):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=40) as r:
        return r.read().decode("utf-8", "ignore")


def strip_tags(s):
    s = re.sub(r"<[^>]+>", "", s)
    return H.unescape(s).strip()


def parse_article(page_html):
    paras = []
    for m in PARA.finditer(page_html):
        t = strip_tags(m.group(1))
        if t:
            paras.append(t)
    return "\n".join(paras)


def discover(tag):
    """从索引页拿听力各篇的后缀，并按 a/b/c 分组排好序"""
    page = fetch("https://english-exam.lazynote.cn/cet6/articles/%s/" % tag)
    pat = re.compile(IDX % re.escape(tag))
    sufs = []
    for m in pat.finditer(page):
        s = m.group(1)
        if s not in sufs:
            sufs.append(s)
    groups = {"a": [], "b": [], "c": []}
    for s in sufs:
        core = s[len("part2-section-"):]
        groups.setdefault(core[0], []).append(s)
    for k in groups:
        groups[k].sort()
    return groups


def build(tag):
    blocks = []
    groups = discover(tag)
    plan = []
    for letter, slots in SLOTS.items():
        for i, (sec, title, nums) in enumerate(slots):
            if i < len(groups.get(letter, [])):
                plan.append((groups[letter][i], sec, title, nums))
    for suf, sec, title, nums in plan:
        url = BASE % (tag, suf)
        try:
            page = fetch(url)
        except Exception as e:
            print("  跳过 %s (%s)" % (suf, e))
            continue
        text = parse_article(page)
        if len(text) < 80:
            print("  跳过 %s（正文过短 %d 字）" % (suf, len(text)))
            continue
        blocks.append(
            {"sec": sec, "title": title, "nums": nums, "text": text}
        )
        print("  %-18s %-18s %5d 字" % (suf, title, len(text)))
    return blocks


def main():
    tags = sys.argv[1:] or ["2026-06-1", "2026-06-2"]
    out = {}
    for tag in tags:
        print("== %s" % tag)
        blocks = build(tag)
        if blocks:
            slug = tag[:4] + "-" + tag[5:7] + "-cet6-" + tag.split("-")[-1]
            out[slug] = {"set": int(tag.split("-")[-1]), "blocks": blocks}
            print("  -> %s，%d 篇" % (slug, len(blocks)))

    path = os.path.join(HERE, "listening_extra.json")
    old = {}
    if os.path.exists(path):
        old = json.load(open(path, encoding="utf-8"))
    old.update(out)
    json.dump(old, open(path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print("\n写入 %s，累计 %d 套" % (path, len(old)))


if __name__ == "__main__":
    main()
