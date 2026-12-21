#!/usr/bin/env python3
# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
"""生成《哈基金选品策略收益模拟》报告（DOCX，随后转 PDF）。"""
import json
import math
import os
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

WORK = Path(__file__).resolve().parents[1]
OUT_DIR = WORK / "docs"
IMG_DIR = Path("/tmp/hj-report")
IMG_DIR.mkdir(exist_ok=True)

CJK = "/System/Library/Fonts/Hiragino Sans GB.ttc"
TEAL = RGBColor(0x0F, 0x76, 0x6E)
INK = RGBColor(0x1F, 0x29, 0x33)
GRAY = RGBColor(0x5B, 0x67, 0x74)
ORANGE = RGBColor(0xD9, 0x77, 0x06)

CUTS = [("03-31", "3 月 31 日"), ("06-30", "6 月 30 日"), ("09-30", "9 月 30 日")]
CUT_LABEL = {c: label for c, label in CUTS}


def load(cut):
    path = f"/tmp/bt-{cut.replace('-', '')}.json"
    with open(path) as f:
        return json.load(f)


DATA = {cut: load(cut) for cut, _ in CUTS}

# 扣费：每次换仓按往返 0.2%（申购 0.15% + 赎回 0.05%），指数基准不扣。
FEE = 0.002
for _cut in DATA:
    for _row in DATA[_cut]:
        for _k in ("eqPicks", "portRet", "poolEq"):
            if _row.get(_k) is not None:
                _row[_k] -= FEE


def rows(cut, kind):
    return [r for r in DATA[cut] if r["kind"] == kind]


def stats(vals):
    vals = [v for v in vals if v is not None]
    if not vals:
        return None
    m = sum(vals) / len(vals)
    if len(vals) > 1:
        sd = (sum((v - m) ** 2 for v in vals) / (len(vals) - 1)) ** 0.5
    else:
        sd = 0.0
    return dict(mean=m, sd=sd, worst=min(vals), best=max(vals), n=len(vals))


def excess(a, b):
    return [x - y for x, y in zip(a, b) if x is not None and y is not None]


def tstat(vals):
    if len(vals) < 2:
        return None
    m = sum(vals) / len(vals)
    sd = (sum((v - m) ** 2 for v in vals) / (len(vals) - 1)) ** 0.5
    return m / (sd / len(vals) ** 0.5) if sd else None


def pct(x, digits=2):
    if x is None:
        return "—"
    return f"{x * 100:+.{digits}f}%".replace("+-", "-")


def pct0(x, digits=2):
    if x is None:
        return "—"
    return f"{x * 100:.{digits}f}%"


def font(size):
    return ImageFont.truetype(CJK, size, index=1)


# ---------------- 图 1：滚动净值 ----------------
def nav_curve(cut, kind="fwd126"):
    rs = rows(cut, kind)
    series = {}
    for key, label, color in [
        ("eqPicks", "策略（Top10 等权）", (15, 118, 110)),
        ("poolEq", "过闸池等权", (100, 116, 139)),
        ("hs", "沪深300", (217, 119, 6)),
    ]:
        nav = 1.0
        pts = []
        for r in rs:
            v = r[key]
            if v is None:
                continue
            nav *= 1 + v
            pts.append((r["year"], nav))
        series[key] = (label, color, pts)

    W, H = 1600, 800
    left, right, top, bottom = 110, 60, 70, 130
    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)
    allv = [v for _, _, pts in series.values() for _, v in pts]
    lo, hi = min(allv), max(allv)
    pad = (hi - lo) * 0.12 or 0.1
    lo, hi = lo - pad, hi + pad
    years = [p[0] for p in series["eqPicks"][2]]

    def X(i):
        return left + i * (W - left - right) / max(1, len(years) - 1)

    def Y(v):
        return top + (hi - v) / (hi - lo) * (H - top - bottom)

    for gy in range(5):
        v = lo + (hi - lo) * gy / 4
        y = Y(v)
        d.line([(left, y), (W - right, y)], fill=(226, 232, 240), width=1)
        d.text((left - 12, y - 12), f"{v:.1f}x", font=font(24), fill=(100, 116, 139), anchor="ra")

    for i, yr in enumerate(years):
        d.line([(X(i), top), (X(i), H - bottom)], fill=(241, 245, 249), width=1)
        d.text((X(i), H - bottom + 14), str(yr), font=font(24), fill=(100, 116, 139), anchor="ma")

    for key, (label, color, pts) in series.items():
        coords = [(X(years.index(y)), Y(v)) for y, v in pts if y in years]
        if len(coords) < 2:
            continue
        d.line(coords, fill=color, width=5)
        for cx, cy in coords:
            d.ellipse([cx - 5, cy - 5, cx + 5, cy + 5], fill=color)

    d.text((left, 20), f"{CUT_LABEL[cut]} 切点滚动持有 126 个交易日的净值（1 元起）",
           font=font(28), fill=(31, 41, 51))
    lx = left
    for key, (label, color, _) in series.items():
        d.line([(lx, H - 34), (lx + 36, H - 34)], fill=color, width=6)
        d.text((lx + 46, H - 46), label, font=font(26), fill=(51, 65, 85))
        lx += 46 + int(d.textlength(label, font=font(26))) + 46

    out = IMG_DIR / f"nav-{cut}.png"
    img.save(out)
    return out, series


