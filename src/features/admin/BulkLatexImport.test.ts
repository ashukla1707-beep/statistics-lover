// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import { parsePaper } from './BulkLatexImport'

describe('Bulk LaTeX import formats', () => {
  it('parses numbered Statistics Lover questions, options, answer keys and explanations', () => {
    const source = [
      "\\Question{7}{mcq}{Find $\\frac{1}{2}$ of 8.}",
      "\\Option{A}{2}",
      "\\Option{B}{4}",
      "\\AnswerKey{7}{B}",
      "\\Explanation{7}{Half of eight is four.}",
    ].join("\n")

    const [question] = parsePaper(source, 'single_choice')
    expect(question.number).toBe(7)
    expect(question.type).toBe('single_choice')
    expect(question.options).toEqual(['2', '4'])
    expect(question.answer).toBe('B')
    expect(question.explanation).toBe('Half of eight is four.')
  })

  it('uses the supplied default type when a question has no type marker', () => {
    const source = "\\Question{1}{Explain the result.}"
    const [question] = parsePaper(source, 'short_text')
    expect(question.type).toBe('short_text')
    expect(question.options).toEqual([])
  })

  it('extracts supported linked question figures from the prompt', () => {
    const source = "\\Question{1}{short_text}{Interpret this graph. \\QuestionImage{https://images.example.org/graph.png}}"
    const [question] = parsePaper(source, 'short_text')
    expect(question.prompt).toBe('Interpret this graph.')
    expect(question.images).toEqual(['https://images.example.org/graph.png'])
  })

  it('uses True and False options for the true/false fallback', () => {
    const source = "\\Question{1}{Choose true or false.}"
    const [question] = parsePaper(source, 'true_false')
    expect(question.options).toEqual(['True', 'False'])
  })


  it('preserves explanations up to the 100000 character limit',()=>{
    const explanation='x'.repeat(100000)
    const source=[
      "\\Question{1}{short_text}{Explain the result.}",
      "\\Explanation{1}{"+explanation+"}",
    ].join("\\n")
    const [question]=parsePaper(source,'short_text')
    expect(question.explanation).toHaveLength(100000)
  })


})