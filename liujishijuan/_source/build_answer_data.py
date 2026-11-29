# 生成站点用的答案数据：assets/js/answers.js（window.CET6_ANSWERS）
# 数据来自 <TEMP>/answers.json（build_answers.py 产出），这里只做裁剪与排序
import json
import os

TEMP = os.environ.get("TEMP", "/tmp")
SRC = os.path.join(TEMP, "answers.json")
OUT = os.path.join("assets", "js", "answers.js")

NAMES = [("listening", "听力"), ("cloze", "选词填空"), ("matching", "信息匹配"), ("passage", "仔细阅读")]


def main():
    data = json.load(open(SRC, encoding="utf-8"))
    out = {}
    for slug, e in sorted(data.items(), reverse=True):
        parts = []
        for key, name in NAMES:
            s = e.get("sections", {}).get(key)
            if not s or s.get("coverage", 0) < 0.5 or not s.get("answers"):
                continue
            a = {str(k): v for k, v in sorted(s["answers"].items(), key=lambda kv: int(kv[0]))}
            parts.append({"name": name, "set": s.get("igetSet"), "cov": s.get("coverage"), "a": a})
        w = e.get("writing") or ""
        t = e.get("translation") or ""
        if not parts and not w and not t:
            continue
        item = {"parts": parts}
        if w:
            item["writing"] = w
            item["writingSet"] = (e.get("writingSrc") or {}).get("igetSet")
        if t:
            item["translation"] = t
            item["translationSet"] = (e.get("translationSrc") or {}).get("igetSet")
        if e.get("note"):
            item["note"] = e["note"]
        if e.get("writingSkip"):
            item["note"] = (item.get("note", "") + " " + e["writingSkip"]).strip()
        out[slug] = item

    body = json.dumps(out, ensure_ascii=False, separators=(",", ":"))
    js = (
        "/* 六级真题答案（客观题字母 + 写作范文 + 翻译参考译文）\n"
        "   来源：iget100（午后书真题）；套次已按题目内容逐题核对，答案字母已改写为本地试卷的选项顺序 */\n"
        "window.CET6_ANSWERS = "
        + body
        + ";\n"
    )
    open(OUT, "w", encoding="utf-8").write(js)

    n_ans = sum(sum(len(p["a"]) for p in v["parts"]) for v in out.values())
    print("写入 %s：%d 套、%d 条客观题答案、%d 篇范文、%d 段译文、%.0f KB"
          % (OUT, len(out), n_ans,
             sum(1 for v in out.values() if v.get("writing")),
             sum(1 for v in out.values() if v.get("translation")),
             len(js.encode("utf-8")) / 1024))


if __name__ == "__main__":
    main()