# ---------------- 图 2：逐年超额 ----------------
def excess_bars(cut):
    rs = rows(cut, "fwd126")
    ex = [(r["year"], (r["eqPicks"] or 0) - (r["poolEq"] or 0), (r["portRet"] or 0) - (r["poolEq"] or 0)) for r in rs]
    W, H = 1600, 740
    left, right, top, bottom = 100, 60, 70, 130
    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)
    vals = [v for _, a, b in ex for v in (a, b)]
    lo, hi = min(0, min(vals)), max(0.02, max(vals))
    pad = (hi - lo) * 0.15
    lo, hi = lo - pad, hi + pad

    def Y(v):
        return top + (hi - v) / (hi - lo) * (H - top - bottom)

    zero = Y(0)
    d.line([(left, zero), (W - right, zero)], fill=(148, 163, 184), width=2)
    group_w = (W - left - right) / len(ex)
    bw = group_w * 0.3
    for i, (yr, a, b) in enumerate(ex):
        cx = left + group_w * (i + 0.5)
        for off, v, color in [(-bw * 0.62, a, (15, 118, 110)), (bw * 0.62, b, (217, 119, 6))]:
            x0 = cx + off - bw / 2
            y0, y1 = (Y(v), zero) if v >= 0 else (zero, Y(v))
            d.rectangle([x0, y0, x0 + bw, y1], fill=color)
        d.text((cx, H - bottom + 14), str(yr), font=font(24), fill=(100, 116, 139), anchor="ma")

    step = 0.05 if (hi - lo) > 0.12 else 0.02
    v = int(math.ceil(lo / step)) * step
    while v <= hi + 1e-9:
        y = Y(v)
        d.line([(left, y), (W - right, y)], fill=(234, 239, 244), width=1)
        d.text((left - 12, y - 12), f"{v * 100:+.0f}%", font=font(22), fill=(148, 163, 184), anchor="ra")
        v = round(v + step, 4)

    d.text((left, 20), f"{CUT_LABEL[cut]} 切点：相对过闸池等权的年度超额", font=font(28), fill=(31, 41, 51))
    lx = left
    for label, color in [("策略", (15, 118, 110)), ("组合层", (217, 119, 6))]:
        d.rectangle([lx, H - 42, lx + 26, H - 20], fill=color)
        d.text((lx + 36, H - 48), label, font=font(26), fill=(51, 65, 85))
        lx += 46 + int(d.textlength(label, font=font(26))) + 50

    out = IMG_DIR / f"excess-{cut}.png"
    img.save(out)
    return out


