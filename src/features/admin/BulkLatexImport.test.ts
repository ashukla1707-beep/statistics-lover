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

  it('imports standard exam-class questions with nested LaTeX braces and a marked correct option',()=>{
    const source="\\question{Find $\\frac{1}{2}$ of 8.}\n\\begin{choices}\n\\choice{$\\frac{1}{4}\\times 8$}\n\\correctchoice{$\\frac{1}{2}\\times 8$}\n\\choice{$\\frac{3}{4}\\times 8$}\n\\end{choices}"
    const [question]=parsePaper(source,'single_choice')
    expect(question.prompt).toContain('\\frac{1}{2}')
    expect(question.options).toHaveLength(3)
    expect(question.answer).toBe('B')
    expect(question.type).toBe('single_choice')
    expect(question.requiresMarkedAnswer).toBe(true)
  })

  it('detects multiple correct exam-class choices',()=>{
    const source="\\question{Select the prime numbers.}\n\\begin{choices}\n\\correctchoice{2}\n\\choice{4}\n\\correctchoice{5}\n\\end{choices}"
    const [question]=parsePaper(source,'single_choice')
    expect(question.type).toBe('multiple_choice')
    expect(question.answer).toBe('A,C')
  })

  it('keeps exam-class questions with missing correctchoice visible but not saveable',()=>{
    const source="\\question{Choose the right answer.}\n\\begin{choices}\n\\choice{A}\n\\choice{B}\n\\end{choices}"
    const [question]=parsePaper(source,'single_choice')
    expect(question.requiresMarkedAnswer).toBe(true)
    expect(question.answer).toBeNull()
  })

  it('supports unbraced exam-class questions and capitalized CorrectChoice markers',()=>{
    const source = [
      "\\begin{questions}",
      "\\question[3] Find the sign of \\(f'(\\mu)=\\begin{cases}",
      "<0, & \\mu<5,\\\\",
      "=0, & \\mu=5,\\\\",
      ">0, & \\mu>5.",
      "\\end{cases}\\).",
      "\\begin{choices}",
      "\\choice \\(\\mu<5\\)",
      "\\CorrectChoice \\(\\mu=5\\)",
      "\\choice \\(\\mu>5\\)",
      "\\end{choices}",
      "\\end{questions}",
    ].join("\n")
    const [question]=parsePaper(source,'single_choice')
    expect(question.prompt).toContain('\\begin{cases}')
    expect(question.options).toEqual(['\\(\\mu<5\\)','\\(\\mu=5\\)','\\(\\mu>5\\)'])
    expect(question.answer).toBe('B')
  })

  it('extracts supported linked figures from standard exam-class question prompts',()=>{
    const source="\\question{Interpret this graph. \\QuestionImage{https://images.example.org/graph.png}}"
    const [question]=parsePaper(source,'short_text')
    expect(question.prompt).toBe('Interpret this graph.')
    expect(question.images).toEqual(['https://images.example.org/graph.png'])
  })


})