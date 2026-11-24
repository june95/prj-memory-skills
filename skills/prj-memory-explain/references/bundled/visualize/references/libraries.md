# Offline Asset Reference

## Embedding Assets

Prepare assets while generating the HTML. The file should contain the bytes it needs, including any vendor code, fonts, images, and data. The reader only needs the HTML.

| Use | Exact upstream release | File inside the npm archive | Expected SHA-256 of the file |
| --- | --- | --- | --- |
| PNG export | [html-to-image 1.11.11](https://registry.npmjs.org/html-to-image/-/html-to-image-1.11.11.tgz) | `package/dist/html-to-image.js` | `0181b9a4ea3351540751b2e72b6baecb5c2297093fcb0bd2af94fc531cb0fbda` |
| Chart.js charts | [Chart.js 4.4.7](https://registry.npmjs.org/chart.js/-/chart.js-4.4.7.tgz) | `package/dist/chart.umd.js` | `2812cb8825fdc57469eb2f7bb055e9429244e599920511ee477e828499b632cb` |

1. Use a local copy of the exact file if available. Otherwise obtain the pinned npm archive in a permitted generation environment without installing or running the package. Read the listed distribution file from the archive.
2. Hash the original bytes (for example, with `Get-FileHash -Algorithm SHA256` or `shasum -a 256`) and compare them to the recorded value. If the hash differs or the bytes are unavailable, report the missing verified asset. Keep the expected hash independent of the current fetch.
3. Replace the corresponding marker in the [skeleton](skeleton.md) with a classic inline script containing the verified browser code. Remove its final source-map directive so developer tools do not try to read a sibling file. Reject code that contains a script-closing sequence (case-insensitive `</script`) before insertion. Keep the bundle's existing notices. Include complete license notices as text in a `<template>` in the document head. Escape `&` and `<` in the notice text before inserting it into HTML. The notices are `package/LICENSE` for html-to-image, and `package/LICENSE.md` for Chart.js and its bundled [@kurkle/color 0.3.2](https://registry.npmjs.org/@kurkle/color/-/color-0.3.2.tgz).
4. Use system fonts by default. If including a custom font, embed the licensed WOFF2 as a data URL in inline CSS. Embed images and data too. For an optional library, follow the same fixed version, independent integrity check, and license process. A module-based library must be bundled at generation time with all imports, workers, and assets resolved within the HTML, or replaced with an offline representation.
5. Remove unused markers and test a copy of just the HTML in an empty folder with browser requests blocked before opening it. Render the content and download a valid PNG. A link that a reader deliberately opens can point to an external source.

## Table of Contents
- [Motion](#motion)
- [Chart.js](#chartjs)
- [D3.js](#d3js)
- [Three.js](#threejs)
- [Mermaid](#mermaid)
- [Reveal.js](#revealjs)
- [Leaflet](#leaflet)

---

## Motion

**Best for:** ALL animations. Spring physics, scroll-triggered reveals, staggered entrances, number counters, hover micro-interactions. Replaces raw CSS @keyframes and IntersectionObserver.

For spring physics, inline a verified standalone browser build that exposes `Motion`.

```javascript
// Spring-animated card entrance
Motion.animate('.card',
  { opacity: [0, 1], y: [40, 0], scale: [0.95, 1] },
  { delay: Motion.stagger(0.08), duration: 0.5, ease: Motion.spring({ stiffness: 200, damping: 22 }) }
);

// Scroll-triggered reveal
Motion.inView('.section', (info) => {
  Motion.animate(info.target, { opacity: 1, y: 0 }, { duration: 0.6 });
});
```

See [animations.md](animations.md) for complete API reference and recipes (~15KB gzipped).

---

## Chart.js

**Best for:** Standard charts with beautiful defaults. Bar, line, pie, doughnut, radar, polar area, scatter, bubble.

Use the pinned bundle above and the [chart lifecycle](recipes.md#chart-lifecycle-example). Include Chart.js only when a chart uses it.

### When to Use
- Quick data visualization with minimal config
- Standard chart types (bar, line, pie, doughnut, radar)
- When you want great defaults without deep customization
- Responsive, animated charts out of the box

### Tips
- Use `borderRadius` for rounded bar charts
- `tension: 0.4` on line datasets for smooth curves
- Combine chart types: `{ type: 'bar', datasets: [{ type: 'line', ... }, { ... }] }`

---

## D3.js

**Best for:** Custom, complex, or unconventional data visualizations. Force-directed graphs, geographic maps, treemaps, sunbursts.

The example assumes a verified inline browser build exposing `d3`.

### When to Use
- Custom visualizations Chart.js can't handle
- Force-directed network graphs
- Geographic/map visualizations (with topojson)
- Treemaps, sunbursts, chord diagrams
- When you need full SVG control

### Pattern
```html
<div id="viz"></div>
<script>
const data = [30, 86, 168, 281, 303, 365];
const width = 600, height = 400, margin = { top: 20, right: 20, bottom: 30, left: 40 };

const svg = d3.select('#viz').append('svg')
  .attr('viewBox', `0 0 ${width} ${height}`);

const x = d3.scaleBand()
  .domain(data.map((_, i) => i))
  .range([margin.left, width - margin.right])
  .padding(0.2);

const y = d3.scaleLinear()
  .domain([0, d3.max(data)])
  .range([height - margin.bottom, margin.top]);

svg.selectAll('rect').data(data).join('rect')
  .attr('x', (_, i) => x(i))
  .attr('y', d => y(d))
  .attr('width', x.bandwidth())
  .attr('height', d => y(0) - y(d))
  .attr('rx', 4)
  .attr('fill', 'hsl(220, 80%, 55%)');
</script>
```

---

## Three.js

**Best for:** 3D visualizations, immersive data displays, architectural/spatial representations.

Prepare a self-contained build with all modules and models included before embedding it.

### When to Use
- 3D data visualization (3D scatter, terrain)
- Product/architectural visualization
- Immersive, impressive hero visuals
- When 2D isn't enough to convey the concept

---

## Mermaid

**Best for:** Diagrams from text definitions. Flowcharts, sequence diagrams, Gantt charts, ER diagrams, class diagrams.

Prefer rendering the diagram at generation time and embedding the resulting SVG. If keeping interactivity, inline a self-contained build and check any fonts or icons it references.

### When to Use
- Quick flowcharts and process diagrams
- Sequence diagrams for API/system interactions
- Gantt charts for project timelines
- When diagram accuracy matters more than custom styling

### Pattern
```html
<pre class="mermaid">
graph TD
    A[Start] --> B{Decision}
    B -->|Yes| C[Action 1]
    B -->|No| D[Action 2]
    C --> E[End]
    D --> E
</pre>
```

### Tips
- Use `%%` for comments in Mermaid syntax
- Themes: `default`, `neutral`, `dark`, `forest`
- Custom styles: `style A fill:#f9f,stroke:#333`

---

## Reveal.js

**Best for:** Full-featured slide decks when you need more than the basic template.

Inline the verified CSS, JavaScript, and any resources used by the theme.

### When to Use
- Complex presentations with nested slides (vertical + horizontal)
- Markdown-based slide content
- Built-in speaker notes, PDF export, overview mode
- When the basic slide template isn't enough

### Tips
- Themes: `white`, `black`, `league`, `beige`, `moon`, `night`, `serif`, `simple`, `solarized`
- Fragments for step-by-step reveals
- Code highlighting with highlight.js plugin

---

## Leaflet

**Best for:** Interactive maps with markers, polygons, heatmaps.

Use verified inline CSS and JavaScript with embedded, licensed geographic data. Render map boundaries from that data. For markers, use inline geometry or embed the required icon images and preserve their notices.

### When to Use
- Location data visualization
- Geographic comparisons
- Travel/route visualization
- Any data with lat/lng coordinates

Pass embedded GeoJSON to `L.geoJSON` and fit the map to its bounds. Keep map data attribution visible. Use a single embedded SVG map when interactivity adds little.