def rel_curve():
    """三个切点各自「策略 / 同池等权」的累计相对强度。"""
    W, H = 1600, 760
    left, right, top, bottom = 110, 60, 70, 130
    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)
    colors = {"03-31": (100, 116, 139), "06-30": (15, 118, 110), "09-30": (217, 119, 6)}
    data = {}
    for cut, _ in CUTS:
        rs = rows(cut, "fwd126")
        rel, nav_s, nav_p = 1.0, 1.0, 1.0
        pts = []
        for r in rs:
            if r["eqPicks"] is None or r["poolEq"] is None:
                continue
            nav_s *= 1 + r["eqPicks"]
            nav_p *= 1 + r["poolEq"]
            pts.append((r["year"], nav_s / nav_p))
        data[cut] = pts
    allv = [v for pts in data.values() for _, v in pts]
    lo, hi = min(allv), max(allv)
    pad = (hi - lo) * 0.15 or 0.05
    lo, hi = lo - pad, hi + pad
    years = sorted({y for pts in data.values() for y, _ in pts})

    def X(i):
        return left + i * (W - left - right) / max(1, len(years) - 1)

    def Y(v):
        return top + (hi - v) / (hi - lo) * (H - top - bottom)

    for gy in range(4):
        v = lo + (hi - lo) * gy / 3
        y = Y(v)
        d.line([(left, y), (W - right, y)], fill=(234, 239, 244), width=1)
        d.text((left - 12, y - 12), f"{v:.2f}", font=font(22), fill=(148, 163, 184), anchor="ra")
    y1 = Y(1.0)
    d.line([(left, y1), (W - right, y1)], fill=(203, 213, 225), width=2)
    for i, yr in enumerate(years):
        d.text((X(i), H - bottom + 14), str(yr), font=font(24), fill=(100, 116, 139), anchor="ma")

    for cut, pts in data.items():
        coords = [(X(years.index(y)), Y(v)) for y, v in pts if y in years]
        d.line(coords, fill=colors[cut], width=5)
        for cx, cy in coords:
            d.ellipse([cx - 5, cy - 5, cx + 5, cy + 5], fill=colors[cut])

    d.text((left, 20), "三个切点：策略相对同池等权的累计强度（>1 表示跑赢）",
           font=font(28), fill=(31, 41, 51))
    lx = left
    for cut, label in CUTS:
        d.line([(lx, H - 34), (lx + 36, H - 34)], fill=colors[cut], width=6)
        d.text((lx + 46, H - 46), label, font=font(26), fill=(51, 65, 85))
        lx += 46 + int(d.textlength(label, font=font(26))) + 50

    out = IMG_DIR / "rel-cuts.png"
    img.save(out)
    return out


def set_cell_bg(cell, hexcolor):
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), hexcolor)
    tc_pr.append(shd)


def set_table_borders(table, color="D8E0E8", size=4):
    tbl = table._tbl
    tbl_pr = tbl.tblPr
    borders = OxmlElement("w:tblBorders")
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        el = OxmlElement(f"w:{edge}")
        el.set(qn("w:val"), "single")
        el.set(qn("w:sz"), str(size))
        el.set(qn("w:space"), "0")
        el.set(qn("w:color"), color)
        borders.append(el)
    tbl_pr.append(borders)


def cell_text(cell, text, bold=False, color=None, size=9, align=WD_ALIGN_PARAGRAPH.CENTER):
    cell.text = ""
    p = cell.paragraphs[0]
    p.alignment = align
    p.paragraph_format.space_before = Pt(1)
    p.paragraph_format.space_after = Pt(1)
    run = p.add_run(text)
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.name = "Hiragino Sans GB"
    run._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")
    if color is not None:
        run.font.color.rgb = color


def make_table(doc, header, body, widths=None, highlight_rows=None):
    table = doc.add_table(rows=1 + len(body), cols=len(header))
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    set_table_borders(table)
    if widths:
        for row in table.rows:
            for i, w in enumerate(widths):
                row.cells[i].width = Cm(w)
    tr_pr = table.rows[0]._tr.get_or_add_trPr()
    tr_pr.append(OxmlElement("w:tblHeader"))
    for i, h in enumerate(header):
        c = table.rows[0].cells[i]
        set_cell_bg(c, "0F766E")
        cell_text(c, h, bold=True, color=RGBColor(0xFF, 0xFF, 0xFF), size=9)
    for ri, row in enumerate(body):
        for ci, val in enumerate(row):
            c = table.rows[ri + 1].cells[ci]
            if highlight_rows and ri in highlight_rows:
                set_cell_bg(c, "ECFDF5")
            elif ri % 2 == 1:
                set_cell_bg(c, "F8FAFC")
            cell_text(c, str(val), size=9,
                      align=WD_ALIGN_PARAGRAPH.LEFT if ci == 0 else WD_ALIGN_PARAGRAPH.CENTER)
    small = len(body) <= 5
    for ri, row in enumerate(table.rows):
        tr_pr = row._tr.get_or_add_trPr()
        cant = OxmlElement("w:cantSplit")
        tr_pr.append(cant)
        if small or ri == len(table.rows) - 1:
            for cell in row.cells:
                for p in cell.paragraphs:
                    p.paragraph_format.keep_with_next = True
    return table


