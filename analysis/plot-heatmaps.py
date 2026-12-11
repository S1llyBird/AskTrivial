#!/usr/bin/env python3
"""Render exported OPQ accuracy panels as a 7-inch paper figure (PDF/SVG/PNG)."""
import argparse
import json
import math
from pathlib import Path


def validate(data):
    if data.get('schema_version') != 1 or data.get('metric') not in ('Acc_full', 'Acc_comp', 'Acc_retained'):
        raise ValueError('Unsupported heatmap data schema or metric')
    if data.get('edges_tokens') != [0, 128000, 256000, 384000, 512000]:
        raise ValueError('Expected four frozen 128K bins')
    expected = [(task, x, y) for task in ('recall', 'use') for x, y in [('o', 'p'), ('o', 'q'), ('p', 'q')]]
    panels = data.get('panels', [])
    if [(p.get('task'), p.get('x'), p.get('y')) for p in panels] != expected:
        raise ValueError('Expected the six Recall/Use OPQ projections')
    for panel in panels:
        cells = panel.get('cells', [])
        if len(cells) != 16 or {(c['ix'], c['iy']) for c in cells} != {(x, y) for x in range(4) for y in range(4)}:
            raise ValueError('Expected each 4x4 cell exactly once')
        for cell in cells:
            n, k, rate = cell['expected_count'], cell['correct_count'], cell['accuracy']
            if type(n) is not int or type(k) is not int or not 0 <= k <= n:
                raise ValueError('Invalid cell counts')
            if cell['feasible'] != (cell['ix'] + cell['iy'] <= 3):
                raise ValueError('Invalid feasibility mask')
            if not cell['feasible'] and cell['planned_cases']:
                raise ValueError('An infeasible cell contains cases')
            if (n == 0 and rate is not None) or (n > 0 and (rate is None or not math.isfinite(rate) or abs(rate - k/n) > 1e-12)):
                raise ValueError('Cell rate differs from its raw numerator/denominator')
        if sum(c['planned_cases'] for c in cells) != data['runs']:
            raise ValueError('Projection does not cover the fixed case set')
    return data


def color_limits(data, mode, vmin=None, vmax=None):
    values = [c['accuracy'] for p in data['panels'] for c in p['cells'] if c['accuracy'] is not None]
    if not values:
        return 0.0, 1.0
    low, high = (min(values), max(values)) if mode == 'relative' else (0.0, 1.0)
    if low == high:
        low, high = max(0.0, low - .05), min(1.0, high + .05)
    if vmin is not None:
        low = vmin
    if vmax is not None:
        high = vmax
    if not (0 <= low < high <= 1) or min(values) < low - 1e-12 or max(values) > high + 1e-12:
        raise ValueError('Color limits must contain every observed accuracy and lie within [0,1]')
    return low, high


