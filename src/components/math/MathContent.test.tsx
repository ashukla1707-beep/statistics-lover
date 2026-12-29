// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { calculateMathFitScale, MathContent } from './MathContent'

describe('MathContent legacy text formatting',()=>{
  it('renders bold, italic and emphasis commands as safe React elements',()=>{
    const source='\\textbf{Important} and \\textit{italic} and \\emph{emphasized}.'
    const html=renderToStaticMarkup(<MathContent content={source}/>)
    expect(html).toContain('<strong>Important</strong>')
    expect(html).toContain('<em>italic</em>')
    expect(html).toContain('<em>emphasized</em>')
  })

  it('supports nested formatting commands with balanced braces',()=>{
    const source='\\textbf{Bold with \\textit{nested emphasis} inside}.'
    const html=renderToStaticMarkup(<MathContent content={source}/>)
    expect(html).toContain('<strong>Bold with <em>nested emphasis</em> inside</strong>')
  })

  it('keeps unsupported or malformed formatting commands as harmless text',()=>{
    const source='\\textbf{not closed'
    const html=renderToStaticMarkup(<MathContent content={source}/>)
    expect(html).toContain('\\textbf{not closed')
    expect(html).not.toContain('<strong>')
  })

  it('preserves authored line breaks and separates display equations',()=>{
    const source = ['Let \\(X_i\\) be independent.', '', '\\[T_n = \\sum_{i=1}^{n} X_i^2\\]', '', 'then'].join('\n')
    const html=renderToStaticMarkup(<MathContent content={source}/>)
    expect(html).toContain('independent.\n\n')
    expect(html).toContain('math-content-display')
    expect(html).toContain('then')
  })

  it('scales wide display math down to the available width without enlarging narrow math',()=>{
    expect(calculateMathFitScale(320,640)).toBe(0.5)
    expect(calculateMathFitScale(640,320)).toBe(1)
    expect(calculateMathFitScale(0,320)).toBe(1)
  })

  it('renders the fitted display-math wrapper when requested',()=>{
    const html=renderToStaticMarkup(<MathContent fitDisplayMath content={String.raw`\[X_1+X_2+X_3\]`}/>)
    expect(html).toContain('math-content-display-fit')
    expect(html).toContain('math-content-display-fit-inner')
  })
 

  it('renders a multiline cases environment as display math and resumes prose after the delimiter',()=>{
    const source = [
      "The derivative is \\[\\beta'(\\mu)=\\begin{cases}",
      "<0, & \\mu<5,\\\\",
      "=0, & \\mu=5,\\\\",
      ">0, & \\mu>5.",
      "\\end{cases}\\]",
      "Thus, the power function changes direction at \\(\\mu=5\\).",
    ].join("\n")
    const html=renderToStaticMarkup(<MathContent content={source}/>)
    expect(html).toContain('math-content-display')
    expect(html).toContain('katex')
    expect(html).not.toContain('katex-error')
    expect(html).toContain('Thus, the power function changes direction')
  })

})