def para(doc, text, size=10.5, color=INK, space_after=6, bold=False, first_indent=0):
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(space_after)
    p.paragraph_format.line_spacing = 1.35
    if first_indent:
        p.paragraph_format.first_line_indent = Cm(first_indent)
    run = p.add_run(text)
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = color
    run.font.name = "Hiragino Sans GB"
    run._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")
    return p


def heading(doc, text, level=1):
    p = doc.add_heading(level=level)
    run = p.add_run(text)
    run.font.name = "Hiragino Sans GB"
    run._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")
    if level == 1:
        run.font.size = Pt(17)
        run.font.color.rgb = TEAL
        p.paragraph_format.space_before = Pt(18)
        p.paragraph_format.space_after = Pt(8)
    else:
        run.font.size = Pt(13)
        run.font.color.rgb = INK
        p.paragraph_format.space_before = Pt(12)
        p.paragraph_format.space_after = Pt(6)
    return p


def caption(doc, text):
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_before = Pt(2)
    p.paragraph_format.space_after = Pt(10)
    run = p.add_run(text)
    run.font.size = Pt(8.5)
    run.font.color.rgb = GRAY
    run.font.name = "Hiragino Sans GB"
    run._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")



def add_footer(doc, text):
    section = doc.sections[0]
    footer = section.footer
    p = footer.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = p.add_run(text + "　·　第 ")
    run.font.size = Pt(8.5)
    run.font.color.rgb = GRAY
    run.font.name = "Hiragino Sans GB"
    run._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")
    fld = OxmlElement("w:fldSimple")
    fld.set(qn("w:instr"), "PAGE")
    r = OxmlElement("w:r")
    r_pr = OxmlElement("w:rPr")
    sz = OxmlElement("w:sz")
    sz.set(qn("w:val"), "17")
    r_pr.append(sz)
    r.append(r_pr)
    t = OxmlElement("w:t")
    t.text = "1"
    r.append(t)
    fld.append(r)
    p._p.append(fld)
    run2 = p.add_run(" 页")
    run2.font.size = Pt(8.5)
    run2.font.color.rgb = GRAY
    run2.font.name = "Hiragino Sans GB"
    run2._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")


