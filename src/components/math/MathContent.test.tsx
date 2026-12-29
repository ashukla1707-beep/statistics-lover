// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MathContent } from './MathContent'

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
})
