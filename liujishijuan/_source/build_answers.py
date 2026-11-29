# 把 iget100 的答案对齐到本地试卷，逐题核对选项文本，必要时按本地选项顺序改写答案字母
#
# 为什么要逐题核对：两站对「第几套」的编号不一致（同一考次内常整体错位），
# 而且同一考次不同套的听力/阅读选项顺序可能不同，直接照抄字母会错。
#
# 输出：<TEMP>/answers.json
#   {slug: {sections:{listening:{src,coverage,answers:{题号:字母}}, ...},
#           writing:"参考范文", translation:"参考译文", quality:{...}}}
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pdf_sections as P
from match_answers import writing_core

TEMP = os.environ.get("TEMP", "/tmp")
IGET = os.path.join(TEMP, "iget6")
PDFTEXT = os.path.join(TEMP, "pdftext2.json")
OUT = os.path.join(TEMP, "answers.json")


def numbering(qs):
    """给 iget 题目补上真实的题号：听力 1-25（段内连续计数）、阅读 A 段 26-35、B 段 36-45、C 段 46-55
    听力第一题常常写成一整段 "Questions 1 to 4 are based on the conversation…"，没有题号前缀，
    所以听力单独维护计数器，不能沿用「上一题+1」（会把写作的 1 也算进去，整体错位一位）。"""
    res = []
    listen_seq = 0
    for q in qs:
        sec = q.get("section") or ""
        stem = (q.get("stem") or "").strip()
        m = re.match(r"^(\d{1,2})\s*[.．]", stem)
        if sec.startswith("Part I "):
            n = "W"  # 写作单独用 W，避免和听力第 1 题撞号
        elif sec.startswith("Part IV"):
            n = "T"  # 翻译同理
        elif sec.startswith("Part II"):
            if m:
                n = int(m.group(1))
            else:
                n = listen_seq + 1
            listen_seq = max(listen_seq, n)
        else:
            n = None
        res.append([n, q])
    # 阅读段按顺序补号
    seq = {"A": 26, "B": 36, "C": 46}
    for item in res:
        if item[0] is None:
            sec = item[1].get("section") or ""
            kind = "C" if "Section C" in sec else ("B" if "Section B" in sec else "A")
            item[0] = seq[kind]
            seq[kind] += 1
    out = {}
    for n, q in res:
        # 同一题号重复时（容器题与首题撞号），保留有选项的那条
        if n in out and len(q.get("options") or []) <= len(out[n].get("options") or []):
            continue
        out[n] = q
    return out


STOP = set("""the a an and or but if while of to in on for with without from by as at is are was were be been
being this that these those it its they them their there here you your we our us he she his her him i my me
should would could can may might must will shall do does did done have has had not no more most much many
some any all both each other another such than then so very just also only even still yet about into over
under between among during before after above below up down out off again further once because although
essay part directions minutes allowed write write words word least given sentence quoted copy example
examples comments cite personal experiences develop begin begins beginning""".split())


def keyterms(text):
    return {w for w in re.findall(r"[a-z]{4,}", text.lower()) if w not in STOP}


def essay_fits(core, essay):
    """来源站偶尔会把别的套的范文挂到这一套下面，用题干关键词在范文里的出现比例做自检"""
    terms = keyterms(core)
    if not terms or not essay:
        return 1.0
    body = keyterms(essay)
    return len(terms & body) / len(terms)


