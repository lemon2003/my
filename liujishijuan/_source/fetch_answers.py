# 抓取 iget100 全部六级试卷的题目与答案，缓存到临时目录（不落进站点）
#
# 输出：<cache>/index.json   列表：[{id, path, year, month, set, title, url}]
#      <cache>/<id>.json    单套结构化数据：{questions:[...], labels:{...}}
#
# 用法：python fetch_answers.py [--cache 目录] [--refresh]
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import iget_rsc as R

CACHE = os.path.join(os.environ.get("TEMP", "/tmp"), "iget6")
LIST_URL = R.BASE + "/exam/cet6?page=%d"
CARD = re.compile(
    r'href="(/exam/cet6/[0-9a-f-]{36})"><div[^>]*>(\d{4})<!-- -->\s*年<!-- -->\s*'
    r"(\d+)\s*月</div><div[^>]*>(.*?)</div>",
    re.S,
)
SET_CN = {"一": 1, "二": 2, "三": 3, "四": 4}


def list_papers():
    rows, seen = [], set()
    for page in range(1, 12):
        try:
            html = R.fetch(LIST_URL % page).decode("utf-8", "ignore")
        except Exception as e:
            print("列表页 %d 失败：%s" % (page, e))
            break
        found = CARD.findall(html)
        new = 0
        for path, y, m, title in found:
            if path in seen:
                continue
            seen.add(path)
            new += 1
            title = re.sub(r"<[^>]+>", "", title).strip()
            mm = re.search(r"第([一二三四])套", title)
            rows.append(
                {
                    "id": path.rsplit("/", 1)[-1],
                    "path": path,
                    "year": int(y),
                    "month": int(m),
                    "set": SET_CN.get(mm.group(1), 1) if mm else 1,
                    "title": title,
                }
            )
        print("列表页 %d：新增 %d，累计 %d" % (page, new, len(rows)))
        if new == 0:
            break
    return rows


def main():
    force = "--refresh" in sys.argv
    if "--cache" in sys.argv:
        cache = sys.argv[sys.argv.index("--cache") + 1]
    else:
        cache = CACHE
    os.makedirs(cache, exist_ok=True)

    idx_path = os.path.join(cache, "index.json")
    if os.path.exists(idx_path) and not force:
        papers = json.load(open(idx_path, encoding="utf-8"))
        print("沿用列表缓存：%d 套" % len(papers))
    else:
        papers = list_papers()
        json.dump(papers, open(idx_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    done = 0
    for p in papers:
        out = os.path.join(cache, p["id"] + ".json")
        if os.path.exists(out) and not force:
            done += 1
            continue
        for attempt in range(3):
            try:
                payload, rows = R.parse_exam(R.fetch(R.BASE + p["path"]))
                break
            except Exception as e:
                if attempt == 2:
                    print("  失败 %s：%s" % (p["title"], e))
                    payload = None
                    rows = {}
                time.sleep(1 + attempt)
        if payload is None:
            continue
        qs = payload.get("questions") or []
        data = {
            "id": p["id"],
            "year": p["year"],
            "month": p["month"],
            "set": p["set"],
            "title": p["title"],
            "paperLabel": payload.get("paperLabel") or payload.get("examTitle"),
            "questions": qs,
        }
        json.dump(data, open(out, "w", encoding="utf-8"), ensure_ascii=False)
        done += 1
        print(
            "  %d-%02d 第%d套 %-46s 题 %2d 答案 %2d 解析 %d 原文 %d"
            % (
                p["year"],
                p["month"],
                p["set"],
                p["title"][:46],
                len(qs),
                sum(1 for q in qs if q.get("answer")),
                sum(1 for q in qs if q.get("analysis")),
                sum(1 for q in qs if q.get("passage")),
            )
        )
        time.sleep(0.6)
    print("完成 %d/%d，缓存目录 %s" % (done, len(papers), cache))


if __name__ == "__main__":
    main()
