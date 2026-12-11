"""Fill the 공지사항 list in index.html with recent 강동/둔촌 posts from the 열매국어 Naver blog."""
import html, re, sys, urllib.request, xml.etree.ElementTree as ET
from email.utils import parsedate_to_datetime

RSS = "https://rss.blog.naver.com/bluewalk7101.xml"
# 블로그 '열매국어 강동관'·'중등 국어반' 카테고리 → 공지 배지
CATS = {"열매국어 강동관": "강동관", "둔촌고 국어내신반": "둔촌고", "동북고 국어내신반": "동북고",
        "보성고 국어내신반": "보성고", "예비고1 국어반": "예비고1", "수능 국어반": "수능",
        "중등 국어반": "중등", "한산중 내신": "중등", "둔촌중 내신": "중등", "동북중 내신": "중등"}
MAX = 5

req = urllib.request.Request(RSS, headers={"User-Agent": "Mozilla/5.0"})
root = ET.fromstring(urllib.request.urlopen(req, timeout=30).read())
items = []
for it in root.iter("item"):
    title = (it.findtext("title") or "").strip()
    cat = (it.findtext("category") or "").strip()
    desc = it.findtext("description") or ""
    link = (it.findtext("link") or "").split("?")[0].strip()
    if cat not in CATS:
        continue
    try:
        d = parsedate_to_datetime(it.findtext("pubDate")).strftime("%m.%d")
    except Exception:
        d = ""
    items.append((title, cat, link, d))
    if len(items) >= MAX:
        break
print(f"found {len(items)} posts")
if not items:
    sys.exit(0)

rows = []
for title, cat, link, d in items:
    badge = html.escape(CATS[cat])
    rows.append(
        f'<li><span class="badge">{badge}</span><a class="t" href="{html.escape(link)}" target="_blank" rel="noopener">{html.escape(title)}</a>'
        f'<span style="flex:none;color:var(--muted);font-size:13px">{d}</span></li>'
    )
src = open("index.html", encoding="utf-8").read()
new = re.sub(r"<!--NOTICE-START-->.*?<!--NOTICE-END-->",
             "<!--NOTICE-START-->\n" + "\n".join(rows) + "\n<!--NOTICE-END-->", src, flags=re.S)
open("index.html", "w", encoding="utf-8").write(new)
