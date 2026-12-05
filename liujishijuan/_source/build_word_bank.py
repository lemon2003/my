# -*- coding: utf-8 -*-
"""生成 assets/js/word-bank.js —— 选词填空的 15 个词（{字母: 词}），
让答案面板能把「26 J」这类字母答案还原成具体单词。

数据来源：_source/pdftext.json（每套 PDF 的原始文本）。
词库在 PDF 里可能一行一个、一行两个（A,I,B,J… 交错）、或一行三个，
还有把字母 O 排成数字 0 的，所以按「字母」收集而不是按行抓。

第 2/3 套只印写作+翻译的卷，如果原卷明写「其余题目与第 N 套完全一致」，
就借用第 N 套的词库；只写「顺序不同」的不借 —— 选项顺序一变，字母就不再
指向同一个词，借了反而给出错答案。
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import pdf_sections as P  # noqa: E402

OUT = os.path.join(ROOT, "assets", "js", "word-bank.js")
PDF_TEXT = os.path.join(HERE, "pdftext.json")

LETTER_FIX = {"0": "O", "1": "I"}
BANK_RE = re.compile(r"([A-O01])\s*[.)）．]\s*([a-zA-Z][a-zA-Z'\-]{2,})")


def bank_of(text, whole=""):
    for t in (text, whole):
        if not t:
            continue
        ms = [(LETTER_FIX.get(m.group(1), m.group(1)), m.group(2).lower()) for m in BANK_RE.finditer(t)]
        for start in range(len(ms)):
            got = {}
            for letter, word in ms[start : start + 40]:
                got.setdefault(letter, word)
            if len(got) >= 13 and "A" in got and "O" in got:
                return got
    return {}


BORROW_RE = re.compile(r"其余题目(?:和|与)第\s*([0-9一二三])\s*套完全(?:相同|一致)")


def borrow_target(slug, raw):
    """第 2/3 套只印写作+翻译时，按原卷说明找可借用的套次；顺序不同的不借。"""
    # 说明文字常被 PDF 断行拆开（「完全一\\n致」），先把空白压平再匹配
    head = re.sub(r"\s+", "", raw[:260])
    m = BORROW_RE.search(head)
    if not m:
        return None
    n = m.group(1)
    n = {"一": "1", "二": "2", "三": "3"}.get(n, n)
    prefix = slug.rsplit("-", 1)[0]
    target = "%s-%s" % (prefix, n)
    return None if target == slug else target


def main():
    from_file = json.load(open(PDF_TEXT, encoding="utf-8"))
    bank = {}
    borrowed = []
    letter_only = []

    for slug in sorted(from_file):
        raw = from_file[slug]["raw"]
        sec = P.split_sections(raw)
        b = bank_of(sec["cloze"], sec["cloze"] + sec["matching"] + sec["passage"])
        if b:
            bank[slug] = b
        else:
            letter_only.append(slug)

    for slug in list(letter_only):
        tgt = borrow_target(slug, from_file[slug]["raw"])
        if tgt and tgt in bank:
            bank[slug] = bank[tgt]
            borrowed.append((slug, tgt))
            letter_only.remove(slug)

    payload = json.dumps(
        {k: {L: bank[k][L] for L in sorted(bank[k])} for k in sorted(bank)},
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    )
    js = (
        "/* 选词填空词库：{slug: {字母: 单词}}\n"
        "   由 _source/build_word_bank.py 从 PDF 文本解析生成，勿手改 */\n"
        "window.CET6_WORD_BANK = %s;\n" % payload
    )
    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        f.write(js)

    print("写出 %s：%d 套，%.1f KB" % (os.path.relpath(OUT, ROOT), len(bank), len(js.encode()) / 1024))
    if borrowed:
        print("借用词库（原卷注明与某套完全一致）：")
        for a, b in borrowed:
            print("  %-18s ← %s" % (a, b))
    if letter_only:
        print("无词库、前端只显字母（%d 套）：" % len(letter_only))
        for slug in letter_only:
            print("  " + slug)


if __name__ == "__main__":
    main()
