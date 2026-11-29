# 把 iget100 的「第 N 套」对应到本地试卷 slug
#
# iget100 与本地（pastpapers.cn）的套号并不一致：同一个考次内，两边的第 1/2 套常互相对调。
# 因此不按套号对齐，按内容对齐：作文题干、翻译原文、阅读首段、听力选项四路信号打分。
#
# 用法：python match_answers.py [--cache 目录] [--out 文件]
# 输出：{slug: {id, title, set, score, w, t, p, l}}，以及未匹配的清单。
import glob
import json
import os
import re
import sys

CACHE = os.path.join(os.environ.get("TEMP", "/tmp"), "iget6")
PDFTEXT = os.path.join(os.environ.get("TEMP", "/tmp"), "pdftext2.json")


def norm_en(s):
    s = s.lower().replace("\u2019", "'").replace("\u2018", "'")
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9']+", " ", s)).strip()


def norm_zh(s):
    return re.sub(r"[\s\u3000]+", "", re.sub(r"[^\u4e00-\u9fa5]", "", s))


def en_frac(probe, hay_tokens_set=None, hay="", k=8, limit=100):
    """probe 里 k 词滑窗有多少比例出现在本地全文里"""
    toks = norm_en(probe).split()
    toks = toks[:limit]
    if len(toks) < k:
        return 0.0
    sh = [" ".join(toks[i : i + k]) for i in range(len(toks) - k + 1)]
    if not sh:
        return 0.0
    hay2 = " " + hay + " "
    hit = sum(1 for s in sh if " " + s + " " in hay2)
    return hit / len(sh)


def zh_frac(probe, hay="", k=12, step=3):
    p = norm_zh(probe)
    if len(p) < k:
        return 0.0
    parts = [p[i : i + k] for i in range(0, max(1, len(p) - k + 1), step)]
    hit = sum(1 for s in parts if s in hay)
    return hit / len(parts)


def writing_core(stem):
    """只保留作文题干里有辨识度的部分：引号内那句话，去掉 Directions 套话
    否则所有套的套话都一样，会把「不同套」也打成高分。"""
    if not stem:
        return ""
    for pat in (r"[“\"]([^”\"]{20,300})[”\"]", r"[:：]\s*[“\"]([^”\"]{20,300})[”\"]"):
        m = re.search(pat, stem)
        if m:
            return m.group(1)
    # 没有引号的老题型：取 "sentence" 之后、"You can make comments" 之前
    m = re.search(r"sentence[^a-z]{0,20}(.{30,400}?)(?:You can|You should write|$)", stem, re.S)
    if m:
        return m.group(1)
    m = re.sub(r"Directions:.*?part,", "", stem, flags=re.S)
    return m[:300]


def signals(qs):
    """从 iget 题目数组里取四路信号"""
    w = t = ""
    passages, opts = [], []
    for q in qs:
        sec = q.get("section") or ""
        if sec.startswith("Part I ") and not w:
            w = writing_core(q.get("stem") or "")
        elif sec.startswith("Part IV") and not t:
            t = q.get("stem") or ""
        elif sec.startswith("Part III"):
            if q.get("passage"):
                passages.append(q["passage"][:400])
        elif sec.startswith("Part II"):
            for o in q.get("options") or []:
                if o.get("text"):
                    opts.append(o["text"])
    return w, t, passages, opts


def listen_frac(opts, hay, k=4, limit=40):
    """听力选项短，逐个选项单独算命中率，避免拼在一起产生无意义滑窗"""
    if not opts:
        return 0.0
    vals = [en_frac(o, hay=hay, k=k, limit=limit) for o in opts[:40]]
    return sum(vals) / len(vals)


def passage_frac(passages, hay, k=6, limit=60):
    if not passages:
        return 0.0
    vals = [en_frac(p, hay=hay, k=k, limit=limit) for p in passages[:4]]
    return sum(vals) / len(vals)


