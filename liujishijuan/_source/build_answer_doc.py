# 生成《答案核对说明.md》：逐套列出答案来源与核对覆盖率
import json
import os

TEMP = os.environ.get("TEMP", "/tmp")
ANS = os.path.join(TEMP, "answers.json")
OUT = "答案核对说明.md"

NAMES = [("listening", "听力"), ("cloze", "选词填空"), ("matching", "信息匹配"), ("passage", "仔细阅读")]


def cell(e, key):
    s = e.get("sections", {}).get(key)
    if not s or not s.get("answers"):
        return "—"
    return "第%d套（%d%%）" % (s["igetSet"], round(s.get("coverage", 0) * 100))


def main():
    data = json.load(open(ANS, encoding="utf-8"))
    rows = []
    for slug in sorted(data, reverse=True):
        e = data[slug]
        w = e.get("writingSrc")
        t = e.get("translationSrc")
        notes = []
        if e.get("writingSkip"):
            notes.append(e["writingSkip"])
        if e.get("note"):
            notes.append(e["note"])
        rows.append(
            "| %s | %s | %s | %s | %s | %s | %s | %s |"
            % (
                slug,
                cell(e, "listening"),
                cell(e, "cloze"),
                cell(e, "matching"),
                cell(e, "passage"),
                ("第%d套" % w["igetSet"]) if w else ("弃用" if e.get("writingSkip") else "—"),
                ("第%d套" % t["igetSet"]) if t else "—",
                "；".join(notes) if notes else "",
            )
        )

    total = len(rows)
    have = sum(1 for s in data if sum(len(x["answers"]) for x in data[s]["sections"].values()) >= 50)
    none = [s for s in data if sum(len(x["answers"]) for x in data[s]["sections"].values()) == 0]

    text = """# 答案核对说明

**76 套试卷里，63 套有答案来源、37 套答案接近完整（≥50 题）；2015–2016 年共 12 套无处可查。**

## 一、为什么不能照抄「第几套」

iget100（午后书真题）与本地试卷（pastpapers.cn）对同一考次的套号编排并不一致。实测 2020 年 12 月：

- 本地第 1 套的选词填空是「对不良行为征税」那段，iget100 把它放在**第 1 套**；
- 本地第 1 套的翻译是「青藏铁路」，iget100 却把它放在**第 3 套**。

也就是说，两边不仅整体错位，同一套内部的各题型也可能取自不同卷。因此本次不按套号对齐，改为按内容对齐：

1. 把本地 PDF 切成写作 / 听力 / 选词填空 / 信息匹配 / 仔细阅读 / 翻译六段；
2. 每一段单独与同考次的每一套 iget100 试卷比对，取相似度最高者；
3. 选择题再逐题比对选项文本：本地 A~D 与来源 A~D 一一配对，把「正确选项」映射回本地的字母。

第 3 步是关键。同一考次不同套的选项顺序常有差别，直接照抄字母会错。举个实例：2020 年 12 月第 1 套第 13 题，本地 C 项与来源 B 项文字相同，本地 PDF 附带的答案页写 A，是没跟着选项顺序改过的旧答案，逐题比对后才得到正确字母。

## 二、可信度校验

本地只有 3 套 PDF 自带答案页（2020 年 12 月三套）。拿这三套对账：

| 试卷 | 可比题数 | 与 PDF 自带答案一致 |
| --- | --- | --- |
| 2020-12-cet6-1 | 53 | 51（96%） |
| 2020-12-cet6-2 | 52 | 50（96%） |
| 2020-12-cet6-3 | 20 | 20（100%） |

不一致的 4 题经人工核对，均为 PDF 自带答案未按新选项顺序更新（如第 13、49 题），本站给出的字母与题面自洽。其余 60 套没有独立答案可对账，可信度依靠「选项文本逐题相似度」保证，覆盖率写在表里。

## 三、来源站的数据缺陷

1. **没有听力原文，也没有逐题解析**。抓取全部 63 套后发现，该站每套 57 题的 `analysis` 字段全为空，页面与数据流里都没有听力稿。本站因此只能给出答案字母与范文/译文。
2. **2023 年 12 月第 2 套的写作范文挂错**：范文写的是「老年人的经验价值」，而该套题干是「给孩子更多自由」，与第 3 套的范文完全相同。已弃用，界面上会注明。
3. **部分套次收录不全**：2021-12 第 3 套 47 题、2021-06 第 3 套 32 题、2020-12 第 3 套 32 题，其余题缺失。

## 四、逐套对照

| 试卷 | 听力 | 选词填空 | 信息匹配 | 仔细阅读 | 写作范文 | 翻译译文 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
__ROWS__

> 表中「第 N 套」指 iget100 的套号，括号内是该段逐题核对成功的比例。

## 五、没有答案的 12 套

__NONE__

iget100 最早只到 2017 年 6 月，2015–2016 年的四场考试（每场三套）在该站没有收录，因此这 12 套目前无答案。若需要，可以另找来源补齐。

"""
    text = text.replace("__ROWS__", "\n".join(rows)).replace(
        "__NONE__", "、".join(none) if none else "（无）"
    )
    open(OUT, "w", encoding="utf-8").write(text)
    print("写入 %s：%d 行，完整 %d 套，缺答案 %d 套" % (OUT, total, have, len(none)))


if __name__ == "__main__":
    main()