def render(data, out, scale, vmin=None, vmax=None, counts=True, formats=('pdf', 'svg', 'png')):
    from reportlab.graphics.shapes import Drawing, Rect, String, Line, Group
    from reportlab.graphics import renderPDF, renderSVG
    from reportlab.lib.colors import HexColor, Color, white
    from reportlab.pdfbase.pdfmetrics import stringWidth

    low, high = color_limits(data, scale, vmin, vmax)
    width, height = 504, 340  # Seven inches, suitable for a two-column paper figure.
    drawing = Drawing(width, height)
    stops = [HexColor(s) for s in ['#ffffd9', '#edf8b1', '#c7e9b4', '#7fcdbb', '#41b6c4', '#1d91c0', '#225ea8', '#253494', '#081d58']]
    ink, gray = HexColor('#123645'), HexColor('#EEF0F3')

    def heat_color(rate):
        t = max(0, min(1, (rate-low)/(high-low))) * 8
        j, f = min(int(t), 7), t-min(int(t), 7)
        a, b = stops[j], stops[j+1]
        return Color(a.red+(b.red-a.red)*f, a.green+(b.green-a.green)*f, a.blue+(b.blue-a.blue)*f)

    def text(x, y, value, size=7, font='Times-Roman', color=ink, anchor='middle', parent=drawing):
        parent.add(String(x, y, value, fontName=font, fontSize=size, fillColor=color, textAnchor=anchor))

    for index, panel in enumerate(data['panels']):
        col, row = index % 3, index // 3
        left, bottom, size = 30+151*col, 192 if row == 0 else 31, 120
        cell_size = size/4
        for cell in panel['cells']:
            rate = cell['accuracy']
            x, y = left+cell['ix']*cell_size, bottom+cell['iy']*cell_size
            color = gray if rate is None else heat_color(rate)
            drawing.add(Rect(x, y, cell_size, cell_size, fillColor=color, strokeColor=white, strokeWidth=.6))
            if rate is not None:
                fg = white if (rate-low)/(high-low) >= .60 else ink
                text(x+cell_size/2, y+cell_size/2+(2 if counts else -2), f'{rate:.1%}', 7.6, color=fg)
                if counts:
                    text(x+cell_size/2, y+cell_size/2-6, f"{cell['correct_count']}/{cell['expected_count']}", 5.8, color=fg)
            elif cell['feasible']:
                text(x+cell_size/2, y+cell_size/2-2, 'N/A', 7, color=HexColor('#6B7280'))
        for x1, y1, x2, y2 in [(left, bottom, left+size, bottom), (left, bottom, left, bottom+size)]:
            drawing.add(Line(x1, y1, x2, y2, strokeColor=HexColor('#A4ABB5'), strokeWidth=.4))
        for i, value in enumerate([0, 128, 256, 384, 512]):
            x, y = left+i*cell_size, bottom+i*cell_size
            drawing.add(Line(x, bottom, x, bottom-2, strokeColor=ink, strokeWidth=.35))
            drawing.add(Line(left-2, y, left, y, strokeColor=ink, strokeWidth=.35))
            text(x, bottom-10, str(value), 6.6)
            text(left-4, y-2, str(value), 6.6, anchor='end')
        text(left+size/2, bottom-23, f"{panel['x']} (K tokens)", 7.2)
        label = Group()
        text(0, 0, f"{panel['y']} (K tokens)", 7.2, parent=label)
        label.transform = (0, 1, -1, 0, left-24, bottom+size/2)
        drawing.add(label)
        x, y = left, bottom+size+9
        task = panel['task'].title()+' '
        text(x, y, task, 8, anchor='start')
        x += stringWidth(task, 'Times-Roman', 8)
        text(x, y, 'Acc', 8, font='Times-Italic', anchor='start')
        x += stringWidth('Acc', 'Times-Italic', 8)
        suffix = data['metric'].split('_')[1]
        text(x, y-2, suffix, 5.6, anchor='start')
        x += stringWidth(suffix, 'Times-Roman', 5.6)+4
        text(x, y, f"| {panel['x']}-{panel['y']}", 8, anchor='start')

    x, y, bar_width, bar_height = 468, 105, 6, 125
    for i in range(256):
        drawing.add(Rect(x, y+bar_height*i/256, bar_width, bar_height/256+.1,
                         fillColor=heat_color(low+(high-low)*i/255), strokeColor=None))
    for i in range(5):
        rate, yy = low+(high-low)*i/4, y+bar_height*i/4
        drawing.add(Line(x+bar_width, yy, x+bar_width+2, yy, strokeColor=ink, strokeWidth=.35))
        text(x+bar_width+4, yy-2, f'{rate:.0%}', 6.4, anchor='start')
    out.parent.mkdir(parents=True, exist_ok=True)
    pdf_path = out.with_suffix('.pdf')
    if 'pdf' in formats or 'png' in formats:
        renderPDF.drawToFile(drawing, str(pdf_path), title='AskTrivial OPQ accuracy', author='AskTrivial')
    if 'svg' in formats:
        renderSVG.drawToFile(drawing, str(out.with_suffix('.svg')))
    if 'png' in formats:
        import pypdfium2 as pdfium
        with pdfium.PdfDocument(str(pdf_path)) as document:
            page = document[0]
            bitmap = page.render(scale=300/72)
            image = bitmap.to_pil()
            image.save(out.with_suffix('.png'))
            image.close()
            bitmap.close()
            page.close()
        if 'pdf' not in formats:
            # Keep the intermediate PDF: it is the vector source of the PNG.
            formats = tuple(formats)+('pdf',)
    metadata = {**data, 'rendering': {'color_scale': scale, 'vmin': low, 'vmax': high,
                 'shared_across_six_panels': True, 'font': 'Times-Roman / Times-Italic',
                 'figure_width_inches': 7, 'formats': list(formats)}}
    out.with_suffix('.json').write_text(json.dumps(metadata, indent=2)+'\n', encoding='utf-8')
    return metadata


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', required=True, type=Path, help='JSON produced by export-heatmap-data.mjs')
    parser.add_argument('--out', required=True, type=Path, help='Output stem without an extension')
    parser.add_argument('--color-scale', choices=['relative', 'absolute'], default='relative')
    parser.add_argument('--vmin', type=float, help='Optional common scale minimum as a proportion')
    parser.add_argument('--vmax', type=float, help='Optional common scale maximum as a proportion')
    parser.add_argument('--hide-counts', action='store_true')
    parser.add_argument('--formats', nargs='+', choices=['pdf', 'svg', 'png'], default=['pdf', 'svg', 'png'])
    args = parser.parse_args()
    if args.out.suffix:
        parser.error('--out must be a filename stem without an extension')
    if args.input.resolve() == args.out.with_suffix('.json').resolve():
        parser.error('Output metadata must not overwrite the input JSON')
    try:
        data = validate(json.loads(args.input.read_text(encoding='utf-8')))
        result = render(data, args.out, args.color_scale, args.vmin, args.vmax, not args.hide_counts, tuple(args.formats))
    except (ValueError, ImportError) as error:
        parser.exit(1, f'{error}\nInstall optional plotting dependencies with: python3 -m pip install -r analysis/requirements-plot.txt\n')
    print(f"Rendered six {data['metric']} panels; shared color range {result['rendering']['vmin']:.1%}-{result['rendering']['vmax']:.1%}")
    print(args.out)


if __name__ == '__main__':
    main()