def main():
    cache = CACHE
    if "--cache" in sys.argv:
        cache = sys.argv[sys.argv.index("--cache") + 1]
    out = os.path.join(os.environ.get("TEMP", "/tmp"), "mapping.json")
    if "--out" in sys.argv:
        out = sys.argv[sys.argv.index("--out") + 1]

    pdf = json.load(open(PDFTEXT, encoding="utf-8"))
    # 本地按考次分组
    bysess = {}
    for slug in pdf:
        m = re.match(r"(\d{4})-(\d{2})-cet6-(\d)$", slug)
        if not m:
            continue
        key = (int(m.group(1)), int(m.group(2)))
        bysess.setdefault(key, []).append(slug)
    for v in bysess.values():
        v.sort()

    papers = []
    for f in sorted(glob.glob(os.path.join(cache, "*.json"))):
        if os.path.basename(f) == "index.json":
            continue
        d = json.load(open(f, encoding="utf-8"))
        papers.append(d)

    mapping, unmatched = {}, []
    per_sess = {}
    for d in papers:
        key = (d["year"], d["month"])
        per_sess.setdefault(key, []).append(d)

    for key in sorted(per_sess, reverse=True):
        locals_ = bysess.get(key, [])
        if not locals_:
            for d in per_sess[key]:
                unmatched.append((d["title"], "本地无此考次"))
            continue
        cand = []
        for d in per_sess[key]:
            w, t, passages, opts = signals(d["questions"])
            for slug in locals_:
                hay = pdf[slug]["norm"]
                raw = pdf[slug]["raw"]
                sw = en_frac(w, hay=hay, k=6, limit=200) if w else 0.0
                st = zh_frac(t, hay=norm_zh(raw), k=10) if t else 0.0
                sp = passage_frac(passages, hay)
                sl = listen_frac(opts, hay)
                score = 4 * sw + 3 * st + 2 * sp + 1.5 * sl
                cand.append((score, d, slug, sw, st, sp, sl))
        cand.sort(key=lambda x: -x[0])
        used_paper, used_slug = set(), set()
        for score, d, slug, sw, st, sp, sl in cand:
            if d["id"] in used_paper or slug in used_slug:
                continue
            if score < 2.0:
                continue
            # 与「同考次次优候选」的差距，用来标记需要人工复核的对应
            rivals = [c[0] for c in cand if c[1] is d and c[2] != slug]
            margin = round(score - (max(rivals) if rivals else 0.0), 2)
            used_paper.add(d["id"])
            used_slug.add(slug)
            mapping[slug] = {
                "id": d["id"],
                "title": d["title"],
                "igetSet": d["set"],
                "paperLabel": d.get("paperLabel"),
                "score": round(score, 2),
                "margin": margin,
                "w": round(sw, 2),
                "t": round(st, 2),
                "p": round(sp, 2),
                "l": round(sl, 2),
            }
        for d in per_sess[key]:
            if d["id"] not in used_paper:
                unmatched.append((d["title"], "本考次无可信对应（或本地无此套）"))
        for slug in locals_:
            if slug not in used_slug:
                mapping.setdefault(slug, None)

    json.dump(mapping, open(out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    print("匹配成功 %d 套，本地缺答案 %d 套" % (sum(1 for v in mapping.values() if v), sum(1 for v in mapping.values() if not v)))
    print("%-18s %-6s %-6s %5s %4s %4s %4s %4s" % ("本地 slug", "iget套", "本地套", "总分", "作文", "翻译", "阅读", "听力"))
    for slug in sorted(mapping, reverse=True):
        v = mapping[slug]
        m = re.search(r"-(\d)$", slug)
        if not v:
            print("%-18s %-6s %-6s   缺" % (slug, "-", m.group(1) if m else "?"))
            continue
        print(
            "%-18s %-6s %-6s %5.2f %4.2f %4.2f %4.2f %4.2f"
            % (slug, v["igetSet"], m.group(1) if m else "?", v["score"], v["w"], v["t"], v["p"], v["l"])
        )
    if unmatched:
        print("\n未匹配的 iget 试卷：")
        for t, why in unmatched:
            print("  ", t, "—", why)


if __name__ == "__main__":
    main()
