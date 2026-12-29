// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import { sanitizeInlineSvg } from './InlineSvgDiagram'

function parseSanitized(source:string,prefix=''):Element|null{
  const sanitized=sanitizeInlineSvg(source,prefix)
  if(!sanitized)return null
  const document=new DOMParser().parseFromString(sanitized,'image/svg+xml')
  return document.documentElement
}

describe('sanitizeInlineSvg',()=>{
  it('preserves common mathematical geometry, axes, labels and graph paths',()=>{
    const source=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 240" width="400" height="240">
      <line x1="28" y1="210" x2="380" y2="210" stroke="#222" stroke-width="2"/>
      <line x1="48" y1="220" x2="48" y2="12" stroke="#222" stroke-width="2"/>
      <path d="M48 184 C92 150 120 40 190 72 S300 190 360 28" fill="none" stroke="#2463eb" stroke-width="3"/>
      <circle cx="190" cy="72" r="5" fill="#d12a55"/>
      <text x="366" y="228" font-size="13" text-anchor="end">x</text>
      <text x="30" y="18" font-size="13">y</text>
      <text x="202" y="62" font-size="12">P(a, f(a))</text>
    </svg>`;
    const root=parseSanitized(source);
    expect(root?.localName).toBe('svg');
    expect(root?.getAttribute('xmlns')).toBe('http://www.w3.org/2000/svg');
    expect(root?.querySelectorAll('line')).toHaveLength(2);
    expect(root?.querySelector('path')?.getAttribute('d')).toContain('C92 150');
    expect(root?.querySelector('circle')?.getAttribute('cx')).toBe('190');
    expect(root?.textContent).toContain('P(a, f(a))');
    expect(root?.getAttribute('viewBox')).toBe('0 0 400 240');
  });

  it('preserves local gradient and clipping references',()=>{
    const source=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120">
      <defs>
        <linearGradient id="graphGradient">
          <stop offset="0%" stop-color="#2563eb"/>
          <stop offset="100%" stop-color="#f97316"/>
        </linearGradient>
        <clipPath id="plotClip"><rect x="10" y="10" width="180" height="100"/></clipPath>
      </defs>
      <path d="M0 110 L60 20 L120 80 L220 0" fill="url(#graphGradient)" clip-path="url(#plotClip)"/>
    </svg>`;
    const root=parseSanitized(source);
    expect(root?.querySelector('linearGradient#graphGradient')).not.toBeNull();
    expect(root?.querySelector('clipPath#plotClip')).not.toBeNull();
    const path=root?.querySelector('path');
    expect(path?.getAttribute('fill')).toBe('url(#graphGradient)');
    expect(path?.getAttribute('clip-path')).toBe('url(#plotClip)');
  });

  it('preserves graph arrow markers and local marker references',()=>{
    const source=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80">
      <defs><marker id="axisArrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto"><path d="M0 0 L6 3 L0 6 Z" fill="#111"/></marker></defs>
      <line x1="8" y1="70" x2="112" y2="8" stroke="#111" marker-end="url(#axisArrow)"/>
    </svg>`;
    const root=parseSanitized(source);
    expect(root?.querySelector('marker#axisArrow')).not.toBeNull();
    const line=root?.querySelector('line');
    expect(line?.getAttribute('marker-end')).toBe('url(#axisArrow)');
    expect(root?.querySelector('marker')?.getAttribute('orient')).toBe('auto');
  });

  it('supports SVG pattern fills with local references',()=>{
    const source=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80">
      <defs><pattern id="gridPattern" patternUnits="userSpaceOnUse" width="8" height="8"><path d="M8 0 L0 0 0 8" fill="none" stroke="#ddd"/></pattern></defs>
      <rect width="80" height="80" fill="url(#gridPattern)"/>
    </svg>`;
    const root=parseSanitized(source);
    expect(root?.querySelector('pattern#gridPattern')).not.toBeNull();
    expect(root?.querySelector('pattern')?.getAttribute('patternUnits')).toBe('userSpaceOnUse');
    expect(root?.querySelector('rect')?.getAttribute('fill')).toBe('url(#gridPattern)');
  });

  it('keeps safe local stroke references and normal SVG label attributes',()=>{
    const source=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60">
      <defs><linearGradient id="lineTone"><stop offset="0" stop-color="#111"/><stop offset="1" stop-color="#eee"/></linearGradient></defs>
      <path d="M4 50 L96 4" fill="none" stroke="url(#lineTone)" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="50" y="30" text-anchor="middle" dominant-baseline="middle" font-weight="700">A = πr²</text>
    </svg>`;
    const root=parseSanitized(source);
    expect(root?.querySelector('path')?.getAttribute('stroke')).toBe('url(#lineTone)');
    expect(root?.querySelector('text')?.getAttribute('dominant-baseline')).toBe('middle');
    expect(root?.textContent).toContain('A = πr²');
  });

  it('prefixes SVG IDs and references to avoid collisions between diagrams',()=>{
    const source=`<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="shared"><stop offset="0" stop-color="#000"/></linearGradient></defs><path fill="url(#shared)" d="M0 0 L1 1"/></svg>`;
    const first=parseSanitized(source,'question-one');
    const second=parseSanitized(source,'question-two');
    expect(first?.querySelector('linearGradient')?.id).toBe('question-one-shared');
    expect(first?.querySelector('path')?.getAttribute('fill')).toBe('url(#question-one-shared)');
    expect(second?.querySelector('linearGradient')?.id).toBe('question-two-shared');
    expect(second?.querySelector('path')?.getAttribute('fill')).toBe('url(#question-two-shared)');
  });

  it('removes scripts, foreignObject, event handlers and unsupported active elements',()=>{
    const source=`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)" viewBox="0 0 20 20">
      <script>alert(document.cookie)</script>
      <foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="https://evil.test/pixel"/></div></foreignObject>
      <a href="https://evil.test"><text onmouseover="alert(2)">unsafe link</text></a>
      <path d="M0 0 L10 10" onclick="alert(3)" style="fill:url(https://evil.test/x.svg#paint)"/>
    </svg>`;
    const sanitized=sanitizeInlineSvg(source);
    const root=parseSanitized(source);
    expect(sanitized).not.toContain('<script');
    expect(sanitized).not.toContain('foreignObject');
    expect(sanitized).not.toContain('evil.test');
    expect(sanitized).not.toContain('onload');
    expect(sanitized).not.toContain('onclick');
    expect(sanitized).not.toContain('onmouseover');
    expect(sanitized).not.toContain('href=');
    expect(root?.querySelector('path')?.getAttribute('d')).toBe('M0 0 L10 10');
  });

  it('removes unsafe external and protocol-relative paint references',()=>{
    const source=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">
      <path id="external" fill="url(https://evil.test/paint.svg#p)" d="M0 0 L2 2"/>
      <path id="protocol" stroke="url(//evil.test/paint.svg#p)" d="M2 2 L4 4"/>
      <path id="data" fill="url(data:image/svg+xml;base64,PHN2Zz4=)" d="M4 4 L6 6"/>
    </svg>`;
    const root=parseSanitized(source);
    expect(root?.querySelector('#external')?.hasAttribute('fill')).toBe(false);
    expect(root?.querySelector('#protocol')?.hasAttribute('stroke')).toBe(false);
    expect(root?.querySelector('#data')?.hasAttribute('fill')).toBe(false);
  });

  it('preserves safe local IDs but strips attributes outside the allowlist',()=>{
    const root=parseSanitized(`<svg xmlns="http://www.w3.org/2000/svg" id="plot"><path id="curve" d="M0 0 L1 1" class="external-class" tabindex="0"/></svg>`);
    expect(root?.getAttribute('id')).toBe('plot');
    expect(root?.querySelector('#curve')).not.toBeNull();
    expect(root?.querySelector('path')?.hasAttribute('class')).toBe(false);
    expect(root?.querySelector('path')?.hasAttribute('tabindex')).toBe(false);
  });

  it('rejects malformed XML and non-SVG roots',()=>{
    expect(sanitizeInlineSvg('<svg><path></svg>')).toBe('');
    expect(sanitizeInlineSvg('<html><body>not svg</body></html>')).toBe('');
  });

  it('rejects oversized SVG input before parsing',()=>{
    const source='<svg xmlns="http://www.w3.org/2000/svg">'+(' '.repeat(200001))+'</svg>';
    expect(sanitizeInlineSvg(source)).toBe('');
  });

  it('drops XML comments and processing instructions from the SVG subtree',()=>{
    const root=parseSanitized(`<svg xmlns="http://www.w3.org/2000/svg"><?xml-stylesheet href="https://evil.test/a.css"?><!-- keep out --><text>safe label</text></svg>`);
    expect(root?.textContent).toBe('safe label');
    expect(root?.childNodes.length).toBe(1);
  });
});
