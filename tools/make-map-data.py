"""Makes map-data.json for the map in Journal.

Usage: python make-map-data.py <folder with the two downloads> <output file>
  countries.geojson  Natural Earth 1:50m countries (public domain)
  cities5000.zip     GeoNames towns with more than 5,000 people (CC BY 4.0)
"""
import json
import sys
import zipfile

folder, target = sys.argv[1:3]


def ring(points, scale):
    """Whole numbers, each point as the step from the one before."""
    out, x0, y0 = [], 0, 0
    for lon, lat in points:
        x, y = round(lon * scale), round(lat * scale)
        if out and x == x0 and y == y0:
            continue
        out += [x - x0, y - y0]
        x0, y0 = x, y
    return out


countries = []
for f in json.load(open(folder + '/countries.geojson', encoding='utf-8'))['features']:
    p, g = f['properties'], f['geometry']
    polygons = [g['coordinates']] if g['type'] == 'Polygon' else g['coordinates']
    rings = [r for r in (ring(r, 100) for poly in polygons for r in poly) if len(r) >= 8]
    if not rings:  # very small countries
        rings = [[v for pair in [(round(a * 100), round(b * 100)) for a, b in polygons[0][0][:1]] for v in pair] + [1, 0, 0, 1, -1, 0]]
    code = p['ISO_A2_EH'] if p['ISO_A2_EH'] not in (None, '-99') else ''
    countries.append([code, p['NAME'], round(p['LABEL_X'], 2), round(p['LABEL_Y'], 2), p['LABELRANK'], rings])

towns = []
with zipfile.ZipFile(folder + '/cities5000.zip') as z:
    for line in z.read('cities5000.txt').decode('utf-8').splitlines():
        c = line.split('\t')
        if c[7] in ('PPLX', 'PPLH', 'PPLQ', 'PPLW'):  # parts of cities and places nobody lives in
            continue
        towns.append((int(c[14] or 0), c[1].replace('\n', ' '), c[8] or '  ', round(float(c[4]) * 1000), round(float(c[5]) * 1000)))
towns.sort(key=lambda t: -t[0])  # the largest first: these get their names on the map first

data = {
    'countries': countries,
    'towns': {
        'names': '\n'.join(t[1] for t in towns),
        'codes': ''.join(t[2] for t in towns),
        'at': [v for t in towns for v in t[3:5]],
    },
}
with open(target, 'w', encoding='utf-8', newline='\n') as f:
    json.dump(data, f, ensure_ascii=False, separators=(',', ':'))
print(len(countries), 'countries,', len(towns), 'towns')