def build():
    doc = Document()
    section = doc.sections[0]
    section.page_width, section.page_height = Cm(21), Cm(29.7)
    section.left_margin = section.right_margin = Cm(2.2)
    section.top_margin = Cm(2.2)
    section.bottom_margin = Cm(2.0)

    style = doc.styles["Normal"]
    style.font.name = "Hiragino Sans GB"
    style.font.size = Pt(10.5)
    style.element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")

    # 封面
    for _ in range(4):
        doc.add_paragraph()
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = p.add_run("哈基金选品策略")
    r.font.size = Pt(30)
    r.font.bold = True
    r.font.color.rgb = TEAL
    r.font.name = "Hiragino Sans GB"
    r._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")

    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = p.add_run("收益模拟与回测报告")
    r.font.size = Pt(30)
    r.font.bold = True
    r.font.color.rgb = TEAL
    r.font.name = "Hiragino Sans GB"
    r._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")

    doc.add_paragraph()
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = p.add_run("2015–2025 · 全市场基金 · 三个年度切点 · 持有 126 个交易日")
    r.font.size = Pt(12)
    r.font.color.rgb = GRAY
    r.font.name = "Hiragino Sans GB"
    r._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")

    rule = doc.add_paragraph()
    rule.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p_pr = rule._p.get_or_add_pPr()
    p_bdr = OxmlElement("w:pBdr")
    bottom = OxmlElement("w:bottom")
    bottom.set(qn("w:val"), "single")
    bottom.set(qn("w:sz"), "10")
    bottom.set(qn("w:space"), "6")
    bottom.set(qn("w:color"), "0F766E")
    p_bdr.append(bottom)
    p_pr.append(p_bdr)

    for _ in range(6):
        doc.add_paragraph()
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = p.add_run("dsh-hajijin v0.2.2 · 2026 年 11 月 4 日")
    r.font.size = Pt(10)
    r.font.color.rgb = GRAY
    r.font.name = "Hiragino Sans GB"
    r._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")

    add_footer(doc, "哈基金选品策略收益模拟")
    doc.add_page_break()

    # 摘要
    heading(doc, "摘要", 1)
    cur6 = stats([r["eqPicks"] for r in rows("06-30", "fwd126")])
    pool6 = stats([r["poolEq"] for r in rows("06-30", "fwd126")])
    hs6 = stats([r["hs"] for r in rows("06-30", "fwd126")])
    all_cur, all_pool, all_hs = [], [], []
    for cut, _ in CUTS:
        all_cur += [r["eqPicks"] for r in rows(cut, "fwd126")]
        all_pool += [r["poolEq"] for r in rows(cut, "fwd126")]
        all_hs += [r["hs"] for r in rows(cut, "fwd126")]
    all_cur = [x for x in all_cur if x is not None]
    all_pool = [x for x in all_pool if x is not None]
    all_hs = [x for x in all_hs if x is not None]
    ex_all = excess(all_cur, all_pool)
    ex_hs = excess(all_cur, all_hs)

    para(doc, "这份报告回答一个问题：哈基金现在这套选品逻辑，过去十年到底能不能跑赢"
              "“随便买一篮子同池基金”和沪深300。做法是把线上代码原样搬到历史数据上，"
              "在每年 3/31、6/30、9/30 三个时点各选一次，持有 126 个交易日，共 33 个独立窗口。", first_indent=0.74)

    bullets = [
        f"六个半月窗口：策略平均 {pct0(stats(all_cur)['mean'])}，同池等权 {pct0(stats(all_pool)['mean'])}，"
        f"沪深300 {pct0(stats(all_hs)['mean'])}。",
        f"相对同池等权，平均超额 {pct(stats(ex_all)['mean'])}，33 个窗口里 {sum(1 for x in ex_all if x > 0)} 个为正"
        f"（{sum(1 for x in ex_all if x > 0) / len(ex_all) * 100:.0f}%），t ≈ {tstat(ex_all):.2f}。",
        f"相对沪深300，平均超额 {pct(stats(ex_hs)['mean'])}，"
        f"{sum(1 for x in ex_hs if x > 0)}/{len(ex_hs)} 胜。",
        "最大回撤来源：2022 年熊市，策略 −12%～−13%，全年没有防御动作。",
        "关键分野在入场时点：6/30 切点平均超额 +4.1%（7/11 胜），3/31 切点 −0.3%（6/11），"
        "9/30 切点 +0.9%（6/11）。",
        "结论：这不是一套“任何时候都能跑赢”的策略，更像一种风格暴露；"
        "6/30 的优势有相当一部分可能来自样本，不宜当成规律。",
    ]
    for b in bullets:
        p = doc.add_paragraph(style="List Bullet")
        p.paragraph_format.space_after = Pt(4)
        p.paragraph_format.line_spacing = 1.3
        r = p.add_run(b)
        r.font.size = Pt(10.5)
        r.font.name = "Hiragino Sans GB"
        r._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")

    # 一、选品方式
    heading(doc, "一、选品方式", 1)
    para(doc, "整套流程只有一次“选”，没有卖出规则；每半年按最新数据重选一次，等于把组合整体换血。"
              "顺序是：先砍掉不该买的，再横向打分，最后处理“同质化”和“追高”。", first_indent=0.74)

    steps = [
        ("1. 全市场池", "东财在售的公募基金约 2.5 万只，只保留股票型、混合型、指数型、债券型；"
                    "剔除后端收费份额、QDII 中不可申赎的份额。"),
        ("2. 硬过滤", "成立满 3 年、近 1 年与 3 年最大回撤不超过风险档位阈值（当前 high 档 52.5%）、"
                   "可申购、起购金额不超过 100 元。"),
        ("3. 六维打分", "动量 35%、趋势 20%、风险调整收益 18%、回撤 10%、质量 9%、宏观 8%。"
                    "动量看 1/3/6 月收益，趋势看均线与 MACD，风险调整看 Sharpe/Calmar，"
                    "回撤看近 60 日与 3 年最大回撤。所有指标先在全池内转成 0–100 分位。"),
        ("4. 反追高", "剔除近 3 个月涨幅排在池内前 10% 的基金——历史上最惨的两次（2018 买纳指、"
                   "2025 买金融科技）都是追最热的那批。"),
        ("5. 去重", "同一只基金的 A/C 份额只留评分高的那只；名称 4 字片段相同的（如“银行ET”、"
                  "“纳斯达克”）最多 2 只，避免 10 个名额买到 6 个标的。"),
        ("6. 取前十", "按总分取前 10，等权买入。这一版不做类别保底、不做行业中性。"),
    ]
    for title_, body in steps:
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(2)
        r = p.add_run(title_)
        r.font.bold = True
        r.font.size = Pt(11)
        r.font.color.rgb = TEAL
        r.font.name = "Hiragino Sans GB"
        r._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")
        para(doc, body, size=10.5, space_after=8)

    heading(doc, "可选的组合层（默认关闭）", 2)
    para(doc, "在选品之外，另有一套“先定仓位、再选标的”的逻辑：权益目标 65%、债券 35%，"
              "权益袖 7 只、债券袖 3 只，单只不超过 15%，同主题累计不超过 30%；"
              "当权益池近 60 日年化波动超过 18% 或宏观转紧时，权益目标自动下调 10 个百分点。"
              "标的不足时剩余仓位留现金，不会硬塞给别的基金。", first_indent=0.74)
    para(doc, "它默认关闭，因为回测里它并没有提高收益——只降低了波动。第三、四节的表里会把两套结果并排放。",
         size=10.5)

    # 二、回测设计
    heading(doc, "二、回测设计", 1)
    para(doc, "关键原则是“只用当时能看到的数据”。每个切点当天用净值算指标、当天收盘价附近买入，"
              "之后的数据一律不参与决策。", first_indent=0.74)
    design = [
        ("标的池", "2015–2025 年所有在售的股票/混合/指数/债券基金，按切点当日是否满 3 年、是否可申购筛选。"
                 "过闸后的样本从 2015 年约 900 只增长到 2025 年的 1.2 万只。"),
        ("切点", "每年 3 月 31 日、6 月 30 日、9 月 30 日各选一次，共 33 个窗口，覆盖不同季节的市场状态。"),
        ("持有", "买入后持有 126 个交易日（约半年），到期日重新选品。"),
        ("基准", "① 同池等权：同一个过闸池子里所有基金等权持有；② 沪深300 指数。"
               "前者回答“选品有没有用”，后者回答“值不值得买基金”。"),
        ("费用", "近似按每次往返 0.2% 计（申购 0.15% + 赎回 0.05%），已从下文的“净收益”中体现；"
               "实际费率随渠道浮动。"),
    ]
    for title_, body in design:
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(2)
        r = p.add_run(title_)
        r.font.bold = True
        r.font.size = Pt(10.5)
        r.font.color.rgb = INK
        r.font.name = "Hiragino Sans GB"
        r._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")
        para(doc, body, size=10.5, space_after=6)

    # 三、结果
    heading(doc, "三、回测结果", 1)
    all_means = {}
    for cut, label in CUTS:
        rs = rows(cut, "fwd126")
        st = stats([r["eqPicks"] for r in rs])
        sp = stats([r["poolEq"] for r in rs])
        sh = stats([r["hs"] for r in rs])
        ex = excess([r["eqPicks"] for r in rs], [r["poolEq"] for r in rs])
        all_means[cut] = (st, sp, sh, ex)
        heading(doc, f"{label}切点", 2)
        body = []
        for r in rs:
            body.append([str(r["year"]), pct(r["eqPicks"]), pct(r["portRet"]), pct(r["poolEq"]),
                         pct(r["hs"]), pct((r["eqPicks"] or 0) - (r["poolEq"] or 0))])
        make_table(doc, ["年份", "策略", "组合层", "同池等权", "沪深300", "超额"],
                   body, widths=[2.4, 3.0, 3.0, 3.0, 3.0, 3.0])
        caption(doc, f"表 3-{CUTS.index((cut, label)) + 1}　{label}切点、持有 126 个交易日的逐窗口收益（净）")
        para(doc, f"该切点策略均值 {pct0(st['mean'])}，标准差 {pct0(st['sd'])}，最差 {pct(st['worst'])}；"
                  f"同池等权 {pct0(sp['mean'])}，沪深300 {pct0(sh['mean'])}；"
                  f"平均超额 {pct(stats(ex)['mean'])}，{sum(1 for x in ex if x > 0)}/{len(ex)} 胜。",
             size=10)

    heading(doc, "三个切点合起来", 2)
    body = []
    for cut, label in CUTS:
        st, sp, sh, ex = all_means[cut]
        body.append([label, pct0(st["mean"]), pct0(sp["mean"]), pct0(sh["mean"]),
                     pct(stats(ex)["mean"]), f"{sum(1 for x in ex if x > 0)}/{len(ex)}",
                     f"{tstat(ex):.2f}"])
    make_table(doc, ["切点", "策略均值", "同池等权", "沪深300", "平均超额", "胜率", "t 值"],
               body, widths=[3.0, 2.8, 2.8, 2.8, 2.8, 2.0, 1.8])
    caption(doc, "表 3-4　按切点汇总（持有 126 个交易日，净）")

    heading(doc, "逐年看（三个切点平均）", 2)
    years = sorted({r["year"] for r in rows("06-30", "fwd126")})
    body = []
    for y in years:
        vals = {}
        for k in ("eqPicks", "portRet", "poolEq", "hs"):
            xs = [r[k] for cut, _ in CUTS for r in rows(cut, "fwd126") if r["year"] == y and r[k] is not None]
            vals[k] = sum(xs) / len(xs) if xs else None
        body.append([str(y), pct(vals["eqPicks"]), pct(vals["portRet"]), pct(vals["poolEq"]),
                     pct(vals["hs"]), pct((vals["eqPicks"] or 0) - (vals["poolEq"] or 0))])
    make_table(doc, ["年份", "策略", "组合层", "同池等权", "沪深300", "超额"],
               body, widths=[2.4, 3.0, 3.0, 3.0, 3.0, 3.0])
    caption(doc, "表 3-5　同一年的三个切点取平均，抵消季节性")

    st, sp, sh, ex = all_means["06-30"]
    body = []
    for name, arr in [("策略", [r["eqPicks"] for r in rows("06-30", "fwd126")]),
                      ("组合层", [r["portRet"] for r in rows("06-30", "fwd126")]),
                      ("同池等权", [r["poolEq"] for r in rows("06-30", "fwd126")]),
                      ("沪深300", [r["hs"] for r in rows("06-30", "fwd126")])]:
        s = stats(arr)
        body.append([name, pct0(s["mean"]), pct0(s["sd"]), pct(s["worst"]), pct(s["best"])])
    make_table(doc, ["口径", "均值", "标准差", "最差窗口", "最好窗口"], body,
               widths=[3.4, 3.0, 3.0, 3.2, 3.2])
    caption(doc, "表 3-6　6 月 30 日切点的分布特征")

    img, series = nav_curve("06-30")
    doc.add_picture(str(img), width=Cm(16.2))
    caption(doc, "图 3-1　6 月 30 日切点滚动持有 126 个交易日的复利净值（1 元起）")

    img = excess_bars("06-30")
    doc.add_picture(str(img), width=Cm(16.2))
    caption(doc, "图 3-2　6 月 30 日切点：策略与组合层相对同池等权的年度超额")

    img = rel_curve()
    doc.add_picture(str(img), width=Cm(16.2))
    caption(doc, "图 3-3　三个切点的累计相对强度：只有 6/30 一路向上，3/31 与 9/30 基本贴着 1 走")

    # 四、解读
    heading(doc, "四、怎么读这些数", 1)
    per_cut = {}
    for cut, label in CUTS:
        rs = rows(cut, "fwd126")
        per_cut[cut] = (stats([r["eqPicks"] for r in rs]), stats([r["poolEq"] for r in rs]),
                        stats([r["hs"] for r in rs]),
                        excess([r["eqPicks"] for r in rs], [r["poolEq"] for r in rs]))
    s31, p31, h31, e31 = per_cut["03-31"]
    s63, p63, h63, e63 = per_cut["06-30"]
    s93, p93, h93, e93 = per_cut["09-30"]
    para(doc, f"第一，结论对入场时点很敏感。6/30 切点策略平均 {pct0(s63['mean'])}、同池等权 {pct0(p63['mean'])}，"
              f"超额 {pct(stats(e63)['mean'])}（{sum(1 for x in e63 if x > 0)}/11 胜，t≈{tstat(e63):.2f}）；"
              f"同样的代码换到 3/31 切点，策略 {pct0(s31['mean'])}、等权 {pct0(p31['mean'])}，"
              f"超额 {pct(stats(e31)['mean'])}（{sum(1 for x in e31 if x > 0)}/11）；"
              f"9/30 切点超额 {pct(stats(e93)['mean'])}（{sum(1 for x in e93 if x > 0)}/11）。"
              "三个时点合起来，平均超额只有 " + pct(stats(ex_all)["mean"]) + "，"
              f"t≈{tstat(ex_all):.2f}——换句话说，不能排除“6/30 那组是运气好”。", first_indent=0.74)
    para(doc, "第二，为什么 6/30 好像更灵？半年报窗口前后风格切换频繁，动量因子在这段时间更容易踩对；"
              "而 3/31 买入正好撞上一季度的风格逆转（2015 年 4 月、2020 年 4 月的两次都吃了亏）。"
              "这是解释，不是证据——真要验证，需要更细的切点网格。", first_indent=0.74)
    para(doc, "第三，收益高度集中在少数年份。2020 年（6/30 切点 +26%）、2025 年（+16%）贡献了大部分累计收益；"
              "2016 年几乎零收益。策略本质是“高 beta + 当期最强风格”，风格对了暴赚，风格错了挨打。",
         first_indent=0.74)
    para(doc, f"第四，组合层确实降低了波动，但代价是收益。以 6/30 切点为例，策略平均 {pct0(s63['mean'])}、"
              f"标准差 {pct0(s63['sd'])}；打开组合层后 "
              f"{pct0(stats([r['portRet'] for r in rows('06-30','fwd126')])['mean'])}、"
              f"标准差 {pct0(stats([r['portRet'] for r in rows('06-30','fwd126')])['sd'])}。"
              "它更适合“睡不着觉”的人，不适合追求收益最大化的人。", first_indent=0.74)
    para(doc, "第五，33 个窗口彼此重叠（同一年三个窗口共享大半年行情），有效样本接近 11 个年度。"
              "任何“高胜率”的说法都应该打折看。", first_indent=0.74)

    # 五、局限
    heading(doc, "五、局限与偏差", 1)
    limits = [
        ("幸存者偏差", "基金池取自当前在售列表，已清盘基金不在样本里，真实历史收益会比这里更差。"),
        ("费率近似", "统一按 0.2%/次往返估算，没有区分 A/C 类、持有期长短与 ETF 佣金。"),
        ("数据来源", "净值来自东财 pingzhongdata，分红再投口径；停牌、净值异常已剔除但不完美。"),
        ("重叠样本", "三个切点在同一年内高度相关，统计显著性被高估。"),
        ("无交易约束", "假设当天收盘可买卖、没有大额申购限制、没有流动性冲击。"),
        ("前视控制", "指标按切点截断，但“成立满 3 年”等信息用当前元数据，影响有限。"),
    ]
    for title_, body in limits:
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(2)
        r = p.add_run("· " + title_ + "：")
        r.font.bold = True
        r.font.size = Pt(10.5)
        r.font.color.rgb = ORANGE
        r.font.name = "Hiragino Sans GB"
        r._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")
        r2 = p.add_run(body)
        r2.font.size = Pt(10.5)
        r2.font.name = "Hiragino Sans GB"
        r2._element.rPr.rFonts.set(qn("w:eastAsia"), "Hiragino Sans GB")

    # 六、建议
    heading(doc, "六、下一步", 1)
    para(doc, "1. 把前瞻样本攒起来：每次重建基金池都会写一份存档，半年后用 eval-picks 算真实持有收益与 IC，"
              "再决定要不要保留这套逻辑。", first_indent=0.74)
    para(doc, "2. 指数袖按跟踪误差、费率、规模选，而不是按动量——现在会把三只银行指数同时选进来。", first_indent=0.74)
    para(doc, "3. 主动袖改用 3 年滚动 alpha 与下行捕获，替代 6 个月动量。", first_indent=0.74)
    para(doc, "4. 把再平衡日期（3/31、6/30、9/30、12/31）做成提醒，模拟盘按目标权重记账，"
              "才能比较“策略”与“实际执行”。", first_indent=0.74)

    # 附录
    heading(doc, "附录：复现", 1)
    for line in [
        "扫描（3/31、9/30）：node tools/scan-cuts.mjs --out /tmp/hajijin-scan-cuts.jsonl",
        "扫描（6/30）：node tools/scan-universe.mjs --out /tmp/hajijin-scan.jsonl",
        "回测：node tools/backtest-live.mjs --cut 06-30 --json > /tmp/bt-0630.json",
        "回测（3/31、9/30）：node tools/backtest-live.mjs --cut 03-31 --scan /tmp/hajijin-scan-cuts.jsonl --json > /tmp/bt-0331.json",
        "组合层/选品代码：lib/score.mjs、lib/portfolio.mjs、lib/pool.mjs",
    ]:
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(3)
        run = p.add_run(line)
        run.font.size = Pt(9)
        run.font.name = "Menlo"
        run.font.color.rgb = GRAY

    out = OUT_DIR / "哈基金选品策略收益模拟.docx"
    doc.save(out)
    print(out)


if __name__ == "__main__":
    build()
