"""Standard-library checks for the optional plotting script's numeric safeguards."""
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('plot_heatmaps', Path(__file__).parents[1]/'analysis/plot-heatmaps.py')
plot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plot)


def fixture():
    panels = []
    for task in ('recall', 'use'):
        for x, y in [('o', 'p'), ('o', 'q'), ('p', 'q')]:
            cells = []
            for iy in range(4):
                for ix in range(4):
                    n = 10 if ix + iy <= 3 else 0
                    cells.append(dict(ix=ix, iy=iy, feasible=ix+iy <= 3, planned_cases=n,
                                      expected_count=n, correct_count=n//2, accuracy=.5 if n else None))
            panels.append(dict(task=task, x=x, y=y, cells=cells))
    return dict(schema_version=1, metric='Acc_comp', edges_tokens=[0,128000,256000,384000,512000], runs=100, panels=panels)


class RenderingDataTests(unittest.TestCase):
    def test_absolute_and_constant_relative_scales(self):
        data = plot.validate(fixture())
        self.assertEqual(plot.color_limits(data, 'absolute'), (0,1))
        lo, hi = plot.color_limits(data, 'relative')
        self.assertLess(lo, .5)
        self.assertGreater(hi, .5)

    def test_manual_scale_cannot_clip_observed_accuracy(self):
        with self.assertRaises(ValueError):
            plot.color_limits(fixture(), 'relative', vmax=.4)

    def test_inconsistent_counts_are_rejected(self):
        data = fixture()
        data['panels'][0]['cells'][0]['accuracy'] = .7
        with self.assertRaises(ValueError):
            plot.validate(data)

    def test_zero_denominator_is_not_zero_accuracy(self):
        data = fixture()
        for panel in data['panels']:
            for cell in panel['cells']:
                cell.update(expected_count=0, correct_count=0, accuracy=None)
        plot.validate(data)
        self.assertEqual(plot.color_limits(data, 'relative'), (0,1))


if __name__ == '__main__':
    unittest.main()
