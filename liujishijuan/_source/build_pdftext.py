# 提取本地 76 份试卷 PDF 的文本，缓存到临时目录，供答案匹配使用
# 输出：<TEMP>/pdftext2.json  {"slug": "全文小写归一化文本"}
import glob
import json
import os
import re
import sys

import pypdf

CACHE = os.path.join(os.environ.get("TEMP", "/tmp"), "pdftext2.json")


def norm_en(s):
    s = s.lower().replace("\u2019", "'").replace("\u2018", "'")
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9']+", " ", s)).strip()


def build():
    d = {}
    for p in sorted(glob.glob("assets/pdf/*.pdf")):
        slug = os.path.basename(p)[:-4]
        try:
            r = pypdf.PdfReader(p)
            raw = " ".join((x.extract_text() or "") for x in r.pages)
        except Exception as e:
            print("失败", slug, e)
            raw = ""
        d[slug] = {"raw": raw, "norm": norm_en(raw)}
        print("%-18s %6d 字符" % (slug, len(raw)))
    return d


if __name__ == "__main__":
    if os.path.exists(CACHE) and "--refresh" not in sys.argv:
        d = json.load(open(CACHE, encoding="utf-8"))
        print("沿用缓存", CACHE, len(d), "份")
    else:
        d = build()
        json.dump(d, open(CACHE, "w", encoding="utf-8"), ensure_ascii=False)
        print("已写入", CACHE, len(d), "份")