def opt_sim(a, b):
    na, nb = P.norm(a), P.norm(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    if len(na) > 12 and len(nb) > 12 and (na in nb or nb in na):
        return 0.95
    return P.similar(a, b)


def align_question(local_opts, g_opts, g_answer):
    """把 iget 的答案字母改写成本地选项里的字母；返回 (本地字母 或 None, 置信度)"""
    if not local_opts or not g_opts:
        return None, 0.0
    # 每题：本地每个选项找最像的 iget 选项，要求互不冲突
    score = {}
    for lk, lt in local_opts.items():
        best, bs = None, 0.0
        for gk, gt in g_opts.items():
            s = opt_sim(lt, gt)
            if s > bs:
                best, bs = gk, s
        score[lk] = (best, bs)
    conf = sum(v[1] for v in score.values()) / max(1, len(score))
    target = str(g_answer or "").strip().upper()
    if not target:
        return None, conf
    for lk, (gk, s) in score.items():
        if gk == target and s >= 0.6:
            return lk, conf
    return None, conf


def section_alignment(local_q, g_qnum, want_numbers):
    """对一段题目整体对齐，返回 (答案字典, 覆盖率)"""
    ans, hits, total = {}, 0, 0
    for n in want_numbers:
        lq = local_q.get(n)
        gq = g_qnum.get(n)
        if not lq or not gq:
            continue
        total += 1
        la, conf = align_question(lq["options"], {o["key"]: o["text"] for o in (gq.get("options") or [])}, gq.get("answer"))
        if la and conf >= 0.55:
            ans[n] = la
            hits += 1
    return ans, (hits / total if total else 0.0)


def cloze_alignment(local_bank, g_qnum):
    """选词填空：按词对齐，不按字母"""
    g = None
    for n, q in g_qnum.items():
        if isinstance(n, int) and 26 <= n <= 35 and q.get("type") == "fill_blank":
            g = q
            break
    if not g or not local_bank:
        return {}, 0.0
    bank = {o["key"]: o["text"].strip().lower() for o in (g.get("options") or [])}
    word2loc = {}
    for lk, lw in local_bank.items():
        word2loc.setdefault(lw, lk)
    ans, hits = {}, 0
    for n in range(26, 36):
        q = g_qnum.get(n)
        if not q:
            continue
        gw = bank.get(str(q.get("answer") or "").strip().upper())
        if gw and gw in word2loc:
            ans[n] = word2loc[gw]
            hits += 1
    # 覆盖率按两套词库的重合度衡量
    overlap = len(set(local_bank.values()) & set(bank.values()))
    return ans, overlap / 15.0


def match_alignment(local_q, g_qnum, want_numbers):
    """信息匹配（36-45）：答案是段落字母，只要段落一致即可沿用
    用题干文本对齐来确认是同一篇"""
    ans, hits, total = {}, 0, 0
    for n in want_numbers:
        lq, gq = local_q.get(n), g_qnum.get(n)
        if not lq or not gq:
            continue
        total += 1
        s = P.similar(lq["stem"], gq.get("stem") or "")
        if s >= 0.55 and gq.get("answer"):
            ans[n] = str(gq["answer"]).strip().upper()
            hits += 1
    return ans, (hits / total if total else 0.0)


def section_text_sim(a, b):
    return P.similar(a[:2000], b[:2000])


def main():
    pdf = json.load(open(PDFTEXT, encoding="utf-8"))
    idx = [x for x in json.load(open(os.path.join(IGET, "index.json"), encoding="utf-8"))]
    gcache = {}
    for x in idx:
        p = os.path.join(IGET, x["id"] + ".json")
        if os.path.exists(p):
            gcache[x["id"]] = json.load(open(p, encoding="utf-8"))
    by_sess = {}
    for x in idx:
        if x["id"] in gcache:
            by_sess.setdefault((x["year"], x["month"]), []).append(gcache[x["id"]])

    result = {}
    for slug, d in sorted(pdf.items()):
        m = re.match(r"(\d{4})-(\d{2})-cet6-(\d)$", slug)
        if not m:
            continue
        key = (int(m.group(1)), int(m.group(2)))
        cands = by_sess.get(key, [])
        raw = d["raw"]
        sec = P.split_sections(raw)
        l_listen = P.parse_questions(sec["listening"])
        l_passage = P.parse_questions(sec["passage"])
        l_match = P.parse_questions(sec["matching"])
        l_bank = P.parse_bank(sec["cloze"], sec["cloze"] + sec["matching"] + sec["passage"])

        best = {}
        for g in cands:
            gq = numbering(g["questions"])
            gsec = {
                "listening": [n for n in range(1, 26)],
                "passage": [n for n in range(46, 56)],
                "matching": [n for n in range(36, 46)],
            }
            a1, c1 = section_alignment(l_listen, gq, gsec["listening"])
            a2, c2 = section_alignment(l_passage, gq, gsec["passage"])
            a3, c3 = match_alignment(l_match, gq, gsec["matching"])
            a4, c4 = cloze_alignment(l_bank, gq)
            # 选区段（阅读三篇原文）用于判断整体是否同一套
            gp = " ".join((gq[n].get("passage") or "") for n in gq if gq[n].get("passage"))
            c5 = section_text_sim(sec["passage"], gp) if gp else 0.0
            cand = {"listening": (a1, c1), "cloze": (a4, c4), "matching": (a3, c3),
                    "passage": (a2, c2), "_text": c5, "_id": g["id"], "_set": g["set"]}
            for k in ("listening", "cloze", "matching", "passage"):
                if k not in best or cand[k][1] > best[k][1]:
                    best[k] = (cand[k][0], cand[k][1], g["set"], g["id"])
            if best.get("_text", 0) < c5:
                best["_text"] = c5

        entry = {"sections": {}, "quality": {}}
        for k in ("listening", "cloze", "matching", "passage"):
            if k not in best:
                continue
            ans, cov, gset, gid = best[k]
            entry["sections"][k] = {"igetSet": gset, "igetId": gid, "coverage": round(cov, 2), "answers": ans}
            entry["quality"][k] = round(cov, 2)

        # 范文与译文：分别取「作文题干」「翻译原文」最接近的那一套
        entry["writing"] = ""
        entry["translation"] = ""
        entry["writingSrc"] = None
        entry["translationSrc"] = None
        best_w, best_w_score = None, 0.0
        best_t, best_t_score = None, 0.0
        for g in cands:
            gq = numbering(g["questions"])
            g_write = gq.get("W", {}).get("stem") or ""
            g_trans = gq.get("T", {}).get("stem") or ""
            # 两边都先剥掉 Directions 套话再比，否则不同套之间也会因为套话而拿到高分
            lw = writing_core(sec["writing"][:900])
            sw = P.sim_chars(writing_core(g_write), lw) if (g_write and lw) else 0.0
            st = P.zh_sim(g_trans, sec["translation"])
            if sw > best_w_score:
                best_w, best_w_score = g, sw
            if st > best_t_score:
                best_t, best_t_score = g, st
        if best_w and best_w_score >= 0.6:
            v = numbering(best_w["questions"]).get("W", {}).get("answer")
            core = writing_core(numbering(best_w["questions"]).get("W", {}).get("stem") or "")
            fit = essay_fits(core, v if isinstance(v, str) else "")
            if isinstance(v, str) and len(v) > 80 and fit >= 0.2:
                entry["writing"] = v
                entry["writingSrc"] = {"igetSet": best_w["set"], "score": round(best_w_score, 2),
                                       "fit": round(fit, 2)}
            else:
                entry["writingSkip"] = "来源站的范文与本题题干不符（关键词吻合 %d%%），已弃用" % round(fit * 100)
        if best_t and best_t_score >= 0.35:
            v = numbering(best_t["questions"]).get("T", {}).get("answer")
            if isinstance(v, str) and len(v) > 80:
                entry["translation"] = v
                entry["translationSrc"] = {"igetSet": best_t["set"], "score": round(best_t_score, 2)}
        result[slug] = entry

    # 二轮：只有写作+翻译的「小册子」PDF（正文九百来字），听力阅读按它自己写的说明借用同考次第 1 套
    for slug, entry in list(result.items()):
        if len(pdf[slug]["raw"]) > 1500:
            continue
        m = re.match(r"(\d{4})-(\d{2})-cet6-(\d)$", slug)
        if not m:
            continue
        donor = "%s-%s-cet6-1" % (m.group(1), m.group(2))
        if donor == slug or donor not in result:
            continue
        d = result[donor]
        for k, v in d.get("sections", {}).items():
            cur = entry["sections"].get(k, {}).get("coverage", 0)
            if cur < 0.5 and v.get("coverage", 0) >= 0.8:
                entry["sections"][k] = dict(v, inheritedFrom=donor)
                entry["quality"][k] = v["coverage"]
        entry["note"] = "本套 PDF 只给了写作与翻译，听力阅读与第 1 套相同（原卷说明），答案借用第 1 套"

    json.dump(result, open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print("已写入", OUT)
    for slug in sorted(result, reverse=True)[:80]:
        q = result[slug]["quality"]
        print("%-18s 听力 %-4s 填空 %-4s 匹配 %-4s 阅读 %-4s" % (slug, q.get("listening"), q.get("cloze"), q.get("matching"), q.get("passage")))


if __name__ == "__main__":
    main()
