import { describe,expect,it } from 'vitest'
import { calculateResponseAccuracy } from './assessmentAnalyticsService'

describe('assessment analytics response accuracy',()=>{
  it('calculates accuracy from answered responses only',()=>{
    expect(calculateResponseAccuracy(3,4)).toBe(75)
  })

  it('returns zero when answers were submitted but none were correct',()=>{
    expect(calculateResponseAccuracy(0,5)).toBe(0)
  })

  it('returns null when nobody answered instead of reporting 0% accuracy',()=>{
    expect(calculateResponseAccuracy(0,0)).toBeNull()
  })
})
